import type { Event, FirehoseOptions as LibOptions } from "@atproto/sync";
import {
  EVENT_NSID,
  eventRkey,
  HEAD_NSID,
  type HeadRecord,
  type LocalEnv,
  type StoredEvent,
} from "@trustlab/contracts";
import type { Snapshot } from "@trustlab/recovery";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { startFirehose } from "./firehose.js";
import { rebuildFromSnapshot, startConsumer } from "./restart.js";
import { ConsumerStore } from "./store.js";

// Stand-ins for the network: the firehose library keeps its options so the
// test can drive them, and the snapshot comes from `lib.snapshot`.
const lib = vi.hoisted(() => ({
  opts: undefined as unknown,
  fetchSnapshot: vi.fn<() => Promise<Snapshot>>(),
  // Whether `start()` asks for the cursor, as the library does when it
  // opens a connection.
  connects: true,
  destroyed: false,
  // The rev the PDS reports as the repo's newest, or `null` for no answer.
  latestRev: null as string | null,
}));
vi.mock("@atproto/sync", () => ({
  Firehose: class {
    constructor(opts: unknown) {
      lib.opts = opts;
    }
    start() {
      if (lib.connects) {
        (lib.opts as { runner: { getCursor(): unknown } }).runner.getCursor();
      }
      return Promise.resolve();
    }
    destroy() {
      lib.destroyed = true;
      return Promise.resolve();
    }
  },
}));
vi.mock("@trustlab/recovery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@trustlab/recovery")>()),
  fetchSnapshot: lib.fetchSnapshot,
}));

const DID = "did:plc:publisher";
// Any well-formed CID; this one is the example in lexicons/README.md.
const CID = "bafyreidfayvfuwqa7qlnopdjiqrxzs6blmoeu4rujcjtnci5beludirz2a";
const env = {
  PDS_URL: "http://localhost:2583",
  PLC_URL: "http://localhost:2582",
  PUBLISHER_DID: DID,
} as LocalEnv;

let store: ConsumerStore;

/**
 * A stored event on `releases`, as a verified snapshot holds it.
 *
 * @param seq - The event's seq.
 * @returns The event.
 */
function event(seq: number): StoredEvent {
  return {
    did: DID,
    stream: "releases",
    seq,
    rkey: eventRkey("releases", seq),
    cid: `cid-${seq}`,
    record: {
      $type: EVENT_NSID,
      stream: "releases",
      seq,
      ...(seq > 1 ? { prevEventCid: CID } : {}),
      kind: "release",
      payload: { name: "pkg", version: `1.0.${seq}`, checksum: "sha256:00" },
      createdAt: "2026-11-26T00:00:00.000Z",
    },
  };
}

/**
 * A snapshot of the publisher's repo holding events 1 to `count`.
 *
 * @param count - How many events.
 * @param rev - The repo revision.
 * @returns The snapshot.
 */
function snapshot(count: number, rev: string): Snapshot {
  return {
    did: DID,
    rev,
    commitCid: CID,
    events: Array.from({ length: count }, (_unused, i) => event(i + 1)),
    head: {},
  };
}

/** The options our code passed to the library's Firehose. */
function libOpts(): LibOptions {
  return lib.opts as LibOptions;
}

/** What the test passes to `startConsumer`, with short waits. */
function options() {
  return {
    env,
    store,
    allow: (did: string) => did === DID,
    retryDelayMs: 5,
    feedWaitMs: 1,
  };
}

/**
 * Deliver one commit the way the library does: one `trackEvent` call whose
 * handler passes each write to `handleEvent`.
 *
 * @param cursor - The commit's firehose seq.
 * @param rev - Its repo rev.
 * @param writes - Its event writes: a create by default, or an update or
 *   delete of the event at `seq`.
 * @returns Resolves when our code has handled the commit.
 */
function deliver(
  cursor: number,
  rev: string,
  writes: { seq: number; cid?: string; op?: "create" | "update" | "delete" }[],
): Promise<void> {
  const { runner, handleEvent } = libOpts();
  return runner!.trackEvent(DID, cursor, async () => {
    for (const write of writes) {
      const stored = event(write.seq);
      const cid = write.cid ?? stored.cid;
      await handleEvent({
        event: write.op ?? "create",
        did: DID,
        rev,
        collection: EVENT_NSID,
        rkey: stored.rkey,
        cid: { toString: () => cid },
        record: stored.record,
      } as unknown as Event);
    }
  });
}

/** Tell our code the PDS refused the cursor, then reconnect as the library does. */
function rejectCursor(): void {
  const futureCursor = Object.assign(new Error("Cursor in the future."), {
    error: "FutureCursor",
  });
  libOpts().onError(
    new Error("error on firehose subscription", { cause: futureCursor }),
  );
  libOpts().runner!.getCursor();
}

/** A snapshot that stays pending until the test releases it. */
function pendingSnapshot(): (snap: Snapshot) => void {
  let release!: (snap: Snapshot) => void;
  lib.fetchSnapshot.mockReturnValueOnce(
    new Promise((resolve) => (release = resolve)),
  );
  return release;
}

