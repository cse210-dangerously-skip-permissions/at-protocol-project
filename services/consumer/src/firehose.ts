import { inspect } from "node:util";
import { IdResolver, MemoryCache } from "@atproto/identity";
import { type CommitEvt, type Event, Firehose } from "@atproto/sync";
import {
  ContractError,
  log,
  EVENT_NSID,
  HEAD_NSID,
  type LocalEnv,
  parseEventRecord,
  parseEventRkey,
  parseHeadRecord,
  parseHeadRkey,
} from "@trustlab/contracts";
import { drainBuffer } from "@trustlab/recovery";
import { auditAll, type WitnessClient } from "./audit.js";
import type { CommitEvent, ConsumerStore, VerifiedCommit } from "./store.js";

/** Keep contract failures as audit evidence without trusting the rejected payload. */
function validatedRecord<T>(parse: () => T): T | null {
  try {
    return parse();
  } catch (error) {
    if (error instanceof ContractError) return null;
    throw error;
  }
}

/** What `startFirehose` needs. */
export interface FirehoseOptions {
  /** The variables from `.env.local`: where the PDS and PLC are. */
  env: LocalEnv;
  /** Where verified commits are saved, and where the cursor resumes from. */
  store: ConsumerStore;
  /** Which repo DIDs to keep. Everything else is dropped and counted. */
  allow: (did: string) => boolean;
  /** Optional source of witness checkpoints. */
  witness?: WitnessClient;
  /** Called after each commit is saved. */
  onCommit?: (commit: VerifiedCommit) => void;
  /**
   * How to rebuild the view from a snapshot. With it, the feed can cut over
   * from a rebuild to live commits without missing or repeating an event:
   * see `startFirehose`. Without it, the feed only ever applies commits.
   */
  rebuild?: Rebuild;
  /**
   * Rebuild before the first commit is applied: for a consumer with no
   * checkpoint. Needs `rebuild`. `RunningFirehose.ready` settles with it.
   */
  rebuildAtStart?: boolean;
  /**
   * Read a repo's newest rev from the PDS, or `null` if it can't be read.
   * When no commit arrived during a rebuild, it is compared with the
   * snapshot's rev, to tell a quiet repo from a feed that is not live yet.
   */
  latestRev?: (did: string) => Promise<string | null>;
  /** First delay before a failed rebuild is tried again. Default 1 s. */
  retryDelayMs?: number;
  /**
   * First wait before another snapshot when the feed has brought nothing
   * although the PDS has newer commits. Doubles each round. Default 25 ms.
   */
  feedWaitMs?: number;
}

/**
 * Bring a repo's view up to a snapshot and say which repo and rev it is at.
 * `rolledBack` means nothing was rebuilt: the repo is behind the view (its
 * snapshot is older than the stored rev), so the view was kept whole.
 */
export type Rebuild = () => Promise<{
  did: string;
  rev: string;
  rolledBack?: true;
}>;

/** A running subscription. */
export interface RunningFirehose {
  /**
   * Settles when the startup rebuild is done and the feed is live. Rejects
   * if that rebuild fails, in which case the caller should `stop()`.
   * Already resolved when there was no startup rebuild.
   */
  ready: Promise<void>;
  /** Close the connection and wait for the commit in progress to be saved. */
  stop(): Promise<void>;
}

/** How many snapshots one cutover takes before it goes live regardless. */
const MAX_CUTOVER_ROUNDS = 8;
/**
 * The first wait before another snapshot when the feed has brought nothing
 * yet. It doubles each round, up to a second, so a feed that is slow to
 * start (a cold connection, the first DID lookup) gets a few seconds in all.
 */
const FEED_WAIT_MS = 25;
/** The longest wait between attempts at a failing rebuild. */
const MAX_RETRY_DELAY_MS = 30_000;

