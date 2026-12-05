import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { loadLocalEnv } from "@trustlab/contracts";
import { listScenarios } from "@trustlab/harness";

// Story #23. The harness unit suite checks these predictions against ADR-007.
for (const scenario of listScenarios()) {
  if (!scenario.expected) continue;

  for (const configs of [
    ["S0", "A0"],
    ["S1", "A1"],
  ] as const) {
    // Compare the two transports with identical stream names and seeded records.
    const runId = randomUUID();
    const stream = "matrix" + runId.replaceAll("-", "").slice(0, 24);
    for (const config of configs) {
      const expected = scenario.expected[config];
      test(`${scenario.name} matches ADR-007 on ${config}`, async () => {
        test.setTimeout(90_000);
        if (!expected)
          throw new Error(
            `Missing prediction for ${scenario.name} on ${config}`,
          );
        if (config.startsWith("A")) await requireStack();
        expect(await scenario.unavailable?.(config)).toBeUndefined();
        const { verdict } = await scenario.run({
          config,
          run: 1,
          runId,
          stream,
        });
        expect(verdict).toMatchObject(expected);
      });
    }
  }
}

/** Require the seeded PDS in CI and skip locally when it is offline. */
async function requireStack(): Promise<void> {
  try {
    const { PDS_URL } = loadLocalEnv();
    if ((await fetch(`${PDS_URL}/xrpc/_health`)).ok) return;
  } catch {
    // A checkout without a seeded stack has no .env.local.
  }
  expect(
    process.env.CI,
    "Start the AT network with npm run stack:up",
  ).toBeFalsy();
  test.skip(true, "Start the AT network with npm run stack:up");
}
