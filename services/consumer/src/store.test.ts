import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  eventRkey,
  HEAD_NSID,
  type HeadRecord,
  type StoredEvent,
} from "@trustlab/contracts";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  ConsumerStore,
  type FlagOp,
  EventConflictError,
  type VerifiedCommit,
} from "./store.js";

const DID = "did:plc:publisher";
const STREAM = "releases";

/**
 * Build commit number `n`: cursor `n`, rev `rev-n`, and one event at seq `n`.
 * With this shape the view and checkpoint are in sync exactly when the
 * event count, the cursor, and the rev all name the same `n`.
 */
function commit(n: number, cid = `cid-${n}`): VerifiedCommit {
  return {
    cursor: n,
    did: DID,
    rev: `rev-${n}`,
    events: [
      {
        stream: STREAM,
        seq: n,
        rkey: `${STREAM}-${String(n).padStart(12, "0")}`,
        cid,
        record: { name: "pkg", version: `1.0.${n}` },
      },
    ],
  };
}

/** Assert the view and checkpoint both sit at commit `n`. */
function expectInSyncAt(store: ConsumerStore, n: number): void {
  const events = store.getEvents(DID, STREAM);
  expect(events.map((event) => event.seq)).toEqual(
    Array.from({ length: n }, (_, i) => i + 1),
  );
  expect(store.getCheckpoint()).toEqual({
    cursor: n === 0 ? null : n,
    revs: n === 0 ? {} : { [DID]: `rev-${n}` },
  });
}

let dir: string;
let dbPath: string;
let store: ConsumerStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "consumer-store-"));
  dbPath = join(dir, "consumer.sqlite");
  store = new ConsumerStore(dbPath);
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Run SQL against the store's file on a separate connection. */
function execRaw(sql: string): void {
  const raw = new DatabaseSync(dbPath);
  try {
    raw.exec(sql);
  } finally {
    raw.close();
  }
}

describe("applyCommit", () => {
  test("starts empty", () => {
    expectInSyncAt(store, 0);
  });

  test("stores events and the checkpoint together", () => {
    expect(store.applyCommit(commit(1))).toBe(true);
    expect(store.applyCommit(commit(2))).toBe(true);

    expectInSyncAt(store, 2);
    expect(store.getEvents(DID, STREAM)[1]).toEqual({
      did: DID,
      stream: STREAM,
      seq: 2,
      rkey: "releases-000000000002",
      cid: "cid-2",
      record: { name: "pkg", version: "1.0.2" },
    });
  });

  test("returns events in seq order, not insert order", () => {
    store.applyCommit({ ...commit(2), cursor: 1 });
    store.applyCommit({ ...commit(1), cursor: 2 });

    expect(store.getEvents(DID, STREAM).map((event) => event.seq)).toEqual([
      1, 2,
    ]);
  });

  test("advances the cursor for a commit with none of our events", () => {
    store.applyCommit(commit(1));
    store.applyCommit({
      cursor: 2,
      did: "did:plc:other",
      rev: "x",
      events: [],
    });

    expect(store.getCheckpoint()).toEqual({
      cursor: 2,
      revs: { [DID]: "rev-1", "did:plc:other": "x" },
    });
  });

  test("skips a replayed commit", () => {
    store.applyCommit(commit(1));
    store.applyCommit(commit(2));

    expect(store.applyCommit(commit(2))).toBe(false);
    expect(store.applyCommit(commit(1, "cid-other"))).toBe(false);
    expectInSyncAt(store, 2);
  });

  test("accepts an event it already has with the same CID", () => {
    store.applyCommit(commit(1));

    expect(store.applyCommit({ ...commit(1), cursor: 2, rev: "rev-1" })).toBe(
      true,
    );
    expect(store.getEvents(DID, STREAM)).toHaveLength(1);
    expect(store.getCheckpoint().cursor).toBe(2);
  });

  test("rejects a non-integer cursor or seq without writing", () => {
    expect(() => store.applyCommit({ ...commit(1), cursor: 1.5 })).toThrow(
      RangeError,
    );
    const zeroSeq = commit(1);
    expect(() =>
      store.applyCommit({
        ...zeroSeq,
        events: [{ ...zeroSeq.events[0]!, seq: 0 }],
      }),
    ).toThrow(RangeError);
    expectInSyncAt(store, 0);
  });
});

