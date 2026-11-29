import { parseArgs } from "node:util";
import {
  formatSuite,
  runSuite,
  selectConfigs,
  selectScenarios,
} from "./suite.js";

try {
  const { values } = parseArgs({
    options: {
      scenario: { type: "string" },
      runs: { type: "string", default: "1" },
      config: { type: "string", default: "A0" },
    },
  });
  if (!values.scenario) throw new Error("--scenario is required");
  // Both are checked before any stack is reset.
  const names = selectScenarios(values.scenario);
  const configs = selectConfigs(values.config);
  const rows = await runSuite(names, configs, Number(values.runs));
  console.log(formatSuite(rows));
  console.log("Results are in results/.");
  if (rows.some((row) => row.status === "mismatch")) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
