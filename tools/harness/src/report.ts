import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { metricKeys } from "./metrics.js";
import {
  type ExpectedVerdict,
  isConfig,
  listScenarios,
  type ResultRow,
} from "./runner.js";

/** Scenarios only a witness can catch: ADR-007's detection rate. */
const WITNESS_ONLY = ["suffix-rewrite", "truncation"];
/** Scenarios where any `conflict` is a false one (ADR-007). */
const MUST_NOT_CONFLICT = ["signed-withdrawal", "rewrite-before-witness"];

/**
 * Read every result row from the given results directories, such as
 * `results/2026-12-02`, in the order they were started.
 *
 * @param dirs - Directories the runner wrote, one JSON array per scenario.
 * @returns The rows, oldest first.
 * @throws Error if a file is not an array of result rows.
 */
export async function loadRows(dirs: readonly string[]): Promise<ResultRow[]> {
  const rows: ResultRow[] = [];
  for (const dir of dirs) {
    const files = (await readdir(dir)).filter((file) => file.endsWith(".json"));
    for (const file of files.sort()) {
      const path = join(dir, file);
      const data: unknown = JSON.parse(await readFile(path, "utf8"));
      if (!Array.isArray(data) || !data.every(isResultRow)) {
        throw new Error(`${path} is not an array of result rows`);
      }
      rows.push(...data);
    }
  }
  return rows.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

/**
 * Whether a parsed value has the fields the report reads.
 *
 * @param value - One element of a results file.
 * @returns True for a result row.
 */
function isResultRow(value: unknown): value is ResultRow {
  const row = value as Partial<ResultRow> | null;
  return (
    typeof row === "object" &&
    row !== null &&
    typeof row.scenario === "string" &&
    typeof row.config === "string" &&
    isConfig(row.config) &&
    typeof row.run === "number" &&
    typeof row.runId === "string" &&
    typeof row.startedAt === "string" &&
    typeof row.outcome === "object" &&
    row.outcome !== null
  );
}

/**
 * Export the results run: write every row to `results.csv` and
 * `results.json` in `outDir`, the files kept in git (#97).
 *
 * @param dirs - Results directories, such as `results/2026-12-02`.
 * @param outDir - Where to write the two files, usually `results`.
 * @returns The Markdown summary from `formatReport`, and how many rows.
 * @throws Error if no directory is given or a file is not result rows.
 */
export async function exportResults(
  dirs: readonly string[],
  outDir: string,
): Promise<{ report: string; rows: number }> {
  if (dirs.length === 0) {
    throw new Error("Usage: harness:report <results dir> [<results dir> ...]");
  }
  const rows = await loadRows(dirs);
  await writeFile(join(outDir, "results.csv"), formatCsv(rows));
  await writeFile(
    join(outDir, "results.json"),
    JSON.stringify(rows, null, 2) + "\n",
  );
  return { report: formatReport(rows), rows: rows.length };
}

/** Column names of the per-run CSV, in order. */
const CSV_METRICS = [
  ["recoveryMs", "timingsMs", metricKeys.recovery],
  ["verificationMs", "timingsMs", metricKeys.verification],
  ["checkpoints", "counts", metricKeys.checkpoints],
  ["checkpointsValid", "counts", metricKeys.checkpointsValid],
  ["proofBytesTotal", "counts", metricKeys.proofBytesTotal],
  ["proofBytesMax", "counts", metricKeys.proofBytesMax],
] as const;

/**
 * One CSV line per run, with the prediction next to the result, so failed
 * and mismatched runs stay in the table (ADR-007, Consequences).
 *
 * @param rows - Rows from `loadRows`.
 * @returns The CSV text, with a header line.
 */
export function formatCsv(rows: readonly ResultRow[]): string {
  const header = [
    "scenario",
    "config",
    "run",
    "runId",
    "startedAt",
    "expected",
    "verdict",
    "reason",
    "match",
    ...CSV_METRICS.map(([column]) => column),
  ];
  const lines = rows.map((row) => {
    const expected = expectedFor(row);
    const verdict = row.outcome.verdict;
    return [
      row.scenario,
      row.config,
      String(row.run),
      row.runId,
      row.startedAt,
      expected === undefined ? "" : label(expected),
      verdict?.verdict ?? "",
      verdict?.reason ?? "",
      expected === undefined ? "" : String(matches(expected, verdict)),
      ...CSV_METRICS.map(([, kind, key]) => {
        const value = row.outcome[kind]?.[key];
        return value === undefined ? "" : String(round(value));
      }),
    ].join(",");
  });
  return [header.join(","), ...lines].join("\n") + "\n";
}

/**
 * The results tables in Markdown: each cell's verdicts against ADR-007's
 * prediction, the witness-claim counts, and the overhead measurements.
 *
 * @param rows - Rows from `loadRows`.
 * @returns The Markdown.
 */
export function formatReport(rows: readonly ResultRow[]): string {
  const configs = ["S0", "S1", "A0", "A1"] as const;
  const names = listScenarios()
    .filter((scenario) => scenario.expected !== undefined)
    .map((scenario) => scenario.name);
  const cell = (scenario: string, config: string) =>
    rows.filter((row) => row.scenario === scenario && row.config === config);

  const verdicts = [
    "| Scenario | " + configs.join(" | ") + " |",
    "| --- | " + configs.map(() => "---").join(" | ") + " |",
    ...names.map((scenario) => {
      const cells = configs.map((config) => {
        const runs = cell(scenario, config);
        if (runs.length === 0) return "not run";
        const expected = expectedFor(runs[0]!);
        const matched = runs.filter(
          (row) =>
            expected !== undefined && matches(expected, row.outcome.verdict),
        ).length;
        const seen = [
          ...new Set(
            runs.map((row) =>
              row.outcome.verdict ? label(row.outcome.verdict) : "none",
            ),
          ),
        ];
        return `${seen.join(", ")} ${matched}/${runs.length}`;
      });
      return `| \`${scenario}\` | ${cells.join(" | ")} |`;
    }),
  ];

  const counted = (scenarios: string[], config: string) => {
    const runs = rows.filter(
      (row) => scenarios.includes(row.scenario) && row.config === config,
    );
    const conflicts = runs.filter(
      (row) => row.outcome.verdict?.verdict === "conflict",
    ).length;
    return `${conflicts}/${runs.length}`;
  };
  const claim = [
    "| Measurement | " + configs.join(" | ") + " |",
    "| --- | " + configs.map(() => "---").join(" | ") + " |",
    `| Witness detection (\`conflict\` on ${WITNESS_ONLY.map((s) => `\`${s}\``).join(", ")}) | ${configs.map((c) => counted(WITNESS_ONLY, c)).join(" | ")} |`,
    `| False conflicts (\`conflict\` on ${MUST_NOT_CONFLICT.map((s) => `\`${s}\``).join(", ")}) | ${configs.map((c) => counted(MUST_NOT_CONFLICT, c)).join(" | ")} |`,
  ];

  const inConfig = (config: string) =>
    rows.filter((row) => row.config === config);
  const perCheckpoint = (key: string, kind: "counts" | "timingsMs") =>
    configs.map((config) => {
      const values = inConfig(config).flatMap((row) => {
        const n = row.outcome.counts?.[metricKeys.checkpoints] ?? 0;
        const value = row.outcome[kind]?.[key];
        return n > 0 && value !== undefined ? [value / n] : [];
      });
      return values.length === 0 ? "–" : String(round(median(values)));
    });
  const recovery = configs.map((config) => {
    const values = inConfig(config).flatMap((row) => {
      const value = row.outcome.timingsMs?.[metricKeys.recovery];
      return value === undefined ? [] : [value];
    });
    return values.length === 0
      ? "–"
      : `${round(percentile(values, 0.95))} (median ${round(median(values))})`;
  });
  const valid = configs.map((config) => {
    let total = 0;
    let ok = 0;
    for (const row of inConfig(config)) {
      total += row.outcome.counts?.[metricKeys.checkpoints] ?? 0;
      ok += row.outcome.counts?.[metricKeys.checkpointsValid] ?? 0;
    }
    return `${ok}/${total}`;
  });
  const overhead = [
    "| Measurement | " + configs.join(" | ") + " |",
    "| --- | " + configs.map(() => "---").join(" | ") + " |",
    `| Proof bytes per checkpoint, median | ${perCheckpoint(metricKeys.proofBytesTotal, "counts").join(" | ")} |`,
    `| Verification ms per checkpoint, median | ${perCheckpoint(metricKeys.verification, "timingsMs").join(" | ")} |`,
    `| Rebuild ms (\`recovery\`), p95 | ${recovery.join(" | ")} |`,
    `| Checkpoints verified | ${valid.join(" | ")} |`,
  ];

  return [
    "### Verdicts",
    "",
    "Each cell lists the verdicts seen and how many runs matched ADR-007's prediction.",
    "",
    ...verdicts,
    "",
    "### Witness claim",
    "",
    ...claim,
    "",
    "### Overhead",
    "",
    "Medians and p95 are over every run in the configuration that has the measurement. p95 uses the nearest rank.",
    "",
    ...overhead,
    "",
  ].join("\n");
}

/** The prediction for a row's scenario and configuration, if there is one. */
function expectedFor(row: ResultRow): ExpectedVerdict | undefined {
  return listScenarios().find((scenario) => scenario.name === row.scenario)
    ?.expected?.[row.config];
}

/** Whether a verdict has the predicted kind and reason. */
function matches(
  expected: ExpectedVerdict,
  actual: ExpectedVerdict | undefined,
): boolean {
  return (
    actual?.verdict === expected.verdict && actual.reason === expected.reason
  );
}

/** A verdict as `kind (reason)`. */
function label(verdict: ExpectedVerdict): string {
  return `${verdict.verdict} (${verdict.reason})`;
}

/** Round to two decimals. */
function round(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * The median of a non-empty list.
 *
 * @param values - The numbers.
 * @returns The middle value, or the mean of the two middle values.
 */
export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * A nearest-rank percentile of a non-empty list.
 *
 * @param values - The numbers.
 * @param p - The fraction, such as 0.95.
 * @returns The smallest value with at least `p` of the list at or below it.
 */
export function percentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil(p * sorted.length));
  return sorted[rank - 1]!;
}
