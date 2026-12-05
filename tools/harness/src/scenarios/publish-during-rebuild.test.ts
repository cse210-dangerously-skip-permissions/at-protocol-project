import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  compareView,
  publishDuringRebuild,
  ROUNDS,
  type RoundDeps,
  runRound,
  runRounds,
  type SeqCid,
} from "./publish-during-rebuild.js";

// Start each consumer as a write begins, so the timing is the same every run.
const LIMITS = { before: 3, after: 3, timeoutMs: 300, phase: () => 0 };

/** Events 1 to `count`, as the publisher returns them. */
function events(count: number): SeqCid[] {
  return Array.from({ length: count }, (_unused, index) => ({
    seq: index + 1,
    cid: `cid-${index + 1}`,
  }));
}

/** How a fake consumer behaves, given everything published so far. */
interface FakeConsumer {
  /** How long it takes to go live. Writes take 1 ms, so 8 lets some land. */
  startMs?: number;
  /** What its view holds. Defaults to everything published. */
  view?: (published: SeqCid[]) => SeqCid[];
  /** What its last snapshot held. Defaults to everything published at start. */
  snapshot?: (published: SeqCid[]) => SeqCid[];
  /** What it reports as applied once live. Defaults to nothing. */
  applied?: (published: SeqCid[]) => SeqCid[];
}

/**
 * A fake stack: a publisher that counts up, one write per millisecond, and
 * a consumer that behaves as told.
 *
 * @param consumer - How every consumer behaves, or one entry per start.
 * @returns The dependencies, and what they recorded.
 */
function fakeStack(consumer: FakeConsumer | FakeConsumer[] = {}) {
  const published = new Map<string, SeqCid[]>();
  const log: string[] = [];
  const signals: AbortSignal[] = [];
  // How many events each stream had when its consumer went live.
  const liveAt = new Map<string, number>();
  let starts = 0;
  const deps: RoundDeps = {
    async publish(stream) {
      const list = published.get(stream) ?? [];
      published.set(stream, list);
      await sleep(1);
      const event = { seq: list.length + 1, cid: `cid-${list.length + 1}` };
      list.push(event);
      return event;
    },
    async startConsumer(stream, hooks, signal) {
      const behaviour = Array.isArray(consumer)
        ? (consumer[starts] ?? consumer[consumer.length - 1] ?? {})
        : consumer;
      starts += 1;
      signals.push(signal);
      const now = () => [...(published.get(stream) ?? [])];
      log.push(`start ${stream} at ${now().length}`);
      if (behaviour.startMs !== 0) await sleep(behaviour.startMs ?? 8);
      hooks.onSnapshot((behaviour.snapshot ?? ((all) => all))(now()));
      for (const event of behaviour.applied?.(now()) ?? []) {
        hooks.onApplied(event);
      }
      liveAt.set(stream, now().length);
      return {
        view: () => (behaviour.view ?? ((all) => all))(now()),
        stop: async () => {
          log.push(`stop ${stream}`);
        },
      };
    },
  };
  return { deps, log, published, signals, liveAt };
}

/** How many timers are keeping the process alive. */
function activeTimers(): number {
  return process.getActiveResourcesInfo().filter((kind) => kind === "Timeout")
    .length;
}

