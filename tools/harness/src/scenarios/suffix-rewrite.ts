import { labScenario, WORKLOAD } from "./lab.js";

/**
 * After the witness has seen the whole stream, the publisher rewrites every
 * event from seq 3 to the head with valid links. The chain alone accepts it;
 * only the witness's earlier checkpoints show the change (ADR-007).
 */
export const suffixRewrite = labScenario({
  name: "suffix-rewrite",
  expected: {
    S0: { verdict: "accept", reason: "no-witness" },
    S1: { verdict: "conflict", reason: "rewritten" },
    A0: { verdict: "accept", reason: "no-witness" },
    A1: { verdict: "conflict", reason: "rewritten" },
  },
  async steps(lab) {
    await lab.startWitness();
    await lab.publish(WORKLOAD.events);
    await lab.rewrite(3);
  },
});