/** The `seq:cid` of every event in the view, lowest seq first. */
function view(): string[] {
  return store.getEvents(DID, "releases").map((e) => `${e.seq}:${e.cid}`);
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  store = new ConsumerStore(":memory:");
  lib.opts = undefined;
  lib.connects = true;
  lib.destroyed = false;
  lib.latestRev = null;
  lib.fetchSnapshot.mockReset();
  // `getLatestCommit` on the PDS, the only request our code makes itself.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      lib.latestRev === null
        ? new Response("{}", { status: 500 })
        : Response.json({ cid: CID, rev: lib.latestRev }),
    ),
  );
});

afterEach(() => {
  store.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("with no checkpoint, rebuilds from a snapshot before following the feed", async () => {
  const head: HeadRecord = {
    $type: HEAD_NSID,
    stream: "releases",
    seq: 5,
    eventCid: "cid-5",
  };
  lib.fetchSnapshot.mockResolvedValue({
    ...snapshot(5, "rev-5"),
    head: { releases: head },
  });

  await startConsumer(options());

  expect(store.getEvents(DID, "releases").map((e) => e.seq)).toEqual([
    1, 2, 3, 4, 5,
  ]);
  expect(store.getCheckpoint().revs[DID]).toBe("rev-5");
  // The startup audit checks the head, so the rebuild must keep it.
  expect(store.auditHead(DID, "releases")).toEqual(head);
  // No cursor yet, so the feed starts from now.
  expect(libOpts().runner!.getCursor()).toBeUndefined();
});

test("with a checkpoint, resumes from the cursor without a snapshot", async () => {
  store.applyCommit({ cursor: 42, did: DID, rev: "rev-a", events: [] });

  await startConsumer(options());

  expect(lib.fetchSnapshot).not.toHaveBeenCalled();
  expect(libOpts().runner!.getCursor()).toBe(42);
});

test("subscribes before it asks for the snapshot", async () => {
  lib.connects = false;
  lib.fetchSnapshot.mockResolvedValue(snapshot(2, "rev-b"));

  const starting = startConsumer(options());
  await new Promise((resolve) => setTimeout(resolve, 10));
  // The library has not opened a connection yet, so no snapshot either: one
  // taken now could miss a commit made before the subscription exists.
  expect(lib.fetchSnapshot).not.toHaveBeenCalled();

  libOpts().runner!.getCursor();
  await starting;
  expect(lib.fetchSnapshot).toHaveBeenCalledTimes(1);
  expect(view()).toEqual(["1:cid-1", "2:cid-2"]);
});

test("commits that arrive during the startup rebuild are held, then drained", async () => {
  const release = pendingSnapshot();
  const starting = startConsumer(options());
  await vi.waitFor(() => expect(lib.fetchSnapshot).toHaveBeenCalled());

  // Published while the consumer starts. The snapshot ends up at rev-c with
  // events 1 to 3, so the first two commits are already in it.
  await deliver(10, "rev-b", [{ seq: 2 }]);
  await deliver(11, "rev-c", [{ seq: 3 }]);
  await deliver(12, "rev-d", [{ seq: 4 }]);
  await deliver(13, "rev-e", [{ seq: 5 }]);
  // Held, not applied: the view is still empty.
  expect(view()).toEqual([]);
  expect(store.getCheckpoint().cursor).toBeNull();

  release(snapshot(3, "rev-c"));
  await starting;

  // Nothing missing and nothing twice.
  expect(view()).toEqual([
    "1:cid-1",
    "2:cid-2",
    "3:cid-3",
    "4:cid-4",
    "5:cid-5",
  ]);
  expect(store.getCheckpoint()).toMatchObject({
    cursor: 13,
    revs: { [DID]: "rev-e" },
  });
});

test("a reconnect during the hold resumes after the last frame received", async () => {
  const release = pendingSnapshot();
  const starting = startConsumer(options());
  await vi.waitFor(() => expect(lib.fetchSnapshot).toHaveBeenCalled());
  const { runner } = libOpts();

  // Nothing received yet: a reconnect still starts from now.
  expect(runner!.getCursor()).toBeUndefined();

  await deliver(10, "rev-b", [{ seq: 2 }]);
  await deliver(11, "rev-c", [{ seq: 3 }]);
  // Held, so the stored cursor has not moved. A reconnect from now would
  // skip whatever was committed while the socket was down.
  expect(store.getCheckpoint().cursor).toBeNull();
  expect(runner!.getCursor()).toBe(11);

  // A frame with no writes for us still moves the position.
  await runner!.trackEvent(DID, 12, async () => {});
  expect(runner!.getCursor()).toBe(12);

  // The PDS sends again from there; a commit sent twice is applied once.
  await deliver(13, "rev-d", [{ seq: 4 }]);
  await deliver(13, "rev-d", [{ seq: 4 }]);
  release(snapshot(3, "rev-c"));
  await starting;

  expect(view()).toEqual(["1:cid-1", "2:cid-2", "3:cid-3", "4:cid-4"]);
  // Live again: the cursor comes from the store.
  expect(runner!.getCursor()).toBe(13);
  expect(store.getCheckpoint().cursor).toBe(13);
});

test("a new hold forgets the position of the one before", async () => {
  const release = pendingSnapshot();
  const starting = startConsumer(options());
  await vi.waitFor(() => expect(lib.fetchSnapshot).toHaveBeenCalled());
  await deliver(900, "rev-b", [{ seq: 3 }]);
  await deliver(901, "rev-c", [{ seq: 4 }]);
  release(snapshot(3, "rev-b"));
  await starting;
  expect(store.getCheckpoint().cursor).toBe(901);

  // The PDS was reset: its seqs start over, so 901 is in the future.
  pendingSnapshot();
  rejectCursor();

  expect(libOpts().runner!.getCursor()).toBeUndefined();
});

test("a rejected cursor during a running hold forgets the held position", async () => {
  pendingSnapshot();
  void startConsumer(options());
  await vi.waitFor(() => expect(lib.fetchSnapshot).toHaveBeenCalled());
  await deliver(900, "rev-b", [{ seq: 2 }]);
  expect(libOpts().runner!.getCursor()).toBe(900);

  // The PDS is reset while the startup hold is still running. The running
  // cutover keeps its hold, but 900 is now in the future.
  rejectCursor();

  expect(libOpts().runner!.getCursor()).toBeUndefined();
});

test("onRebuild runs after the snapshot is in the view and before held commits are", async () => {
  const release = pendingSnapshot();
  const seen: { rebuilt: unknown; view: string[] }[] = [];
  const starting = startConsumer({
    ...options(),
    onRebuild: (rebuilt) => seen.push({ rebuilt, view: view() }),
  });
  await vi.waitFor(() => expect(lib.fetchSnapshot).toHaveBeenCalled());

  await deliver(11, "rev-c", [{ seq: 3 }]);
  await deliver(12, "rev-d", [{ seq: 4 }]);
  release(snapshot(3, "rev-c"));
  await starting;

  // At the callback the view was exactly the snapshot: seq 4 was still held.
  expect(seen).toEqual([
    {
      rebuilt: { did: DID, rev: "rev-c" },
      view: ["1:cid-1", "2:cid-2", "3:cid-3"],
    },
  ]);
  expect(view()).toHaveLength(4);
});

test("aborting a start that has not finished stops the feed and rejects", async () => {
  lib.connects = false;
  const abort = new AbortController();
  const starting = startConsumer({ ...options(), signal: abort.signal });
  await new Promise((resolve) => setTimeout(resolve, 5));

  // Never connected, so the cutover would wait for good.
  abort.abort();

  await expect(starting).rejects.toThrow("the consumer start was aborted");
  expect(lib.destroyed).toBe(true);
  expect(lib.fetchSnapshot).not.toHaveBeenCalled();
});

test("a start whose signal is already aborted never goes live", async () => {
  lib.fetchSnapshot.mockResolvedValue(snapshot(3, "rev-c"));

  await expect(
    startConsumer({ ...options(), signal: AbortSignal.abort() }),
  ).rejects.toThrow("the consumer start was aborted");
  expect(lib.destroyed).toBe(true);
});

test("a commit after the cutover is applied live", async () => {
  lib.fetchSnapshot.mockResolvedValue(snapshot(3, "rev-c"));
  await startConsumer(options());

  await deliver(12, "rev-d", [{ seq: 4 }]);

  expect(view()).toHaveLength(4);
  expect(store.getCheckpoint().cursor).toBe(12);
});

test("a held commit that repeats a snapshot event does not duplicate or conflict", async () => {
  const release = pendingSnapshot();
  const starting = startConsumer(options());
  await vi.waitFor(() => expect(lib.fetchSnapshot).toHaveBeenCalled());

  await deliver(11, "rev-c", [{ seq: 3 }]);
  // Newer than the snapshot's rev, but one of its events is in the snapshot.
  await deliver(12, "rev-d", [{ seq: 3 }, { seq: 4 }]);
  release(snapshot(3, "rev-c"));
  await starting;

  expect(view()).toEqual(["1:cid-1", "2:cid-2", "3:cid-3", "4:cid-4"]);
  expect(console.error).not.toHaveBeenCalled();
});

test("a held delete followed by a create restores the event in the audit view", async () => {
  const release = pendingSnapshot();
  const starting = startConsumer(options());
  await vi.waitFor(() => expect(lib.fetchSnapshot).toHaveBeenCalled());

  await deliver(11, "rev-c", [{ seq: 3 }]);
  // Both are newer than the snapshot, which holds seq 1 with this CID.
  await deliver(12, "rev-d", [{ seq: 1, op: "delete" }]);
  await deliver(13, "rev-e", [{ seq: 1 }]);
  release(snapshot(3, "rev-c"));
  await starting;

  // Same as applying both commits directly: the create brings seq 1 back.
  expect(store.auditEvents(DID, "releases").map((e) => e.seq)).toEqual([
    1, 2, 3,
  ]);
  expect(store.getCheckpoint()).toMatchObject({
    cursor: 13,
    revs: { [DID]: "rev-e" },
  });
});

test("when the PDS rejects the cursor as in the future, forgets it and rebuilds", async () => {
  store.applyCommit({ cursor: 900, did: DID, rev: "rev-a", events: [] });
  lib.fetchSnapshot.mockResolvedValue(snapshot(3, "rev-b"));
  await startConsumer(options());

  rejectCursor();

  // The library reconnects with whatever getCursor says: now nothing.
  expect(libOpts().runner!.getCursor()).toBeUndefined();
  await vi.waitFor(() => expect(view()).toHaveLength(3));
});

test("a commit that arrives during the FutureCursor rebuild is applied after it", async () => {
  store.applyCommit({ cursor: 900, did: DID, rev: "rev-a", events: [] });
  await startConsumer(options());
  const release = pendingSnapshot();

  rejectCursor();
  // The reconnect delivers commits before the snapshot is back: one the
  // snapshot has, and a newer one.
  await deliver(1, "rev-b", [{ seq: 3 }]);
  await deliver(2, "rev-c", [{ seq: 4 }]);
  expect(view()).toEqual([]);
  release(snapshot(3, "rev-b"));

  await vi.waitFor(() =>
    expect(store.getEvents(DID, "releases").map((e) => e.seq)).toEqual([
      1, 2, 3, 4,
    ]),
  );
  expect(store.getCheckpoint()).toMatchObject({
    cursor: 2,
    revs: { [DID]: "rev-c" },
  });
  expect(lib.fetchSnapshot).toHaveBeenCalledTimes(1);
});

test("a failed FutureCursor rebuild is tried again while commits stay held", async () => {
  store.applyCommit({ cursor: 900, did: DID, rev: "rev-a", events: [] });
  await startConsumer(options());
  let failRelease!: (error: Error) => void;
  lib.fetchSnapshot
    .mockReturnValueOnce(
      new Promise((_resolve, reject) => (failRelease = reject)),
    )
    .mockResolvedValue(snapshot(3, "rev-b"));

  rejectCursor();
  await deliver(3, "rev-b", [{ seq: 3 }]);
  await deliver(4, "rev-c", [{ seq: 4 }]);
  failRelease(new Error("pds-unreachable"));
  // The rebuild has failed, and the commit must not set the cursor: with a
  // cursor, the next start would resume instead of rebuilding.
  await new Promise((resolve) => setTimeout(resolve, 1));
  expect(store.getCheckpoint().cursor).toBeNull();
  expect(view()).toEqual([]);

  await vi.waitFor(() =>
    expect(store.getEvents(DID, "releases").map((e) => e.seq)).toEqual([
      1, 2, 3, 4,
    ]),
  );
  expect(lib.fetchSnapshot).toHaveBeenCalledTimes(2);
  expect(store.getCheckpoint().cursor).toBe(4);
});

test("the view is audited after a FutureCursor rebuild, with no commit needed", async () => {
  store.applyCommit({ cursor: 900, did: DID, rev: "rev-a", events: [] });
  lib.fetchSnapshot.mockResolvedValue(snapshot(3, "rev-b"));
  await startConsumer(options());
  expect(store.latestVerdicts()).toEqual([]);

  rejectCursor();

  await vi.waitFor(() =>
    expect(store.latestVerdicts()).toMatchObject([
      { did: DID, stream: "releases" },
    ]),
  );
});

test("takes another snapshot when a quiet feed may not be live yet", async () => {
  lib.fetchSnapshot
    .mockResolvedValueOnce(snapshot(3, "rev-c"))
    .mockResolvedValue(snapshot(4, "rev-d"));
  // Nothing arrived on the feed, yet the PDS has a commit newer than the
  // snapshot: it was made before the subscription was live.
  lib.latestRev = "rev-d";

  await startConsumer(options());

  expect(lib.fetchSnapshot).toHaveBeenCalledTimes(2);
  expect(view()).toHaveLength(4);
  expect(store.getCheckpoint().revs[DID]).toBe("rev-d");
});

test("takes another snapshot when every held commit is newer than the first", async () => {
  const release = pendingSnapshot();
  lib.fetchSnapshot.mockResolvedValue(snapshot(5, "rev-e"));
  const starting = startConsumer(options());
  await vi.waitFor(() => expect(lib.fetchSnapshot).toHaveBeenCalled());

  // The feed's first commit is rev-e, but the snapshot is at rev-c. Nothing
  // shows the feed was live for rev-d, so seq 4 may have been lost.
  await deliver(13, "rev-e", [{ seq: 5 }]);
  release(snapshot(3, "rev-c"));
  await starting;

  // The second snapshot reaches the held commit, which proves the overlap.
  expect(lib.fetchSnapshot).toHaveBeenCalledTimes(2);
  expect(view()).toEqual([
    "1:cid-1",
    "2:cid-2",
    "3:cid-3",
    "4:cid-4",
    "5:cid-5",
  ]);
});

test("a quiet repo needs one snapshot", async () => {
  lib.fetchSnapshot.mockResolvedValue(snapshot(3, "rev-c"));
  lib.latestRev = "rev-c";

  await startConsumer(options());

  expect(lib.fetchSnapshot).toHaveBeenCalledTimes(1);
});

test("goes live after a bounded number of snapshots when the overlap is never shown", async () => {
  lib.fetchSnapshot.mockResolvedValue(snapshot(3, "rev-c"));
  // Such as a repo that keeps getting writes outside our collections.
  lib.latestRev = "rev-z";

  await startConsumer(options());

  expect(lib.fetchSnapshot).toHaveBeenCalledTimes(8);
  expect(console.warn).toHaveBeenCalledWith(
    expect.stringContaining("could not confirm the feed overlaps"),
  );
  await deliver(12, "rev-zz", [{ seq: 4 }]);
  expect(view()).toHaveLength(4);
});

test("once live, a commit the snapshot already has is skipped, not applied again", async () => {
  lib.fetchSnapshot.mockResolvedValue(snapshot(3, "rev-c"));
  const applied: number[] = [];
  await startConsumer({
    ...options(),
    onCommit: (commit) => applied.push(commit.cursor),
  });

  // The feed was slow: these arrive only now, although the snapshot at
  // rev-c already reflects them, including the delete of seq 2 that the
  // publisher later undid.
  await deliver(10, "rev-a", [{ seq: 2, op: "delete" }]);
  await deliver(11, "rev-b", [{ seq: 2 }]);
  await deliver(12, "rev-c", [{ seq: 3 }]);
  expect(applied).toEqual([]);
  expect(store.auditEvents(DID, "releases").map((e) => e.seq)).toEqual([
    1, 2, 3,
  ]);
  expect(store.getCheckpoint()).toEqual({
    cursor: null,
    revs: { [DID]: "rev-c" },
  });

  // The first commit past the snapshot is applied as usual.
  await deliver(13, "rev-d", [{ seq: 4 }]);
  expect(applied).toEqual([13]);
  expect(view()).toHaveLength(4);
  expect(store.getCheckpoint().cursor).toBe(13);
});

test("the skip follows the newest rebuild, and other repos are not affected", async () => {
  const OTHER = "did:plc:other";
  lib.fetchSnapshot.mockResolvedValue(snapshot(3, "rev-c"));
  await startConsumer({ ...options(), allow: () => true });
  const { runner, handleEvent } = libOpts();
  const stored = event(1);

  // Another repo's rev is unrelated to the snapshot's.
  await runner!.trackEvent(OTHER, 20, async () => {
    await handleEvent({
      event: "create",
      did: OTHER,
      rev: "rev-a",
      collection: EVENT_NSID,
      rkey: stored.rkey,
      cid: { toString: () => "other-1" },
      record: stored.record,
    } as unknown as Event);
  });

  expect(store.getEvents(OTHER, "releases")).toHaveLength(1);
});

test("goes live when the PDS can't say what its newest rev is", async () => {
  lib.fetchSnapshot.mockResolvedValue(snapshot(3, "rev-c"));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    }),
  );

  await startConsumer(options());

  expect(lib.fetchSnapshot).toHaveBeenCalledTimes(1);
  expect(view()).toHaveLength(3);

  // Nor when it answers with something that is not a rev.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ rev: 7 })),
  );
  const other = new ConsumerStore(":memory:");
  const consumer = await startConsumer({ ...options(), store: other });
  expect(other.getEvents(DID, "releases")).toHaveLength(3);
  await consumer.stop();
  other.close();
});