describe("view and checkpoint stay in sync", () => {
  test("a different CID for a stored event rolls back the whole commit", () => {
    store.applyCommit(commit(1));
    store.applyCommit(commit(2));

    // Commit 3 carries a new event at seq 3, then a rewrite of seq 2.
    const rewrite: VerifiedCommit = {
      ...commit(3),
      events: [...commit(3).events, ...commit(2, "cid-rewritten").events],
    };

    expect(() => store.applyCommit(rewrite)).toThrow(EventConflictError);
    expectInSyncAt(store, 2);
    expect(store.getEvents(DID, STREAM)[1]?.cid).toBe("cid-2");
  });

  test("a failure after the view write and before the checkpoint write leaves both unchanged", () => {
    store.applyCommit(commit(1));
    store.applyCommit(commit(2));

    // Make the checkpoint write fail. By then the event row for commit 3
    // has already been inserted inside the same transaction.
    execRaw(`
      CREATE TRIGGER fail_cursor BEFORE UPDATE ON feed_cursor
      BEGIN SELECT RAISE(ABORT, 'injected crash'); END;
    `);
    expect(() => store.applyCommit(commit(3))).toThrow(/injected crash/);
    expectInSyncAt(store, 2);

    // After "restart" the store is still at commit 2 and carries on.
    execRaw("DROP TRIGGER fail_cursor");
    store.close();
    store = new ConsumerStore(dbPath);
    expectInSyncAt(store, 2);
    expect(store.applyCommit(commit(3))).toBe(true);
    expectInSyncAt(store, 3);
  });

  test("a failure between two events of one commit leaves both unchanged", () => {
    store.applyCommit(commit(1));

    execRaw(`
      CREATE TRIGGER fail_seq_3 BEFORE INSERT ON events WHEN NEW.seq = 3
      BEGIN SELECT RAISE(ABORT, 'injected crash'); END;
    `);
    const twoEvents: VerifiedCommit = {
      ...commit(2),
      events: [...commit(2).events, ...commit(3).events],
    };

    expect(() => store.applyCommit(twoEvents)).toThrow(/injected crash/);
    expectInSyncAt(store, 1);
  });

  test("keeps the original error when SQLite has already rolled back", () => {
    store.applyCommit(commit(1));

    // RAISE(ROLLBACK) ends the transaction inside SQLite, as SQLITE_FULL or
    // SQLITE_IOERR can, so the store's own ROLLBACK has nothing to undo.
    execRaw(`
      CREATE TRIGGER rollback_cursor BEFORE UPDATE ON feed_cursor
      BEGIN SELECT RAISE(ROLLBACK, 'injected rollback'); END;
    `);

    expect(() => store.applyCommit(commit(2))).toThrow(/injected rollback/);
    expectInSyncAt(store, 1);
  });

  test("a connection that dies mid-transaction loses only the open commit", () => {
    store.applyCommit(commit(1));
    store.applyCommit(commit(2));

    // Stand in for a killed process: write commit 3's event on another
    // connection and drop that connection without committing.
    const dying = new DatabaseSync(dbPath);
    dying.exec("BEGIN IMMEDIATE");
    dying
      .prepare(
        "INSERT INTO events (did, stream, seq, rkey, cid, record) VALUES (?, ?, 3, 'r', 'c', '{}')",
      )
      .run(DID, STREAM);
    dying.close();

    store.close();
    store = new ConsumerStore(dbPath);
    expectInSyncAt(store, 2);
  });
});

/**
 * A stored event for `replaceRepo`, as a rebuild plan would hold it.
 *
 * @param seq - Its seq in `STREAM`.
 * @param cid - Its CID.
 * @param did - The repo it belongs to.
 * @returns The event.
 */
function stored(seq: number, cid = `cid-${seq}`, did = DID): StoredEvent {
  return {
    did,
    stream: STREAM,
    seq,
    rkey: `${STREAM}-${String(seq).padStart(12, "0")}`,
    cid,
    record: { name: "pkg", version: `1.0.${seq}` },
  };
}

/** The `seq:cid` pairs of the DID's stored events, lowest seq first. */
function view(did = DID): string[] {
  return store.getEvents(did, STREAM).map((e) => `${e.seq}:${e.cid}`);
}

