import { setTimeout as sleep } from "node:timers/promises";
import {
  allowlistFromEnv,
  ConsumerStore,
  startConsumer,
} from "@trustlab/consumer";
import { loadLocalEnv } from "@trustlab/contracts";
import { login, runPublish } from "@trustlab/publisher";
import type { Scenario, ScenarioOutcome } from "../runner.js";
import { diffView } from "./crash-recovery.js";

// REC-6 (#72): the publisher keeps writing while a fresh consumer starts.
// The consumer's cutover (#71) holds the live feed, rebuilds from a
// snapshot, and drains what it held, so its view must end with every event
// once. This is a correctness check, not an audit: it returns counts, no
// verdict, and the runner compares them with `expectedCounts`.
//
// A round only counts if a write finished while the consumer was starting.
// A start can fit between two writes, and such a round would pass without
// ever meeting the race.

/** How many counted rounds one run needs. A race seen once in ten counts. */
export const ROUNDS = 10;
/** How many rounds a run may start to get `ROUNDS` that count. */
const MAX_ATTEMPTS_PER_ROUND = 3;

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
  /** Events applied on top of a copy the consumer already had. */
  duplicates: number;
}

/**
 * Compare a consumer's final view with what the publisher wrote.
 *
 * The view is keyed by seq, so it cannot show an event twice. A repeat is
 * found in what the consumer applied after its rebuild instead: an event a
 * commit carried although the snapshot already held it, or one that two
 * applied commits carried.
 *
 * @param published - Every event the publisher wrote, in order.
 * @param view - The consumer's view of the stream at the end.
 * @param applied - The events of each commit the consumer applied, in order.
 * @param snapshot - The stream's events in the last snapshot the consumer
 *   rebuilt from.
 * @returns The counts of missing, extra, and repeated events.
 */
export function compareView(
  published: readonly SeqCid[],
  view: readonly SeqCid[],
  applied: readonly SeqCid[],
  snapshot: readonly SeqCid[],
): ViewDifference {
  const key = (event: SeqCid) => `${event.seq}:${event.cid}`;
  const snapshotKeys = new Set(snapshot.map(key));
  const appliedKeys = new Set(applied.map(key));
  const replayed = [...appliedKeys].filter((k) => snapshotKeys.has(k)).length;
  return {
    // The same seq and CID comparison the crash-recovery scenario uses.
    ...diffView(published, view),
    duplicates: applied.length - appliedKeys.size + replayed,
  };
}

/** A fresh consumer started for one round. */
export interface RoundConsumer {
  /** The consumer's current view of the round's stream, lowest seq first. */
  view(): SeqCid[];
  stop(): Promise<void>;
}

/** What a round is told about the consumer it started. */
export interface ConsumerHooks {
  /** Each of the stream's events in every commit the consumer applies. */
  onApplied(event: SeqCid): void;
  /** The stream's events in the view right after a rebuild from a snapshot. */
  onSnapshot(events: SeqCid[]): void;
}

/** What a round needs from the stack. Tests replace these. */
export interface RoundDeps {
  /** Publish the next event of a stream. */
  publish(stream: string): Promise<SeqCid>;
  /**
   * Start a fresh consumer and resolve once it is live.
   *
   * @param stream - The round's stream.
   * @param hooks - What to report while it starts and runs.
   * @param signal - Aborted if the round gives up waiting for the start.
   */
  startConsumer(
    stream: string,
    hooks: ConsumerHooks,
    signal: AbortSignal,
  ): Promise<RoundConsumer>;
}

/** How long each stage of a round lasts. */
export interface RoundLimits {
  /** Events published before the consumer starts, so the snapshot has some. */
  before: number;
  /** Events published after the consumer is live, so both sides are covered. */
  after: number;
  /** How long any one stage may take before the round fails. */
  timeoutMs: number;
  /**
   * Where in a write the consumer starts, from 0 (as the write begins) to 1
   * (about when it ends). Random by default, so over the rounds a write
   * lands at every point of the consumer's start, including the moment
   * between its snapshot and its feed going live.
   */
  phase?: () => number;
}