test("a commit that arrives while the PDS is asked for its newest rev counts", async () => {
  lib.fetchSnapshot
    .mockResolvedValueOnce(snapshot(3, "rev-c"))
    .mockResolvedValue(snapshot(4, "rev-d"));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      // The feed turns out to be live: its first commit is newer than the
      // first snapshot, so one more snapshot is needed to show the overlap.
      await deliver(12, "rev-d", [{ seq: 4 }]);
      return Response.json({ cid: CID, rev: "rev-d" });
    }),
  );

  await startConsumer(options());

  expect(lib.fetchSnapshot).toHaveBeenCalledTimes(2);
  expect(view()).toHaveLength(4);
  // The second snapshot already has that commit, so the drain drops it.
  expect(store.getCheckpoint()).toEqual({
    cursor: null,
    revs: { [DID]: "rev-d" },
  });
});

test("a held commit that contradicts the snapshot is reported, and the rest still apply", async () => {
  const release = pendingSnapshot();
  const starting = startConsumer(options());
  await vi.waitFor(() => expect(lib.fetchSnapshot).toHaveBeenCalled());

  await deliver(11, "rev-c", [{ seq: 3 }]);
  // A create for a seq the snapshot holds under another CID.
  await deliver(12, "rev-d", [{ seq: 2, cid: "cid-2-other" }]);
  await deliver(13, "rev-e", [{ seq: 4 }]);
  release(snapshot(3, "rev-c"));
  await starting;

  expect(view()).toEqual(["1:cid-1", "2:cid-2", "3:cid-3", "4:cid-4"]);
  expect(console.error).toHaveBeenCalledWith(
    expect.stringContaining("held commit seq=12 not saved"),
  );
});

