import { createHash } from "node:crypto";
import { Secp256k1Keypair } from "@atproto/crypto";
import {
  type BaselineHead,
  headBytes,
  type SignedHead,
  signedHeadCid,
  signedHeadProof,
  type WitnessCheckpoint,
} from "@trustlab/contracts";
import { beforeAll, describe, expect, test } from "vitest";
import { checkCheckpoint, verifyCheckpoint } from "./checkpoint.js";
import { verifySignedHead } from "./signed-head.js";
import { compareWithWitness } from "./witness.js";

const STREAM = "releases";
const CID = (n: number) =>
  `bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifviwxc4b5mmd6iur${String(n).padStart(3, "0")}`;

let server: Secp256k1Keypair;
let other: Secp256k1Keypair;

beforeAll(async () => {
  const key = (label: string) =>
    Secp256k1Keypair.import(createHash("sha256").update(label).digest());
  server = await key("s0 server");
  other = await key("someone else");
});

/**
 * Sign a head.
 *
 * @param head - The head.
 * @param key - Who signs it. Defaults to the server.
 * @returns The signed head.
 */
async function sign(
  head: BaselineHead,
  key: Secp256k1Keypair = server,
): Promise<SignedHead> {
  const sig = await key.sign(headBytes(head));
  return { head, sig: Buffer.from(sig).toString("base64") };
}

/**
 * An S1 checkpoint of `seq`, as the witness's HTTP source stores it.
 *
 * @param seq - The head's seq.
 * @param eventCid - The event it points at.
 * @returns The checkpoint.
 */
async function s1Checkpoint(
  seq: number,
  eventCid = CID(seq),
): Promise<WitnessCheckpoint> {
  const signed = await sign({ stream: STREAM, seq, eventCid });
  const cid = await signedHeadCid(signed.head);
  return {
    did: server.did(),
    stream: STREAM,
    seq,
    eventCid,
    headCid: cid,
    commitCid: cid,
    rev: String(seq),
    proofCar: signedHeadProof(signed),
    signingKey: server.did(),
    observedAt: "2026-12-01T00:00:00.000Z",
  };
}

describe("verifySignedHead", () => {
  test("accepts the head the key signed, and nothing else", async () => {
    const signed = await sign({ stream: STREAM, seq: 2, eventCid: CID(2) });

    expect(await verifySignedHead(server.did(), signed)).toBe(true);
    expect(await verifySignedHead(other.did(), signed)).toBe(false);
    expect(
      await verifySignedHead(server.did(), {
        ...signed,
        head: { ...signed.head, seq: 3 },
      }),
    ).toBe(false);
    expect(await verifySignedHead("not-a-key", signed)).toBe(false);
    expect(
      await verifySignedHead(server.did(), { ...signed, sig: "AAAA" }),
    ).toBe(false);
  });
});

describe("checkCheckpoint on an S1 checkpoint", () => {
  test("accepts a signed head checked against its own key", async () => {
    expect(await checkCheckpoint(await s1Checkpoint(3))).toEqual({
      valid: true,
    });
  });

  test("rejects one checked against any other key", async () => {
    const cp = await s1Checkpoint(3);

    expect(
      await checkCheckpoint({ ...cp, signingKey: other.did() }),
    ).toMatchObject({
      valid: false,
      problem: expect.stringContaining("must be checked with that key"),
    });
  });

  test("rejects a head the named key didn't sign", async () => {
    // A witness that holds another key signs a head and names the server.
    const forged = await sign(
      { stream: STREAM, seq: 3, eventCid: CID(3) },
      other,
    );
    const cp = {
      ...(await s1Checkpoint(3)),
      proofCar: signedHeadProof(forged),
    };

    expect(await checkCheckpoint(cp)).toMatchObject({
      valid: false,
      problem: expect.stringContaining("not signed by"),
    });
  });

  test.each<[string, Partial<WitnessCheckpoint>, string]>([
    ["another stream", { stream: "builds" }, "for stream releases"],
    ["another seq", { seq: 4 }, "has seq 3"],
    ["another event", { eventCid: CID(9) }, `points at ${CID(3)}`],
    ["another head CID", { headCid: CID(1) }, "CID is"],
    ["another commit CID", { commitCid: CID(1) }, "CID is"],
    ["another rev", { rev: "3m5k2aaaaaa22" }, "rev is its seq"],
    ["a proof that isn't base64 JSON", { proofCar: "%%%" }, "not base64 JSON"],
    [
      "a proof that isn't a signed head",
      { proofCar: Buffer.from('{"head":{}}').toString("base64") },
      "invalid signed head",
    ],
  ])("rejects a checkpoint that claims %s", async (_case, change, problem) => {
    const cp = { ...(await s1Checkpoint(3)), ...change };

    expect(await checkCheckpoint(cp)).toMatchObject({
      valid: false,
      problem: expect.stringContaining(problem),
    });
  });
});

describe("compareWithWitness on S1", () => {
  // The configured key, never the one the witness stored (ADR-007).
  const pinned = (cp: WitnessCheckpoint) =>
    verifyCheckpoint({ ...cp, signingKey: server.did() });

  // An S0 publisher is its key, so the audit subject's DID is the did:key.
  // An empty stream keeps `validateChain` out of the way; the full S1
  // scenarios run against a real S0 server in tests/integration/s1.test.ts.
  const subject = () => ({ did: server.did(), stream: STREAM });

  test("a verified S1 checkpoint above the stream's head is a truncation", async () => {
    const witnessed = [await s1Checkpoint(2)];

    expect(await compareWithWitness(subject(), [], witnessed, pinned)).toEqual({
      verdict: "conflict",
      reason: "truncated",
      evidence: { seq: 2, witnessedCid: CID(2) },
    });
  });

  test("a forged S1 checkpoint is bad evidence, never a conflict", async () => {
    const forged = await sign(
      { stream: STREAM, seq: 2, eventCid: CID(2) },
      other,
    );
    const cp = {
      ...(await s1Checkpoint(2)),
      proofCar: signedHeadProof(forged),
    };

    expect(await compareWithWitness(subject(), [], [cp], pinned)).toEqual({
      verdict: "unknown",
      reason: "bad-evidence",
      evidence: { seq: 2, witnessedCid: CID(2) },
    });
  });
});
