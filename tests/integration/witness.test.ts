import { IdResolver } from "@atproto/identity";
import { checkCheckpoint, verifyReceipt } from "@trustlab/auditor";
import {
  loadLocalEnv,
  parseWitnessReceipt,
  type WitnessCheckpoint,
  type WitnessReceipt,
} from "@trustlab/contracts";
import { login, publishEvent, type Published } from "@trustlab/publisher";
import { type RunningWitness, startWitness } from "@trustlab/witness";
import { afterAll, beforeAll, expect, test, vi } from "vitest";

// Needs the local AT network: `npm run stack:up`.
const env = loadLocalEnv();
const added: WitnessCheckpoint[] = [];
let witness: RunningWitness | undefined;

/** Read the witness receipts for one test stream, following every page. */
async function listReceipts(stream: string): Promise<WitnessReceipt[]> {
  const receipts: WitnessReceipt[] = [];
  let cursor: string | undefined;
  do {
    const url = new URL("/xrpc/com.atproto.repo.listRecords", env.PDS_URL);
    url.searchParams.set("repo", env.WITNESS_DID);
    url.searchParams.set("collection", "dev.trustlab.receipt");
    url.searchParams.set("limit", "100");
    if (cursor !== undefined) url.searchParams.set("cursor", cursor);
    const response = await fetch(url);
    if (!response.ok)
      throw new Error(`listRecords returned ${response.status}`);
    const value: unknown = await response.json();
    if (typeof value !== "object" || value === null) {
      throw new Error("listRecords returned a non-object response");
    }
    const body = value as { records?: unknown; cursor?: unknown };
    if (!Array.isArray(body.records)) {
      throw new Error("listRecords returned no records array");
    }
    for (const item of body.records) {
      if (typeof item !== "object" || item === null || !("value" in item)) {
        throw new Error("listRecords returned a malformed record");
      }
      const receipt = parseWitnessReceipt(item.value);
      if (receipt.did === env.PUBLISHER_DID && receipt.stream === stream) {
        receipts.push(receipt);
      }
    }
    cursor = typeof body.cursor === "string" ? body.cursor : undefined;
  } while (cursor !== undefined);
  return receipts;
}

beforeAll(async () => {
  const health = await fetch(`${env.PDS_URL}/xrpc/_health`).catch(() => null);
  if (health === null || !health.ok) {
    throw new Error(
      `No PDS at ${env.PDS_URL}. Start the local network with \`npm run stack:up\`.`,
    );
  }
  // ponytail: an array instead of #48's CheckpointStore until it lands.
  witness = startWitness({
    env,
    store: { add: (cp) => (added.push(cp), "stored") },
    allow: (did) => did === env.PUBLISHER_DID,
    // stack:up also runs the real witness, which writes the receipt tested
    // below. Keep this in-process witness focused on collecting checkpoints.
    receiptWriter: { publish: async () => {} },
  });
  // The feed starts at the live tail, so let the socket open before writing.
  await new Promise((resolve) => setTimeout(resolve, 1000));
});

afterAll(async () => {
  await witness?.stop();
  vi.unstubAllGlobals();
});

test("captures one checkpoint per head update, each verifying offline", async () => {
  const stream = `wit${Date.now().toString(36)}`;
  const session = await login(env);
  const published: Published[] = [];
  for (let i = 1; i <= 5; i += 1) {
    published.push(
      await publishEvent(session, {
        stream,
        kind: "release",
        payload: { name: "pkg", version: `1.0.${i}`, checksum: `sha256:${i}` },
        createdAt: new Date().toISOString(),
      }),
    );
  }

  const ours = () => added.filter((cp) => cp.stream === stream);
  await vi.waitFor(() => expect(ours()).toHaveLength(5), { timeout: 10_000 });
  expect(ours().map((cp) => [cp.seq, cp.eventCid, cp.commitCid])).toEqual(
    published.map((p) => [p.seq, p.cid, p.commitCid]),
  );

  let receipts: WitnessReceipt[] = [];
  await vi.waitFor(
    async () => {
      receipts = await listReceipts(stream);
      expect(receipts).toHaveLength(5);
    },
    { timeout: 10_000 },
  );
  const receiptHeads = receipts
    .map((receipt) => [receipt.seq, receipt.commitCid] as const)
    .sort(([leftSeq], [rightSeq]) => leftSeq - rightSeq);
  const publishedHeads = published
    .map((event) => [event.seq, event.commitCid] as const)
    .sort(([leftSeq], [rightSeq]) => leftSeq - rightSeq);
  expect(receiptHeads).toEqual(publishedHeads);

  const repoUrl = new URL("/xrpc/com.atproto.sync.getRepo", env.PDS_URL);
  repoUrl.searchParams.set("did", env.WITNESS_DID);
  const repoResponse = await fetch(repoUrl);
  expect(repoResponse.ok).toBe(true);
  const repoCar = new Uint8Array(await repoResponse.arrayBuffer());
  const resolver = new IdResolver({
    plcUrl: env.PLC_URL,
    fetch: globalThis.fetch,
  });
  const witnessKey = await resolver.did.resolveAtprotoKey(env.WITNESS_DID);
  for (const receipt of receipts) {
    expect(
      await verifyReceipt(receipt, repoCar, env.WITNESS_DID, witnessKey),
    ).toBe(true);
  }

  // Verifying needs only the checkpoint: no PDS, no PLC.
  vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
  for (const cp of ours()) {
    expect(await checkCheckpoint(cp)).toEqual({ valid: true });
  }
});
