import { compareWithWitness, verifyCheckpoint } from "@trustlab/auditor";
import {
  eventRkey,
  HEAD_NSID,
  type HeadRecord,
  parseCheckpointsResponse,
  type StoredEvent,
  type Verdict,
  type WitnessCheckpoint,
} from "@trustlab/contracts";
import {
  type BaselineClient,
  baselineClient,
  publishWorkload,
  type RunningBaseline,
  startBaselineServer,
  verifyHead,
} from "@trustlab/harness";
import {
  CheckpointStore,
  type RunningHttpWitness,
  type RunningWitnessApi,
  startHttpWitness,
  startWitnessApi,
} from "@trustlab/witness";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

// S1 (#85): the witness polls the S0 signed HTTP server, stores each signed
// head in its checkpoint store, and serves it through the same API as AT's
// (#76). A fresh consumer reads the S0 server and the witness API, and the
// verdict must be ADR-007's S1 prediction. No AT network is needed.
const TOKEN = "integration-publisher-token";
const SEED = 85;
const WITHDRAWN_AT = "2026-11-27T00:00:00.000Z";

let server: RunningBaseline;
let s0: BaselineClient;
let store: CheckpointStore;
let witness: RunningHttpWitness;
let api: RunningWitnessApi;
let stream: string;

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  server = await startBaselineServer({ publisherToken: TOKEN });
  s0 = baselineClient(server.url, TOKEN);
  store = new CheckpointStore(":memory:");
  stream = `sone${Date.now().toString(36)}`;
  // The test polls by hand, so each step's checkpoints are known.
  witness = startHttpWitness({
    url: server.url,
    publicKey: server.publicKey,
    streams: [stream],
    store,
    intervalMs: 3_600_000,
  });
  api = await startWitnessApi({ store, port: 0 });
});

afterEach(async () => {
  await witness.stop();
  await api.close();
  await server.close();
  store.close();
  vi.restoreAllMocks();
});

/**
 * Audit the stream as a fresh consumer configured with the server's URL and
 * public key: read the events and the signed head from the server, the
 * checkpoints from the witness API, and check them against the configured
 * key, never the one the witness stored (ADR-007).
 *
 * @returns The verdict, and the checkpoints the API served.
 */
async function audit(): Promise<{
  verdict: Verdict;
  served: WitnessCheckpoint[];
}> {
  const reader = baselineClient(server.url);
  const events: StoredEvent[] = (await reader.events(stream)).map((e) => ({
    did: server.publicKey,
    stream,
    seq: e.seq,
    rkey: eventRkey(stream, e.seq),
    cid: e.cid,
    record: e.record,
  }));
  const signed = await reader.head(stream);
  expect(await verifyHead(server.publicKey, signed)).toBe(true);
  const head: HeadRecord = { $type: HEAD_NSID, ...signed.head };

  const query = new URLSearchParams({ did: server.publicKey, stream });
  const response = await fetch(`${api.url}/checkpoints?${query.toString()}`);
  const served = parseCheckpointsResponse(await response.json()).checkpoints;

  const verdict = await compareWithWitness(
    { did: server.publicKey, stream },
    events,
    served,
    (cp) => verifyCheckpoint({ ...cp, signingKey: server.publicKey }),
    head,
  );
  return { verdict, served };
}

describe("S1 gives ADR-007's verdicts", () => {
  test("interior-edit: the chain catches it", async () => {
    await publishWorkload(s0, { stream, count: 5, seed: SEED });
    await witness.poll();
    await s0.edit(stream, 2);
    await witness.poll();

    expect((await audit()).verdict).toEqual({
      verdict: "conflict",
      reason: "broken-link",
      evidence: { seq: 3 },
    });
  });

  test("suffix-rewrite: the witnessed head catches it", async () => {
    const published = await publishWorkload(s0, {
      stream,
      count: 5,
      seed: SEED,
    });
    await witness.poll();
    const rewritten = await s0.rewrite(stream, 3);
    await witness.poll();

    const { verdict, served } = await audit();
    expect(verdict).toEqual({
      verdict: "conflict",
      reason: "rewritten",
      evidence: {
        seq: 5,
        witnessedCid: published[4]?.cid,
        currentCid: rewritten.events[2]?.cid,
      },
    });
    // Both heads of seq 5 are kept and served, newest first.
    expect(served.map((cp) => [cp.seq, cp.eventCid])).toEqual([
      [5, rewritten.events[2]?.cid],
      [5, published[4]?.cid],
    ]);
  });

  test("truncation: the witnessed head catches it", async () => {
    const published = await publishWorkload(s0, {
      stream,
      count: 5,
      seed: SEED,
    });
    await witness.poll();
    await s0.truncate(stream, 3);
    await witness.poll();

    expect((await audit()).verdict).toEqual({
      verdict: "conflict",
      reason: "truncated",
      evidence: { seq: 5, witnessedCid: published[4]?.cid },
    });
  });

  test("rewrite-before-witness: nothing catches it", async () => {
    await publishWorkload(s0, { stream, count: 5, seed: SEED });
    await s0.rewrite(stream, 3);
    await witness.poll();

    expect((await audit()).verdict).toEqual({
      verdict: "accept",
      reason: "extends-witness",
    });
  });

  test("signed-withdrawal: accepted, as a control", async () => {
    const published = await publishWorkload(s0, {
      stream,
      count: 5,
      seed: SEED,
    });
    await witness.poll();
    const target = (await s0.events(stream))[1];
    await s0.append(stream, {
      kind: "withdraw",
      refSeq: 2,
      payload: target!.record.payload,
      createdAt: WITHDRAWN_AT,
    });
    await witness.poll();

    const { verdict, served } = await audit();
    expect(verdict).toEqual({ verdict: "accept", reason: "extends-witness" });
    expect(served.map((cp) => cp.seq)).toEqual([6, 5]);
    expect(served[1]?.eventCid).toBe(published[4]?.cid);
  });
});

test("the API serves S1 checkpoints exactly as the store holds them", async () => {
  await publishWorkload(s0, { stream, count: 2, seed: SEED });
  await witness.poll();

  const { served } = await audit();
  expect(served).toEqual(store.list(server.publicKey, stream));
  expect(served).toHaveLength(1);
  expect(await verifyCheckpoint(served[0]!)).toBe(true);
});
