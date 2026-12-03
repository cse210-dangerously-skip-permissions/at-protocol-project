import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { publishDuringRebuild } from "./publish-during-rebuild.js";

// The scenario's own wiring to the stack, with the publisher and consumer
// replaced: what it asks of them, and that it cleans up after itself.
const stack = vi.hoisted(() => ({
  // Events per stream, as the fake PDS holds them.
  streams: new Map<string, { seq: number; cid: string }[]>(),
  publishCalls: [] as unknown[],
  consumerOptions: [] as {
    onCommit?: (commit: unknown) => void;
    onRebuild?: (rebuilt: { did: string; rev: string }) => void;
    signal?: AbortSignal;
    store: { path: string; closed: boolean };
    allow: (did: string) => boolean;
  }[],
  stopped: 0,
  failStart: false,
  publishNothing: false,
  // Commits the first consumer reports as applied, as soon as it is live.
  appliedOnStart: [] as {
    events: { stream: string; seq: number; cid: string }[];
  }[],
}));

vi.mock("@trustlab/contracts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@trustlab/contracts")>()),
  loadLocalEnv: () => ({ PUBLISHER_DID: "did:plc:publisher" }),
}));
vi.mock("@trustlab/publisher", () => ({
  login: async () => ({ did: "did:plc:publisher" }),
  runPublish: async (
    args: { stream: string; count: number; seed: number },
    options: { log: (line: string) => void },
  ) => {
    stack.publishCalls.push(args);
    options.log("published");
    if (stack.publishNothing) return [];
    const events = stack.streams.get(args.stream) ?? [];
    stack.streams.set(args.stream, events);
    await new Promise((resolve) => setTimeout(resolve, 1));
    const event = { seq: events.length + 1, cid: `cid-${events.length + 1}` };
    events.push(event);
    return [event];
  },
}));
vi.mock("@trustlab/consumer", () => ({
  allowlistFromEnv: () => ({
    allow: (did: string) => did === "did:plc:publisher",
  }),
  ConsumerStore: class {
    closed = false;
    constructor(readonly path: string) {}
    getEvents(_did: string, stream: string) {
      return (stack.streams.get(stream) ?? []).map((event) => ({
        ...event,
        stream,
        record: {},
      }));
    }
    close() {
      this.closed = true;
    }
  },
  startConsumer: async (options: (typeof stack.consumerOptions)[number]) => {
    stack.consumerOptions.push(options);
    if (stack.failStart) throw new Error("snapshot failed");
    // Long enough for a write (1 ms) to land while the consumer starts.
    await new Promise((resolve) => setTimeout(resolve, 8));
    options.onRebuild?.({ did: "did:plc:publisher", rev: "rev" });
    if (stack.consumerOptions.length === 1) {
      for (const commit of stack.appliedOnStart) options.onCommit?.(commit);
    }
    return {
      stop: async () => {
        stack.stopped += 1;
      },
    };
  },
}));

beforeEach(() => {
  stack.streams.clear();
  stack.publishCalls = [];
  stack.consumerOptions = [];
  stack.stopped = 0;
  stack.failStart = false;
  stack.publishNothing = false;
  stack.appliedOnStart = [];
});

afterEach(() => {
  vi.restoreAllMocks();
});

const ctx = { config: "A0", run: 1, runId: "run" } as const;

test("runs ten counted rounds against fresh in-memory consumers and reports the totals", async () => {
  const outcome = await publishDuringRebuild.run(ctx);

  const total = [...stack.streams.values()].reduce((n, l) => n + l.length, 0);
  const starts = stack.consumerOptions.length;
  expect(outcome.counts).toEqual({
    rounds: 10,
    skippedRounds: starts - 10,
    published: total,
    duringCutover: expect.any(Number),
    missing: 0,
    extra: 0,
    duplicates: 0,
  });
  expect(outcome.counts?.duringCutover).toBeGreaterThanOrEqual(10);
  expect([...stack.streams.keys()]).toEqual(
    Array.from({ length: starts }, (_unused, index) => `pdr${index + 1}`),
  );
  // One seeded event at a time, continuing from the head.
  expect(stack.publishCalls[0]).toEqual({ stream: "pdr1", count: 1, seed: 1 });
  // Each consumer is fresh, allowlists the publisher, can be told to give
  // up, and is stopped.
  for (const options of stack.consumerOptions) {
    expect(options.store.path).toBe(":memory:");
    expect(options.store.closed).toBe(true);
    expect(options.allow("did:plc:publisher")).toBe(true);
    expect(options.signal).toBeInstanceOf(AbortSignal);
  }
  expect(stack.stopped).toBe(starts);
});

test("counts an event applied on top of the snapshot, and ignores other streams", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const commit = (stream: string) => ({
    events: [{ stream, seq: 1, cid: "cid-1" }],
  });
  // The fake snapshot holds everything published, so seq 1 is already there.
  stack.appliedOnStart = [
    commit("unrelated"),
    commit("pdr1"),
    commit("unrelated"),
  ];

  const outcome = await publishDuringRebuild.run(ctx);

  // The run completes and reports the count; the runner calls it a mismatch.
  expect(outcome.counts).toMatchObject({ rounds: 10, duplicates: 1 });
  expect(errors).toHaveBeenCalledWith(
    expect.stringMatching(
      /round 1 published=\d+ duringCutover=\d+ missing=0 extra=0 duplicates=1/,
    ),
  );
});

test("closes the store when the consumer cannot start", async () => {
  stack.failStart = true;

  await expect(publishDuringRebuild.run(ctx)).rejects.toThrow(
    "snapshot failed",
  );
  expect(stack.consumerOptions[0]?.store.closed).toBe(true);
  expect(stack.stopped).toBe(0);
});

test("fails if the publisher returns nothing", async () => {
  stack.publishNothing = true;

  await expect(publishDuringRebuild.run(ctx)).rejects.toThrow(
    "pdr1: nothing published",
  );
  expect(stack.consumerOptions).toHaveLength(0);
});
