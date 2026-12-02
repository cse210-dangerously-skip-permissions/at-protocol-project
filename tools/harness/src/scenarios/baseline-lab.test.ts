import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { metricKeys } from "../metrics.js";
import type { RunContext } from "../runner.js";
import { openBaselineLab } from "./baseline-lab.js";
import { suite } from "./index.js";
import { WORKLOAD } from "./lab.js";

// Each run starts its own in-memory signed HTTP server, so the whole suite
// runs here in S0 and S1 without Docker.

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(["S0", "S1"] as const)("%s", (config) => {
  test.each(suite.map((scenario) => [scenario.name, scenario] as const))(
    "%s gives ADR-007's verdict",
    async (_name, scenario) => {
      expect(await scenario.unavailable?.(config)).toBeUndefined();
      const ctx: RunContext = { config, run: 1, runId: "run" };
      const outcome = await scenario.run(ctx);
      expect(outcome.verdict).toMatchObject(scenario.expected?.[config] ?? {});
      // An honest witness's checkpoints all verify.
      expect(outcome.counts?.[metricKeys.checkpointsValid]).toBe(
        outcome.counts?.[metricKeys.checkpoints],
      );
    },
  );
});

test("S0 asks no witness, and S1 audits a checkpoint per head", async () => {
  const [s0, s1] = await Promise.all(
    (["S0", "S1"] as const).map((config) =>
      suite
        .find((scenario) => scenario.name === "signed-withdrawal")
        ?.run({ config, run: 1, runId: "run" }),
    ),
  );
  expect(s0?.counts?.[metricKeys.checkpoints]).toBe(0);
  // The head after the five events, then after the withdrawal.
  expect(s1?.counts?.[metricKeys.checkpoints]).toBe(2);
  expect(s1?.counts?.[metricKeys.proofBytesMax]).toBeGreaterThan(0);
  expect(s1?.timingsMs?.[metricKeys.recovery]).toBeGreaterThan(0);
});

test("a witness started late leaves out the head it found", async () => {
  const lab = await openBaselineLab(WORKLOAD, true);
  try {
    await lab.publish(5);
    await lab.rewrite(3);
    await lab.startWitness();
    await lab.publish(1);
    const outcome = await lab.audit();
    expect(outcome.verdict).toEqual({
      verdict: "accept",
      reason: "extends-witness",
    });
    // Only seq 6, as in A1.
    expect(outcome.counts?.[metricKeys.checkpoints]).toBe(1);
  } finally {
    await lab.close();
  }
});

test("a withdrawal is appended at the next seq", async () => {
  const lab = await openBaselineLab(WORKLOAD, false);
  try {
    const published = await lab.publish(2);
    const withdrawn = await lab.withdraw(1);
    expect(published.map((event) => event.seq)).toEqual([1, 2]);
    expect(withdrawn.seq).toBe(3);
  } finally {
    await lab.close();
  }
});

test("a step that cuts the server makes the audit unknown, and close still works", async () => {
  const lab = await openBaselineLab(WORKLOAD, false);
  await lab.publish(1);
  await lab.cutPds();
  expect((await lab.audit()).verdict).toEqual({
    verdict: "unknown",
    reason: "pds-unreachable",
  });
  expect((await lab.audit()).timingsMs?.[metricKeys.recovery]).toBeUndefined();
  await lab.close();
});

test("withdrawing a seq the stream doesn't have is refused", async () => {
  const lab = await openBaselineLab(WORKLOAD, false);
  try {
    await lab.publish(1);
    await expect(lab.withdraw(4)).rejects.toThrow(RangeError);
  } finally {
    await lab.close();
  }
});
