import type { LocalEnv, WitnessCheckpoint } from "@trustlab/contracts";
import { createHash } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";

const api = vi.hoisted(() => ({
  did: "did:plc:witness",
  login: vi.fn(async () => ({})),
  createRecord: vi.fn(async () => ({})),
}));

vi.mock("@atproto/api", () => ({
  AtpAgent: class {
    assertDid = api.did;
    com = { atproto: { repo: { createRecord: api.createRecord } } };
    login = api.login;
  },
}));

const { createReceiptWriter } = await import("./receipts.js");

const env: LocalEnv = {
  PDS_URL: "http://pds.test",
  PLC_URL: "http://plc.test",
  PUBLISHER_DID: "did:plc:publisher",
  PUBLISHER_HANDLE: "publisher.test",
  PUBLISHER_PASSWORD: "unused",
  WITNESS_DID: "did:plc:witness",
  WITNESS_HANDLE: "witness.test",
  WITNESS_PASSWORD: "witness-password",
};

const checkpoint: WitnessCheckpoint = {
  did: "did:plc:publisher",
  stream: "releases",
  seq: 2,
  eventCid: "bafyreidfayvfuwqa7qlnopdjiqrxzs6blmoeu4rujcjtnci5beludirz2a",
  headCid: "bafyreidfayvfuwqa7qlnopdjiqrxzs6blmoeu4rujcjtnci5beludirz2a",
  commitCid: "bafyreidfayvfuwqa7qlnopdjiqrxzs6blmoeu4rujcjtnci5beludirz2a",
  rev: "3m5k2aaaaaa22",
  proofCar: "proof",
  signingKey: "did:key:z6Mk",
  observedAt: "2026-11-11T18:00:00.000Z",
};

afterEach(() => {
  api.did = env.WITNESS_DID;
  vi.clearAllMocks();
});

test("publishes a receipt to the witness's own repo", async () => {
  const writer = await createReceiptWriter(env);
  await writer.publish(checkpoint);

  expect(api.login).toHaveBeenCalledWith({
    identifier: env.WITNESS_DID,
    password: env.WITNESS_PASSWORD,
  });
  expect(api.createRecord).toHaveBeenCalledWith({
    repo: env.WITNESS_DID,
    collection: "dev.trustlab.receipt",
    rkey: `r${createHash("sha256")
      .update(`${checkpoint.did}\0${checkpoint.stream}\0${checkpoint.rev}`)
      .digest("hex")}`,
    record: {
      $type: "dev.trustlab.receipt",
      did: checkpoint.did,
      stream: checkpoint.stream,
      seq: checkpoint.seq,
      headCid: checkpoint.headCid,
      commitCid: checkpoint.commitCid,
      observedAt: checkpoint.observedAt,
    },
  });
});

test("refuses to publish when login resolves to another DID", async () => {
  api.did = "did:plc:other";

  await expect(createReceiptWriter(env)).rejects.toThrow(
    "expected did:plc:witness",
  );
  expect(api.createRecord).not.toHaveBeenCalled();
});
