import { CID } from "multiformats/cid";
import * as raw from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";
import { isSeq, isStreamName } from "./keys.js";
import type { WitnessCheckpoint } from "./types.js";
import { ContractError } from "./validate.js";

/**
 * The latest event of a stream on the S0 signed HTTP server (#83). The
 * server signs this, where AT signs a repo commit (ADR-007).
 */
export interface BaselineHead {
  stream: string;
  /** The seq of the latest event. */
  seq: number;
  /** CID of the event at that seq. */
  eventCid: string;
}

/** A head and the server's signature over it, as `GET .../head` returns it. */
export interface SignedHead {
  head: BaselineHead;
  /** Base64 secp256k1 signature over `headBytes(head)`. */
  sig: string;
}

/**
 * The bytes the S0 server signs for a head: the UTF-8 JSON of its three
 * fields in a fixed order, so signer and verifier always hash the same thing.
 *
 * @param head - The head.
 * @returns The bytes to sign or verify.
 */
export function headBytes(head: BaselineHead): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      stream: head.stream,
      seq: head.seq,
      eventCid: head.eventCid,
    }),
  );
}

/**
 * Validate the shape of a signed head read off the network. This does not
 * check the signature; `verifySignedHead` in `@trustlab/auditor` does.
 *
 * @param value - The parsed response body.
 * @returns A copy with only the known fields.
 * @throws ContractError if a field is missing or has the wrong type.
 */
export function parseSignedHead(value: unknown): SignedHead {
  const body = value as Partial<SignedHead> | null;
  const head = body?.head as Partial<BaselineHead> | undefined;
  if (
    typeof body !== "object" ||
    body === null ||
    typeof head !== "object" ||
    head === null ||
    typeof head.stream !== "string" ||
    !isStreamName(head.stream) ||
    typeof head.seq !== "number" ||
    !isSeq(head.seq) ||
    typeof head.eventCid !== "string" ||
    typeof body.sig !== "string"
  ) {
    throw new ContractError("signed head", "missing or malformed field");
  }
  return {
    head: { stream: head.stream, seq: head.seq, eventCid: head.eventCid },
    sig: body.sig,
  };
}

/**
 * The CID of a head's signed bytes (`raw` codec, sha-256). An S1 checkpoint
 * uses it as both `headCid` and `commitCid`: S0 has no commit apart from the
 * head, and the same head always gives the same CID, so the witness store
 * keeps one row per head and two rows for a seq that was rewritten.
 *
 * @param head - The head.
 * @returns The CID as a string.
 */
export async function signedHeadCid(head: BaselineHead): Promise<string> {
  const digest = await sha256.digest(headBytes(head));
  return CID.createV1(raw.code, digest).toString();
}

/**
 * Whether a checkpoint is an S1 one, whose proof is an S0 signed head,
 * rather than an AT commit and MST proof.
 *
 * An S0 publisher is named only by its public key, so its `did` is a
 * `did:key`. An AT repo's DID never is: AT uses `did:plc` and `did:web`.
 *
 * An S1 checkpoint holds:
 *
 * - `did` and `signingKey`: the server's public key, as a `did:key`;
 * - `stream`, `seq`, `eventCid`: the signed head's fields;
 * - `headCid` and `commitCid`: `signedHeadCid(head)`;
 * - `rev`: the head's seq as a string, since S0 has no repo revisions;
 * - `proofCar`: the base64 of the signed head's JSON, `{ head, sig }`
 *   (`signedHeadProof`). The field keeps its name; there is no CAR on S0.
 *
 * @param cp - The checkpoint.
 * @returns True for an S1 checkpoint.
 */
export function isSignedHeadCheckpoint(
  cp: Pick<WitnessCheckpoint, "did">,
): boolean {
  return cp.did.startsWith("did:key:");
}

/**
 * Encode a signed head as an S1 checkpoint's `proofCar`.
 *
 * @param signed - The signed head.
 * @returns Base64 of its JSON.
 */
export function signedHeadProof(signed: SignedHead): string {
  return Buffer.from(
    JSON.stringify({ head: signed.head, sig: signed.sig }),
  ).toString("base64");
}

/**
 * Decode an S1 checkpoint's `proofCar` back into the signed head.
 *
 * @param proof - The `proofCar` field.
 * @returns The signed head. The signature is not checked.
 * @throws ContractError if the proof is not a signed head.
 */
export function parseSignedHeadProof(proof: string): SignedHead {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(proof, "base64").toString("utf8"));
  } catch {
    throw new ContractError("signed head proof", "not base64 JSON");
  }
  return parseSignedHead(value);
}
