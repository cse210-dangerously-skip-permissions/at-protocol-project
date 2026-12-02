export const packageName = "@trustlab/witness";

export {
  type RunningWitness,
  startWitness,
  type WitnessOptions,
  type WitnessStore,
} from "./witness.js";
export { CheckpointStore } from "./store.js";
export {
  type ApiReply,
  answer,
  type CheckpointReader,
  DEFAULT_WITNESS_PORT,
  type RunningWitnessApi,
  startWitnessApi,
  type WitnessApiOptions,
  witnessPort,
} from "./api.js";
export {
  DEFAULT_POLL_MS,
  type HttpWitnessOptions,
  type RunningHttpWitness,
  signedHeadCheckpoint,
  startHttpWitness,
} from "./sources/http.js";
