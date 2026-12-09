import { createHash } from "node:crypto";
import { AtpAgent } from "@atproto/api";
import {
  parseWitnessReceipt,
  RECEIPT_NSID,
  type LocalEnv,
  type WitnessCheckpoint,
} from "@trustlab/contracts";

/** Writes receipts into the witness's own AT Protocol repo. */
export interface ReceiptWriter {
  /** Publish a receipt for one verified publisher checkpoint. */
  publish(checkpoint: WitnessCheckpoint): Promise<void>;
}

/**
 * Log in as the witness and return a writer for observed checkpoints.
 *
 * The receipt is written to the witness's own repo, so its commit is signed
 * with the key associated with the witness DID.
 *
 * @param env - Local PDS and witness account settings.
 * @returns A writer authenticated as `WITNESS_DID`.
 * @throws If login resolves to another DID or the PDS login fails.
 */
export async function createReceiptWriter(
  env: LocalEnv,
): Promise<ReceiptWriter> {
  const agent = new AtpAgent({ service: env.PDS_URL });
  await agent.login({
    identifier: env.WITNESS_DID,
    password: env.WITNESS_PASSWORD,
  });
  if (agent.assertDid !== env.WITNESS_DID) {
    throw new Error(
      `logged in as ${agent.assertDid}, expected ${env.WITNESS_DID}`,
    );
  }

  return {
    async publish(checkpoint) {
      const receipt = parseWitnessReceipt({
        $type: RECEIPT_NSID,
        did: checkpoint.did,
        stream: checkpoint.stream,
        seq: checkpoint.seq,
        headCid: checkpoint.headCid,
        commitCid: checkpoint.commitCid,
        observedAt: checkpoint.observedAt,
      });
      const rkey = `r${createHash("sha256")
        .update(`${receipt.did}\0${receipt.stream}\0${checkpoint.rev}`)
        .digest("hex")}`;
      await agent.com.atproto.repo.createRecord({
        repo: env.WITNESS_DID,
        collection: RECEIPT_NSID,
        rkey,
        record: { ...receipt },
      });
    },
  };
}
