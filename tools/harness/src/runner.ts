import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, rename, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Verdict } from "@trustlab/contracts";
import { runPublish } from "@trustlab/publisher";
import { crashRecovery } from "./scenarios/crash-recovery.js";
import { checkpointCostMeasurements } from "./scenarios/checkpoint-cost.js";
import { recoveryMeasurements } from "./scenarios/recovery-measurements.js";
import { suite } from "./scenarios/index.js";
import { publishDuringRebuild } from "./scenarios/publish-during-rebuild.js";

const configs = ["A0", "A1", "S0", "S1"] as const;

/** Settings for one clean-stack repetition. Run numbers start at one per invocation. */
export interface RunContext {
  config: (typeof configs)[number];
  run: number;
  runId: string;
  /** Fresh stream for an audit scenario on an already seeded stack. */
  stream?: string;
}

/** Measurements produced by one scenario. */
export interface ScenarioOutcome {
  verdict?: Verdict;
  counts?: Record<string, number>;
  timingsMs?: Record<string, number>;
}

/** The part of a verdict ADR-007 predicts: the kind and the reason. */
export type ExpectedVerdict = Pick<Verdict, "verdict" | "reason">;

/** An experiment that executes once against a freshly seeded stack. */
export interface Scenario {
  name: string;
  /** The verdict ADR-007 predicts in each configuration, for scenarios that audit. */
  expected?: Partial<Record<RunContext["config"], ExpectedVerdict>>;
  /** The `counts` a passing run reports, for scenarios that measure instead of audit. */
  expectedCounts?: Record<string, number>;
  /**
   * Why the scenario cannot run in `config` here, or `undefined` when it can.
   * Checked before the stack is reset.
   */
  unavailable?(config: RunContext["config"]): Promise<string | undefined>;
  run(ctx: RunContext): Promise<ScenarioOutcome>;
}

/** Thrown by `runScenario` when a scenario cannot run in a configuration. Nothing was reset. */
export class ScenarioSkippedError extends Error {
  /** @param reason - Why the scenario was skipped. */
  constructor(reason: string) {
    super(reason);
    this.name = "ScenarioSkippedError";
  }
}

/** A completed run as stored in the daily results file. */
export interface ResultRow extends RunContext {
  scenario: string;
  startedAt: string;
  outcome: ScenarioOutcome;
}

/** Check a configuration name before resetting the stack. */
export function isConfig(value: string): value is RunContext["config"] {
  return configs.some((config) => config === value);
}

const scenarios: Scenario[] = [
  {
    name: "smoke",
    /** Publish one deterministic event and measure the publisher operation. */
    async run() {
      const start = performance.now();
      const published = await runPublish({
        stream: "smoke",
        count: 1,
        seed: 1,
      });
      return {
        counts: { published: published.length },
        timingsMs: { publish: performance.now() - start },
      };
    },
  },
  crashRecovery,
  ...checkpointCostMeasurements,
  ...recoveryMeasurements,
  publishDuringRebuild,
  ...suite,
];

/**
 * Every scenario the runner knows: smoke, the recovery checks (crash
 * recovery, the recovery measurements, and publish during rebuild), then the
 * suite in ADR-007's order.
 *
 * @returns The scenarios.
 */
export function listScenarios(): readonly Scenario[] {
  return scenarios;
}

/** Load previous runs for this UTC day, preserving results across invocations. */
async function readRows(path: string): Promise<unknown[]> {
  let data: string;
  try {
    data = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const rows: unknown = JSON.parse(data);
  if (!Array.isArray(rows))
    throw new Error(`Expected a results array in ${path}`);
  return rows;
}

/**
 * Reset and seed the local stack for each repetition, recording each success
 * before continuing.
 *
 * @param requested - A registered scenario name or a standalone scenario.
 * @param opts - The configuration and how many repetitions.
 * @returns The rows written, one per run.
 * @throws ScenarioSkippedError, before anything is reset, if the scenario
 *   cannot run in that configuration.
 */
export async function runScenario(
  requested: string | Scenario,
  opts: { config: RunContext["config"]; runs: number },
): Promise<ResultRow[]> {
  const scenario =
    typeof requested === "string"
      ? scenarios.find((entry) => entry.name === requested)
      : requested;
  if (!scenario) throw new Error(`Unknown scenario: ${requested}`);
  const { name } = scenario;
  if (!isConfig(opts.config))
    throw new Error(`Unknown configuration: ${opts.config}`);
  if (!Number.isSafeInteger(opts.runs) || opts.runs < 1)
    throw new Error("Runs must be a positive integer");
  const skipped = await scenario.unavailable?.(opts.config);
  if (skipped !== undefined) throw new ScenarioSkippedError(skipped);

  const stackScript = fileURLToPath(
    new URL("../../../infra/scripts/stack.mjs", import.meta.url),
  );
  const lock = join("results", ".running");
  await mkdir("results", { recursive: true });
  try {
    await mkdir(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Error(
      `Harness lock exists at ${lock}. Wait for the active run to finish. If it was interrupted, confirm it has stopped before removing the directory.`,
      { cause: error },
    );
  }
  const previousRunId = process.env.RUN_ID;
  try {
    const completed: ResultRow[] = [];
    for (let run = 1; run <= opts.runs; run++) {
      const runId = randomUUID();
      process.env.RUN_ID = runId;
      const startedAt = new Date().toISOString();
      const dir = join("results", startedAt.slice(0, 10));
      const path = join(dir, `${name}.json`);
      const previous = await readRows(path);
      // stack:up seeds the accounts after its health checks pass.
      for (const step of ["reset", "up"]) {
        const child = spawn(process.execPath, [stackScript, step], {
          stdio: "inherit",
        });
        const [code] = await once(child, "close");
        if (code !== 0) throw new Error(`stack:${step} failed (exit ${code})`);
      }
      const ctx = { run, runId, config: opts.config };
      const outcome = await scenario.run(ctx);
      const row = { scenario: name, ...ctx, startedAt, outcome };
      await mkdir(dir, { recursive: true });
      await writeFile(
        path + ".tmp",
        JSON.stringify([...previous, row], null, 2) + "\n",
      );
      await rename(path + ".tmp", path);
      completed.push(row);
    }
    return completed;
  } finally {
    if (previousRunId === undefined) delete process.env.RUN_ID;
    else process.env.RUN_ID = previousRunId;
    await rmdir(lock);
  }
}