test("a held commit from another repo is applied as it is", async () => {
  const OTHER = "did:plc:other";
  const release = pendingSnapshot();
  const starting = startConsumer({ ...options(), allow: () => true });
  await vi.waitFor(() => expect(lib.fetchSnapshot).toHaveBeenCalled());

  await deliver(11, "rev-c", [{ seq: 3 }]);
  const { runner, handleEvent } = libOpts();
  const stored = event(1);
  // Its rev is below the snapshot's, but that rev belongs to another repo.
  await runner!.trackEvent(OTHER, 12, async () => {
    await handleEvent({
      event: "create",
      did: OTHER,
      rev: "rev-a",
      collection: EVENT_NSID,
      rkey: stored.rkey,
      cid: { toString: () => "other-1" },
      record: stored.record,
    } as unknown as Event);
  });
  release(snapshot(3, "rev-c"));
  await starting;

  expect(store.getEvents(OTHER, "releases").map((e) => e.cid)).toEqual([
    "other-1",
  ]);
  expect(view()).toHaveLength(3);
});

test("stopping during a startup cutover ends it", async () => {
  pendingSnapshot();
  lib.connects = false;
  const starting = startConsumer(options());
  await new Promise((resolve) => setTimeout(resolve, 5));

  // Never connected, so the cutover is still waiting. Stop from outside.
  libOpts().onError(new Error("socket closed", { cause: new Error("ECONN") }));
  expect(lib.fetchSnapshot).not.toHaveBeenCalled();
  lib.fetchSnapshot.mockReset();
  lib.fetchSnapshot.mockRejectedValue(new Error("stopped"));
  libOpts().runner!.getCursor();

  await expect(starting).rejects.toThrow("stopped");
  expect(lib.destroyed).toBe(true);
});

