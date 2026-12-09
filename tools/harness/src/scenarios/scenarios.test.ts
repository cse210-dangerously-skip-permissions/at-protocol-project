import { readFileSync } from "node:fs";
import { expect, test, vi } from "vitest";
import type { Scenario } from "../runner.js";
import { suite } from "./index.js";
import type { Lab, LabScenarioDefinition } from "./lab.js";

// Keep each definition as it is written, so its steps can run on a fake lab.
vi.mock("./lab.js", () => ({
  WORKLOAD: { stream: "releases", seed: 1, events: 5 },
  labScenario: (definition: unknown) => definition,
}));

/**
 * The definition behind a suite scenario, as the mock above leaves it.
 *
 * @param scenario - A scenario from the suite.
 * @returns Its definition.
 */
function definitionOf(scenario: Scenario): LabScenarioDefinition {
  return scenario as unknown as LabScenarioDefinition;
}

/**
 * Run a scenario's steps on a lab that only records what it was asked.
 *
 * @param scenario - A scenario from the suite.
 * @returns One entry per step, such as `publish 5`.
 */
async function stepsOf(scenario: Scenario): Promise<string[]> {
  const calls: string[] = [];
  const record =
    (name: string, result?: unknown) =>
    async (...args: unknown[]): Promise<never> => {
      const shown = args.map((arg) =>
        typeof arg === "object" ? JSON.stringify(arg) : String(arg),
      );
      calls.push([name, ...shown].join(" "));
      return result as never;
    };
  const lab: Lab = {
    startWitness: record("startWitness"),
    publish: record("publish"),
    edit: record("edit"),
    rewrite: record("rewrite", { rev: "rewrite-rev" }),
    truncate: record("truncate"),
    withdraw: record("withdraw"),
    cutPds: record("cutPds"),
  };
  await definitionOf(scenario).steps(lab);
  return calls;
}

/**
 * Read ADR-007's predicted verdicts table.
 *
 * @returns Each scenario's name and its S0, S1, A0, and A1 cells, in order.
 */
function adrPredictions(): { name: string; cells: string[] }[] {
  const adr = readFileSync(
    new URL("../../../../docs/adr/0007-predicted-results.md", import.meta.url),
    "utf8",
  );
  const section = adr.slice(adr.indexOf("### Predicted verdicts"));
  return section
    .split("\n")
    .filter((line) => /^\| `[a-z-]+`/.test(line))
    .map((line) => {
      const [name = "", ...cells] = line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim().replaceAll("`", ""));
      return { name: name.split(" ")[0] ?? "", cells: cells.slice(0, 4) };
    });
}

test("the suite has ADR-007's scenarios in its order, with its predictions", () => {
  const predicted = adrPredictions();
  expect(suite.map((scenario) => scenario.name)).toEqual(
    predicted.map((row) => row.name),
  );
  for (const [index, scenario] of suite.entries()) {
    const { expected } = definitionOf(scenario);
    const configs = ["S0", "S1", "A0", "A1"] as const;
    for (const config of configs) {
      expect(expected[config], `${scenario.name} ${config}`).toBeDefined();
    }
    expect(
      configs.map((config) => {
        const prediction = expected[config];
        return prediction === undefined
          ? ""
          : `${prediction.verdict} (${prediction.reason})`;
      }),
      scenario.name,
    ).toEqual(predicted[index]?.cells);
  }
});

test.each([
  ["interior-edit", ["startWitness", "publish 5", "edit 3"]],
  ["suffix-rewrite", ["startWitness", "publish 5", "rewrite 3"]],
  ["truncation", ["startWitness", "publish 5", "truncate 3"]],
  // The witness starts only after the rewrite, and only checkpoints after
  // the rewrite's rev count, so the old CIDs never reach the audit.
  [
    "rewrite-before-witness",
    [
      "publish 5",
      "rewrite 3",
      'startWitness {"after":"rewrite-rev"}',
      "publish 1",
    ],
  ],
  ["signed-withdrawal", ["startWitness", "publish 5", "withdraw 2"]],
  ["pds-unreachable", ["startWitness", "publish 5", "cutPds"]],
])("%s takes its steps in order", async (name, steps) => {
  const scenario = suite.find((entry) => entry.name === name);
  expect(scenario).toBeDefined();
  expect(await stepsOf(scenario as Scenario)).toEqual(steps);
});

test("only pds-unreachable needs the fault tool", () => {
  expect(
    suite
      .filter((scenario) => definitionOf(scenario).needsFault)
      .map((scenario) => scenario.name),
  ).toEqual(["pds-unreachable"]);
});
