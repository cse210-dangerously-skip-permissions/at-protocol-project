import { ChildProcess, spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { ConsumerStore } from "@trustlab/consumer";
import { loadLocalEnv } from "@trustlab/contracts";
import { runPublish } from "@trustlab/publisher";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { crashRecovery, diffView, runCrashRecovery } from "./crash-recovery.js";

const fakes = vi.hoisted(() => ({ getEvents: vi.fn() }));

vi.mock("node:child_process", { spy: true });
// The clock moves on by the time asked for, so polling never waits.
vi.mock("node:timers/promises", () => ({
  setTimeout: vi.fn(async (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
  }),
}));
vi.mock("@trustlab/consumer", () => ({
  ConsumerStore: vi.fn(function () {
    return { getEvents: fakes.getEvents, close: vi.fn() };
  }),
}));
vi.mock("@trustlab/contracts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@trustlab/contracts")>()),
  loadLocalEnv: vi.fn(),
}));
vi.mock("@trustlab/publisher", () => ({
  login: vi.fn(async () => ({ did: "did:plc:publisher" })),
  runPublish: vi.fn(),
}));

const env = {
  PDS_URL: "http://pds.test",
  PLC_URL: "http://plc.test",
  PUBLISHER_DID: "did:plc:publisher",
  PUBLISHER_HANDLE: "publisher.test",
  PUBLISHER_PASSWORD: "unused",
  WITNESS_DID: "did:plc:witness",
  WITNESS_HANDLE: "witness.test",
  WITNESS_PASSWORD: "unused",
};

/**
 * Published events `from` to `to`, with the fields the comparison reads.
 *
 * @param from - The first seq.
 * @param to - The last seq.
 * @returns The events, in seq order.
 */
function events(from: number, to: number) {
  return Array.from({ length: to - from + 1 }, (_, i) => ({
    seq: from + i,
    rkey: `releases-${from + i}`,
    cid: `cid${from + i}`,
    commitCid: "commit",
    rev: "rev",
  }));
}

const signals: NodeJS.Signals[] = [];

/**
 * A consumer process that prints `line` when it starts and exits when
 * killed, once, reporting the signal it was killed with.
 *
 * @param line - What it prints, or `null` to exit with code 1 instead.
 * @param exitsOnItsOwn - Exit with code 0 and no signal when killed, as a
 *   process that had already stopped by itself would report.
 * @returns The child.
 */
function consumerChild(
  line: string | null,
  exitsOnItsOwn = false,
): ChildProcess {
  const child = new ChildProcess();
  const stdout = new PassThrough();
  let exited = false;
  const exit = (code: number | null, signal: NodeJS.Signals | null) => {
    if (exited) return;
    exited = true;
    child.emit("exit", code, signal);
  };
  Object.assign(child, {
    stdout,
    kill: vi.fn((signal: NodeJS.Signals) => {
      signals.push(signal);
      setImmediate(() => (exitsOnItsOwn ? exit(0, null) : exit(null, signal)));
      return true;
    }),
  });
  setImmediate(() => {
    if (line === null) exit(1, null);
    else stdout.write(line);
  });
  return child;
}

