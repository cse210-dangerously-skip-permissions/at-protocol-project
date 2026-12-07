import { DatabaseSync } from "node:sqlite";
import type {
  ConsumerCheckpoint,
  HeadRecord,
  StoredEvent,
  Verdict,
} from "@trustlab/contracts";
import type { Rollback } from "./rollback.js";

/** Default on-disk consumer database. */
export const DEFAULT_DB = "consumer.db";

/** How an event record changed: the firehose operation that changed it. */
export type FlagOp = "create" | "update" | "delete";

/**
 * Evidence that a published event record changed (#67). Flags are
 * append-only: the stored event and earlier flags are never rewritten.
 */
export interface EventFlag {
  /** DID of the repo whose record changed. */
  did: string;
  /** Record key of the changed event. */
  rkey: string;
  /** Stream of the event. */
  stream: string;
  /** Seq of the event. */
  seq: number;
  /** The operation that changed the record. */
  op: FlagOp;
  /** CID the record had just before this change, or `null` if none. */
  oldCid: string | null;
  /** CID after the change, or `null` for a delete. */
  newCid: string | null;
  /** Repo revision of the commit that made the change. */
  rev: string;
  /** Firehose sequence number of that commit. */
  cursor: number;
}

/** An event inside a commit. The DID comes from the commit. */
export type CommitEvent = Omit<StoredEvent, "did">;

/** One verified firehose commit, reduced to what the view needs. */
export interface VerifiedCommit {
  /** Firehose sequence number of this commit. */
  cursor: number;
  /** DID of the repo the commit belongs to. */
  did: string;
  /** Repo revision after this commit. */
  rev: string;
  /** Current event writes. A CID with a null record marks a signed, malformed event. */
  changes?: readonly {
    stream: string;
    seq: number;
    rkey: string;
    cid: string | null;
    record: unknown;
    /** The firehose operation that made this write. */
    op: FlagOp;
  }[];
  /** Verified head writes. Null denotes deletion and "invalid" a contract failure. */
  heads?: readonly { stream: string; record: HeadRecord | "invalid" | null }[];
  /** Our events created by this commit. May be empty. */
  events: readonly CommitEvent[];
}

/** Thrown when a commit carries a different CID for an event already stored. */
export class EventConflictError extends Error {
  readonly did: string;
  readonly stream: string;
  readonly seq: number;
  readonly storedCid: string;
  readonly incomingCid: string;

