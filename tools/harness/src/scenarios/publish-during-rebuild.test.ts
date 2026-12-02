import { describe, expect, test } from "vitest";
import {
  compareView,
  publishDuringRebuild,
  ROUNDS,
  type RoundDeps,
  runRound,
  runRounds,
  type SeqCid,
} from "./publish-during-rebuild.js";

const LIMITS = { before: 3, after: 3, timeoutMs: 300 };

/** Events 1 to `count`, as the publisher returns them. */
function events(count: number): SeqCid[] {
  return Array.from({ length: count }, (_unused, index) => ({
    seq: index + 1,
    cid: `cid-${index + 1}`,
  }));
}

/**
 * A fake stack: a publisher that counts up, and a consumer whose view is
 * whatever `view` makes of the events published so far.
 *
 * @param view - What the consumer holds, given everything published.
 * @param applied - What the consumer reports as applied when it starts.
 * @returns The dependencies, and what they recorded.
 */
function fakeStack(
  view: (published: SeqCid[]) => SeqCid[] = (published) => published,
  applied: (published: SeqCid[]) => SeqCid[] = () => [],
) {
  const published = new Map<string, SeqCid[]>();
  const log: string[] = [];
  const deps: RoundDeps = {
    async publish(stream) {
      const list = published.get(stream) ?? [];
      published.set(stream, list);
      await new Promise((resolve) => setTimeout(resolve, 1));
      const event = { seq: list.length + 1, cid: `cid-${list.length + 1}` };
      list.push(event);
      return event;
    },
    async startConsumer(stream, onApplied) {
      log.push(`start ${stream} at ${published.get(stream)?.length ?? 0}`);
      for (const event of applied(published.get(stream) ?? [])) {
        onApplied(event);
      }
      return {
        view: () => view([...(published.get(stream) ?? [])]),
        stop: async () => {
          log.push(`stop ${stream}`);
        },
      };
    },
  };
  return { deps, log, published };
}

describe("compareView", () => {
  test("is all zero when the view holds exactly what was published", () => {
    expect(compareView(events(4), events(4), [])).toEqual({
      missing: 0,
      extra: 0,
      duplicates: 0,
    });
  });

  test("counts a published event the view lacks", () => {
    const view = events(4).filter((event) => event.seq !== 3);
    expect(compareView(events(4), view, []).missing).toBe(1);
  });

  test("counts an event held under another CID as both missing and extra", () => {
    const view = events(3).map((event) =>
      event.seq === 2 ? { seq: 2, cid: "other" } : event,
    );
    expect(compareView(events(3), view, [])).toEqual({
      missing: 1,
      extra: 1,
      duplicates: 0,
    });
  });

  test("counts an event that was never published", () => {
    expect(compareView(events(2), events(3), []).extra).toBe(1);
  });

  test("counts an event that two applied commits carried", () => {
    const applied = [...events(3), { seq: 2, cid: "cid-2" }];
    expect(compareView(events(3), events(3), applied).duplicates).toBe(1);
  });

  test("the same seq with different CIDs in applied commits is not a repeat", () => {
    const applied = [
      { seq: 2, cid: "cid-2" },
      { seq: 2, cid: "other" },
    ];
    expect(compareView(events(3), events(3), applied).duplicates).toBe(0);
  });
});

