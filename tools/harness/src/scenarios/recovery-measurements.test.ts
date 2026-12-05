import { ConsumerStore, rebuildFromSnapshot } from "@trustlab/consumer";
import { loadLocalEnv } from "@trustlab/contracts";
import { readHead, runPublish, tamperTruncate } from "@trustlab/publisher";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runCrashRecovery } from "./crash-recovery.js";
import {
  clearStream,
  measureRecovery,
  percentile,
  type RecoveryDeps,
  recoveryMeasurements,
  SAMPLES,
  SIZES,
  stackDeps,
} from "./recovery-measurements.js";

const stack = vi.hoisted(() => ({
  // What the fake consumer's view holds after a rebuild.
  view: [] as { seq: number; cid: string }[],
  stores: [] as { path: string; closed: boolean }[],
}));

vi.mock("@trustlab/contracts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@trustlab/contracts")>()),
  loadLocalEnv: vi.fn(),
}));
vi.mock("@trustlab/publisher", () => ({
  login: vi.fn(async () => ({ did: "did:plc:publisher" })),
  runPublish: vi.fn(),
  MAX_TAMPER_WRITES: 200,
  readHead: vi.fn(),
  tamperTruncate: vi.fn(),
}));
vi.mock("@trustlab/consumer", () => ({
  ConsumerStore: vi.fn(function (path: string) {
    const store = {
      path,
      closed: false,
      getEvents: () => stack.view,
      close() {
        store.closed = true;
      },
    };
    stack.stores.push(store);
    return store;
  }),
  rebuildFromSnapshot: vi.fn(async () => ({
    did: "did:plc:publisher",
    rev: "r",
  })),
}));
vi.mock("./crash-recovery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./crash-recovery.js")>()),
  runCrashRecovery: vi.fn(),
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

/** Published events 1 to `count`. */
function events(count: number) {
  return Array.from({ length: count }, (_unused, index) => ({
    seq: index + 1,
    rkey: `releases-${index + 1}`,
    cid: `cid${index + 1}`,
    commitCid: "commit",
    rev: "rev",
  }));
}

// Head seq per stream on the fake PDS; a truncate moves it.
const heads = new Map<string, number>();

