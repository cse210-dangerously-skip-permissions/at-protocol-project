import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadLocalEnv } from "@trustlab/contracts";
import { runPublish } from "@trustlab/publisher";
import { runScenario, type Scenario } from "./runner.js";
import { runCrashRecovery } from "./scenarios/crash-recovery.js";

const require = createRequire(import.meta.url);

/** Run a repository test CLI with its output visible and local stack skips disabled. */
function runTest(cli: string, ...args: string[]): void {
  execFileSync(process.execPath, [cli, ...args], {
    env: { ...process.env, CI: "1" },
    stdio: "inherit",
  });
}

const steps = [
  {
    name: "publish custom events",
    async check() {
      const events = await runPublish({ stream: "gate", count: 2, seed: 53 });
      assert.deepEqual(
        events.map((event) => event.seq),
        [1, 2],
      );
    },
  },
  {
    name: "receive verified commits",
    check() {
      runTest(
        join(
          dirname(require.resolve("@playwright/test/package.json")),
          "cli.js",
        ),
        "test",
        "e2e/publish-verify.spec.ts",
        "--retries=0",
        "--reporter=list",
      );
    },
  },
  {
    name: "recover the reference view after a crash",
    async check() {
      const { published, missing, extra } = await runCrashRecovery(
        loadLocalEnv(),
        {
          stream: "gaterecovery",
          seed: 53,
        },
      );
      assert.ok(published > 0, "the recovery workload must publish events");
      assert.deepEqual({ missing, extra }, { missing: 0, extra: 0 });
    },
  },
  {
    name: "reject every tampered fixture",
    check() {
      runTest(
        join(dirname(require.resolve("vitest/package.json")), "vitest.mjs"),
        "run",
        "packages/auditor/src/commit-fixtures.test.ts",
      );
    },
  },
];

/** Run all four checks even if an earlier one fails. Record failures for the final exit status. */
const gate: Scenario = {
  name: "week-1-gate",
  async run({ run }) {
    let failed = 0;
    for (const [i, step] of steps.entries()) {
      const label = `run ${run}/3 step ${i + 1}/4 ${step.name}`;
      try {
        await step.check();
        console.log(`PASS ${label}`);
      } catch (error) {
        console.error(`FAIL ${label}`, error);
        failed++;
      }
    }
    return { counts: { failed } };
  },
};

/** Return a failing exit code if any check failed in any repetition. */
export async function runGate(): Promise<number> {
  const rows = await runScenario(gate, { config: "A0", runs: 3 });
  return rows.some((row) => row.outcome.counts?.failed !== 0) ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await runGate();
}