describe("runRound", () => {
  test("starts the consumer mid-stream and keeps publishing after it is live", async () => {
    const { deps, log, published } = fakeStack();

    const result = await runRound(deps, "pdra", LIMITS);

    // The consumer started once some history existed, and more followed.
    const startedAt = Number(/at (\d+)/.exec(log[0] ?? "")?.[1]);
    expect(startedAt).toBeGreaterThanOrEqual(LIMITS.before);
    expect(result.published).toBeGreaterThanOrEqual(startedAt + LIMITS.after);
    expect(result.published).toBe(published.get("pdra")?.length);
    expect(result).toMatchObject({ missing: 0, extra: 0, duplicates: 0 });
    expect(result.cutoverMs).toBeGreaterThanOrEqual(0);
    expect(log.at(-1)).toBe("stop pdra");
  });

  test("reports events the view never got, after waiting for them", async () => {
    const { deps } = fakeStack((published) => published.slice(0, -2));

    const result = await runRound(deps, "pdra", LIMITS);

    expect(result.missing).toBe(2);
  });

  test("reports an event applied twice", async () => {
    const { deps } = fakeStack(
      (published) => published,
      (published) => [published[0]!, published[0]!],
    );

    expect((await runRound(deps, "pdra", LIMITS)).duplicates).toBe(1);
  });

  test("a publisher that fails stops the round and the consumer", async () => {
    const { deps, log } = fakeStack();
    const publish = deps.publish;
    // Fails once the consumer is live, so there is a consumer to stop.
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

  test("a publisher too slow to build any history fails the round", async () => {
    const { deps, log } = fakeStack();
    deps.publish = () => new Promise(() => {});

    // The publish never settles, and the round must still end.
    await expect(
      runRound(deps, "pdra", { ...LIMITS, timeoutMs: 30 }),
    ).rejects.toThrow(/pdra: the publisher wrote too little to start/);
    expect(log).toEqual([]);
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
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(published.get("pdra")?.length).toBe(count);
  });
});

describe("runRounds", () => {
  test("runs each round on its own stream and totals the counts", async () => {
    const { deps, log, published } = fakeStack();

    const outcome = await runRounds(deps, 3, LIMITS);

    expect(log.filter((line) => line.startsWith("start"))).toHaveLength(3);
    expect([...published.keys()]).toEqual(["pdr1", "pdr2", "pdr3"]);
    const total = [...published.values()].reduce((n, l) => n + l.length, 0);
    expect(outcome.counts).toEqual({
      rounds: 3,
      published: total,
      missing: 0,
      extra: 0,
      duplicates: 0,
    });
    expect(outcome.verdict).toBeUndefined();
    expect(outcome.timingsMs?.cutoverMax).toBeGreaterThanOrEqual(
      outcome.timingsMs?.cutoverMedian ?? Infinity,
    );
  });

  test("fails, naming the round, when one view is short, after running them all", async () => {
    let round = 0;
    const { deps, log } = fakeStack((published) =>
      round === 2 ? published.slice(1) : published,
    );
    const start = deps.startConsumer;
    deps.startConsumer = (stream, onApplied) => {
      round += 1;
      return start(stream, onApplied);
    };

    await expect(runRounds(deps, 3, LIMITS)).rejects.toThrow(
      /1 of 3 rounds lost or repeated events\nround 2: published=\d+ missing=1 extra=0 duplicates=0/,
    );
    // A failing round does not stop the ones after it.
    expect(log.filter((line) => line.startsWith("start"))).toHaveLength(3);
  });

  test("with no rounds there is nothing to time", async () => {
    const { deps } = fakeStack();

    expect(await runRounds(deps, 0, LIMITS)).toEqual({
      counts: { rounds: 0, published: 0, missing: 0, extra: 0, duplicates: 0 },
      timingsMs: { cutoverMedian: 0, cutoverMax: 0 },
    });
  });

  test("runs ten rounds by default", () => {
    expect(ROUNDS).toBe(10);
  });
});

describe("the scenario", () => {
  test("runs on AT only, and predicts no verdict", async () => {
    expect(publishDuringRebuild.name).toBe("publish-during-rebuild");
    expect(publishDuringRebuild.expected).toBeUndefined();
    expect(await publishDuringRebuild.unavailable?.("A0")).toBeUndefined();
    expect(await publishDuringRebuild.unavailable?.("A1")).toBeUndefined();
    for (const config of ["S0", "S1"] as const) {
      expect(await publishDuringRebuild.unavailable?.(config)).toMatch(
        /runs in A0 or A1/,
      );
    }
  });
});