/**
 * Subscribe to the PDS's `subscribeRepos` feed and save each verified commit.
 *
 * `@atproto/sync` checks every commit's signature and record proofs against
 * the key in the publisher's DID document (resolved on the local PLC) before
 * our code sees it; a commit that fails is reported and never saved. Only our
 * collections and allowed DIDs are kept. The feed resumes from the store's
 * cursor, so a restart picks up where the last run stopped.
 *
 * The original event view retains creates. Audits apply verified head writes,
 * event updates and deletions to reconstruct each stream’s current chain.
 *
 * Cutover (#71). When the view has to be rebuilt from a snapshot, at startup
 * with `rebuildAtStart` or when the PDS rejects the cursor as in the future,
 * commits are not applied but held:
 *
 * 1. Hold every commit that arrives from now on. A reconnect during the
 *    hold resumes after the last frame received, not from now.
 * 2. Wait for the library to (re)connect, then run `rebuild`. The snapshot
 *    is taken after the subscription was requested, so a commit made after
 *    it is on the feed.
 * 3. Check the snapshot overlaps the feed. The library does not say when
 *    its socket is open, so a snapshot can be taken before the feed is live,
 *    and a commit made in between would be lost. The overlap is proven when
 *    a held commit is at or below the snapshot's rev: the feed was already
 *    delivering by then, so everything newer is held too. If commits are
 *    held but all are newer, take another snapshot. If none are held, the
 *    repo is quiet only if the PDS's newest rev is the snapshot's; otherwise
 *    wait a little longer each time and take another snapshot. After
 *    `MAX_CUTOVER_ROUNDS` it goes live anyway.
 * 4. In one step of the commit queue, pass the held commits through
 *    `drainBuffer`, apply what it returns, and stop holding. Nothing can be
 *    handled between the drain and going live.
 * 5. Audit the rebuilt repo.
 *
 * Once live, a commit at or below the last snapshot's rev is skipped: the
 * snapshot already has it. Such a commit can still arrive when the cutover
 * went live without confirming the overlap, and applying it would put an
 * older delete or head over the rebuilt view.
 *
 * A rebuild that fails is tried again with a growing delay while commits
 * stay held, so a failed rebuild can never be followed by a commit that
 * sets the cursor. The startup rebuild is the exception: it fails `ready`.
 *
 * A repo that went backwards is not a failed rebuild (#199). `rebuild`
 * records the rollback, and step 5's audit reports it as a `conflict`. When
 * the snapshot is older than the view, `rebuild` keeps the view whole and
 * returns `rolledBack`: the cutover then skips step 3 and goes live from the
 * tail. Otherwise the cutover runs as usual, and `rebuild` leaves only the
 * rolled-back streams as stored.
 *
 * @param opts - Environment, store, allowlist, and an optional callback.
 * @returns A handle to stop the subscription.
 */