const started = JSON.stringify({ service: "consumer", msg: "consuming x" });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.mocked(loadLocalEnv).mockReturnValue(env);
  vi.mocked(spawn).mockImplementation(() => consumerChild(started));
  vi.mocked(runPublish)
    .mockResolvedValueOnce(events(1, 10))
    .mockResolvedValueOnce(events(11, 20));
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
});
afterEach(() => {
  signals.length = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

test("diffView matches on seq and CID", () => {
  const reference = events(1, 3);
  expect(diffView(reference, reference)).toEqual({ missing: 0, extra: 0 });
  const [first, second] = reference;
  expect(diffView(reference, [first!, { ...second!, cid: "other" }])).toEqual({
    missing: 2,
    extra: 1,
  });
});

test("SIGKILLs the consumer once it stores an event, publishes 10 more, and restarts on the same file", async () => {
  fakes.getEvents
    .mockReturnValueOnce([]) // nothing stored yet: no kill
    .mockReturnValueOnce(events(1, 4)) // the first events are in: kill
    .mockReturnValueOnce(events(1, 4)) // right after the kill
    .mockReturnValueOnce(events(1, 4)) // still catching up
    .mockReturnValue(events(1, 20));

  const result = await runCrashRecovery(env, { stream: "releases", seed: 1 });

  expect(result).toMatchObject({
    published: 20,
    atKill: 4,
    missing: 0,
    extra: 0,
  });
  expect(signals).toEqual(["SIGKILL", "SIGINT"]);
  // Only the first start waits for its feed: the restart resumes from its cursor.
  expect(
    vi.mocked(sleep).mock.calls.filter(([ms]) => ms === 1000),
  ).toHaveLength(1);
  const [first, second] = vi.mocked(spawn).mock.calls;
  expect(first?.[1]).toContain("--db");
  expect(second?.[1]).toEqual(first?.[1]);
  expect(runPublish).toHaveBeenCalledWith(
    { stream: "releases", seed: 1, count: 10 },
    expect.anything(),
  );
  expect(ConsumerStore).toHaveBeenCalledWith(
    expect.stringMatching(/consumer\.db$/),
  );
});

test("the batch size and the catch-up time can be raised for larger workloads", async () => {
  vi.mocked(runPublish)
    .mockReset()
    .mockResolvedValueOnce(events(1, 50))
    .mockResolvedValueOnce(events(51, 100));
  // The view stays at 50 events, so the restart waits out its whole deadline.
  fakes.getEvents.mockReturnValue(events(1, 50));
  const before = Date.now();

  const result = await runCrashRecovery(env, {
    stream: "releases",
    seed: 1,
    batch: 50,
    catchUpTimeoutMs: 60_000,
  });

  expect(runPublish).toHaveBeenCalledWith(
    { stream: "releases", seed: 1, count: 50 },
    expect.anything(),
  );
  expect(result).toMatchObject({ published: 100, missing: 50 });
  // The fake clock moves only when the code sleeps, so this is the deadline.
  expect(Date.now() - before).toBeGreaterThanOrEqual(60_000);
});

test("a view that never catches up is reported as missing events", async () => {
  fakes.getEvents.mockReturnValue(events(1, 10));
  const result = await runCrashRecovery(env, { stream: "releases", seed: 1 });
  expect(result).toMatchObject({ missing: 10, extra: 0 });
});

test("a consumer that stores nothing to kill mid-stream stops the run", async () => {
  fakes.getEvents.mockReturnValue([]);
  await expect(
    runCrashRecovery(env, { stream: "releases", seed: 1 }),
  ).rejects.toThrow("could not be killed mid-stream");
  // The finally block still stops it.
  expect(signals).toEqual(["SIGKILL"]);
});

test("a consumer that exits on its own instead of by the SIGKILL stops the run", async () => {
  fakes.getEvents.mockReturnValue(events(1, 4));
  vi.mocked(spawn).mockImplementation(() => consumerChild(started, true));
  await expect(
    runCrashRecovery(env, { stream: "releases", seed: 1 }),
  ).rejects.toThrow("exited on its own (no signal)");
  // Nothing more was published and there was no restart.
  expect(runPublish).toHaveBeenCalledTimes(1);
  expect(spawn).toHaveBeenCalledTimes(1);
});

test("a consumer that exits before it starts consuming stops the run", async () => {
  vi.mocked(spawn).mockImplementation(() => consumerChild(null));
  await expect(
    runCrashRecovery(env, { stream: "releases", seed: 1 }),
  ).rejects.toThrow("exited before it started consuming");
});

test("the scenario passes with no missing or extra events", async () => {
  fakes.getEvents.mockReturnValue(events(1, 20));
  const outcome = await crashRecovery.run({
    config: "A0",
    run: 1,
    runId: "run",
  });
  expect(outcome.counts).toEqual({
    published: 20,
    atKill: 20,
    missing: 0,
    extra: 0,
  });
  expect(Object.keys(outcome.timingsMs ?? {})).toEqual(["restart"]);
  expect(crashRecovery.expectedCounts).toEqual({ missing: 0, extra: 0 });
});