test("a second rejected cursor during a cutover does not start another", async () => {
  store.applyCommit({ cursor: 900, did: DID, rev: "rev-a", events: [] });
  await startConsumer(options());
  const release = pendingSnapshot();

  rejectCursor();
  rejectCursor();
  await vi.waitFor(() => expect(lib.fetchSnapshot).toHaveBeenCalledTimes(1));
  release(snapshot(3, "rev-b"));

  await vi.waitFor(() => expect(view()).toHaveLength(3));
  expect(lib.fetchSnapshot).toHaveBeenCalledTimes(1);
});

test("startFirehose cuts over without a way to ask for the newest rev, or when asking fails", async () => {
  lib.fetchSnapshot.mockResolvedValue(snapshot(3, "rev-c"));
  const base = {
    env,
    store,
    allow: (did: string) => did === DID,
    rebuild: () => rebuildFromSnapshot(env, store),
    rebuildAtStart: true,
  };

  const first = startFirehose(base);
  await first.ready;
  expect(view()).toHaveLength(3);
  await first.stop();

  const second = startFirehose({
    ...base,
    latestRev: () => Promise.reject(new Error("no answer")),
  });
  await second.ready;
  expect(lib.fetchSnapshot).toHaveBeenCalledTimes(2);
  await second.stop();
});