describe("replaceRepo", () => {
  test("replaces the DID's events and sets its rev", () => {
    for (const n of [1, 2, 3]) store.applyCommit(commit(n));

    const applied = store.replaceRepo(DID, "rev-9", [
      stored(1, "new-1"),
      stored(2),
    ]);

    expect(applied).toBe(2);
    expect(view()).toEqual(["1:new-1", "2:cid-2"]);
    expect(store.getCheckpoint().revs[DID]).toBe("rev-9");
  });

  test("leaves other DIDs and the feed cursor alone", () => {
    const other = "did:plc:other";
    store.applyCommit(commit(1));
    store.applyCommit({ ...commit(2), did: other, rev: "rev-other" });

    store.replaceRepo(DID, "rev-9", [stored(5)]);

    expect(view(other)).toEqual(["2:cid-2"]);
    expect(store.getCheckpoint()).toEqual({
      cursor: 2,
      revs: { [DID]: "rev-9", [other]: "rev-other" },
    });
  });

  test("clears the DID when given no events", () => {
    store.applyCommit(commit(1));

    expect(store.replaceRepo(DID, "rev-9", [])).toBe(0);
    expect(view()).toEqual([]);
    expect(store.getCheckpoint().revs[DID]).toBe("rev-9");
  });

  test("refuses an older rev and writes nothing", () => {
    store.applyCommit(commit(5));

    expect(() => store.replaceRepo(DID, "rev-4", [stored(1)])).toThrow(/older/);
    expect(view()).toEqual(["5:cid-5"]);
    expect(store.getCheckpoint().revs[DID]).toBe("rev-5");
  });

  test("accepts the same rev", () => {
    store.applyCommit(commit(5));

    expect(store.replaceRepo(DID, "rev-5", [stored(1)])).toBe(1);
    expect(view()).toEqual(["1:cid-1"]);
  });

  test("leaves the kept streams exactly as stored and replaces the rest", () => {
    const ticket = (seq: number): StoredEvent => ({
      ...stored(seq, `ticket-${seq}`),
      stream: "tickets",
      rkey: eventRkey("tickets", seq),
    });
    const head = (stream: string, seq: number, cid: string): HeadRecord => ({
      $type: HEAD_NSID,
      stream,
      seq,
      eventCid: cid,
    });
    const cids = (stream: string) =>
      store.auditEvents(DID, stream).map((e) => `${e.seq}:${e.cid}`);
    store.replaceRepo(
      DID,
      "rev-1",
      [stored(1), stored(2), stored(3), ticket(1)],
      [head(STREAM, 3, "cid-3"), head("tickets", 1, "ticket-1")],
    );
    // The consumer saw an edit on each stream. Only the kept one stays.
    for (const [cursor, stream] of [
      [2, STREAM],
      [3, "tickets"],
    ] as const) {
      store.applyCommit({
        cursor,
        did: DID,
        rev: `rev-${cursor}`,
        events: [],
        changes: [
          {
            stream,
            seq: 1,
            rkey: eventRkey(stream, 1),
            cid: "edited",
            record: {},
            op: "update",
          },
        ],
      });
    }

    // The repo now ends `releases` at a resold seq 2 and has a second ticket.
    const applied = store.replaceRepo(
      DID,
      "rev-9",
      [stored(1), stored(2, "resold-2"), ticket(1), ticket(2)],
      [head(STREAM, 2, "resold-2"), head("tickets", 2, "ticket-2")],
      new Set([STREAM]),
    );

    expect(applied).toBe(2);
    expect(view()).toEqual(["1:cid-1", "2:cid-2", "3:cid-3"]);
    expect(cids(STREAM)).toEqual(["1:edited", "2:cid-2", "3:cid-3"]);
    expect(store.auditHead(DID, STREAM)).toEqual(head(STREAM, 3, "cid-3"));
    expect(cids("tickets")).toEqual(["1:ticket-1", "2:ticket-2"]);
    expect(store.auditHead(DID, "tickets")).toEqual(
      head("tickets", 2, "ticket-2"),
    );
    expect(store.getCheckpoint().revs[DID]).toBe("rev-9");
  });

  test("rejects an event from another DID and writes nothing", () => {
    store.applyCommit(commit(1));

    expect(() =>
      store.replaceRepo(DID, "rev-9", [
        stored(1, "new-1"),
        stored(2, "cid-2", "did:plc:other"),
      ]),
    ).toThrow(/did:plc:other/);
    expectInSyncAt(store, 1);
  });

  test("rolls back on the same stream and seq twice", () => {
    store.applyCommit(commit(1));

    expect(() =>
      store.replaceRepo(DID, "rev-9", [stored(2, "a"), stored(2, "b")]),
    ).toThrow(/UNIQUE constraint failed/);
    expectInSyncAt(store, 1);
  });

  test("rejects a non-integer or zero seq before writing", () => {
    store.applyCommit(commit(1));

    for (const seq of [1.5, 0]) {
      expect(() =>
        store.replaceRepo(DID, "rev-9", [{ ...stored(1), seq }]),
      ).toThrow(RangeError);
    }
    expectInSyncAt(store, 1);
  });
});

