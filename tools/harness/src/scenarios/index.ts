import type { Scenario } from "../runner.js";
import { interiorEdit } from "./interior-edit.js";
import { pdsUnreachable } from "./pds-unreachable.js";
import { rewriteBeforeWitness } from "./rewrite-before-witness.js";
import { signedWithdrawal } from "./signed-withdrawal.js";
import { suffixRewrite } from "./suffix-rewrite.js";
import { truncation } from "./truncation.js";

/** The scenario suite (#81), in ADR-007's table order. */
export const suite: readonly Scenario[] = [
  interiorEdit,
  suffixRewrite,
  truncation,
  rewriteBeforeWitness,
  signedWithdrawal,
  pdsUnreachable,
];
