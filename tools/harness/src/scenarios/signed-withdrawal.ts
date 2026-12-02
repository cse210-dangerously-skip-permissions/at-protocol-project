import { labScenario, WORKLOAD } from "./lab.js";

/**
 * The control: the publisher withdraws seq 2 the legitimate way, by
 * appending a signed `withdraw` event. History only grows, so the witness
 * must not flag it (ADR-007).
 */
export const signedWithdrawal = labScenario({
  name: "signed-withdrawal",
  expected: {
    S0: { verdict: "accept", reason: "no-witness" },
    S1: { verdict: "accept", reason: "extends-witness" },
    A0: { verdict: "accept", reason: "no-witness" },
    A1: { verdict: "accept", reason: "extends-witness" },
  },
  async steps(lab) {
    await lab.startWitness();
    await lab.publish(WORKLOAD.events);
    await lab.withdraw(2);
  },
});
