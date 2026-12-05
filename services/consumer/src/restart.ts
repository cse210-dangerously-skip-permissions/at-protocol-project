import { type LocalEnv, log } from "@trustlab/contracts";
import { fetchSnapshot, planRebuild } from "@trustlab/recovery";
import {
  type FirehoseOptions,
  type RunningFirehose,
  startFirehose,
} from "./firehose.js";
import type { ConsumerStore } from "./store.js";

/**
 * Replace the publisher's view with a verified snapshot of its repo.
 *
 * @param env - Where the PDS and PLC are, and the publisher's DID.
 * @param store - The view to replace.
 * @returns The repo that was rebuilt and the rev the view is now at.
 * @throws SnapshotError if the repo can't be fetched or doesn't verify.
 */
export async function rebuildFromSnapshot(
  env: LocalEnv,
  store: ConsumerStore,
): Promise<{ did: string; rev: string }> {
  const snapshot = await fetchSnapshot({
    pdsUrl: env.PDS_URL,
    plcUrl: env.PLC_URL,
    did: env.PUBLISHER_DID,
  });
  const plan = planRebuild(snapshot);
  const applied = store.replaceRepo(
    snapshot.did,
    snapshot.rev,
    plan.events,
    Object.values(snapshot.head),
  );
  log(
    "consumer",
    `rebuilt did=${snapshot.did} rev=${snapshot.rev} events=${applied} gaps=${plan.gaps.length}`,
    console.log,
  );
  return { did: snapshot.did, rev: snapshot.rev };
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
