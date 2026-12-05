import { ConsumerStore, rebuildFromSnapshot } from "@trustlab/consumer";
import { type LocalEnv, loadLocalEnv } from "@trustlab/contracts";
import {
  login,
  MAX_TAMPER_WRITES,
  type PublisherSession,
  readHead,
  runPublish,
  tamperTruncate,
} from "@trustlab/publisher";
import { metricKeys } from "../metrics.js";
import type { Scenario, ScenarioOutcome } from "../runner.js";
import { diffView, runCrashRecovery } from "./crash-recovery.js";
import { WORKLOAD } from "./lab.js";

// REC-8 (#94): how long a consumer takes to recover, at two workload sizes.
//
// A crash leaves a consumer in one of two states, and each recovers another
// way (see "Restart" in the consumer README):
//
// - The database is gone. With no checkpoint the consumer rebuilds its view
//   from a verified snapshot of the repo. That is `recovery`, the "rebuild
//   time" of ADR-007.
// - The database survived. The consumer resumes from its cursor and replays
//   what it missed. That is `restart`, as the crash-recovery scenario (#52)
//   measures it.
//
// One run takes several samples of each and reports the median and the 95th
// percentile, so one row has both numbers for one size. Each sample's stream
// is cut back to one event afterwards, so every sample meets a repo of the
// same size.

/** The workload sizes measured, in events. */
export const SIZES = [100, 2000] as const;
/** Samples of each recovery path per run, so a 95th percentile means something. */
export const SAMPLES = 10;
/** How long a restarted consumer gets per event it has to replay. */
const CATCH_UP_MS_PER_EVENT = 300;

/**
 * A percentile by nearest rank: the smallest sample that at least `p`
 * percent of the samples are at or below.
 *
 * @param samples - The measurements, in any order. Not changed.
 * @param p - The percentile, from 0 to 100.
 * @returns The sample at that rank, or 0 for no samples.
 */
export function percentile(samples: readonly number[], p: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1] ?? 0;
}

/**
 * Cut a stream back to its first event, so it no longer weighs on later
 * samples: a snapshot is the whole repo, and the consumer audits every
 * stream of a repo on each commit, so events left behind by one sample would
 * slow the next and the samples would not measure the same thing.
 *
 * One truncate is one commit and takes at most `MAX_TAMPER_WRITES` writes,
 * so a long stream is cut back in steps.
 *
 * @param session - The publisher session.
 * @param stream - The stream to cut back.
 */
export async function clearStream(
  session: PublisherSession,
  stream: string,
): Promise<void> {
  for (;;) {
    const head = await readHead(session, stream);
    if (head === null || head.seq <= 1) return;
    // Each step deletes up to one commit's worth, less the head write.
    await tamperTruncate(
      session,
      stream,
      Math.max(1, head.seq - (MAX_TAMPER_WRITES - 1)),
    );
  }
}

/** What one sample measured. */
export interface RecoverySample {
  /** How long the recovery took. */
  ms: number;
  /** Published events the recovered view lacks. */
  missing: number;
  /** Events in the recovered view that were never published. */
  extra: number;
}

/** The two recovery paths at one size. Tests replace these. */
export interface RecoveryDeps {
  /**
   * Publish `size` events, then rebuild a fresh view from a snapshot
   * `samples` times.
   */
  rebuilds(size: number, samples: number): Promise<RecoverySample[]>;
  /**
   * Kill a consumer partway through `size` events and restart it on the same
   * database, once.
   *
   * @param sample - Which sample this is, from 1: each needs its own stream.
   */
  restart(size: number, sample: number): Promise<RecoverySample>;
}

/**
 * Measure both recovery paths at one size.
 *
 * @param deps - The two recovery paths.
 * @param size - The workload size, in events.
 * @param samples - How many samples of each path to take.
 * @returns The median and 95th percentile of each path, and how many events
 *   were missing or extra over every recovered view.
 */
export async function measureRecovery(
  deps: RecoveryDeps,
  size: number,
  samples: number = SAMPLES,
): Promise<ScenarioOutcome> {
  // Rebuilds first: a snapshot is the whole repo, so they are taken while
  // the repo holds exactly `size` events, before the restarts add more.
  const rebuilds = await deps.rebuilds(size, samples);
  const restarts: RecoverySample[] = [];
  for (let sample = 1; sample <= samples; sample += 1) {
    restarts.push(await deps.restart(size, sample));
  }
  const all = [...rebuilds, ...restarts];
  const total = (pick: (sample: RecoverySample) => number) =>
    all.reduce((sum, sample) => sum + pick(sample), 0);
  const ms = (list: readonly RecoverySample[]) => list.map((s) => s.ms);
  return {
    counts: {
      events: size,
      samples,
      missing: total((s) => s.missing),
      extra: total((s) => s.extra),
    },
    timingsMs: {
      [metricKeys.recoveryP50]: percentile(ms(rebuilds), 50),
      [metricKeys.recoveryP95]: percentile(ms(rebuilds), 95),
      [metricKeys.restartP50]: percentile(ms(restarts), 50),
      [metricKeys.restartP95]: percentile(ms(restarts), 95),
    },
  };
}

/**
 * The two recovery paths against the local AT stack.
 *
 * @param env - The variables from `.env.local`.
 * @returns The dependencies `measureRecovery` needs.
 */
export function stackDeps(env: LocalEnv): RecoveryDeps {
  return {
    async rebuilds(size, samples) {
      const session = await login(env);
      const stream = WORKLOAD.stream;
      const published = await runPublish(
        { stream, seed: WORKLOAD.seed, count: size },
        { session, log: () => {} },
      );
      const taken: RecoverySample[] = [];
      for (let sample = 0; sample < samples; sample += 1) {
        // A consumer whose database is gone: an empty view and no checkpoint.
        const store = new ConsumerStore(":memory:");
        try {
          const started = performance.now();
          await rebuildFromSnapshot(env, store);
          const ms = performance.now() - started;
          taken.push({
            ms,
            ...diffView(published, store.getEvents(env.PUBLISHER_DID, stream)),
          });
        } finally {
          store.close();
        }
      }
      // The restarts that follow should not carry this workload along.
      await clearStream(session, stream);
      return taken;
    },
    async restart(size, sample) {
      // Half before the kill and half while the consumer is down, so the
      // restart has `size / 2` events to replay.
      const batch = size / 2;
      const stream = `restart${sample}`;
      const result = await runCrashRecovery(env, {
        stream,
        seed: WORKLOAD.seed,
        batch,
        catchUpTimeoutMs: Math.max(15_000, batch * CATCH_UP_MS_PER_EVENT),
      });
      // Leave the repo as small for the next sample as it was for this one.
      await clearStream(await login(env), stream);
      return {
        ms: result.restartMs,
        missing: result.missing,
        extra: result.extra,
      };
    },
  };
}

/**
 * The recovery measurements (#94), one scenario per workload size:
 * `recovery-100` and `recovery-2000`. Each has no verdict. It passes when
 * every recovered view has no missing or extra events, and its row carries
 * the median and 95th percentile of both recovery paths.
 */
export const recoveryMeasurements: readonly Scenario[] = SIZES.map((size) => ({
  name: `recovery-${size}`,
  expectedCounts: { missing: 0, extra: 0 },
  async unavailable(config) {
    return config === "A0" || config === "A1"
      ? undefined
      : `recovery-${size} measures the AT consumer, so it runs in A0 or A1`;
  },
  async run() {
    return measureRecovery(stackDeps(loadLocalEnv()), size);
  },
}));
