import { labScenario, WORKLOAD } from "./lab.js";

/**
 * After the witness has seen the whole stream, the publisher deletes the
 * events after seq 3 and moves the head back. The shorter chain is valid on
 * its own; only the witness saw the higher head (ADR-007).
 */
export const truncation = labScenario({
  name: "truncation",
  expected: {
    S0: { verdict: "accept", reason: "no-witness" },
    S1: { verdict: "conflict", reason: "truncated" },
    A0: { verdict: "accept", reason: "no-witness" },
    A1: { verdict: "conflict", reason: "truncated" },
  },
  async steps(lab) {
    await lab.startWitness();
    await lab.publish(WORKLOAD.events);
    await lab.truncate(3);
  },
});
