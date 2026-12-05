import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Verdict } from "@trustlab/contracts";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { ResultRow } from "./runner.js";
import {
  exportResults,
  formatCsv,
  formatReport,
  loadRows,
  median,
  percentile,
} from "./report.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "trustlab-report-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/**
 * A result row.
 *
 * @param scenario - Scenario name.
 * @param config - Configuration.
 * @param run - Run number.
 * @param verdict - The verdict.
 * @param outcome - Counts and timings.
 * @returns The row.
 */
function row(
  scenario: string,
  config: ResultRow["config"],
  run: number,
  verdict: Verdict,
  outcome: Omit<ResultRow["outcome"], "verdict"> = {},
): ResultRow {
  return {
    scenario,
    config,
    run,
    runId: `${scenario}-${config}-${run}`,
    startedAt: `2026-12-02T00:00:0${run}.000Z`,
    outcome: { verdict, ...outcome },
  };
}

const rewritten: Verdict = { verdict: "conflict", reason: "rewritten" };
const noWitness: Verdict = { verdict: "accept", reason: "no-witness" };
const extendsWitness: Verdict = {
  verdict: "accept",
  reason: "extends-witness",
};

test("loads every scenario file from each directory, oldest run first", async () => {
  const day1 = join(dir, "2026-12-02");
  const day2 = join(dir, "2026-12-03");
  await mkdir(day1);
  await mkdir(day2);
  const late = {
    ...row("truncation", "A1", 1, rewritten),
    startedAt: "2026-12-03T00:00:00.000Z",
  };
  await writeFile(join(day2, "truncation.json"), JSON.stringify([late]));
  await writeFile(
    join(day1, "suffix-rewrite.json"),
    JSON.stringify([row("suffix-rewrite", "A0", 1, noWitness)]),
  );
  await writeFile(join(day1, "notes.txt"), "ignored");

  const rows = await loadRows([day2, day1]);
  expect(rows.map((r) => r.scenario)).toEqual(["suffix-rewrite", "truncation"]);
});

test("refuses a file that is not result rows", async () => {
  await writeFile(join(dir, "bad.json"), JSON.stringify([{ scenario: 1 }]));
  await expect(loadRows([dir])).rejects.toThrow("bad.json");
  await writeFile(
    join(dir, "bad.json"),
    JSON.stringify([{ ...row("x", "A0", 1, noWitness), config: "B9" }]),
  );
  await expect(loadRows([dir])).rejects.toThrow("not an array of result rows");
});

test("the CSV keeps every run next to its prediction", () => {
  const csv = formatCsv([
    row("suffix-rewrite", "A1", 1, rewritten, {
      counts: {
        checkpoints: 2,
        checkpointsValid: 2,
        proofBytesTotal: 3000,
        proofBytesMax: 1600,
      },
      timingsMs: { recovery: 12.3456, verification: 4 },
    }),
    row("suffix-rewrite", "A0", 1, rewritten),
    row("smoke", "A0", 1, noWitness),
  ]);
  expect(csv.split("\n")).toEqual([
    "scenario,config,run,runId,startedAt,expected,verdict,reason,match,recoveryMs,verificationMs,checkpoints,checkpointsValid,proofBytesTotal,proofBytesMax",
    "suffix-rewrite,A1,1,suffix-rewrite-A1-1,2026-12-02T00:00:01.000Z,conflict (rewritten),conflict,rewritten,true,12.35,4,2,2,3000,1600",
    "suffix-rewrite,A0,1,suffix-rewrite-A0-1,2026-12-02T00:00:01.000Z,accept (no-witness),conflict,rewritten,false,,,,,,",
    "smoke,A0,1,smoke-A0-1,2026-12-02T00:00:01.000Z,,accept,no-witness,,,,,,,",
    "",
  ]);
});

test("the report counts matches, detections, false conflicts, and overhead", () => {
  const report = formatReport([
    row("suffix-rewrite", "A1", 1, rewritten, {
      counts: { checkpoints: 2, checkpointsValid: 2, proofBytesTotal: 3000 },
      timingsMs: { recovery: 10, verification: 6 },
    }),
    row("suffix-rewrite", "A1", 2, noWitness, {
      counts: { checkpoints: 2, checkpointsValid: 1, proofBytesTotal: 2000 },
      timingsMs: { recovery: 30, verification: 2 },
    }),
    row("signed-withdrawal", "A1", 1, extendsWitness),
    row("suffix-rewrite", "A0", 1, noWitness, {
      counts: { checkpoints: 0, checkpointsValid: 0, proofBytesTotal: 0 },
      timingsMs: { recovery: 5, verification: 0 },
    }),
  ]);
  expect(report).toContain(
    "| `suffix-rewrite` | not run | not run | accept (no-witness) 1/1 | conflict (rewritten), accept (no-witness) 1/2 |",
  );
  expect(report).toContain(
    "| `truncation` | not run | not run | not run | not run |",
  );
  expect(report).toMatch(
    /Witness detection .* \| 0\/0 \| 0\/0 \| 0\/1 \| 1\/2 \|/,
  );
  expect(report).toMatch(
    /False conflicts .* \| 0\/0 \| 0\/0 \| 0\/0 \| 0\/1 \|/,
  );
  expect(report).toContain(
    "| Proof bytes per checkpoint, median | – | – | – | 1250 |",
  );
  expect(report).toContain(
    "| Verification ms per checkpoint, median | – | – | – | 2 |",
  );
  expect(report).toContain(
    "| Rebuild ms (`recovery`), p95 | – | – | 5 (median 5) | 30 (median 20) |",
  );
  expect(report).toContain("| Checkpoints verified | 0/0 | 0/0 | 0/0 | 3/4 |");
});

test("median and nearest-rank p95", () => {
  expect(median([3, 1, 2])).toBe(2);
  expect(median([4, 1, 3, 2])).toBe(2.5);
  expect(percentile([1, 2, 3], 0.95)).toBe(3);
  expect(
    percentile(
      Array.from({ length: 20 }, (_, i) => i + 1),
      0.95,
    ),
  ).toBe(19);
  expect(percentile([7], 0.95)).toBe(7);
});

test("exports the CSV and JSON next to each other and returns the report", async () => {
  const day = join(dir, "2026-12-02");
  await mkdir(day);
  const rows = [row("suffix-rewrite", "A1", 1, rewritten)];
  await writeFile(join(day, "suffix-rewrite.json"), JSON.stringify(rows));

  const result = await exportResults([day], dir);
  expect(result.rows).toBe(1);
  expect(result.report).toContain("### Verdicts");
  expect(JSON.parse(await readFile(join(dir, "results.json"), "utf8"))).toEqual(
    rows,
  );
  expect(await readFile(join(dir, "results.csv"), "utf8")).toBe(
    formatCsv(rows),
  );
  await expect(exportResults([], dir)).rejects.toThrow("Usage");
});
