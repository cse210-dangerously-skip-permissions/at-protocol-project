import { verifySignature } from "@atproto/crypto";
import { headBytes, type SignedHead } from "@trustlab/contracts";

/**
 * Check an S0 signed head against a public key: the configured key on S0,
 * where AT checks against the DID document (ADR-007).
 *
 * @param publicKey - The server's public key as a `did:key`.
 * @param signed - The head and signature.
 * @returns `true` if the key signed exactly this head. It never throws.
 */
export async function verifySignedHead(
  publicKey: string,
  signed: SignedHead,
): Promise<boolean> {
  try {
    return await verifySignature(
      publicKey,
      headBytes(signed.head),
      new Uint8Array(Buffer.from(signed.sig, "base64")),
    );
  } catch {
    // A malformed key or signature is a failed check, not a crash.
    return false;
  }
}