/**
 * Give the consumer a view of events 1 to `count`, as a long-running one
 * would hold, with a saved cursor unless told otherwise.
 *
 * @param count - How many events it stored.
 * @param rev - The repo rev it is at.
 * @param cursor - Its saved firehose cursor, or `null` for none.
 */
function seedView(count: number, rev: string, cursor: number | null = 900) {
  store.replaceRepo(
    DID,
    rev,
    Array.from({ length: count }, (_unused, i) => event(i + 1)),
  );
  if (cursor !== null) {
    store.applyCommit({ cursor, did: DID, rev, events: [] });
  }
}

/** The stored verdict for the `releases` stream. */
function verdict() {
  return store.latestVerdicts().find((row) => row.stream === "releases")
    ?.verdict;
}

test("after a PDS restore, a rejected cursor is reported as a rollback, not retried", async () => {
  // The consumer saw seven events. The PDS was restored from a backup that
  // had five, so its sequence is behind the cursor and its repo is older.
  seedView(7, "rev-g");
  lib.fetchSnapshot.mockResolvedValue(snapshot(5, "rev-e"));
  await startConsumer(options());
  expect(lib.fetchSnapshot).not.toHaveBeenCalled();

  rejectCursor();

  await vi.waitFor(() =>
    expect(verdict()).toEqual({
      verdict: "conflict",
      reason: "truncated",
      evidence: { seq: 6, witnessedCid: "cid-6" },
    }),
  );
  // One look at the repo was enough: no retry loop.
  expect(lib.fetchSnapshot).toHaveBeenCalledTimes(1);
  expect(console.error).not.toHaveBeenCalledWith(
    expect.stringContaining("rebuild failed"),
  );
  // The stored view is the evidence, so it is kept whole.
  expect(view()).toHaveLength(7);
  expect(store.getCheckpoint().revs[DID]).toBe("rev-g");
  expect(store.getRollbacks(DID)).toEqual([
    { stream: "releases", reason: "truncated", seq: 6, witnessedCid: "cid-6" },
  ]);
  expect(console.warn).toHaveBeenCalledWith(
    expect.stringContaining(
      "rollback did=did:plc:publisher stream=releases reason=truncated seq=6 witnessed=cid-6",
    ),
  );
});

