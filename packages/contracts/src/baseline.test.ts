import { describe, expect, test } from "vitest";
import {
  headBytes,
  isSignedHeadCheckpoint,
  parseSignedHead,
  parseSignedHeadProof,
  type SignedHead,
  signedHeadCid,
  signedHeadProof,
} from "./baseline.js";
import { ContractError } from "./validate.js";

const EVENT_CID = "bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifviwxc4b5mmd6iurgy";
const good: SignedHead = {
  head: { stream: "releases", seq: 3, eventCid: EVENT_CID },
  sig: "c2ln",
};

describe("headBytes", () => {
  test("is the JSON of stream, seq, and eventCid in that order", () => {
    const bytes = headBytes({ eventCid: "e", seq: 1, stream: "s" });

    expect(new TextDecoder().decode(bytes)).toBe(
      '{"stream":"s","seq":1,"eventCid":"e"}',
    );
  });
});

describe("parseSignedHead", () => {
  test("keeps only the known fields", () => {
    expect(
      parseSignedHead({ ...good, extra: 1, head: { ...good.head, x: 2 } }),
    ).toEqual(good);
  });

  test.each([
    null,
    "x",
    {},
    { head: null, sig: "s" },
    { ...good, sig: 1 },
    { ...good, head: { ...good.head, seq: 0 } },
    { ...good, head: { ...good.head, stream: "Bad" } },
    { ...good, head: { ...good.head, eventCid: 5 } },
  ])("rejects %j", (bad) => {
    expect(() => parseSignedHead(bad)).toThrow(ContractError);
  });
});

describe("signedHeadCid", () => {
  test("is a raw sha-256 CID of the signed bytes, the same every time", async () => {
    const cid = await signedHeadCid(good.head);

    // bafkrei: CIDv1, raw codec, sha2-256.
    expect(cid).toMatch(/^bafkrei[a-z2-7]{52}$/);
    expect(await signedHeadCid({ ...good.head })).toBe(cid);
  });

  test("differs when any signed field differs", async () => {
    const cid = await signedHeadCid(good.head);

    for (const head of [
      { ...good.head, stream: "builds" },
      { ...good.head, seq: 4 },
      { ...good.head, eventCid: "other" },
    ]) {
      expect(await signedHeadCid(head)).not.toBe(cid);
    }
  });
});

describe("S1 checkpoint helpers", () => {
  test("a did:key names an S0 publisher, an AT DID does not", () => {
    expect(isSignedHeadCheckpoint({ did: "did:key:zQ3sh" })).toBe(true);
    expect(isSignedHeadCheckpoint({ did: "did:plc:abc" })).toBe(false);
    expect(isSignedHeadCheckpoint({ did: "did:web:example.com" })).toBe(false);
  });

  test("a signed head round-trips through proofCar", () => {
    expect(parseSignedHeadProof(signedHeadProof(good))).toEqual(good);
  });

  test.each([
    ["not base64 JSON", "%%%"],
    ["not a signed head", Buffer.from('{"head":{}}').toString("base64")],
  ])("rejects a proof that is %s", (_case, proof) => {
    expect(() => parseSignedHeadProof(proof)).toThrow(ContractError);
  });
});
