import { setTimeout as sleep } from "node:timers/promises";
import {
  allowlistFromEnv,
  ConsumerStore,
  startConsumer,
} from "@trustlab/consumer";
import { loadLocalEnv } from "@trustlab/contracts";
import { login, runPublish } from "@trustlab/publisher";
import type { Scenario, ScenarioOutcome } from "../runner.js";

// REC-6 (#72): the publisher keeps writing while a fresh consumer starts.
// The consumer's cutover (#71) holds the live feed, rebuilds from a
// snapshot, and drains what it held, so its view must end with every event
// once. This is a correctness check, not an audit: it returns counts, no
// verdict, and it fails the run if anything is missing or repeated.

/** How many fresh consumers one run starts. A race seen once in ten counts. */
export const ROUNDS = 10;

/** One event of a stream, by position and content. */
export interface SeqCid {
  seq: number;
  cid: string;
}

/** How a consumer's view differs from what was published. All zero is a pass. */
export interface ViewDifference {
  /** Published events the view lacks, or holds under another CID. */
  missing: number;
  /** Events in the view that were never published. */
  extra: number;
  /** Events that more than one applied commit carried. */
  duplicates: number;
}

/**
 * Compare a consumer's final view with what the publisher wrote.
 *
 * The view is keyed by seq, so it cannot hold an event twice. A repeat shows
 * up in `applied`, the events of every commit the consumer applied after its
 * rebuild: the same seq and CID there twice means a commit was applied twice.
 *
 * @param published - Every event the publisher wrote, in order.
 * @param view - The consumer's view of the stream at the end.
 * @param applied - The events of each commit the consumer applied, in order.
 * @returns The counts of missing, extra, and repeated events.
 */
export function compareView(
  published: readonly SeqCid[],
  view: readonly SeqCid[],
  applied: readonly SeqCid[],
): ViewDifference {
  const key = (event: SeqCid) => `${event.seq}:${event.cid}`;
  const publishedKeys = new Set(published.map(key));
  const viewKeys = new Set(view.map(key));
  return {
    missing: published.filter((event) => !viewKeys.has(key(event))).length,
    extra: view.filter((event) => !publishedKeys.has(key(event))).length,
    duplicates: applied.length - new Set(applied.map(key)).size,
  };
}

/** A fresh consumer started for one round. */
export interface RoundConsumer {
  /** The consumer's current view of the round's stream, lowest seq first. */
  view(): SeqCid[];
  stop(): Promise<void>;
}

/** What a round needs from the stack. Tests replace these. */
export interface RoundDeps {
  /** Publish the next event of a stream. */
  publish(stream: string): Promise<SeqCid>;
  /**
   * Start a fresh consumer and resolve once it is live.
   *
   * @param stream - The round's stream.
   * @param onApplied - Called with each of that stream's events in every
   *   commit the consumer applies.
   */
  startConsumer(
    stream: string,
    onApplied: (event: SeqCid) => void,
  ): Promise<RoundConsumer>;
}

/** How long each stage of a round lasts. */
export interface RoundLimits {
  /** Events published before the consumer starts, so the snapshot has some. */
  before: number;
  /** Events published after the consumer is live, so both sides are covered. */
  after: number;
  /** How long to wait for a stage before giving up. */
  timeoutMs: number;
}

const LIMITS: RoundLimits = { before: 5, after: 5, timeoutMs: 20_000 };

/** The result of one round. */
export interface RoundResult extends ViewDifference {
  published: number;
  /** How long the consumer took from start to live. */
  cutoverMs: number;
}

/**
 * Wait until a condition holds.
 *
 * @param done - The condition.
 * @param timeoutMs - How long to wait.
 * @returns Whether it held before the time ran out.
 */
async function until(done: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (!done()) {
    if (performance.now() >= deadline) return false;
    await sleep(10);
  }
  return true;
}

/**
 * Run one round: publish without pausing, start a fresh consumer in the
 * middle, keep publishing, then compare its view with what was published.
 *
 * @param deps - The publisher and the consumer.
 * @param stream - A stream with no events yet.
 * @param limits - How much to publish on each side of the cutover.
 * @returns What was published and how the view differs from it.
 * @throws Error if the publisher fails or never gets going.
 */