beforeEach(() => {
  stack.view = [];
  stack.stores = [];
  heads.clear();
  vi.mocked(loadLocalEnv).mockReturnValue(env);
  vi.mocked(readHead).mockImplementation(async (_session, stream) => {
    const seq = heads.get(stream);
    return seq === undefined
      ? null
      : { $type: "dev.trustlab.head", stream, seq, eventCid: "cid" };
  });
  vi.mocked(tamperTruncate).mockImplementation(async (_session, stream, to) => {
    heads.set(stream, to);
    return { events: [], commitCid: "c", rev: "r" };
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("percentile", () => {
  test("takes the nearest rank", () => {
    const ten = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    expect(percentile(ten, 50)).toBe(50);
    expect(percentile(ten, 95)).toBe(100);
    expect(percentile(ten, 90)).toBe(90);
    expect(percentile(ten, 0)).toBe(10);
    expect(percentile(ten, 100)).toBe(100);
  });

  test("sorts by value and leaves the input alone", () => {
    const samples = [300, 5, 40];
    expect(percentile(samples, 50)).toBe(40);
    expect(samples).toEqual([300, 5, 40]);
  });

  test("is the sample itself for one sample, and 0 for none", () => {
    expect(percentile([7], 95)).toBe(7);
    expect(percentile([], 50)).toBe(0);
  });
});

describe("clearStream", () => {
  const session = { did: "did:plc:publisher" } as never;

  test("cuts a long stream back to one event, a commit's worth at a time", async () => {
    heads.set("releases", 2000);

    await clearStream(session, "releases");

    // 199 deletes plus the head write is the 200 a commit takes.
    const cuts = vi.mocked(tamperTruncate).mock.calls.map((call) => call[2]);
    expect(cuts.slice(0, 3)).toEqual([1801, 1602, 1403]);
    expect(cuts.at(-1)).toBe(1);
    expect(cuts).toHaveLength(11);
    expect(heads.get("releases")).toBe(1);
  });

  test("cuts a short stream back in one step", async () => {
    heads.set("releases", 100);

    await clearStream(session, "releases");

    expect(tamperTruncate).toHaveBeenCalledTimes(1);
    expect(tamperTruncate).toHaveBeenCalledWith(session, "releases", 1);
  });

  test("leaves a stream with one event, or none, alone", async () => {
    heads.set("releases", 1);

    await clearStream(session, "releases");
    await clearStream(session, "never-published");

    expect(tamperTruncate).not.toHaveBeenCalled();
  });
});

describe("measureRecovery", () => {
  /** Dependencies whose samples take the given times. */
  function fakeDeps(rebuildMs: number[], restartMs: number[]) {
    const calls: string[] = [];
    const deps: RecoveryDeps = {
      async rebuilds(size, samples) {
        calls.push(`rebuilds ${size} x${samples}`);
        return rebuildMs.map((ms) => ({ ms, missing: 0, extra: 0 }));
      },
      async restart(size, sample) {
        calls.push(`restart ${size} #${sample}`);
        return { ms: restartMs[sample - 1] ?? 0, missing: 0, extra: 0 };
      },
    };
    return { deps, calls };
  }

  test("reports the median and 95th percentile of each path", async () => {
    const { deps, calls } = fakeDeps([30, 10, 20], [900, 700, 800]);

    const outcome = await measureRecovery(deps, 100, 3);

    expect(outcome).toEqual({
      counts: { events: 100, samples: 3, missing: 0, extra: 0 },
      timingsMs: {
        recoveryP50: 20,
        recoveryP95: 30,
        restartP50: 800,
        restartP95: 900,
      },
    });
    expect(outcome.verdict).toBeUndefined();
    // Every rebuild is taken before the first restart adds to the repo.
    expect(calls).toEqual([
      "rebuilds 100 x3",
      "restart 100 #1",
      "restart 100 #2",
      "restart 100 #3",
    ]);
  });

  test("adds up missing and extra events over both paths", async () => {
    const { deps } = fakeDeps([10], [500]);
    deps.rebuilds = async () => [{ ms: 10, missing: 2, extra: 1 }];
    deps.restart = async () => ({ ms: 500, missing: 3, extra: 0 });

    expect((await measureRecovery(deps, 100, 1)).counts).toMatchObject({
      missing: 5,
      extra: 1,
    });
  });

  test("takes ten samples of each by default", async () => {
    const { deps, calls } = fakeDeps([], []);

    await measureRecovery(deps, 100);

    expect(SAMPLES).toBe(10);
    expect(calls[0]).toBe("rebuilds 100 x10");
    expect(calls).toHaveLength(11);
  });
});

describe("stackDeps", () => {
  test("publishes the workload once, then rebuilds a fresh in-memory view each time", async () => {
    const realLog = vi.spyOn(console, "log");
    // The publisher reports each event; the scenario keeps that quiet.
    vi.mocked(runPublish).mockImplementation(async (_args, options) => {
      options?.log?.("published releases seq=1 cid=cid1");
      return events(4);
    });
    stack.view = events(4);

    const samples = await stackDeps(env).rebuilds(4, 3);

    expect(runPublish).toHaveBeenCalledTimes(1);
    expect(runPublish).toHaveBeenCalledWith(
      { stream: "releases", seed: 1, count: 4 },
      expect.anything(),
    );
    expect(rebuildFromSnapshot).toHaveBeenCalledTimes(3);
    expect(ConsumerStore).toHaveBeenCalledTimes(3);
    expect(stack.stores.map((store) => store.path)).toEqual([
      ":memory:",
      ":memory:",
      ":memory:",
    ]);
    expect(stack.stores.every((store) => store.closed)).toBe(true);
    for (const sample of samples) {
      expect(sample).toMatchObject({ missing: 0, extra: 0 });
      expect(sample.ms).toBeGreaterThanOrEqual(0);
    }
    expect(realLog).not.toHaveBeenCalled();
    realLog.mockRestore();
  });

  test("clears the workload after the rebuilds, so the restarts start from a small repo", async () => {
    vi.mocked(runPublish).mockResolvedValue(events(4));
    stack.view = events(4);
    heads.set("releases", 4);

    await stackDeps(env).rebuilds(4, 2);

    // Not before: every rebuild has to see the whole workload.
    const lastRebuild = Math.max(
      ...vi.mocked(rebuildFromSnapshot).mock.invocationCallOrder,
    );
    const firstCut = Math.min(
      ...vi.mocked(tamperTruncate).mock.invocationCallOrder,
    );
    expect(firstCut).toBeGreaterThan(lastRebuild);
    expect(heads.get("releases")).toBe(1);
  });

  test("compares each rebuilt view with what was published", async () => {
    vi.mocked(runPublish).mockResolvedValue(events(4));
    stack.view = [...events(3), { seq: 9, cid: "other" }];

    const [sample] = await stackDeps(env).rebuilds(4, 1);

    expect(sample).toMatchObject({ missing: 1, extra: 1 });
  });

  test("closes the view when a rebuild fails", async () => {
    vi.mocked(runPublish).mockResolvedValue(events(2));
    vi.mocked(rebuildFromSnapshot).mockRejectedValueOnce(
      new Error("snapshot failed"),
    );

    await expect(stackDeps(env).rebuilds(2, 1)).rejects.toThrow(
      "snapshot failed",
    );
    expect(stack.stores[0]?.closed).toBe(true);
  });

  test("restarts with half the events before the kill and half while down", async () => {
    vi.mocked(runCrashRecovery).mockResolvedValue({
      published: 2000,
      atKill: 3,
      restartMs: 4321,
      missing: 1,
      extra: 0,
    });

    heads.set("restart7", 2000);

    const sample = await stackDeps(env).restart(2000, 7);

    expect(sample).toEqual({ ms: 4321, missing: 1, extra: 0 });
    expect(runCrashRecovery).toHaveBeenCalledWith(env, {
      stream: "restart7",
      seed: 1,
      batch: 1000,
      // A thousand events to replay get longer than the default 15 s.
      catchUpTimeoutMs: 300_000,
    });
    // Its stream is cut back afterwards, for the next sample's sake.
    expect(heads.get("restart7")).toBe(1);
  });

  test("keeps the default catch-up time for a small batch", async () => {
    vi.mocked(runCrashRecovery).mockResolvedValue({
      published: 100,
      atKill: 1,
      restartMs: 900,
      missing: 0,
      extra: 0,
    });

    await stackDeps(env).restart(100, 1);

    expect(runCrashRecovery).toHaveBeenCalledWith(
      env,
      expect.objectContaining({ batch: 50, catchUpTimeoutMs: 15_000 }),
    );
  });
});

describe("the scenarios", () => {
  test("there is one per size, each predicting counts and no verdict", async () => {
    expect(SIZES).toEqual([100, 2000]);
    expect(recoveryMeasurements.map((scenario) => scenario.name)).toEqual([
      "recovery-100",
      "recovery-2000",
    ]);
    for (const scenario of recoveryMeasurements) {
      expect(scenario.expected).toBeUndefined();
      expect(scenario.expectedCounts).toEqual({ missing: 0, extra: 0 });
      expect(await scenario.unavailable?.("A0")).toBeUndefined();
      expect(await scenario.unavailable?.("A1")).toBeUndefined();
      expect(await scenario.unavailable?.("S0")).toMatch(/runs in A0 or A1/);
      expect(await scenario.unavailable?.("S1")).toMatch(/runs in A0 or A1/);
    }
  });

  test("a run measures its own size against the local stack", async () => {
    vi.mocked(runPublish).mockResolvedValue(events(100));
    stack.view = events(100);
    vi.mocked(runCrashRecovery).mockResolvedValue({
      published: 100,
      atKill: 1,
      restartMs: 900,
      missing: 0,
      extra: 0,
    });

    const outcome = await recoveryMeasurements[0]!.run({
      config: "A0",
      run: 1,
      runId: "run",
    });

    expect(outcome.counts).toEqual({
      events: 100,
      samples: 10,
      missing: 0,
      extra: 0,
    });
    expect(outcome.timingsMs).toMatchObject({
      restartP50: 900,
      restartP95: 900,
    });
    expect(runCrashRecovery).toHaveBeenCalledTimes(10);
    expect(rebuildFromSnapshot).toHaveBeenCalledTimes(10);
  });
});
