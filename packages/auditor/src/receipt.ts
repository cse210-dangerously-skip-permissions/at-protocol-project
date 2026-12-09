import {
  cidForRecord,
  def,
  MemoryBlockstore,
  MST,
  readCarWithRoot,
  verifyRepo,
} from "@atproto/repo";
import { parseWitnessReceipt, RECEIPT_NSID } from "@trustlab/contracts";

/**
 * Verify that a receipt is present in a repo signed by the witness DID.
 *
 * The supplied CAR is the witness's repo at a signed commit. The caller must
 * resolve `signingKey` from `witnessDid`'s DID document; the key is never
 * trusted from the receipt or the repo itself.
 *
 * @param value - The receipt record, as read from the witness repo.
 * @param repoCar - The witness repo CAR containing the receipt.
 * @param witnessDid - DID the signed repo commit must name.
 * @param signingKey - Witness signing key resolved from its DID document.
 * @returns Whether the receipt validates and is included in the signed repo.
 */
export async function verifyReceipt(
  value: unknown,
  repoCar: Uint8Array,
  witnessDid: string,
  signingKey: string,
): Promise<boolean> {
  try {
    const receipt = parseWitnessReceipt(value);
    if (witnessDid === "" || signingKey === "") return false;
    const car = await readCarWithRoot(repoCar);
    await verifyRepo(car.blocks, car.root, witnessDid, signingKey);
    const storage = new MemoryBlockstore(car.blocks);
    const signedCommit = await storage.readObj(car.root, def.commit);
    const leaves = await MST.load(storage, signedCommit.data).leaves();
    const receiptCid = await cidForRecord({ ...receipt });
    return leaves.some(
      (leaf) =>
        leaf.key.startsWith(`${RECEIPT_NSID}/`) &&
        leaf.value.equals(receiptCid),
    );
  } catch {
    return false;
  }
}
