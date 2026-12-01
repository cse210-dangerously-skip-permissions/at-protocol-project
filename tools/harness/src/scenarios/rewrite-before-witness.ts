import { labScenario, WORKLOAD } from "./lab.js";

/**
 * The publisher rewrites seqs 3 to 5 before any witness is watching, then
 * publishes one more event once one is. The witness has only seen the
 * rewritten history, so nothing can catch it (ADR-003), and a `conflict`
 * here would mean state leaked between runs (ADR-007). The witness can
 * still be sent commits from just before it connected, including the
 * rewrite, so the audit counts only checkpoints after the rewrite's rev.
 */
export const rewriteBeforeWitness = labScenario({
  name: "rewrite-before-witness",
  expected: {
    S0: { verdict: "accept", reason: "no-witness" },
    S1: { verdict: "accept", reason: "extends-witness" },
    A0: { verdict: "accept", reason: "no-witness" },
    A1: { verdict: "accept", reason: "extends-witness" },
  },
  async steps(lab) {
    await lab.publish(WORKLOAD.events);
    const rewritten = await lab.rewrite(3);
    await lab.startWitness({ after: rewritten.rev });
    await lab.publish(1);
  },
});