describe("compareView", () => {
  test("is all zero when the view holds exactly what was published", () => {
    expect(compareView(events(4), events(4), [], events(2))).toEqual({
      missing: 0,
      extra: 0,
      duplicates: 0,
    });
  });

  test("counts a published event the view lacks", () => {
    const view = events(4).filter((event) => event.seq !== 3);
    expect(compareView(events(4), view, [], []).missing).toBe(1);
  });

  test("counts an event held under another CID as both missing and extra", () => {
    const view = events(3).map((event) =>
      event.seq === 2 ? { seq: 2, cid: "other" } : event,
    );
    expect(compareView(events(3), view, [], [])).toEqual({
      missing: 1,
      extra: 1,
      duplicates: 0,
    });
  });

  test("counts an event that was never published", () => {
    expect(compareView(events(2), events(3), [], []).extra).toBe(1);
  });

  test("counts an event that two applied commits carried", () => {
    const applied = [...events(3), { seq: 2, cid: "cid-2" }];
    expect(compareView(events(3), events(3), applied, []).duplicates).toBe(1);
  });

  test("counts an event applied although the snapshot already held it", () => {
    // The view is keyed by seq, so it still shows seq 2 once, and `applied`
    // holds it once. Only the snapshot shows it was installed twice.
    const applied = [
      { seq: 2, cid: "cid-2" },
      { seq: 3, cid: "cid-3" },
    ];
    expect(compareView(events(3), events(3), applied, events(2))).toEqual({
      missing: 0,
      extra: 0,
      duplicates: 1,
    });
  });

  test("an event the snapshot held and no commit applied is not a repeat", () => {
    const applied = [{ seq: 3, cid: "cid-3" }];
    expect(
      compareView(events(3), events(3), applied, events(2)).duplicates,
    ).toBe(0);
  });

  test("the same seq with different CIDs is not a repeat", () => {
    const applied = [
      { seq: 2, cid: "cid-2" },
      { seq: 2, cid: "other" },
    ];
    const snapshot = [{ seq: 2, cid: "older" }];
    expect(
      compareView(events(3), events(3), applied, snapshot).duplicates,
    ).toBe(0);
  });
});

