import { afterEach, expect, test, vi } from "vitest";
import { type ResultRow, runScenario, ScenarioSkippedError } from "./runner.js";
import {
  formatSuite,
  runSuite,
  selectConfigs,
  selectScenarios,
} from "./suite.js";

vi.mock("./runner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./runner.js")>()),
  runScenario: vi.fn(),
}));

afterEach(() => {
  vi.resetAllMocks();
});

/**
 * A result row with a verdict.
 *
 * @param scenario - Scenario name.
 * @param config - Configuration.
 * @param run - Run number.
 * @param verdict - The verdict, or none.
 * @returns The row.
 */
function row(
  scenario: string,
  config: ResultRow["config"],
  run: number,
  verdict?: ResultRow["outcome"]["verdict"],
): ResultRow {
  return {
    scenario,
    config,
    run,
    runId: `${scenario}-${config}-${run}`,
    startedAt: "2026-11-29T12:00:00.000Z",
    outcome: verdict ? { verdict } : {},
  };
}

test("all selects every scenario with a prediction, in ADR-007's order", () => {
  expect(selectScenarios("all")).toEqual([
    "interior-edit",
    "suffix-rewrite",
    "truncation",
    "rewrite-before-witness",
    "signed-withdrawal",
    "pds-unreachable",
  ]);
  expect(selectScenarios("truncation, smoke")).toEqual(["truncation", "smoke"]);
  expect(() => selectScenarios("truncation,typo")).toThrow(
    "Unknown scenario: typo",
  );
});

test("configurations are a comma-separated list", () => {
  expect(selectConfigs("A0")).toEqual(["A0"]);
  expect(selectConfigs("A0, A1,S0")).toEqual(["A0", "A1", "S0"]);
  expect(() => selectConfigs("A0,Z9")).toThrow("got Z9");
});

test("each run is compared with ADR-007 on both verdict and reason", async () => {
  vi.mocked(runScenario).mockImplementation(async (scenario, { config }) => {
    if (config === "S0") throw new ScenarioSkippedError("needs #84");
    if (scenario === "smoke") return [row("smoke", config, 1)];
    return [
      row("truncation", config, 1, {
        verdict: config === "A0" ? "accept" : "conflict",
        reason: config === "A0" ? "no-witness" : "rewritten",
      }),
      row("truncation", config, 2),
    ];
  });

  const rows = await runSuite(["truncation", "smoke"], ["A0", "A1", "S0"], 2);

  expect(runScenario).toHaveBeenCalledWith("truncation", {
    config: "A0",
    runs: 2,
  });
  expect(rows.map((r) => [r.scenario, r.config, r.run, r.status])).toEqual([
    ["truncation", "A0", 1, "match"],
    // The right kind for the wrong reason is still a mismatch.
    ["truncation", "A0", 2, "mismatch"],
    ["truncation", "A1", 1, "mismatch"],
    ["truncation", "A1", 2, "mismatch"],
    ["truncation", "S0", undefined, "skipped"],
    ["smoke", "A0", 1, "unpredicted"],
    ["smoke", "A1", 1, "unpredicted"],
    ["smoke", "S0", undefined, "skipped"],
  ]);
  expect(rows[4]).toEqual({
    scenario: "truncation",
    config: "S0",
    expected: { verdict: "accept", reason: "no-witness" },
    status: "skipped",
    skipped: "needs #84",
  });
});

test("a failed step stops the suite", async () => {
  vi.mocked(runScenario).mockRejectedValue(new Error("stack:up failed"));
  await expect(runSuite(["truncation"], ["A0"], 1)).rejects.toThrow(
    "stack:up failed",
  );
});

test("the table lines up expected against actual verdicts", () => {
  expect(
    formatSuite([
      {
        scenario: "truncation",
        config: "A1",
        run: 1,
        expected: { verdict: "conflict", reason: "truncated" },
        actual: {
          verdict: "conflict",
          reason: "truncated",
          evidence: { seq: 4 },
        },
        status: "match",
      },
      {
        scenario: "truncation",
        config: "S1",
        expected: { verdict: "conflict", reason: "truncated" },
        status: "skipped",
        skipped: "needs #85",
      },
      { scenario: "smoke", config: "A0", run: 1, status: "unpredicted" },
    ]),
  ).toBe(
    [
      "scenario    config  run  expected              actual                result",
      "truncation  A1      1    conflict (truncated)  conflict (truncated)  match",
      "truncation  S1      -    conflict (truncated)  needs #85             skipped",
      "smoke       A0      1    -                     -                     unpredicted",
      "",
      "2 run(s): 1 match, 0 mismatch, 1 unpredicted; 1 cell(s) skipped.",
    ].join("\n"),
  );
});

test("a scenario with expected counts matches on those counts", async () => {
  vi.mocked(runScenario).mockResolvedValue([
    {
      ...row("crash-recovery", "A0", 1),
      outcome: {
        counts: { missing: 0, duplicates: 0, extra: 0, published: 20 },
      },
    },
    {
      ...row("crash-recovery", "A0", 2),
      outcome: { counts: { missing: 3, duplicates: 0, extra: 0 } },
    },
    row("crash-recovery", "A0", 3),
  ]);

  const rows = await runSuite(["crash-recovery"], ["A0"], 3);

  expect(rows.map((r) => r.status)).toEqual(["match", "mismatch", "mismatch"]);
  expect(formatSuite(rows)).toBe(
    [
      "scenario        config  run  expected                        actual                          result",
      "crash-recovery  A0      1    missing=0 duplicates=0 extra=0  missing=0 duplicates=0 extra=0  match",
      "crash-recovery  A0      2    missing=0 duplicates=0 extra=0  missing=3 duplicates=0 extra=0  mismatch",
      "crash-recovery  A0      3    missing=0 duplicates=0 extra=0  missing=- duplicates=- extra=-  mismatch",
      "",
      "3 run(s): 1 match, 2 mismatch, 0 unpredicted; 0 cell(s) skipped.",
    ].join("\n"),
  );
});