describe("rollbacks", () => {
  const lost = {
    stream: STREAM,
    reason: "truncated" as const,
    seq: 6,
    witnessedCid: "cid-6",
  };

  test("records a rollback with the revs on both sides, and reads it back", () => {
    store.applyCommit(commit(7));

    store.recordRollbacks(DID, [lost], "rev-older");

    expect(store.getRollbacks(DID)).toEqual([lost]);
    expect(store.getRollbacks("did:plc:other")).toEqual([]);
  });

  test("keeps a rewritten event's current CID", () => {
    const rewritten = {
      stream: STREAM,
      reason: "rewritten" as const,
      seq: 6,
      witnessedCid: "cid-6",
      currentCid: "cid-6-resold",
    };

    store.recordRollbacks(DID, [rewritten], "rev-newer");

    expect(store.getRollbacks(DID)).toEqual([rewritten]);
  });

  test("keeps a stream's first rollback when another is found later", () => {
    store.recordRollbacks(DID, [lost], "rev-older");
    store.recordRollbacks(
      DID,
      [{ ...lost, reason: "rewritten", currentCid: "cid-6-resold" }],
      "rev-newer",
    );

    expect(store.getRollbacks(DID)).toEqual([lost]);
  });

  test("lists rollbacks by stream name", () => {
    store.recordRollbacks(
      DID,
      [
        { ...lost, stream: "zeta" },
        { ...lost, stream: "alpha" },
      ],
      "rev-older",
    );

    expect(store.getRollbacks(DID).map((r) => r.stream)).toEqual([
      "alpha",
      "zeta",
    ]);
  });

  test("leaves the view, the rev, and the cursor as they were", () => {
    for (const n of [1, 2, 3]) store.applyCommit(commit(n));
    const before = store.getCheckpoint();

    store.recordRollbacks(DID, [lost], "rev-older");

    expect(store.getCheckpoint()).toEqual(before);
    expect(store.getEvents(DID, STREAM)).toHaveLength(3);
  });

  test("getRepoEvents reads every stream of one repo, by stream then seq", () => {
    store.replaceRepo(DID, "rev-9", [
      { ...stored(2), stream: "zeta", rkey: "zeta-2" },
      stored(2),
      stored(1),
    ]);
    store.replaceRepo("did:plc:other", "rev-1", [
      stored(1, "other-1", "did:plc:other"),
    ]);

    expect(store.getRepoEvents(DID).map((e) => `${e.stream}:${e.seq}`)).toEqual(
      [`${STREAM}:1`, `${STREAM}:2`, "zeta:2"],
    );
  });
});

