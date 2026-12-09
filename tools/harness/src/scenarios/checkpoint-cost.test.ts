import { expect, test, vi } from "vitest";
import type { Lab, LabScenarioDefinition } from "./lab.js";

vi.mock("./lab.js", () => ({
  labScenario: (definition: unknown) => definition,
}));

const { checkpointCostMeasurements, CHECKPOINT_COST_SIZES } =
  await import("./checkpoint-cost.js");

test("measures the two planned repo sizes in A1 only", async () => {
  expect(CHECKPOINT_COST_SIZES).toEqual([100, 2000]);
  expect(checkpointCostMeasurements.map(({ name }) => name)).toEqual([
    "checkpoint-cost-100",
    "checkpoint-cost-2000",
  ]);
  const [small, large] = checkpointCostMeasurements;
  expect(small?.expected).toBeUndefined();
  expect(small?.expectedCounts).toEqual({
    checkpoints: 100,
    checkpointsValid: 100,
  });
  await expect(small?.unavailable?.("A0")).resolves.toContain("A1 only");
  await expect(large?.unavailable?.("A1")).resolves.toBeUndefined();
});

test.each([100, 2000])(
  "publishes %i events after starting the witness",
  async (size) => {
    const scenario = checkpointCostMeasurements.find(
      ({ name }) => name === `checkpoint-cost-${size}`,
    ) as unknown as LabScenarioDefinition;
    const calls: string[] = [];
    const lab = {
      async startWitness() {
        calls.push("startWitness");
      },
      async publish(count: number) {
        calls.push(`publish ${count}`);
        return [];
      },
    } as unknown as Lab;

    await scenario.steps(lab);

    expect(calls).toEqual(["startWitness", `publish ${size}`]);
  },
);
