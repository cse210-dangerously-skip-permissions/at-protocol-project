import type { Scenario } from "../runner.js";
import { labScenario } from "./lab.js";

/** Repo sizes measured, in event records. */
export const CHECKPOINT_COST_SIZES = [100, 2000] as const;

/**
 * Measure checkpoint proof size and offline verification cost at two repo
 * sizes. The existing lab audit records decoded proof bytes per checkpoint
 * and the time spent verifying each checkpoint. This experiment only applies
 * to A1, where checkpoints contain AT repo proofs.
 */
export const checkpointCostMeasurements: readonly Scenario[] =
  CHECKPOINT_COST_SIZES.map((size) => {
    const scenario = labScenario({
      name: `checkpoint-cost-${size}`,
      expected: {
        S0: { verdict: "accept", reason: "extends-witness" },
        S1: { verdict: "accept", reason: "extends-witness" },
        A0: { verdict: "accept", reason: "extends-witness" },
        A1: { verdict: "accept", reason: "extends-witness" },
      },
      async steps(lab) {
        await lab.startWitness();
        await lab.publish(size);
      },
    });

    return {
      ...scenario,
      async unavailable(config) {
        if (config !== "A1") {
          return `checkpoint-cost-${size} measures AT witness proofs, so it runs in A1 only`;
        }
        return scenario.unavailable?.(config);
      },
    };
  });
