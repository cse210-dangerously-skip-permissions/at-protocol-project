import { DatabaseSync } from "node:sqlite";
import type {
  ConsumerCheckpoint,
  HeadRecord,
  StoredEvent,
  Verdict,
} from "@trustlab/contracts";

/** Default on-disk consumer database. */
export const DEFAULT_DB = "consumer.db";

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

  CREATE TABLE IF NOT EXISTS feed_cursor (
    id     INTEGER PRIMARY KEY CHECK (id = 1),
    cursor INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS repo_revs (
    did TEXT PRIMARY KEY,
    rev TEXT NOT NULL
  ) STRICT;
`;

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
   * @param did - The repo to replace.
   * @param rev - The snapshot's repo revision.
   * @param events - The events to store, such as `planRebuild` returns.
   * @param heads - The snapshot's head records; they replace the stored
   *   heads so the audit checks them.
   * @returns How many events were written.
   * @throws RangeError for a seq that is not a positive integer.
   * @throws Error for an event from another DID or an older `rev`.
   */
  replaceRepo(
    did: string,
    rev: string,
    events: readonly StoredEvent[],
    heads: readonly HeadRecord[] = [],
  ): number {
    for (const event of events) {
      assertInteger("seq", event.seq, 1);
      if (event.did !== did) {
        throw new Error(`cannot store an event from ${event.did} as ${did}`);
      }
    }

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

      this.#db.prepare("DELETE FROM audit_changes WHERE did = ?").run(did);
      this.#db.prepare("DELETE FROM audit_heads WHERE did = ?").run(did);
      const insertHead = this.#db.prepare(
        "INSERT INTO audit_heads VALUES (?,?,?)",
      );
      for (const head of heads) {
        insertHead.run(did, head.stream, JSON.stringify(head));
      }
      this.#markVerified(did);
      this.#db.prepare("DELETE FROM events WHERE did = ?").run(did);
      const insertEvent = this.#db.prepare(
        "INSERT INTO events (did, stream, seq, rkey, cid, record) VALUES (?, ?, ?, ?, ?, ?)",
      );
      for (const event of events) {
        insertEvent.run(
          event.did,
          event.stream,
          event.seq,
          event.rkey,
          event.cid,
          JSON.stringify(event.record),
        );
      }
      this.#db
        .prepare(
          "INSERT INTO repo_revs (did, rev) VALUES (?, ?) ON CONFLICT (did) DO UPDATE SET rev = excluded.rev",
        )
        .run(did, rev);
      this.#db.exec("COMMIT");
      return events.length;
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
      if (deleted) changes.push(event);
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