export function startFirehose(opts: FirehoseOptions): RunningFirehose {
  const { env, store, allow, onCommit } = opts;
  let dropped = 0;
  let writes: CommitEvt[] = [];
  // The rev each repo was last rebuilt at. A live commit at or below it is
  // already in that snapshot.
  const rebuiltAt = new Map<string, string>();
  // While a rebuild runs, commits are held here and not applied.
  let holding = false;
  let held: VerifiedCommit[] = [];
  // The firehose seq of the last frame received during the hold, whether or
  // not it had writes for us.
  let lastHeldSeq: number | undefined;
  let cutover: Promise<void> | null = null;
  let stopped = false;
  const stopping = new AbortController();
  // Resolved each time the library asks for the cursor, which it does as it
  // opens a connection.
  let onConnect: (() => void)[] = [];
  let queue = auditAll(store, opts.witness).catch((error: unknown) => {
    log("consumer", `startup audit failed: ${inspect(error)}`, console.error);
  });

  const firehose = new Firehose({
    service: env.PDS_URL.replace(/^http/, "ws"),
    // The library's default fetch refuses http, localhost, and custom ports
    // (SSRF protection), which is exactly where the local PLC lives.
    // ponytail: plain fetch is fine on the local network; a consumer that
    // resolves DIDs on the public network (REC-4) should keep the safe default.
    // The cache saves a PLC request per commit. A stale key still works: the
    // library refetches it when verification fails.
    idResolver: new IdResolver({
      plcUrl: env.PLC_URL,
      fetch: globalThis.fetch,
      didCache: new MemoryCache(),
    }),
    filterCollections: [EVENT_NSID, HEAD_NSID],
    // `.test` handles don't resolve through DNS; we only need commits.
    excludeIdentity: true,
    excludeAccount: true,
    // A runner gets one call per commit with all of its writes, so a commit
    // is saved whole. The library doesn't wait for it, so we queue them to
    // keep commits in feed order.
    runner: {
      getCursor: () => {
        const waiting = onConnect;
        onConnect = [];
        for (const resolve of waiting) resolve();
        // Nothing is applied during a hold, so the stored cursor does not
        // move. A reconnect has to resume after the last frame received,
        // or the commits made while the socket was down are never sent and
        // the drain would apply later ones over the gap.
        if (holding && lastHeldSeq !== undefined) return lastHeldSeq;
        return store.getCheckpoint().cursor ?? undefined;
      },
      trackEvent: (did, seq, handler) => {
        if (holding) lastHeldSeq = seq;
        queue = queue
          .then(async () => {
            writes = [];
            await handler();
            await saveCommit(did, seq, writes);
          })
          .catch((error: unknown) => {
            log(
              "consumer",
              `firehose: commit seq=${seq} not saved: ${inspect(error)}`,
              console.error,
            );
          });
        return queue;
      },
    },
    handleEvent: (evt: Event) => {
      if (evt.event === "sync") {
        // A #sync means our copy of this repo may be stale. REC-7 rebuilds.
        log(
          "consumer",
          `firehose: #sync for ${evt.did} at rev ${evt.rev}`,
          console.warn,
        );
        return;
      }
      if (
        evt.event === "create" ||
        evt.event === "update" ||
        evt.event === "delete"
      ) {
        writes.push(evt);
      }
    },
    onError: (error) => {
      // The library wraps the real reason (bad signature, unknown DID, ...)
      // in `cause`, so print the whole chain.
      log("consumer", `firehose: ${inspect(error)}`, console.error);
      // The PDS's error frame arrives as an XRPCError whose `error` is the
      // code from the subscribeRepos Lexicon.
      const cause: unknown = error.cause;
      if (
        typeof cause === "object" &&
        cause !== null &&
        (cause as { error?: unknown }).error === "FutureCursor"
      ) {
        // The library keeps retrying with the store's cursor, so forget it
        // first; the reconnect then starts from now, into the hold. Forget
        // the held position too: a cutover that is already running keeps
        // its hold, and its position is from the rejected timeline.
        if (opts.rebuild !== undefined) {
          log(
            "consumer",
            "the PDS's event sequence is behind the saved cursor: it was reset or restored, checking the repo against the stored view",
            console.warn,
          );
          store.resetCursor();
          lastHeldSeq = undefined;
          // With retries on, the cutover never rejects.
          void beginCutover(opts.rebuild, true);
        }
      }
    },
  });

  /**
   * Turn one commit's verified writes into a `VerifiedCommit` and save it.
   *
   * @param did - The repo the commit belongs to.
   * @param seq - The commit's firehose sequence number.
   * @param commitWrites - The commit's writes to our collections.
   */
  async function saveCommit(
    did: string,
    seq: number,
    commitWrites: CommitEvt[],
  ): Promise<void> {
    const [first] = commitWrites;
    if (first === undefined) return;
    if (!allow(did)) {
      dropped += 1;
      log(
        "consumer",
        `dropped  did=${did} seq=${seq} (not allowlisted, ${dropped} dropped)`,
        console.log,
      );
      return;
    }

    const events: CommitEvent[] = [];
    const changes: NonNullable<VerifiedCommit["changes"]>[number][] = [];
    const heads: NonNullable<VerifiedCommit["heads"]>[number][] = [];
    for (const write of commitWrites) {
      const cid = write.event === "delete" ? "-" : write.cid.toString();
      log(
        "consumer",
        `verified ${write.event} did=${did} rkey=${write.rkey} cid=${cid} rev=${write.rev}`,
        console.log,
      );
      if (write.collection === HEAD_NSID) {
        const stream = parseHeadRkey(write.rkey);
        if (stream === null) continue;
        const record =
          write.event === "delete"
            ? null
            : (validatedRecord(() =>
                parseHeadRecord(write.record, write.rkey),
              ) ?? "invalid");
        heads.push({ stream, record });
      } else if (write.collection === EVENT_NSID) {
        const key = parseEventRkey(write.rkey);
        if (!key) continue;
        const record =
          write.event === "delete"
            ? null
            : validatedRecord(() => parseEventRecord(write.record, write.rkey));
        const event = { ...key, rkey: write.rkey, cid, record };
        if (write.event === "create" && record !== null) events.push(event);
        else
          changes.push({
            ...event,
            cid: write.event === "delete" ? null : cid,
            op: write.event,
          });
      }
    }

    const commit: VerifiedCommit = {
      cursor: seq,
      did,
      rev: first.rev,
      events,
      changes,
      heads,
    };
    // Checked here, after the awaits above, so a commit is either held or
    // applied, never applied while a rebuild replaces the view.
    if (holding) {
      held.push(commit);
      return;
    }
    const floor = rebuiltAt.get(did);
    if (floor !== undefined && commit.rev <= floor) {
      log(
        "consumer",
        `skipped  did=${did} seq=${seq} rev=${commit.rev} (already in the snapshot at ${floor})`,
        console.log,
      );
      return;
    }
    await applyCommit(commit);
  }

  /**
   * Save one commit, audit its repo, and tell the caller.
   *
   * @param commit - The verified commit.
   */
  async function applyCommit(commit: VerifiedCommit): Promise<void> {
    if (!store.applyCommit(commit)) return;
    await auditAll(store, opts.witness, commit.did).catch((error: unknown) => {
      log(
        "consumer",
        `audit failed for saved commit seq=${commit.cursor}: ${inspect(error)}`,
        console.error,
      );
    });
    onCommit?.(commit);
  }

  /**
   * Wait until the library next opens a connection, or the feed is stopped.
   *
   * @returns Resolves at the next connection attempt.
   */
  function nextConnect(): Promise<void> {
    return new Promise((resolve) => {
      onConnect.push(resolve);
      stopping.signal.addEventListener("abort", () => resolve(), {
        once: true,
      });
    });
  }

  /**
   * Wait, unless the feed is stopped first.
   *
   * @param ms - How long.
   */
  function pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      stopping.signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  }

  /**
   * Start holding commits and rebuild the view, unless a cutover is already
   * running.
   *
   * @param rebuild - How to rebuild the view.
   * @param retry - Whether a failed rebuild is tried again or ends the cutover.
   * @returns Settles when the feed is live again.
   */
  function beginCutover(rebuild: Rebuild, retry: boolean): Promise<void> {
    if (cutover !== null) return cutover;
    holding = true;
    held = [];
    lastHeldSeq = undefined;
    const connected = nextConnect();
    cutover = runCutover(rebuild, retry, connected).finally(() => {
      cutover = null;
    });
    return cutover;
  }

  /**
   * Rebuild until the snapshot overlaps the feed, then drain the held
   * commits and go live.
   *
   * @param rebuild - How to rebuild the view.
   * @param retry - Whether a failed rebuild is tried again.
   * @param connected - Resolves when the library has asked to connect.
   */
  async function runCutover(
    rebuild: Rebuild,
    retry: boolean,
    connected: Promise<void>,
  ): Promise<void> {
    await connected;
    let failures = 0;
    for (let round = 1; !stopped;) {
      // Held commits are kept across attempts. A later snapshot very likely
      // has them, and then the drain drops them by rev.
      let rebuilt: Awaited<ReturnType<Rebuild>>;
      try {
        rebuilt = await rebuild();
      } catch (error) {
        if (!retry) {
          holding = false;
          held = [];
          throw error;
        }
        failures += 1;
        log(
          "consumer",
          `rebuild failed, trying again: ${inspect(error)}`,
          console.error,
        );
        await pause(
          Math.min(
            (opts.retryDelayMs ?? 1000) * 2 ** (failures - 1),
            MAX_RETRY_DELAY_MS,
          ),
        );
        continue;
      }
      failures = 0;

      // A view kept whole was not rebuilt, so there is no snapshot for the
      // feed to overlap: go live from the tail at once.
      if (
        rebuilt.rolledBack !== true &&
        round < MAX_CUTOVER_ROUNDS &&
        !(await overlapsFeed(rebuilt, round))
      ) {
        round += 1;
        continue;
      }
      if (rebuilt.rolledBack !== true && round >= MAX_CUTOVER_ROUNDS) {
        log(
          "consumer",
          `could not confirm the feed overlaps the snapshot of ${rebuilt.did}; going live`,
          console.warn,
        );
      }
      await drainAndGoLive(rebuilt);
      return;
    }
    // Stopped before the cutover finished.
    holding = false;
    held = [];
  }

  /**
   * Whether the feed was already delivering when the snapshot was taken, so
   * no commit can sit between the two.
   *
   * @param rebuilt - The repo and rev the view was just rebuilt at.
   * @param round - Which snapshot of this cutover this is, from 1.
   * @returns `true` if a held commit is at or below the snapshot's rev, or
   *   nothing is held and the PDS confirms the snapshot's rev is its newest.
   */
  async function overlapsFeed(
    rebuilt: { did: string; rev: string },
    round: number,
  ): Promise<boolean> {
    // Let commits the library has already handed over reach the hold.
    await queue;
    const mine = () => held.filter((commit) => commit.did === rebuilt.did);
    const anchored = () => mine().some((commit) => commit.rev <= rebuilt.rev);
    if (mine().length > 0) return anchored();

    const latest =
      opts.latestRev === undefined
        ? null
        : await opts.latestRev(rebuilt.did).catch(() => null);
    await queue;
    // A commit may have arrived while the PDS answered.
    if (mine().length > 0) return anchored();
    if (latest === null || latest <= rebuilt.rev) return true;
    // The PDS has a newer commit and the feed brought nothing: the feed is
    // not live yet. Give it longer each round before the next snapshot.
    await pause(
      Math.min((opts.feedWaitMs ?? FEED_WAIT_MS) * 2 ** (round - 1), 1000),
    );
    return false;
  }

  /**
   * Apply the held commits the snapshot does not already have, audit the
   * repo, and stop holding, all in one step of the commit queue.
   *
   * @param rebuilt - The repo and rev the view was rebuilt at.
   */
  async function drainAndGoLive(rebuilt: {
    did: string;
    rev: string;
  }): Promise<void> {
    const drained = queue.then(async () => {
      rebuiltAt.set(rebuilt.did, rebuilt.rev);
      const buffered = held;
      holding = false;
      held = [];
      const mine = drainBuffer(
        buffered.filter((commit) => commit.did === rebuilt.did),
        rebuilt.rev,
        (did, stream, seq) => store.getEventCid(did, stream, seq),
      );
      const others = buffered.filter((commit) => commit.did !== rebuilt.did);
      for (const commit of [...mine, ...others].sort(
        (a, b) => a.cursor - b.cursor,
      )) {
        try {
          await applyCommit(commit);
        } catch (error) {
          log(
            "consumer",
            `firehose: held commit seq=${commit.cursor} not saved: ${inspect(error)}`,
            console.error,
          );
        }
      }
      // The rebuilt view has no verdicts yet if no held commit touched it.
      await auditAll(store, opts.witness, rebuilt.did).catch(
        (error: unknown) => {
          log(
            "consumer",
            `audit after rebuild failed: ${inspect(error)}`,
            console.error,
          );
        },
      );
    });
    queue = drained;
    await drained;
  }

  // Start holding before the first connection, so not even the first commit
  // can be applied ahead of the rebuild.
  const ready =
    opts.rebuildAtStart === true && opts.rebuild !== undefined
      ? beginCutover(opts.rebuild, false)
      : Promise.resolve();
  // The caller awaits `ready`; this only keeps a late rejection quiet.
  ready.catch(() => undefined);

  // Runs until stop(); it reconnects on its own and reports errors to onError.
  void firehose.start();

  return {
    ready,
    async stop() {
      stopped = true;
      stopping.abort();
      await firehose.destroy();
      // A cutover in progress ends on its own once `stopped` is set.
      await Promise.allSettled([cutover]);
      await queue;
    },
  };
}