test("after a rollback it keeps following the feed from the live tail", async () => {
  seedView(7, "rev-g");
  lib.fetchSnapshot.mockResolvedValue(snapshot(5, "rev-e"));
  await startConsumer(options());
  rejectCursor();
  await vi.waitFor(() => expect(verdict()?.verdict).toBe("conflict"));
  // The saved cursor was from the old sequence, so it is gone.
  expect(libOpts().runner!.getCursor()).toBeUndefined();

  // The publisher carries on: it reuses seq 6, then writes seq 8.
  await deliver(3, "rev-x", [{ seq: 6, cid: "cid-6-resold" }]);
  await deliver(4, "rev-y", [{ seq: 8 }]);

  // The reused seq does not replace what was stored, and the new one is applied.
  expect(view()).toEqual([
    "1:cid-1",
    "2:cid-2",
    "3:cid-3",
    "4:cid-4",
    "5:cid-5",
    "6:cid-6",
    "7:cid-7",
    "8:cid-8",
  ]);
  expect(store.getCheckpoint().cursor).toBe(4);
  // Later commits do not clear the rollback.
  expect(verdict()).toMatchObject({ verdict: "conflict", reason: "truncated" });
});

test("an older snapshot at startup is a rollback too, and does not stop the start", async () => {
  // A view with no cursor rebuilds at startup; the repo has gone backwards.
  seedView(7, "rev-g", null);
  lib.fetchSnapshot.mockResolvedValue(snapshot(5, "rev-e"));

  await startConsumer(options());

  expect(verdict()).toEqual({
    verdict: "conflict",
    reason: "truncated",
    evidence: { seq: 6, witnessedCid: "cid-6" },
  });
  expect(view()).toHaveLength(7);
  expect(lib.fetchSnapshot).toHaveBeenCalledTimes(1);
});

test("a repo that lost events is a rollback even when its rev is newer", async () => {
  // Restored, and then written to again: the rev is ahead, the history is not.
  seedView(7, "rev-g", null);
  lib.fetchSnapshot.mockResolvedValue(snapshot(5, "rev-z"));

  await startConsumer(options());

  expect(verdict()).toMatchObject({ verdict: "conflict", reason: "truncated" });
  expect(view()).toHaveLength(7);
  // The stream is kept as stored. The repo's other streams follow the
  // snapshot, so the view is at its rev.
  expect(store.getCheckpoint().revs[DID]).toBe("rev-z");
});

test("a rollback on one stream does not leave the repo's other streams behind", async () => {
  // Seven releases and three tickets stored. The repo was restored to five
  // releases, and two more tickets were written before the consumer looked:
  // they are in the snapshot and will never come on the feed.
  const ticket = (seq: number): StoredEvent => ({
    ...event(seq),
    stream: "tickets",
    rkey: eventRkey("tickets", seq),
    cid: `ticket-${seq}`,
    record: {
      $type: EVENT_NSID,
      stream: "tickets",
      seq,
      ...(seq > 1 ? { prevEventCid: CID } : {}),
      kind: "release",
      payload: { name: "pkg", version: `1.0.${seq}`, checksum: "sha256:00" },
      createdAt: "2026-11-26T00:00:00.000Z",
    },
  });
  const tickets = (count: number) =>
    Array.from({ length: count }, (_unused, i) => ticket(i + 1));
  const head: HeadRecord = {
    $type: HEAD_NSID,
    stream: "tickets",
    seq: 5,
    eventCid: "ticket-5",
  };
  store.replaceRepo(DID, "rev-g", [...snapshot(7, "").events, ...tickets(3)]);
  lib.fetchSnapshot.mockResolvedValue({
    ...snapshot(5, "rev-z"),
    events: [...snapshot(5, "").events, ...tickets(5)],
    head: { tickets: head },
  });

  await startConsumer(options());

  // The rolled-back stream is the evidence: kept whole and reported.
  expect(view()).toHaveLength(7);
  expect(verdict()).toEqual({
    verdict: "conflict",
    reason: "truncated",
    evidence: { seq: 6, witnessedCid: "cid-6" },
  });
  // The other stream is brought up to the snapshot, head included. Without
  // tickets 4 and 5 the next ticket on the feed would leave a hole, and the
  // audit would call an intact stream a `gap` conflict.
  const stored = () => store.getEvents(DID, "tickets").map((e) => e.seq);
  expect(stored()).toEqual([1, 2, 3, 4, 5]);
  expect(store.auditHead(DID, "tickets")).toEqual(head);
  expect(store.getRollbacks(DID).map((entry) => entry.stream)).toEqual([
    "releases",
  ]);

  const next = ticket(6);
  await libOpts().runner!.trackEvent(DID, 3, async () => {
    await libOpts().handleEvent({
      event: "create",
      did: DID,
      rev: "rev-zz",
      collection: EVENT_NSID,
      rkey: next.rkey,
      cid: { toString: () => next.cid },
      record: next.record,
    } as unknown as Event);
  });
  expect(stored()).toEqual([1, 2, 3, 4, 5, 6]);
});

