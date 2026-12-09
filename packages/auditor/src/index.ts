export const packageName = "@trustlab/auditor";

export { validateChain } from "./chain.js";
export { verifySignedHead } from "./signed-head.js";
export { verifyReceipt } from "./receipt.js";
export {
  type CheckpointCheck,
  checkCheckpoint,
  verifyCheckpoint,
} from "./checkpoint.js";
export {
  type AuditSubject,
  type CheckpointVerifier,
  compareWithWitness,
} from "./witness.js";
