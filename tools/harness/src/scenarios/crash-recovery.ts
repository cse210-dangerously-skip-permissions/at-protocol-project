import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ConsumerStore } from "@trustlab/consumer";
import {
  type LocalEnv,
  loadLocalEnv,
  type StoredEvent,
} from "@trustlab/contracts";
import { login, type Published, runPublish } from "@trustlab/publisher";
import { metricKeys } from "../metrics.js";
import type { Scenario } from "../runner.js";
import { WORKLOAD } from "./lab.js";

/** Events published before the kill, and again while the consumer is down (#52). */
const BATCH = 10;
/** How long the first consumer's firehose gets to connect after it says it started. */
const CONNECT_WAIT_MS = 1000;
/** How long the first consumer gets to store its first live event. */
const FIRST_EVENT_TIMEOUT_MS = 15_000;
/** How long the restarted consumer gets to catch up before the view is compared. */
const CATCH_UP_TIMEOUT_MS = 15_000;
/**
 * Events arrive about every 20 ms, so the kill lands inside the batch, and
 * `restartMs` is not mostly polling delay.
 */
const POLL_MS = 5;

const CONSUMER_MAIN = fileURLToPath(
  new URL("../../../../services/consumer/src/main.ts", import.meta.url),
);

/**
 * How a consumer's view of a stream differs from what the publisher wrote.
 *
 * There is no duplicate count: the view's key is `(did, stream, seq)`, so it
 * can't hold a seq twice, and the store skips a replayed commit by its
 * cursor. A commit applied twice would leave no trace in the view to count.
 */
export interface ViewDiff {
  /** Published seq and CID pairs that are not in the view. */
  missing: number;
  /** View entries that the publisher never returned. */
  extra: number;
}

/**
 * Compare a consumer's view with the reference: the events the publisher
 * returned. Events match on their seq and CID.
 *
 * @param reference - What `runPublish` returned, in any order.
 * @param view - The consumer's stored events for the same stream.
 * @returns The counts, all zero when the view matches.
 */
export function diffView(
  reference: readonly Pick<Published, "seq" | "cid">[],
  view: readonly Pick<StoredEvent, "seq" | "cid">[],
): ViewDiff {
  const key = (event: { seq: number; cid: string }) =>
    `${event.seq} ${event.cid}`;
  const expected = new Set(reference.map(key));
  const seen = new Set(view.map(key));
  return {
    missing: [...expected].filter((pair) => !seen.has(pair)).length,
    extra: [...seen].filter((pair) => !expected.has(pair)).length,
  };
}

/** What `runCrashRecovery` takes. */
export interface CrashRecoveryOptions {
  /** The stream to publish to. It must have no events yet. */
  stream: string;
  /** The workload seed. */
  seed: number;
  /**
   * Events published before the kill, and again while the consumer is down.
   * Defaults to 10, as #52 asks. The recovery measurements (#94) raise it.
   */
  batch?: number;
  /**
   * How long the restarted consumer gets to catch up. Defaults to 15 s,
   * which is enough for the default batch.
   */
  catchUpTimeoutMs?: number;
}

/** What `runCrashRecovery` measured. */
export interface CrashRecoveryResult extends ViewDiff {
  /** Events published in total. */
  published: number;
  /** Events in the view right after the kill. */
  atKill: number;
  /** From the restart until the view held every published event, or timed out. */
  restartMs: number;
}

/**
 * Kill a running consumer with SIGKILL and check it recovers (#52, story
 * #19): start `npm run consume` on a database file, publish `BATCH` events,
 * kill it without a clean stop, publish `BATCH` more while it is down,
 * restart it on the same file, and compare its view with what the publisher
 * returned.
 *
 * The kill comes as soon as the view holds one event, while the first batch
 * is still being written, so it lands mid-stream: the consumer has a
 * checkpoint, more commits are on their way, and the restart must resume
 * from the cursor. SIGKILL skips the shutdown path, so only the per-commit
 * transaction keeps the view and the checkpoint in step.
 *
 * @param env - The variables from `.env.local`.
 * @param opts - The stream, the workload seed, and optionally the batch
 *   size and how long the restart may take.
 * @returns The counts. A view that never catches up is reported as missing
 *   events, not thrown.
 * @throws If the first consumer stores no event within
 *   `FIRST_EVENT_TIMEOUT_MS`, or exits on its own instead of by the SIGKILL,
 *   so there was no kill mid-stream.
 */