export async function runRound(
  deps: RoundDeps,
  stream: string,
  limits: RoundLimits = LIMITS,
): Promise<RoundResult> {
  const published: SeqCid[] = [];
  const applied: SeqCid[] = [];
  let publishing = true;
  let failure: unknown;
  const publisher = (async () => {
    while (publishing) published.push(await deps.publish(stream));
  })().catch((error: unknown) => {
    failure = error ?? new Error("the publisher failed");
  });
  const reached = (count: number) =>
    until(
      () => failure !== undefined || published.length >= count,
      limits.timeoutMs,
    );

  let consumer: RoundConsumer | undefined;
  try {
    const ready = await reached(limits.before);
    if (failure !== undefined) throw failure;
    if (!ready) {
      throw new Error(`${stream}: the publisher wrote too little to start`);
    }
    const started = performance.now();
    consumer = await deps.startConsumer(stream, (event) => {
      applied.push(event);
    });
    const cutoverMs = performance.now() - started;
    await reached(published.length + limits.after);
    publishing = false;
    await Promise.race([publisher, sleep(limits.timeoutMs)]);
    if (failure !== undefined) throw failure;

    // Give the last commits time to arrive. If they never do, the view is
    // short and the difference below says by how much.
    const running = consumer;
    await until(
      () => running.view().length >= published.length,
      limits.timeoutMs,
    );
    return {
      published: published.length,
      cutoverMs,
      ...compareView(published, consumer.view(), applied),
    };
  } finally {
    publishing = false;
    // Let the write in flight finish, but do not wait on one that hangs.
    await Promise.race([publisher, sleep(limits.timeoutMs)]);
    await consumer?.stop();
  }
}

/**
 * Run every round and fail if any view differs from what was published.
 *
 * @param deps - The publisher and the consumer.
 * @param rounds - How many fresh consumers to start.
 * @param limits - How much to publish on each side of each cutover.
 * @returns Totals over all rounds, and the median and slowest cutover.
 * @throws Error naming each round whose view was missing, repeating, or
 *   holding an event it should not.
 */
export async function runRounds(
  deps: RoundDeps,
  rounds: number = ROUNDS,
  limits: RoundLimits = LIMITS,
): Promise<ScenarioOutcome> {
  const results: RoundResult[] = [];
  const failures: string[] = [];
  for (let round = 1; round <= rounds; round += 1) {
    const result = await runRound(deps, `pdr${round}`, limits);
    results.push(result);
    if (result.missing + result.extra + result.duplicates > 0) {
      failures.push(
        `round ${round}: published=${result.published} missing=${result.missing} extra=${result.extra} duplicates=${result.duplicates}`,
      );
    }
  }
  if (failures.length > 0) {
    throw new Error(
      `publish-during-rebuild: ${failures.length} of ${rounds} rounds lost or repeated events\n${failures.join("\n")}`,
    );
  }
  const total = (pick: (result: RoundResult) => number) =>
    results.reduce((sum, result) => sum + pick(result), 0);
  const cutovers = results.map((r) => r.cutoverMs).sort((a, b) => a - b);
  return {
    counts: {
      rounds,
      published: total((r) => r.published),
      missing: 0,
      extra: 0,
      duplicates: 0,
    },
    timingsMs: {
      cutoverMedian: cutovers[Math.floor((cutovers.length - 1) / 2)] ?? 0,
      cutoverMax: cutovers[cutovers.length - 1] ?? 0,
    },
  };
}

/**
 * The publisher and consumer of the local AT stack.
 *
 * @returns The dependencies a round needs, logged in as the seeded publisher.
 */
async function stackDeps(): Promise<RoundDeps> {
  const env = loadLocalEnv();
  const session = await login(env);
  return {
    async publish(stream) {
      // One event of the seeded workload, continuing from the head, so the
      // records and CIDs are the same in every run.
      const [event] = await runPublish(
        { stream, count: 1, seed: 1 },
        { session, log: () => {} },
      );
      if (event === undefined) throw new Error(`${stream}: nothing published`);
      return { seq: event.seq, cid: event.cid };
    },
    async startConsumer(stream, onApplied) {
      // Fresh: an empty in-memory view and no checkpoint, so it rebuilds.
      const store = new ConsumerStore(":memory:");
      const view = () =>
        store
          .getEvents(env.PUBLISHER_DID, stream)
          .map(({ seq, cid }) => ({ seq, cid }));
      try {
        const consumer = await startConsumer({
          env,
          store,
          allow: allowlistFromEnv(env).allow,
          onCommit: (commit) => {
            for (const event of commit.events) {
              if (event.stream === stream) {
                onApplied({ seq: event.seq, cid: event.cid });
              }
            }
          },
        });
        return {
          view,
          async stop() {
            await consumer.stop();
            store.close();
          },
        };
      } catch (error) {
        store.close();
        throw error;
      }
    },
  };
}

/**
 * The publisher writes while a fresh consumer rebuilds, ten times over, and
 * every view must end with 0 missing and 0 duplicates (#72).
 */
export const publishDuringRebuild: Scenario = {
  name: "publish-during-rebuild",
  async unavailable(config) {
    return config === "A0" || config === "A1"
      ? undefined
      : "publish-during-rebuild tests the AT consumer's cutover, so it runs in A0 or A1";
  },
  async run() {
    return runRounds(await stackDeps());
  },
};
