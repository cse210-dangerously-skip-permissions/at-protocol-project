import { labScenario, WORKLOAD } from "./lab.js";

/**
 * The consumer is cut off from the PDS with the fault tool (#56) after the
 * stream is published, while the PDS keeps running. With no chain to check,
 * the answer is `unknown`, with or without a witness (ADR-007). Skipped when
 * the fault tool is missing.
 */
export const pdsUnreachable = labScenario({
  name: "pds-unreachable",
  expected: {
    S0: { verdict: "unknown", reason: "pds-unreachable" },
    S1: { verdict: "unknown", reason: "pds-unreachable" },
    A0: { verdict: "unknown", reason: "pds-unreachable" },
    A1: { verdict: "unknown", reason: "pds-unreachable" },
  },
  needsFault: true,
  async steps(lab) {
    await lab.startWitness();
    await lab.publish(WORKLOAD.events);
    await lab.cutPds();
  },
});