describe("flags", () => {
  /**
   * Build commit `n` with no new events and one change to `seq`.
   * A null `cid` is a delete; `record` defaults to a valid stand-in.
   */
  function change(
    n: number,
    seq: number,
    op: FlagOp,
    cid: string | null,
    record: unknown = cid === null ? null : { v: n },
  ): VerifiedCommit {
    return {
      cursor: n,
      did: DID,
      rev: `rev-${n}`,
      events: [],
      changes: [
        { stream: STREAM, seq, rkey: eventRkey(STREAM, seq), cid, record, op },
      ],
    };
  }

  test("flags an update with the stored and the new CID", () => {
    store.applyCommit(commit(1));
    store.applyCommit(change(2, 1, "update", "cid-edited"));

    expect(store.getFlags(DID)).toEqual([
      {
        did: DID,
        rkey: eventRkey(STREAM, 1),
        stream: STREAM,
        seq: 1,
        op: "update",
        oldCid: "cid-1",
        newCid: "cid-edited",
        rev: "rev-2",
        cursor: 2,
      },
    ]);
    expect(store.getEvents(DID, STREAM)[0]?.cid).toBe("cid-1");
  });

  test("flags a delete with a null new CID", () => {
    store.applyCommit(commit(1));
    store.applyCommit(change(2, 1, "delete", null));

    expect(store.getFlags(DID)).toMatchObject([
      { op: "delete", oldCid: "cid-1", newCid: null },
    ]);
  });

  test("chains old CIDs across edits", () => {
    store.applyCommit(commit(1));
    store.applyCommit(change(2, 1, "update", "e1"));
    store.applyCommit(change(3, 1, "update", "e2"));

    expect(store.getFlags(DID).map((f) => [f.oldCid, f.newCid])).toEqual([
      ["cid-1", "e1"],
      ["e1", "e2"],
    ]);
  });

  test("flags an update of an event never stored with no old CID", () => {
    store.applyCommit(change(2, 1, "update", "e1"));

    expect(store.getFlags(DID)).toMatchObject([
      { op: "update", oldCid: null, newCid: "e1" },
    ]);
  });

  test("flags a malformed update of a stored event", () => {
    store.applyCommit(commit(1));
    store.applyCommit(change(2, 1, "update", "cid-bad", null));

    expect(store.getFlags(DID)).toMatchObject([
      { op: "update", oldCid: "cid-1", newCid: "cid-bad" },
    ]);
  });

  test("flags a re-create after a delete", () => {
    store.applyCommit(commit(1));
    store.applyCommit(change(2, 1, "delete", null));
    store.applyCommit({
      ...commit(3),
      events: [{ ...commit(1).events[0]!, cid: "cid-re" }],
    });

    const flags = store.getFlags(DID);
    expect(flags.map((f) => f.op)).toEqual(["delete", "create"]);
    expect(flags[1]).toMatchObject({
      seq: 1,
      oldCid: null,
      newCid: "cid-re",
      cursor: 3,
    });
  });

  test("flags a re-create after a delete even when a rebuild came between", () => {
    const [first] = commit(1).events;
    const [second] = commit(2).events;
    store.applyCommit({ ...commit(1), events: [first!, second!] });
    store.applyCommit(change(2, 2, "delete", null));
    // The snapshot no longer has seq 2; the rebuild clears audit_changes.
    store.replaceRepo(DID, "rev-3", [{ ...first!, did: DID }]);
    store.applyCommit({
      ...commit(4),
      events: [{ ...second!, cid: "cid-2b" }],
    });

    const flags = store.getFlags(DID);
    expect(flags.map((f) => f.op)).toEqual(["delete", "create"]);
    expect(flags[1]).toMatchObject({
      seq: 2,
      oldCid: null,
      newCid: "cid-2b",
      cursor: 4,
    });
  });

  test("does not flag a malformed create at a new seq", () => {
    store.applyCommit(change(2, 1, "create", "cid-bad", null));

    expect(store.getFlags(DID)).toEqual([]);
  });

  test("a replayed commit writes no flag", () => {
    store.applyCommit(commit(1));
    store.applyCommit(change(2, 1, "update", "e1"));
    expect(store.applyCommit(change(2, 1, "update", "e1"))).toBe(false);

    expect(store.getFlags(DID)).toHaveLength(1);
  });

  test("a failed commit writes no flag", () => {
    store.applyCommit(commit(1));
    execRaw(`
      CREATE TRIGGER fail_cursor BEFORE UPDATE ON feed_cursor
      BEGIN SELECT RAISE(ABORT, 'injected crash'); END;
    `);

    expect(() => store.applyCommit(change(2, 1, "update", "e1"))).toThrow(
      /injected crash/,
    );
    expect(store.getFlags(DID)).toEqual([]);
  });

  test("replaceRepo keeps flags", () => {
    store.applyCommit(commit(1));
    store.applyCommit(change(2, 1, "update", "e1"));
    store.replaceRepo(DID, "rev-9", []);

    expect(store.getFlags(DID)).toHaveLength(1);
  });

  test("getFlags returns one DID's flags in cursor order", () => {
    store.applyCommit(commit(1));
    store.applyCommit(change(3, 1, "update", "e1"));
    store.applyCommit({ ...change(4, 1, "update", "x"), did: "did:plc:other" });
    store.applyCommit(change(5, 2, "delete", null));

    expect(store.getFlags(DID).map((f) => f.cursor)).toEqual([3, 5]);
  });
});
