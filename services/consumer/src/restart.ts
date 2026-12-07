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
 * Bring the publisher's view up to a verified snapshot of its repo, except
 * where the repo went backwards.
 *
 * The snapshot is first compared with what the view stored. A stream whose
 * stored events the snapshot no longer holds (the repo was restored from an
 * older backup, truncated, or rewritten) has a rollback recorded, and from
 * then on that stream is kept exactly as stored: it is the only record of
 * what the publisher signed before (#199).
 *
 * - A snapshot older than the view holds nothing the view lacks, so the
 *   whole view is kept and the result is `rolledBack`.
 * - Any other snapshot replaces the view as before, apart from the streams
 *   with a recorded rollback. The repo's other streams must keep up: an
 *   event written to one of them while the consumer was away is only in the
 *   snapshot, and without it the next event on the feed would leave a hole
 *   that audits as a `gap` conflict.
 *
 * @param env - Where the PDS and PLC are, and the publisher's DID.
 * @param store - The view.
 * @returns The repo, the rev the view is at, and `rolledBack` when the view
 *   was kept whole because the repo is behind it.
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
  for (const rollback of found) {
    log(
      "consumer",
      `rollback did=${did} stream=${rollback.stream} reason=${rollback.reason} seq=${rollback.seq} witnessed=${rollback.witnessedCid} current=${rollback.currentCid ?? "-"} storedRev=${String(storedRev)} snapshotRev=${snapshot.rev}`,
      console.warn,
    );
  }
  // Every stream with a rollback, from this snapshot or an earlier one.
  const kept = new Set(
    store.getRollbacks(did).map((rollback) => rollback.stream),
  );

  if (storedRev !== null && snapshot.rev < storedRev) {
    log(
      "consumer",
      `kept the stored view of ${did} at rev=${storedRev}: the repo went backwards (snapshot rev=${snapshot.rev}, ${kept.size} stream(s) contradicted)`,
      console.warn,
    );
    return { did, rev: storedRev, rolledBack: true };
  }

  const applied = store.replaceRepo(
    did,
    snapshot.rev,
    plan.events,
    Object.values(snapshot.head),
    kept,
  );
  log(
    "consumer",
    `rebuilt did=${did} rev=${snapshot.rev} events=${applied} gaps=${plan.gaps.length}${kept.size > 0 ? ` kept=${kept.size} stream(s) with a recorded rollback` : ""}`,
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
   * applied: the view then holds exactly the snapshot. After a rollback it
   * does not: a stream with a recorded rollback stays as stored, and
   * `rolledBack` says the whole view was kept (see `rebuildFromSnapshot`).
   */
  onRebuild?: (rebuilt: {
    did: string;
    rev: string;
    rolledBack?: true;
  }) => void;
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
 * - The PDS rejects the cursor as being in the future (after `stack:reset`
 *   or a restore from a backup): forget it and do the same cutover. A
 *   rebuild that fails here is tried again while commits stay held. A repo
 *   that went backwards is not a failure: `rebuildFromSnapshot` records the
 *   rollback and the audit reports it (#199).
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
