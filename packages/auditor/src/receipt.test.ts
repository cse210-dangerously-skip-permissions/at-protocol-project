import { createHash } from "node:crypto";
import { Secp256k1Keypair } from "@atproto/crypto";
import {
  blocksToCarFile,
  MemoryBlockstore,
  Repo,
  WriteOpAction,
} from "@atproto/repo";
import { RECEIPT_NSID, type WitnessReceipt } from "@trustlab/contracts";
import { expect, test } from "vitest";
import { verifyReceipt } from "./receipt.js";

const WITNESS_DID = "did:plc:witness";
const PUBLISHER_DID = "did:plc:publisher";
const CID = "bafyreidfayvfuwqa7qlnopdjiqrxzs6blmoeu4rujcjtnci5beludirz2a";

const receipt: WitnessReceipt = {
  $type: RECEIPT_NSID,
  did: PUBLISHER_DID,
  stream: "releases",
  seq: 2,
  headCid: CID,
  commitCid: CID,
  observedAt: "2026-11-11T18:00:00.000Z",
};

async function fixture() {
  const key = await Secp256k1Keypair.import(
    createHash("sha256").update("witness receipt").digest(),
  );
  const rev = "3m5k2aaaaaa22";
  const commit = await Repo.formatInitCommit(
    new MemoryBlockstore(),
    WITNESS_DID,
    key,
    [
      {
        action: WriteOpAction.Create,
        collection: RECEIPT_NSID,
        rkey: rev,
        record: { ...receipt },
      },
    ],
    rev,
  );
  return {
    signingKey: key.did(),
    car: await blocksToCarFile(commit.cid, commit.newBlocks),
  };
}

test("verifies a receipt included in the witness DID's signed repo", async () => {
  const proof = await fixture();

  await expect(
    verifyReceipt(receipt, proof.car, WITNESS_DID, proof.signingKey),
  ).resolves.toBe(true);
});

test("rejects a receipt absent from the signed repo", async () => {
  const proof = await fixture();

  await expect(
    verifyReceipt(
      { ...receipt, seq: 3 },
      proof.car,
      WITNESS_DID,
      proof.signingKey,
    ),
  ).resolves.toBe(false);
});

test("requires a witness DID and signing key", async () => {
  const proof = await fixture();

  await expect(
    verifyReceipt(receipt, proof.car, "", proof.signingKey),
  ).resolves.toBe(false);
  await expect(
    verifyReceipt(receipt, proof.car, WITNESS_DID, ""),
  ).resolves.toBe(false);
});

test("rejects a repo signed for another DID or key", async () => {
  const proof = await fixture();

  await expect(
    verifyReceipt(receipt, proof.car, "did:plc:other", proof.signingKey),
  ).resolves.toBe(false);
  await expect(
    verifyReceipt(receipt, proof.car, WITNESS_DID, "did:key:z6Mkwrong"),
  ).resolves.toBe(false);
});

test("rejects a malformed receipt", async () => {
  const proof = await fixture();

  await expect(
    verifyReceipt(
      { ...receipt, observedAt: "not a date" },
      proof.car,
      WITNESS_DID,
      proof.signingKey,
    ),
  ).resolves.toBe(false);
});
