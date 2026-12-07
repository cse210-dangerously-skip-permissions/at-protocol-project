import { type LocalEnv, log } from "@trustlab/contracts";
import { fetchSnapshot, planRebuild } from "@trustlab/recovery";
import {
  type FirehoseOptions,
  type RunningFirehose,
  startFirehose,
} from "./firehose.js";
import { findRollbacks } from "./rollback.js";
import type { ConsumerStore } from "./store.js";

/**
 * Bring the publisher's view up to a verified snapshot of its repo, unless
 * the repo went backwards.
 *
 * If the snapshot still holds every event the view stored, the view is
 * replaced with it. If it does not (the repo was restored from an older
 * backup, truncated, or rewritten), the view is the only record of what the
 * publisher signed before, so it is kept and the rollback is recorded
 * (#199). Once a repo has a recorded rollback its view is never replaced.
 *
 * @param env - Where the PDS and PLC are, and the publisher's DID.
 * @param store - The view.
 * @returns The repo, the rev the view is at, and whether the view was kept
 *   because the repo went backwards.
 * @throws SnapshotError if the repo can't be fetched or doesn't verify.
 */
export async function rebuildFromSnapshot(
  env: LocalEnv,
  store: ConsumerStore,
): Promise<{ did: string; rev: string; rolledBack?: true }> {
  const snapshot = await fetchSnapshot({
    pdsUrl: env.PDS_URL,
    plcUrl: env.PLC_URL,
    did: env.PUBLISHER_DID,
  });
  const plan = planRebuild(snapshot);
  const did = snapshot.did;
  const storedRev = store.auditRev(did);

  const found = findRollbacks(store.getRepoEvents(did), plan.events);
  if (found.length > 0) store.recordRollbacks(did, found, snapshot.rev);
  const recorded = store.getRollbacks(did);
  if (storedRev !== null && (recorded.length > 0 || snapshot.rev < storedRev)) {
    for (const rollback of found) {
      log(
        "consumer",
        `rollback did=${did} stream=${rollback.stream} reason=${rollback.reason} seq=${rollback.seq} witnessed=${rollback.witnessedCid} current=${rollback.currentCid ?? "-"} storedRev=${storedRev} snapshotRev=${snapshot.rev}`,
        console.warn,
      );
    }
    log(
      "consumer",
      `kept the stored view of ${did} at rev=${storedRev}: the repo went backwards (snapshot rev=${snapshot.rev}, ${recorded.length} stream(s) contradicted)`,
      console.warn,
    );
    return { did, rev: storedRev, rolledBack: true };
  }

  const applied = store.replaceRepo(
    did,
    snapshot.rev,
    plan.events,
    Object.values(snapshot.head),
  );
  log(
    "consumer",
    `rebuilt did=${did} rev=${snapshot.rev} events=${applied} gaps=${plan.gaps.length}`,
    console.log,
  );
  return { did, rev: snapshot.rev };
}

/**
 * Read a repo's newest rev from the PDS.
 *
 * @param env - Where the PDS is.
 * @param did - The repo.
 * @returns The rev, or `null` if the PDS can't be reached or answers
 *   something else.
 */
export async function fetchLatestRev(
  env: LocalEnv,
  did: string,
): Promise<string | null> {
  try {
    const response = await fetch(
      `${env.PDS_URL}/xrpc/com.atproto.sync.getLatestCommit?did=${encodeURIComponent(did)}`,
    );
    if (!response.ok) return null;
    const body = (await response.json()) as { rev?: unknown } | null;
    return typeof body?.rev === "string" ? body.rev : null;
  } catch {
    return null;
  }
}

/** What `startConsumer` takes: the feed's options, plus two for callers that watch a start. */
export interface ConsumerOptions extends Omit<
  FirehoseOptions,
  "rebuild" | "rebuildAtStart" | "latestRev"
> {
  /**
   * Called after each rebuild from a snapshot, before any held commit is
   * applied: the view then holds exactly the snapshot.
   */
  onRebuild?: (rebuilt: { did: string; rev: string }) => void;
  /** Abort to give up on a start that has not finished. It then rejects. */
  signal?: AbortSignal;
}

/**
 * Start the consumer so it catches up on its own after downtime.
 *
 * - No checkpoint (first run, or `--fresh`): subscribe and hold the live
 *   feed, rebuild the view from a snapshot, apply the held commits the
 *   snapshot does not already have, then go live (#71). An event published
 *   while the consumer starts is neither missed nor applied twice.
 * - A checkpoint: resume the firehose from its cursor, which replays what
 *   was missed.
 * - The PDS rejects the cursor as being in the future (after `stack:reset`):
 *   forget it and do the same cutover. A rebuild that fails here is tried
 *   again while commits stay held.
 *
 * ponytail: a cursor older than the PDS keeps is not caught. The PDS answers
 * with an `OutdatedCursor` #info frame, which `@atproto/sync` drops without
 * telling us, then streams from its oldest event. Detecting it needs the raw
 * frames, as the witness reads them.
 *
 * Only the publisher in `.env.local` is rebuilt, which is also all
 * `allowlistFromEnv` allows.
 *
 * @param opts - Environment, store, allowlist, and optional callbacks.
 * @returns A handle to stop the subscription, once the feed is live.
 * @throws SnapshotError if a needed startup rebuild fails.
 * @throws Error if `signal` is aborted before the feed is live.
 */
export async function startConsumer(
  opts: ConsumerOptions,
): Promise<RunningFirehose> {
  const { onRebuild, signal, ...feed } = opts;
  const { env, store } = feed;
  const firehose = startFirehose({
    ...feed,
    rebuild: async () => {
      const rebuilt = await rebuildFromSnapshot(env, store);
      onRebuild?.(rebuilt);
      return rebuilt;
    },
    rebuildAtStart: store.getCheckpoint().cursor === null,
    latestRev: (did) => fetchLatestRev(env, did),
  });
  // Stopping the feed ends a cutover that is still waiting or retrying.
  const abort = () => void firehose.stop();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  try {
    await firehose.ready;
  } catch (error) {
    await firehose.stop();
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
  if (signal?.aborted) {
    await firehose.stop();
    throw new Error("the consumer start was aborted");
  }
  return firehose;
}