  /**
   * @param event - The incoming event that disagrees with the view.
   * @param storedCid - The CID already stored for the same position.
   */
  constructor(event: StoredEvent, storedCid: string) {
    super(
      `${event.did} ${event.stream} seq ${event.seq} is stored as ${storedCid} but the commit has ${event.cid}`,
    );
    this.name = "EventConflictError";
    this.did = event.did;
    this.stream = event.stream;
    this.seq = event.seq;
    this.storedCid = storedCid;
    this.incomingCid = event.cid;
  }
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS events (
    did    TEXT    NOT NULL,
    stream TEXT    NOT NULL,
    seq    INTEGER NOT NULL CHECK (seq >= 1),
    rkey   TEXT    NOT NULL,
    cid    TEXT    NOT NULL,
    record TEXT    NOT NULL,
    PRIMARY KEY (did, stream, seq)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS audit_changes (
    did TEXT NOT NULL, stream TEXT NOT NULL, seq INTEGER NOT NULL,
    rkey TEXT NOT NULL, cid TEXT, record TEXT, PRIMARY KEY (did, stream, seq)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS audit_heads (
    did TEXT NOT NULL, stream TEXT NOT NULL, record TEXT, PRIMARY KEY (did, stream)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS audit_verifications (
    did TEXT PRIMARY KEY, verified_as_of TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS verdicts (
    did TEXT NOT NULL, stream TEXT NOT NULL, verdict TEXT NOT NULL, reason TEXT NOT NULL,
    evidence TEXT, checked_at TEXT NOT NULL, verified_as_of TEXT, PRIMARY KEY (did, stream)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS rollbacks (
    did TEXT NOT NULL, stream TEXT NOT NULL, reason TEXT NOT NULL,
    seq INTEGER NOT NULL, witnessed_cid TEXT NOT NULL, current_cid TEXT,
    stored_rev TEXT, snapshot_rev TEXT NOT NULL, detected_at TEXT NOT NULL,
    PRIMARY KEY (did, stream)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS flags (
    id      INTEGER PRIMARY KEY,
    did     TEXT    NOT NULL,
    rkey    TEXT    NOT NULL,
    stream  TEXT    NOT NULL,
    seq     INTEGER NOT NULL CHECK (seq >= 1),
    op      TEXT    NOT NULL CHECK (op IN ('create', 'update', 'delete')),
    old_cid TEXT,
    new_cid TEXT,
    rev     TEXT    NOT NULL,
    cursor  INTEGER NOT NULL CHECK (cursor >= 0),
    UNIQUE (cursor, did, rkey)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS feed_cursor (
    id     INTEGER PRIMARY KEY CHECK (id = 1),
    cursor INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS repo_revs (
    did TEXT PRIMARY KEY,
    rev TEXT NOT NULL
  ) STRICT;
`;

interface FlagRow {
  did: string;
  rkey: string;
  stream: string;
  seq: number;
  op: FlagOp;
  old_cid: string | null;
  new_cid: string | null;
  rev: string;
  cursor: number;
}

interface EventRow {
  did: string;
  stream: string;
  seq: number;
  rkey: string;
  cid: string;
  record: string;
}

/**
 * Turn a database row back into a stored event.
 *
 * @param row - A row from the `events` table.
 * @returns The event with its record parsed.
 */
function toStoredEvent(row: EventRow): StoredEvent {
  return { ...row, record: JSON.parse(row.record) as unknown };
}

/**
 * Check that a number is a safe integer no smaller than a minimum.
 *
 * @param name - Field name for the error message.
 * @param value - The number to check.
 * @param min - Smallest allowed value.
 */
function assertInteger(name: string, value: number, min: number): void {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new RangeError(`${name} must be an integer >= ${min}, got ${value}`);
  }
}

/**
 * The consumer's SQLite view of events plus its checkpoint.
 *
 * The view and the checkpoint live in one database and change in one
 * transaction per commit, so a crash leaves both at the same commit.
 */
export class ConsumerStore {
  readonly #db: DatabaseSync;

  /**
   * Open the store, creating the schema if it is missing.
   *
   * @param path - Database file path, or `:memory:` for a throwaway store.
   */
  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA journal_mode = WAL");
    this.#db.exec("PRAGMA busy_timeout = 5000");
    this.#db.exec(SCHEMA);
  }

  /**
   * Apply one verified commit: its events, the feed cursor, and the repo
   * rev are written in a single transaction.
   *
   * A commit at or below the stored cursor is a replay and is skipped. An
   * event already stored with the same CID is left alone. An event stored
   * with a different CID is never overwritten: the whole commit is rolled
   * back and an `EventConflictError` is thrown.
   *
   * @param commit - The verified commit to apply.
   * @returns `true` if the commit was applied, `false` if it was a replay.
   */
  applyCommit(commit: VerifiedCommit): boolean {
    assertInteger("cursor", commit.cursor, 0);
    for (const event of commit.events) {
      assertInteger("seq", event.seq, 1);
    }

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const applied = this.#writeCommit(commit);
      this.#db.exec("COMMIT");
      return applied;
    } catch (error) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        // SQLite already rolled back; rethrow the original error below.
      }
      throw error;
    }
  }

  /**
   * Replace one repo's events and rev with a rebuild from its snapshot, in a
   * single transaction.
   *
   * Every stored event for `did` is deleted and `events` written in their
   * place, so the view matches what the publisher serves now. The feed
   * cursor and other repos are left alone: a snapshot has no firehose
   * position. Nothing is written if an event belongs to another DID, a seq
   * is not a positive integer, two events share a stream and seq, or `rev`
   * is older than the stored rev (revs are TIDs, which sort by time), so a
   * stale PDS cannot move the view backwards.
   *
   * The streams in `keep` are the exception: their stored events, changes,
   * and heads stay exactly as they are, and what the snapshot holds for them
   * is not written. They are the streams with a recorded rollback, whose
   * stored events are the evidence (#199). Every other stream follows the
   * snapshot, so one rolled-back stream does not leave the rest of the repo
   * behind.
   *
   * @param did - The repo to replace.
   * @param rev - The snapshot's repo revision.
   * @param events - The events to store, such as `planRebuild` returns.
   * @param heads - The snapshot's head records; they replace the stored
   *   heads so the audit checks them.
   * @param keep - Streams to leave exactly as stored.
   * @returns How many events were written.
   * @throws RangeError for a seq that is not a positive integer.
   * @throws Error for an event from another DID or an older `rev`.
   */
  replaceRepo(
    did: string,
    rev: string,
    events: readonly StoredEvent[],
    heads: readonly HeadRecord[] = [],
    keep: ReadonlySet<string> = new Set(),
  ): number {
    for (const event of events) {
      assertInteger("seq", event.seq, 1);
      if (event.did !== did) {
        throw new Error(`cannot store an event from ${event.did} as ${did}`);
      }
    }
    // Limits each delete below to the streams that are not kept.
    const kept = [...keep];
    const others =
      kept.length === 0
        ? ""
        : ` AND stream NOT IN (${kept.map(() => "?").join(", ")})`;

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const stored = this.#db
        .prepare("SELECT rev FROM repo_revs WHERE did = ?")
        .get(did) as { rev: string } | undefined;
      if (stored !== undefined && rev < stored.rev) {
        throw new Error(
          `the snapshot rev ${rev} is older than the stored rev ${stored.rev} for ${did}`,
        );
      }

      this.#db
        .prepare(`DELETE FROM audit_changes WHERE did = ?${others}`)
        .run(did, ...kept);
      this.#db
        .prepare(`DELETE FROM audit_heads WHERE did = ?${others}`)
        .run(did, ...kept);
      const insertHead = this.#db.prepare(
        "INSERT INTO audit_heads VALUES (?,?,?)",
      );
      for (const head of heads) {
        if (keep.has(head.stream)) continue;
        insertHead.run(did, head.stream, JSON.stringify(head));
      }
      this.#markVerified(did);
      this.#db
        .prepare(`DELETE FROM events WHERE did = ?${others}`)
        .run(did, ...kept);
      const insertEvent = this.#db.prepare(
        "INSERT INTO events (did, stream, seq, rkey, cid, record) VALUES (?, ?, ?, ?, ?, ?)",
      );
      let written = 0;
      for (const event of events) {
        if (keep.has(event.stream)) continue;
        insertEvent.run(
          event.did,
          event.stream,
          event.seq,
          event.rkey,
          event.cid,
          JSON.stringify(event.record),
        );
        written += 1;
      }
      this.#db
        .prepare(
          "INSERT INTO repo_revs (did, rev) VALUES (?, ?) ON CONFLICT (did) DO UPDATE SET rev = excluded.rev",
        )
        .run(did, rev);
      this.#db.exec("COMMIT");
      return written;
    } catch (error) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        // SQLite already rolled back; rethrow the original error below.
      }
      throw error;
    }
  }

  /**
   * Forget the feed cursor, so the next subscription starts at the live tail.
   * Use it when the PDS rejects the cursor: otherwise every new commit would
   * look like a replay and be skipped. Events and revs are kept.
   */
  resetCursor(): void {
    this.#db.prepare("DELETE FROM feed_cursor WHERE id = 1").run();
  }

  /**
   * Read the checkpoint.
   *
   * @returns The feed cursor and the last rev per DID.
   */
  getCheckpoint(): ConsumerCheckpoint {
    const cursorRow = this.#db
      .prepare("SELECT cursor FROM feed_cursor WHERE id = 1")
      .get() as { cursor: number } | undefined;
    const revRows = this.#db
      .prepare("SELECT did, rev FROM repo_revs ORDER BY did")
      .all() as unknown as { did: string; rev: string }[];

    const revs: Record<string, string> = {};
    for (const row of revRows) {
      revs[row.did] = row.rev;
    }
    return { cursor: cursorRow?.cursor ?? null, revs };
  }

  /**
   * Read one stream's events in sequence order.
   *
   * @param did - Publisher DID.
   * @param stream - Stream name.
   * @returns The stored events, lowest `seq` first.
   */
  getEvents(did: string, stream: string): StoredEvent[] {
    const rows = this.#db
      .prepare(
        "SELECT did, stream, seq, rkey, cid, record FROM events WHERE did = ? AND stream = ? ORDER BY seq",
      )
      .all(did, stream) as unknown as EventRow[];
    return rows.map(toStoredEvent);
  }

  /**
   * Read the CID stored for one position of a stream.
   *
   * @param did - Publisher DID.
   * @param stream - Stream name.
   * @param seq - The event's seq.
   * @returns The CID of the stored event, or `null` if there is none.
   */
  getEventCid(did: string, stream: string, seq: number): string | null {
    const row = this.#db
      .prepare(
        "SELECT cid FROM events WHERE did = ? AND stream = ? AND seq = ?",
      )
      .get(did, stream, seq) as { cid: string } | undefined;
    return row?.cid ?? null;
  }

  /** List known streams, including streams whose last event was removed. */
  auditStreams(did?: string) {
    return this.#db
      .prepare(
        `SELECT did, stream FROM (SELECT did, stream FROM events UNION SELECT did, stream FROM audit_changes
      UNION SELECT did, stream FROM audit_heads UNION SELECT did, stream FROM verdicts) ${did === undefined ? "" : "WHERE did = ?"} ORDER BY did, stream`,
      )
      .all(...(did === undefined ? [] : [did])) as unknown as {
      did: string;
      stream: string;
    }[];
  }

  /** Read the current chain with verified changes applied over the original events. */
  auditEvents(did: string, stream: string): StoredEvent[] {
    const rows = this.#db
      .prepare(
        `SELECT e.* FROM events e WHERE did = ? AND stream = ?
      AND NOT EXISTS (SELECT 1 FROM audit_changes c WHERE (c.did,c.stream,c.seq) = (e.did,e.stream,e.seq))
      UNION ALL SELECT did,stream,seq,rkey,cid,record FROM audit_changes
      WHERE did = ? AND stream = ? AND cid IS NOT NULL ORDER BY seq`,
      )
      .all(did, stream, did, stream) as unknown as EventRow[];
    return rows.map(toStoredEvent);
  }

  /** Read the verified head or the marker for a signed malformed head. */
  auditHead(did: string, stream: string): HeadRecord | "invalid" | undefined {
    const row = this.#db
      .prepare("SELECT record FROM audit_heads WHERE did=? AND stream=?")
      .get(did, stream);
    return typeof row?.record === "string"
      ? (JSON.parse(row.record) as HeadRecord | "invalid")
      : undefined;
  }

  /** Read the repo revision used to detect a change while a witness request is in flight. */
  auditRev(did: string): string | null {
    const row = this.#db
      .prepare("SELECT rev FROM repo_revs WHERE did=?")
      .get(did);
    return row ? String(row.rev) : null;
  }

  /**
   * Record that a publisher's repo went backwards: a verified snapshot no
   * longer holds events this view stored. The view is kept as the evidence.
   *
   * A stream's first rollback is kept: it is the earliest contradiction,
   * and later snapshots only move further from what was stored. Recording
   * also counts as a check against the PDS, since the snapshot was fetched
   * and verified to find it.
   *
   * @param did - The publisher.
   * @param rollbacks - The contradicted streams, from `findRollbacks`.
   * @param snapshotRev - The rev of the snapshot that showed them.
   */
  recordRollbacks(
    did: string,
    rollbacks: readonly Rollback[],
    snapshotRev: string,
  ): void {
    const insert = this.#db.prepare(
      `INSERT OR IGNORE INTO rollbacks
        (did, stream, reason, seq, witnessed_cid, current_cid, stored_rev, snapshot_rev, detected_at)
       VALUES (?, ?, ?, ?, ?, ?, (SELECT rev FROM repo_revs WHERE did = ?), ?, ?)`,
    );
    const detectedAt = new Date().toISOString();
    // Each stream's row stands on its own, and a rebuild finds them again,
    // so they need no shared transaction.
    for (const rollback of rollbacks) {
      insert.run(
        did,
        rollback.stream,
        rollback.reason,
        rollback.seq,
        rollback.witnessedCid,
        rollback.currentCid ?? null,
        did,
        snapshotRev,
        detectedAt,
      );
    }
    this.#markVerified(did);
  }

  /**
   * Read the rollbacks recorded for a publisher.
   *
   * @param did - The publisher.
   * @returns One entry per contradicted stream, ordered by stream name.
   */
  getRollbacks(did: string): Rollback[] {
    const rows = this.#db
      .prepare(
        "SELECT stream, reason, seq, witnessed_cid, current_cid FROM rollbacks WHERE did = ? ORDER BY stream",
      )
      .all(did) as unknown as {
      stream: string;
      reason: Rollback["reason"];
      seq: number;
      witnessed_cid: string;
      current_cid: string | null;
    }[];
    return rows.map((row) => ({
      stream: row.stream,
      reason: row.reason,
      seq: row.seq,
      witnessedCid: row.witnessed_cid,
      ...(row.current_cid === null ? {} : { currentCid: row.current_cid }),
    }));
  }

  /**
   * Read every event stored for a publisher, across its streams.
   *
   * @param did - The publisher.
   * @returns The stored events, ordered by stream, then seq.
   */
  getRepoEvents(did: string): StoredEvent[] {
    const rows = this.#db
      .prepare(
        "SELECT did, stream, seq, rkey, cid, record FROM events WHERE did = ? ORDER BY stream, seq",
      )
      .all(did) as unknown as EventRow[];
    return rows.map(toStoredEvent);
  }

  /** Save a verdict only if its input revision is still current. */
  saveVerdict(
    did: string,
    stream: string,
    result: Verdict,
    rev: string | null,
  ) {
    const write = this.#db
      .prepare(
        `INSERT OR REPLACE INTO verdicts (did,stream,verdict,reason,evidence,checked_at,verified_as_of)
      SELECT ?,?,?,?,?,?,(SELECT verified_as_of FROM audit_verifications WHERE did=?)
      WHERE (SELECT rev FROM repo_revs WHERE did=?) IS ?`,
      )
      .run(
        did,
        stream,
        result.verdict,
        result.reason,
        JSON.stringify(result.evidence) ?? null,
        new Date().toISOString(),
        did,
        did,
        rev,
      );
    return write.changes === 1;
  }

  /** Read the latest results in the CLI's stable display order. */
  latestVerdicts() {
    return selectVerdicts(this.#db);
  }

  /** Record the time of a verified commit or snapshot within its transaction. */
  #markVerified(did: string) {
    this.#db
      .prepare("INSERT OR REPLACE INTO audit_verifications VALUES (?,?)")
      .run(did, new Date().toISOString());
  }

  /**
   * Read one repo's flags.
   *
   * @param did - Publisher DID.
   * @returns The flags, oldest commit first.
   */
  getFlags(did: string): EventFlag[] {
    const rows = this.#db
      .prepare(
        "SELECT did, rkey, stream, seq, op, old_cid, new_cid, rev, cursor FROM flags WHERE did = ? ORDER BY cursor, id",
      )
      .all(did) as unknown as FlagRow[];
    return rows.map((row) => ({
      did: row.did,
      rkey: row.rkey,
      stream: row.stream,
      seq: row.seq,
      op: row.op,
      oldCid: row.old_cid,
      newCid: row.new_cid,
      rev: row.rev,
      cursor: row.cursor,
    }));
  }

  /**
   * Flag one change of a commit, before it replaces the record's current
   * version in `audit_changes`. Must run inside the commit's transaction.
   *
   * The old CID is the record's CID just before this change: its latest
   * change if there is one, else the original event. For a create the
   * fallback is the latest flag instead, since the event row may be the one
   * this commit just inserted (a re-create after a rebuild). Updates and
   * deletes are always flagged; a create only if the seq was published before
   * (a re-create), since a malformed create at a new seq changes nothing.
   *
   * @param commit - The commit being written.
   * @param change - One of its changes.
   */
  #flagChange(
    commit: VerifiedCommit,
    change: NonNullable<VerifiedCommit["changes"]>[number],
  ): void {
    const key = [commit.did, change.stream, change.seq] as const;
    const prior = (this.#db
      .prepare(
        "SELECT cid FROM audit_changes WHERE did = ? AND stream = ? AND seq = ?",
      )
      .get(...key) ??
      this.#db
        .prepare(
          change.op === "create"
            ? "SELECT new_cid AS cid FROM flags WHERE did = ? AND stream = ? AND seq = ? ORDER BY cursor DESC, id DESC LIMIT 1"
            : "SELECT cid FROM events WHERE did = ? AND stream = ? AND seq = ?",
        )
        .get(...key)) as { cid: string | null } | undefined;
    if (change.op === "create" && prior === undefined) return;
    this.#db
      .prepare(
        `INSERT INTO flags (did, rkey, stream, seq, op, old_cid, new_cid, rev, cursor)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        commit.did,
        change.rkey,
        change.stream,
        change.seq,
        change.op,
        prior?.cid ?? null,
        change.cid,
        commit.rev,
        commit.cursor,
      );
  }

  /** Close the database. */
  close(): void {
    this.#db.close();
  }

  /**
   * Write a commit's rows. Must run inside a transaction.
   *
   * @param commit - The verified commit to write.
   * @returns `true` if rows were written, `false` if the commit was a replay.
   */
  #writeCommit(commit: VerifiedCommit): boolean {
    const { cursor } = this.getCheckpoint();
    if (cursor !== null && commit.cursor <= cursor) {
      return false;
    }

    const findCid = this.#db.prepare(
      "SELECT cid FROM events WHERE did = ? AND stream = ? AND seq = ?",
    );
    const insertEvent = this.#db.prepare(
      "INSERT INTO events (did, stream, seq, rkey, cid, record) VALUES (?, ?, ?, ?, ?, ?)",
    );

    const changes = [...(commit.changes ?? [])];
    for (const commitEvent of commit.events) {
      const event: StoredEvent = { ...commitEvent, did: commit.did };
      const stored = findCid.get(event.did, event.stream, event.seq) as
        { cid: string } | undefined;
      const deleted = this.#db
        .prepare(
          "SELECT 1 FROM audit_changes WHERE did=? AND stream=? AND seq=? AND cid IS NULL",
        )
        .get(event.did, event.stream, event.seq);
      // A rebuild clears audit_changes, but a flag for the seq still shows it
      // was published before, so a create there is a re-create too.
      const reflagged =
        !deleted &&
        stored === undefined &&
        this.#db
          .prepare("SELECT 1 FROM flags WHERE did=? AND stream=? AND seq=?")
          .get(event.did, event.stream, event.seq) !== undefined;
      if (deleted || reflagged) changes.push({ ...event, op: "create" });
      if (stored === undefined) {
        insertEvent.run(
          event.did,
          event.stream,
          event.seq,
          event.rkey,
          event.cid,
          JSON.stringify(event.record),
        );
      } else if (!deleted && stored.cid !== event.cid) {
        throw new EventConflictError(event, stored.cid);
      }
    }

    for (const change of changes) {
      this.#flagChange(commit, change);
      this.#db
        .prepare("INSERT OR REPLACE INTO audit_changes VALUES (?,?,?,?,?,?)")
        .run(
          commit.did,
          change.stream,
          change.seq,
          change.rkey,
          change.cid,
          JSON.stringify(change.record),
        );
    }
    for (const head of commit.heads ?? []) {
      this.#db
        .prepare("INSERT OR REPLACE INTO audit_heads VALUES (?,?,?)")
        .run(
          commit.did,
          head.stream,
          head.record && JSON.stringify(head.record),
        );
    }
    this.#markVerified(commit.did);
    this.#db
      .prepare(
        "INSERT INTO feed_cursor (id, cursor) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET cursor = excluded.cursor",
      )
      .run(commit.cursor);
    this.#db
      .prepare(
        "INSERT INTO repo_revs (did, rev) VALUES (?, ?) ON CONFLICT (did) DO UPDATE SET rev = excluded.rev",
      )
      .run(commit.did, commit.rev);
    return true;
  }
}

/** Read persisted verdicts without creating a database or migrating an older schema. */
export function readLatestVerdicts(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (
      !db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='verdicts'",
        )
        .get()
    )
      return [];
    return selectVerdicts(db);
  } finally {
    db.close();
  }
}

/** Decode the current verdict per stream for database readers. */
function selectVerdicts(db: DatabaseSync) {
  const rows = db
    .prepare(
      "SELECT did, stream, verdict, reason, evidence, checked_at AS checkedAt, verified_as_of AS verifiedAsOf FROM verdicts ORDER BY did, stream",
    )
    .all() as unknown as {
    did: string;
    stream: string;
    verdict: Verdict["verdict"];
    reason: string;
    evidence: string | null;
    checkedAt: string;
    verifiedAsOf: string | null;
  }[];
  return rows.map(({ verdict, reason, evidence, ...row }) => ({
    ...row,
    verdict: {
      verdict,
      reason,
      ...(evidence === null
        ? {}
        : {
            evidence: JSON.parse(evidence) as NonNullable<Verdict["evidence"]>,
          }),
    },
  }));
}