describe("runRound", () => {
  test("starts the consumer mid-stream, with writes landing while it starts and after", async () => {
    const { deps, log, published } = fakeStack();

    const result = await runRound(deps, "pdra", LIMITS);

    // The consumer started once some history existed.
    const startedAt = Number(/at (\d+)/.exec(log[0] ?? "")?.[1]);
    expect(startedAt).toBeGreaterThanOrEqual(LIMITS.before);
    // Writes finished during its 8 ms start, and more after it was live.
    expect(result.duringCutover).toBeGreaterThan(0);
    expect(result.published).toBeGreaterThanOrEqual(
      startedAt + result.duringCutover + LIMITS.after,
    );
    expect(result.published).toBe(published.get("pdra")?.length);
    expect(result).toMatchObject({ missing: 0, extra: 0, duplicates: 0 });
    expect(result.cutoverMs).toBeGreaterThanOrEqual(0);
    expect(log.at(-1)).toBe("stop pdra");
  });

  test("reports no write during the cutover when the start fits between two", async () => {
    const { deps } = fakeStack({ startMs: 0 });

    const result = await runRound(deps, "pdra", LIMITS);

    expect(result.duringCutover).toBe(0);
    expect(result).toMatchObject({ missing: 0, extra: 0, duplicates: 0 });
  });

  test("reports events the view never got, after waiting for them", async () => {
    const { deps } = fakeStack({ view: (published) => published.slice(0, -2) });

    expect((await runRound(deps, "pdra", LIMITS)).missing).toBe(2);
  });

  test("reports an event the drain applied on top of the snapshot", async () => {
    const { deps } = fakeStack({
      snapshot: (published) => published.slice(0, 2),
      applied: (published) => [published[1]!],
    });

    expect(await runRound(deps, "pdra", LIMITS)).toMatchObject({
      missing: 0,
      extra: 0,
      duplicates: 1,
    });
  });

  test("reports an event applied twice", async () => {
    const { deps } = fakeStack({
      snapshot: () => [],
      applied: (published) => [published[0]!, published[0]!],
    });

    expect((await runRound(deps, "pdra", LIMITS)).duplicates).toBe(1);
  });

  test("a publisher that fails once the consumer is live stops the round and the consumer", async () => {
    const { deps, log } = fakeStack();
    const publish = deps.publish;
    deps.publish = async (stream) => {
      if (log.length > 0) throw new Error("PDS went away");
      return publish(stream);
    };

    await expect(runRound(deps, "pdra", LIMITS)).rejects.toThrow(
      "PDS went away",
    );
    expect(log.at(-1)).toBe("stop pdra");
  });

  test("a publisher that fails before the consumer starts never starts one", async () => {
    const { deps, log } = fakeStack();
    deps.publish = async () => {
      throw new Error("login expired");
    };

    await expect(runRound(deps, "pdra", LIMITS)).rejects.toThrow(
      "login expired",
    );
    expect(log).toEqual([]);
  });

  test("a publisher that rejects with nothing still fails the round", async () => {
    const { deps } = fakeStack();
    deps.publish = () => Promise.reject(undefined);

    await expect(runRound(deps, "pdra", LIMITS)).rejects.toThrow(
      "the publisher failed",
    );
  });

  test("a publisher that never gets going fails the round", async () => {
    const { deps, log } = fakeStack();
    deps.publish = () => new Promise(() => {});

    // The write never settles, and the round must still end.
    await expect(
      runRound(deps, "pdra", { ...LIMITS, timeoutMs: 30 }),
    ).rejects.toThrow(
      "pdra: the publisher stalled before the consumer started, at 0 of 3 events",
    );
    expect(log).toEqual([]);
  });

  test("a write that hangs just before the consumer would start fails the round", async () => {
    const { deps, log } = fakeStack();
    const publish = deps.publish;
    let calls = 0;
    // The first three writes are the warm-up; the fourth never finishes, so
    // no further write begins and the consumer is never started.
    deps.publish = (stream) => {
      calls += 1;
      return calls > LIMITS.before ? new Promise(() => {}) : publish(stream);
    };

    await expect(
      runRound(deps, "pdra", { ...LIMITS, timeoutMs: 30 }),
    ).rejects.toThrow(
      "pdra: the publisher stalled before the consumer started",
    );
    expect(log).toEqual([]);
  });

  test("a write that fails just before the consumer would start fails the round with its error", async () => {
    const { deps, log } = fakeStack();
    const publish = deps.publish;
    let calls = 0;
    deps.publish = async (stream) => {
      calls += 1;
      if (calls > LIMITS.before) throw new Error("PDS went away");
      return publish(stream);
    };

    await expect(
      runRound(deps, "pdra", { ...LIMITS, timeoutMs: 30 }),
    ).rejects.toThrow("PDS went away");
    expect(log).toEqual([]);
  });

  test("a last write that never finishes fails the round", async () => {
    const { deps, log, published, liveAt } = fakeStack();
    const publish = deps.publish;
    // Everything the round needs gets written. The write after that, the
    // one in flight when the round stops the publisher, never finishes.
    deps.publish = (stream) => {
      const live = liveAt.get(stream);
      const enough =
        live !== undefined &&
        (published.get(stream)?.length ?? 0) >= live + LIMITS.after;
      return enough ? new Promise(() => {}) : publish(stream);
    };

    await expect(
      runRound(deps, "pdra", { ...LIMITS, timeoutMs: 40 }),
    ).rejects.toThrow("pdra: the last write did not finish");
    expect(log.at(-1)).toBe("stop pdra");
  });

  test("a publisher that stalls once the consumer is live fails the round", async () => {
    const { deps, log, published } = fakeStack();
    const publish = deps.publish;
    // Writes stop for good as soon as the consumer has started.
    deps.publish = (stream) =>
      log.length > 0 ? new Promise(() => {}) : publish(stream);

    await expect(
      runRound(deps, "pdra", { ...LIMITS, timeoutMs: 40 }),
    ).rejects.toThrow(/pdra: the publisher stalled after the consumer started/);
    // Not a pass with a short stream: at most the write in flight landed
    // after the consumer started, far short of the three required.
    const startedAt = Number(/at (\d+)/.exec(log[0] ?? "")?.[1]);
    expect(published.get("pdra")?.length).toBeLessThanOrEqual(startedAt + 1);
    expect(log.at(-1)).toBe("stop pdra");
  });

  test("a consumer that never comes up fails the round and stops the publisher", async () => {
    const { deps, published, signals } = fakeStack();
    const start = deps.startConsumer;
    deps.startConsumer = (stream, hooks, signal) => {
      void start(stream, hooks, signal);
      return new Promise(() => {});
    };

    await expect(
      runRound(deps, "pdra", { ...LIMITS, timeoutMs: 30 }),
    ).rejects.toThrow("pdra: the consumer did not start within 30 ms");
    // The pending start was told to give up, and the publisher stopped.
    expect(signals[0]?.aborted).toBe(true);
    const count = published.get("pdra")?.length;
    await sleep(10);
    expect(published.get("pdra")?.length).toBe(count);
  });

  test("a consumer that comes up after the deadline is stopped", async () => {
    const { deps, log } = fakeStack({ startMs: 80 });

    await expect(
      runRound(deps, "pdra", { ...LIMITS, timeoutMs: 30 }),
    ).rejects.toThrow(/did not start within/);
    expect(log).not.toContain("stop pdra");

    await sleep(80);
    expect(log.at(-1)).toBe("stop pdra");
  });

  test("a consumer that cannot start stops the publisher", async () => {
    const { deps, published } = fakeStack();
    deps.startConsumer = async () => {
      throw new Error("snapshot failed");
    };

    await expect(runRound(deps, "pdra", LIMITS)).rejects.toThrow(
      "snapshot failed",
    );
    const count = published.get("pdra")?.length;
    await sleep(10);
    expect(published.get("pdra")?.length).toBe(count);
  });

  test("starts the consumer partway through a write, at a random point by default", async () => {
    const { deps, log } = fakeStack();
    const realRandom = Math.random;
    let asked = 0;
    Math.random = () => {
      asked += 1;
      return 0.5;
    };
    try {
      await runRound(deps, "pdra", { before: 3, after: 3, timeoutMs: 300 });
    } finally {
      Math.random = realRandom;
    }

    expect(asked).toBe(1);
    expect(log[0]).toMatch(/^start pdra at \d+$/);
  });

  test("leaves no timer behind, so the command can exit at once", async () => {
    const { deps } = fakeStack();
    const before = activeTimers();

    // A long deadline: every wait in the round finishes well before it.
    await runRound(deps, "pdra", { ...LIMITS, timeoutMs: 60_000 });

    expect(activeTimers()).toBe(before);
  });
});

