import type { Secp256k1Keypair } from "@atproto/crypto";
import { verifySignedHead } from "@trustlab/auditor";
import {
  type BaselineHead,
  headBytes,
  type SignedHead,
} from "@trustlab/contracts";

// The head format lives in @trustlab/contracts and its check in
// @trustlab/auditor, so the witness (#85) reads the same signed heads.
export {
  type BaselineHead,
  headBytes,
  parseSignedHead,
  type SignedHead,
} from "@trustlab/contracts";

/**
 * Sign a head with the server's key.
 *
 * @param keypair - The server's secp256k1 key.
 * @param head - The head to sign.
 * @returns The head with its signature.
 */
export async function signHead(
  keypair: Secp256k1Keypair,
  head: BaselineHead,
): Promise<SignedHead> {
  const sig = await keypair.sign(headBytes(head));
  return { head, sig: Buffer.from(sig).toString("base64") };
}

/**
 * Check a signed head against the key the consumer was configured with.
 * The same check as `verifySignedHead` in `@trustlab/auditor`.
 *
 * @param publicKey - The server's public key as a `did:key`.
 * @param signed - The head and signature from the server.
 * @returns `true` if the key signed exactly this head.
 */
export const verifyHead: (
  publicKey: string,
  signed: SignedHead,
) => Promise<boolean> = verifySignedHead;
