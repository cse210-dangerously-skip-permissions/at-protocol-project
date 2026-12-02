import type { Verdict } from "@trustlab/contracts";
import {
  type ExpectedVerdict,
  isConfig,
  listScenarios,
  type RunContext,
  runScenario,
  ScenarioSkippedError,
} from "./runner.js";

/** How one run, or one skipped cell, compares with ADR-007. */
export type SuiteStatus = "match" | "mismatch" | "unpredicted" | "skipped";

/** One line of the suite's table. */
export interface SuiteRow {
  scenario: string;
  config: RunContext["config"];
  /** The run number, or `undefined` for a skipped cell. */
  run?: number;
  expected?: ExpectedVerdict;
  actual?: Verdict;
  /** The counts a passing run reports, for scenarios that measure instead of audit. */
  expectedCounts?: Record<string, number>;
  /** The counts the run reported. */
  counts?: Record<string, number>;
  status: SuiteStatus;
  /** Why the cell was skipped. */
  skipped?: string;
}

/**
 * Turn `--scenario` into scenario names. `all` is every scenario with a
 * prediction, in ADR-007's order; otherwise a comma-separated list.
 *
 * @param value - The option's value, such as `all` or `truncation,smoke`.
 * @returns The names, checked before any stack is reset.
 * @throws Error for an unknown name.
 */
export function selectScenarios(value: string): string[] {
  const known = listScenarios();
  if (value === "all") {
    return known
      .filter((scenario) => scenario.expected !== undefined)
      .map((scenario) => scenario.name);
  }
  const names = value.split(",").map((name) => name.trim());
  const unknown = names.find(
    (name) => !known.some((scenario) => scenario.name === name),
  );
  if (unknown !== undefined) throw new Error(`Unknown scenario: ${unknown}`);
  return names;
}

/**
 * Turn `--config` into configurations.
 *
 * @param value - A comma-separated list, such as `A0,A1`.
 * @returns The configurations.
 * @throws Error for one that is not A0, A1, S0, or S1.
 */
export function selectConfigs(value: string): RunContext["config"][] {
  return value.split(",").map((config) => {
    const trimmed = config.trim();
    if (!isConfig(trimmed)) {
      throw new Error(`--config must be A0, A1, S0 or S1, got ${trimmed}`);
    }
    return trimmed;
  });
}

/**
 * Run every scenario in every configuration and compare each verdict with
 * the one ADR-007 predicts. A cell that cannot run here is reported as
 * skipped; any other failure stops the suite, as in `runScenario`.
 *
 * @param names - Scenarios to run, from `selectScenarios`.
 * @param configs - Configurations to run each in, from `selectConfigs`.
 * @param runs - Repetitions per scenario and configuration.
 * @returns One row per run, and one per skipped cell, in the order run.
 */
export async function runSuite(
  names: readonly string[],
  configs: readonly RunContext["config"][],
  runs: number,
): Promise<SuiteRow[]> {
  const rows: SuiteRow[] = [];
  for (const scenario of names) {
    const known = listScenarios().find((entry) => entry.name === scenario);
    const expectedCounts = known?.expectedCounts;
    for (const config of configs) {
      const expected = known?.expected?.[config];
      const cell = {
        scenario,
        config,
        ...(expected ? { expected } : {}),
        ...(expectedCounts ? { expectedCounts } : {}),
      };
      let results;
      try {
        results = await runScenario(scenario, { config, runs });
      } catch (error) {
        if (!(error instanceof ScenarioSkippedError)) throw error;
        rows.push({ ...cell, status: "skipped", skipped: error.message });
        continue;
      }
      for (const result of results) {
        const { verdict: actual, counts } = result.outcome;
        rows.push({
          ...cell,
          run: result.run,
          ...(actual ? { actual } : {}),
          ...(counts ? { counts } : {}),
          status: expectedCounts
            ? compareCounts(expectedCounts, counts)
            : compare(expected, actual),
        });
      }
    }
  }
  return rows;
}

/**
 * Compare a verdict with its prediction: the kind and the reason must both
 * match (ADR-007, "Predict only verdicts, not reasons").
 *
 * @param expected - The prediction, if there is one.
 * @param actual - The verdict, if the scenario returned one.
 * @returns How they compare.
 */
function compare(
  expected: ExpectedVerdict | undefined,
  actual: Verdict | undefined,
): SuiteStatus {
  if (expected === undefined) return "unpredicted";
  return actual?.verdict === expected.verdict &&
    actual.reason === expected.reason
    ? "match"
    : "mismatch";
}

/**
 * Compare a run's counts with the ones a passing run reports.
 *
 * @param expected - The counts to match.
 * @param actual - The counts the run reported, if any.
 * @returns `match` if every expected count is equal.
 */
function compareCounts(
  expected: Record<string, number>,
  actual: Record<string, number> | undefined,
): SuiteStatus {
  return Object.entries(expected).every(
    ([key, value]) => actual?.[key] === value,
  )
    ? "match"
    : "mismatch";
}

/**
 * Format the suite's rows as a table of expected against actual verdicts,
 * with a summary line.
 *
 * @param rows - Rows from `runSuite`.
 * @returns The table, ready to print.
 */
export function formatSuite(rows: readonly SuiteRow[]): string {
  const verdict = (v: ExpectedVerdict | undefined) =>
    v === undefined ? "-" : `${v.verdict} (${v.reason})`;
  // Only the counts a scenario expects, so the table stays narrow.
  const counts = (keys: object, values: Record<string, number> | undefined) =>
    Object.keys(keys)
      .map((key) => `${key}=${values?.[key] ?? "-"}`)
      .join(" ");
  const header = ["scenario", "config", "run", "expected", "actual", "result"];
  const body = rows.map((row) => [
    row.scenario,
    row.config,
    row.run === undefined ? "-" : String(row.run),
    row.expectedCounts
      ? counts(row.expectedCounts, row.expectedCounts)
      : verdict(row.expected),
    row.skipped ??
      (row.expectedCounts
        ? counts(row.expectedCounts, row.counts)
        : verdict(row.actual)),
    row.status,
  ]);
  const widths = header.map((title, column) =>
    Math.max(title.length, ...body.map((line) => line[column]?.length ?? 0)),
  );
  const table = [header, ...body].map((line) =>
    line
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join("  ")
      .trimEnd(),
  );
  const count = (status: SuiteStatus) =>
    rows.filter((row) => row.status === status).length;
  const ran = rows.length - count("skipped");
  table.push(
    "",
    `${ran} run(s): ${count("match")} match, ${count("mismatch")} mismatch, ${count("unpredicted")} unpredicted; ${count("skipped")} cell(s) skipped.`,
  );
  return table.join("\n");
}
