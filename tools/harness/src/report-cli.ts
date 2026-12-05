import { exportResults } from "./report.js";

// Usage: npm run harness:report -- results/2026-12-02 [results/2026-12-03 ...]
// Writes every run to results/results.csv and results/results.json, the
// files kept in git, and prints the summary tables as Markdown.
try {
  const { report, rows } = await exportResults(
    process.argv.slice(2),
    "results",
  );
  console.log(report);
  console.log(
    `${rows} run(s) written to results/results.csv and results/results.json.`,
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