test("a reused seq is reported as rewritten, with both CIDs", async () => {
  seedView(7, "rev-g", null);
  const resold = snapshot(7, "rev-z");
  resold.events[5] = { ...event(6), cid: "cid-6-resold" };
  lib.fetchSnapshot.mockResolvedValue(resold);

  await startConsumer(options());

  expect(verdict()).toEqual({
    verdict: "conflict",
    reason: "rewritten",
    evidence: { seq: 6, witnessedCid: "cid-6", currentCid: "cid-6-resold" },
  });
  expect(view()[5]).toBe("6:cid-6");
});

test("once a rollback is recorded, a later snapshot never replaces that stream", async () => {
  seedView(7, "rev-g", null);
  lib.fetchSnapshot.mockResolvedValueOnce(snapshot(5, "rev-e"));
  const first = await startConsumer(options());
  await first.stop();

  // The publisher has since written past where the view ends.
  const longer = snapshot(9, "rev-z");
  longer.events[5] = { ...event(6), cid: "cid-6-resold" };
  lib.fetchSnapshot.mockResolvedValue(longer);
  await startConsumer(options());

  // Still the seven it stored, and still the first contradiction found.
  expect(view()).toHaveLength(7);
  expect(view()[5]).toBe("6:cid-6");
  expect(verdict()).toMatchObject({
    reason: "truncated",
    evidence: { seq: 6, witnessedCid: "cid-6" },
  });
});

test("an older rev with nothing lost keeps the view and reports no conflict", async () => {
  // Such as a repo whose later commits were all outside our collections.
  seedView(5, "rev-g", null);
  lib.fetchSnapshot.mockResolvedValue(snapshot(5, "rev-e"));

  await startConsumer(options());

  expect(store.getRollbacks(DID)).toEqual([]);
  expect(view()).toHaveLength(5);
  expect(store.getCheckpoint().revs[DID]).toBe("rev-g");
  // Whatever the chain check says of these fixture events, it is not a rollback.
  expect(verdict()?.reason).not.toMatch(/truncated|rewritten/);
});

test("a snapshot that extends the view still rebuilds it", async () => {
  seedView(3, "rev-c", null);
  lib.fetchSnapshot.mockResolvedValue(snapshot(5, "rev-e"));

  await startConsumer(options());

  expect(store.getRollbacks(DID)).toEqual([]);
  expect(view()).toHaveLength(5);
  expect(store.getCheckpoint().revs[DID]).toBe("rev-e");
});

test("other firehose errors keep the cursor", async () => {
  store.applyCommit({ cursor: 42, did: DID, rev: "rev-a", events: [] });
  await startConsumer(options());

  libOpts().onError(new Error("socket closed", { cause: new Error("ECONN") }));

  expect(libOpts().runner!.getCursor()).toBe(42);
  expect(lib.fetchSnapshot).not.toHaveBeenCalled();
});

test("a failed startup rebuild stops the start and closes the feed", async () => {
  lib.fetchSnapshot.mockRejectedValue(new Error("pds-unreachable"));

  await expect(startConsumer(options())).rejects.toThrow("pds-unreachable");
  expect(lib.destroyed).toBe(true);
  expect(lib.fetchSnapshot).toHaveBeenCalledTimes(1);
});

test("stopping ends a rebuild that keeps failing", async () => {
  store.applyCommit({ cursor: 900, did: DID, rev: "rev-a", events: [] });
  const consumer = await startConsumer({ ...options(), retryDelayMs: 60_000 });
  lib.fetchSnapshot.mockRejectedValue(new Error("pds-unreachable"));

  rejectCursor();
  await vi.waitFor(() => expect(lib.fetchSnapshot).toHaveBeenCalled());
  await consumer.stop();

  expect(lib.fetchSnapshot).toHaveBeenCalledTimes(1);
});
