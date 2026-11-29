import { labScenario, WORKLOAD } from "./lab.js";

/**
 * The publisher changes one event in the middle of the stream in place. The
 * next event's `prevEventCid` no longer matches, so the chain alone catches
 * it, with or without a witness (ADR-007).
 */
export const interiorEdit = labScenario({
  name: "interior-edit",
  expected: {
    S0: { verdict: "conflict", reason: "broken-link" },
    S1: { verdict: "conflict", reason: "broken-link" },
    A0: { verdict: "conflict", reason: "broken-link" },
    A1: { verdict: "conflict", reason: "broken-link" },
  },
  async steps(lab) {
    await lab.startWitness();
    await lab.publish(WORKLOAD.events);
    await lab.edit(3);
  },
});