export async function runCrashRecovery(
  env: LocalEnv,
  opts: CrashRecoveryOptions,
): Promise<CrashRecoveryResult> {
  const batch = opts.batch ?? BATCH;
  const catchUpTimeoutMs = opts.catchUpTimeoutMs ?? CATCH_UP_TIMEOUT_MS;
  const session = await login(env);
  const dir = await mkdtemp(join(tmpdir(), "crash-recovery-"));
  const db = join(dir, "consumer.db");
  const readView = (): StoredEvent[] => {
    const store = new ConsumerStore(db);
    try {
      return store.getEvents(env.PUBLISHER_DID, opts.stream);
    } finally {
      store.close();
    }
  };
  const publish = () =>
    runPublish(
      { stream: opts.stream, seed: opts.seed, count: batch },
      { session },
    );
  /** Wait for the first stored event, SIGKILL the consumer, and count the view. */
  const killMidStream = async (consumer: RunningConsumer): Promise<number> => {
    const deadline = Date.now() + FIRST_EVENT_TIMEOUT_MS;
    while (readView().length === 0) {
      if (Date.now() > deadline || !consumer.running()) {
        throw new Error(
          `the consumer stored no event within ${FIRST_EVENT_TIMEOUT_MS} ms, so it could not be killed mid-stream`,
        );
      }
      await sleep(POLL_MS);
    }
    const signal = await consumer.stop("SIGKILL");
    if (signal !== "SIGKILL") {
      throw new Error(
        `the consumer exited on its own (${signal ?? "no signal"}) before the SIGKILL, so it was not killed mid-stream`,
      );
    }
    return readView().length;
  };

  let consumer: RunningConsumer | undefined;
  try {
    consumer = await startConsumerProcess(db, { waitForFeed: true });
    const [published, atKill] = await Promise.all([
      publish(),
      killMidStream(consumer),
    ]);

    published.push(...(await publish()));
    const restart = performance.now();
    // No wait: the restart resumes from its cursor, so it replays what it missed.
    consumer = await startConsumerProcess(db, { waitForFeed: false });
    const deadline = Date.now() + catchUpTimeoutMs;
    while (
      readView().length < published.length &&
      Date.now() < deadline &&
      consumer.running()
    ) {
      await sleep(POLL_MS);
    }
    const restartMs = performance.now() - restart;
    await consumer.stop("SIGINT");

    return {
      published: published.length,
      atKill,
      restartMs,
      ...diffView(published, readView()),
    };
  } finally {
    await consumer?.stop("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  }
}

/** A consumer running as its own process. */
interface RunningConsumer {
  /** Whether the process is still running. */
  running(): boolean;
  /**
   * Send `signal` and wait for the process to exit. Sends nothing once it has.
   *
   * @returns The signal that ended the process, or `null` if it exited on its own.
   */
  stop(signal: NodeJS.Signals): Promise<NodeJS.Signals | null>;
}

/**
 * Start `services/consumer/src/main.ts` on `db` and wait until it says it is
 * consuming. It runs under `node --import tsx`, not `npx`, so a signal
 * reaches the consumer itself.
 *
 * @param db - The consumer's database file.
 * @param opts - `waitForFeed`: also wait `CONNECT_WAIT_MS` for the socket to
 *   open. A consumer with no cursor needs it, or an event published before
 *   the socket opens is never seen.
 * @returns The running consumer.
 * @throws If it exits before it says it is consuming.
 */
async function startConsumerProcess(
  db: string,
  opts: { waitForFeed: boolean },
): Promise<RunningConsumer> {
  const child: ChildProcess = spawn(
    process.execPath,
    ["--import", "tsx", CONSUMER_MAIN, "--db", db],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  let exited = false;
  const exit = new Promise<NodeJS.Signals | null>((resolve) => {
    child.once("exit", (_code, signal) => {
      exited = true;
      resolve(signal);
    });
  });
  await new Promise<void>((resolve, reject) => {
    void exit.then(() =>
      reject(new Error("the consumer exited before it started consuming")),
    );
    // Keep its logs, and keep reading so the pipe never fills.
    child.stdout?.on("data", (chunk: Buffer) => {
      process.stdout.write(chunk);
      // main.ts logs this once the startup rebuild is done.
      if (String(chunk).includes('"msg":"consuming ')) resolve();
    });
  });
  // shortcut: fixed wait for the socket to open, as in tests/integration/restart.test.ts.
  if (opts.waitForFeed) await sleep(CONNECT_WAIT_MS);
  return {
    running: () => !exited,
    stop(signal) {
      if (!exited) child.kill(signal);
      return exit;
    },
  };
}

/**
 * The crash-recovery scenario (#52). It has no verdict: it passes when the
 * restarted consumer's view has no missing or extra events. `ViewDiff` says
 * why there is no duplicate count. The
 * stack is reset before each run, so the workload's stream is fresh.
 */
export const crashRecovery: Scenario = {
  name: "crash-recovery",
  expectedCounts: { missing: 0, extra: 0 },
  async run() {
    const { restartMs, ...counts } = await runCrashRecovery(loadLocalEnv(), {
      stream: WORKLOAD.stream,
      seed: WORKLOAD.seed,
    });
    return { counts, timingsMs: { [metricKeys.restart]: restartMs } };
  },
};