const LIMITS: RoundLimits = { before: 5, after: 5, timeoutMs: 20_000 };

/** The result of one round. */
export interface RoundResult extends ViewDifference {
  published: number;
  /**
   * Writes that finished while the consumer was starting. Zero means the
   * start fit between two writes and the round did not meet the race.
   */
  duringCutover: number;
  /** How long the consumer took from start to live. */
  cutoverMs: number;
}

/**
 * Wait for a promise, but not past a deadline. The timer is cleared either
 * way, so it never keeps the process alive.
 *
 * @param promise - What to wait for.
 * @param timeoutMs - The longest to wait.
 * @returns The value, or `timedOut` if the deadline came first.
 */
async function within<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ value: T } | "timedOut"> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.then((value) => ({ value })),
      new Promise<"timedOut">((resolve) => {
        timer = setTimeout(() => resolve("timedOut"), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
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
 * Run one round: publish without pausing, start a fresh consumer partway
 * through a write, keep publishing, then compare its view with what was
 * published.
 *
 * @param deps - The publisher and the consumer.
 * @param stream - A stream with no events yet.
 * @param limits - How much to publish on each side of the cutover.
 * @returns What was published, how many writes landed during the cutover,
 *   and how the view differs from what was published.
 * @throws Error if the publisher fails or stalls, or the consumer does not
 *   start in time.
 */
export async function runRound(
  deps: RoundDeps,
  stream: string,
  limits: RoundLimits = LIMITS,
): Promise<RoundResult> {
  const published: SeqCid[] = [];
  const applied: SeqCid[] = [];
  let snapshot: SeqCid[] = [];
  let publishing = true;
  let failure: unknown;
  let onWriteStart: (() => void) | undefined;
  const publisher = (async () => {
    while (publishing) {
      const write = deps.publish(stream);
      onWriteStart?.();
      published.push(await write);
    }
  })().catch((error: unknown) => {
    failure = error ?? new Error("the publisher failed");
  });
  /**
   * Wait for the publisher to reach a count, and fail if it does not.
   *
   * @param count - How many events must be published.
   * @param stage - What the round is waiting for, for the error.
   */
  const reach = async (count: number, stage: string): Promise<void> => {
    const reached = await until(
      () => failure !== undefined || published.length >= count,
      limits.timeoutMs,
    );
    if (failure !== undefined) throw failure;
    if (!reached) {
      throw new Error(
        `${stream}: the publisher stalled ${stage}, at ${published.length} of ${count} events`,
      );
    }
  };

  let consumer: RoundConsumer | undefined;
  try {
    const warmupStarted = performance.now();
    await reach(limits.before, "before the consumer started");
    const writeMs = (performance.now() - warmupStarted) / published.length;

    // Start the consumer while a write is in flight, at a random point of
    // it, so that write lands somewhere inside the consumer's start.
    const writeBegan = new Promise<void>((resolve) => {
      onWriteStart = () => {
        onWriteStart = undefined;
        resolve();
      };
    });
    if ((await within(writeBegan, limits.timeoutMs)) === "timedOut") {
      throw (
        failure ??
        new Error(
          `${stream}: the publisher stalled before the consumer started`,
        )
      );
    }

    await sleep((limits.phase ?? Math.random)() * writeMs);

    const publishedAtStart = published.length;
    const startedAt = performance.now();
    const giveUp = new AbortController();
    const starting = deps.startConsumer(
      stream,
      {
        onApplied: (event) => {
          applied.push(event);
        },
        onSnapshot: (events) => {
          snapshot = events;
        },
      },
      giveUp.signal,
    );
    const start = await within(starting, limits.timeoutMs);
    if (start === "timedOut") {
      giveUp.abort();
      // If it does come up later, do not leave it running.
      void starting.then(
        (late) => late.stop(),
        () => undefined,
      );
      throw new Error(
        `${stream}: the consumer did not start within ${limits.timeoutMs} ms`,
      );
    }
    consumer = start.value;
    const cutoverMs = performance.now() - startedAt;
    const duringCutover = published.length - publishedAtStart;

    await reach(published.length + limits.after, "after the consumer started");
    publishing = false;
    if ((await within(publisher, limits.timeoutMs)) === "timedOut") {
      throw new Error(`${stream}: the last write did not finish`);
    }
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
      duringCutover,
      cutoverMs,
      ...compareView(published, consumer.view(), applied, snapshot),
    };
  } finally {
    publishing = false;
    // Let the write in flight finish, but do not wait on one that hangs.
    await within(publisher, limits.timeoutMs);
    await consumer?.stop();
  }
}

/**
 * Run rounds until enough of them met the race, and total how each view
 * differs from what was published.
 *
 * A round where no write finished during the consumer's start is checked
 * like any other, but it does not count toward `rounds`, and another is run
 * in its place. A round whose view differs is reported on stderr with its
 * counts, and the rounds after it still run.
 *
 * @param deps - The publisher and the consumer.
 * @param rounds - How many counted rounds are needed.
 * @param limits - How much to publish on each side of each cutover.
 * @returns Totals over all rounds, and the median and slowest cutover of the
 *   counted ones. A pass has `rounds` as asked and no missing, extra, or
 *   duplicate events; `rounds` is lower if too few met the race.
 * @throws Error if a round cannot be run: see `runRound`.
 */
export async function runRounds(
  deps: RoundDeps,
  rounds: number = ROUNDS,
  limits: RoundLimits = LIMITS,
): Promise<ScenarioOutcome> {
  const counted: RoundResult[] = [];
  const all: RoundResult[] = [];
  while (
    counted.length < rounds &&
    all.length < rounds * MAX_ATTEMPTS_PER_ROUND
  ) {
    const result = await runRound(deps, `pdr${all.length + 1}`, limits);
    all.push(result);
    if (result.missing + result.extra + result.duplicates > 0) {
      console.error(
        `publish-during-rebuild: round ${all.length} published=${result.published} duringCutover=${result.duringCutover} missing=${result.missing} extra=${result.extra} duplicates=${result.duplicates}`,
      );
    }
    if (result.duringCutover > 0) counted.push(result);
  }
  if (counted.length < rounds) {
    console.error(
      `publish-during-rebuild: only ${counted.length} of ${all.length} rounds had a write finish during the cutover, and ${rounds} are needed`,
    );
  }
  const total = (pick: (result: RoundResult) => number) =>
    all.reduce((sum, result) => sum + pick(result), 0);
  const cutovers = counted.map((r) => r.cutoverMs).sort((a, b) => a - b);
  return {
    counts: {
      rounds: counted.length,
      skippedRounds: all.length - counted.length,
      published: total((r) => r.published),
      duringCutover: counted.reduce((sum, r) => sum + r.duringCutover, 0),
      missing: total((r) => r.missing),
      extra: total((r) => r.extra),
      duplicates: total((r) => r.duplicates),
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
    async startConsumer(stream, hooks, signal) {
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
          signal,
          // Right after a rebuild the view is exactly the snapshot: the
          // commits held meanwhile are applied only after this returns.
          onRebuild: () => hooks.onSnapshot(view()),
          onCommit: (commit) => {
            for (const event of commit.events) {
              if (event.stream === stream) {
                hooks.onApplied({ seq: event.seq, cid: event.cid });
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
 * The publisher writes while a fresh consumer rebuilds, in ten rounds where
 * a write lands during the consumer's start, and every view must end with 0
 * missing and 0 duplicates (#72).
 */
export const publishDuringRebuild: Scenario = {
  name: "publish-during-rebuild",
  // Ten rounds that met the race, and every view exactly what was published.
  expectedCounts: { rounds: ROUNDS, missing: 0, extra: 0, duplicates: 0 },
  async unavailable(config) {
    return config === "A0" || config === "A1"
      ? undefined
      : "publish-during-rebuild tests the AT consumer's cutover, so it runs in A0 or A1";
  },
  async run() {
    return runRounds(await stackDeps());
  },
};