describe("runRounds", () => {
  let errors: string[];

  beforeEach(() => {
    errors = [];
    vi.spyOn(console, "error").mockImplementation((line: string) => {
      errors.push(line);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("runs each round on its own stream and totals the counts", async () => {
    const { deps, log, published } = fakeStack();

    const outcome = await runRounds(deps, 3, LIMITS);

    expect(log.filter((line) => line.startsWith("start"))).toHaveLength(3);
    expect([...published.keys()]).toEqual(["pdr1", "pdr2", "pdr3"]);
    const total = [...published.values()].reduce((n, l) => n + l.length, 0);
    expect(outcome.counts).toEqual({
      rounds: 3,
      skippedRounds: 0,
      published: total,
      duringCutover: expect.any(Number),
      missing: 0,
      extra: 0,
      duplicates: 0,
    });
    expect(outcome.counts?.duringCutover).toBeGreaterThanOrEqual(3);
    expect(outcome.verdict).toBeUndefined();
    expect(outcome.timingsMs?.cutoverMax).toBeGreaterThanOrEqual(
      outcome.timingsMs?.cutoverMedian ?? Infinity,
    );
  });

  test("a round where no write landed during the cutover does not count, and another replaces it", async () => {
    // The first two consumers start between two writes; the rest take 8 ms.
    const { deps, published } = fakeStack([{ startMs: 0 }, { startMs: 0 }, {}]);

    const outcome = await runRounds(deps, 3, LIMITS);

    expect([...published.keys()]).toEqual([
      "pdr1",
      "pdr2",
      "pdr3",
      "pdr4",
      "pdr5",
    ]);
    expect(outcome.counts).toMatchObject({ rounds: 3, skippedRounds: 2 });
  });

  test("reports fewer rounds, and says why, if too few ever meet the race", async () => {
    const { deps } = fakeStack({ startMs: 0 });

    const outcome = await runRounds(deps, 2, LIMITS);

    // Six were run, none counted: `rounds` is what the runner checks.
    expect(outcome.counts).toMatchObject({
      rounds: 0,
      skippedRounds: 6,
      missing: 0,
      extra: 0,
      duplicates: 0,
    });
    expect(errors).toEqual([
      "publish-during-rebuild: only 0 of 6 rounds had a write finish during the cutover, and 2 are needed",
    ]);
  });

  test("totals what a short view lacks, names the round, and still runs the rest", async () => {
    const { deps, log } = fakeStack([
      {},
      { view: (published) => published.slice(1) },
      {},
    ]);

    const outcome = await runRounds(deps, 3, LIMITS);

    expect(outcome.counts).toMatchObject({
      rounds: 3,
      missing: 1,
      extra: 0,
      duplicates: 0,
    });
    expect(errors).toEqual([
      expect.stringMatching(
        /^publish-during-rebuild: round 2 published=\d+ duringCutover=\d+ missing=1 extra=0 duplicates=0$/,
      ),
    ]);
    // A failing round does not stop the ones after it.
    expect(log.filter((line) => line.startsWith("start"))).toHaveLength(3);
  });

  test("a round that does not count still adds what its view got wrong", async () => {
    const { deps } = fakeStack([
      { startMs: 0, view: (published) => published.slice(1) },
      {},
    ]);

    const outcome = await runRounds(deps, 1, LIMITS);

    expect(outcome.counts).toMatchObject({
      rounds: 1,
      skippedRounds: 1,
      missing: 1,
    });
    expect(errors[0]).toMatch(
      /round 1 published=\d+ duringCutover=0 missing=1/,
    );
  });

  test("adds up duplicates over the rounds", async () => {
    const { deps } = fakeStack({
      snapshot: (published) => published.slice(0, 2),
      applied: (published) => [published[1]!],
    });

    expect((await runRounds(deps, 2, LIMITS)).counts?.duplicates).toBe(2);
  });

  test("with no rounds there is nothing to time", async () => {
    const { deps } = fakeStack();

    expect(await runRounds(deps, 0, LIMITS)).toEqual({
      counts: {
        rounds: 0,
        skippedRounds: 0,
        published: 0,
        duringCutover: 0,
        missing: 0,
        extra: 0,
        duplicates: 0,
      },
      timingsMs: { cutoverMedian: 0, cutoverMax: 0 },
    });
  });

  test("needs ten counted rounds by default", () => {
    expect(ROUNDS).toBe(10);
  });
});

describe("the scenario", () => {
  test("runs on AT only, and predicts counts where the suite predicts a verdict", async () => {
    expect(publishDuringRebuild.name).toBe("publish-during-rebuild");
    expect(publishDuringRebuild.expected).toBeUndefined();
    expect(publishDuringRebuild.expectedCounts).toEqual({
      rounds: ROUNDS,
      missing: 0,
      extra: 0,
      duplicates: 0,
    });
    expect(await publishDuringRebuild.unavailable?.("A0")).toBeUndefined();
    expect(await publishDuringRebuild.unavailable?.("A1")).toBeUndefined();
    for (const config of ["S0", "S1"] as const) {
      expect(await publishDuringRebuild.unavailable?.(config)).toMatch(
        /runs in A0 or A1/,
      );
    }
  });
});
