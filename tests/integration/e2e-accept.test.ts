import { loadLocalEnv } from "@trustlab/contracts";
import {
  allowlistFromEnv,
  ConsumerStore,
  startConsumer,
  witnessClient,
} from "@trustlab/consumer";
import { login, publishEvent } from "@trustlab/publisher";
import {
  CheckpointStore,
  startWitness,
  startWitnessApi,
} from "@trustlab/witness";
import { beforeAll, expect, test, vi } from "vitest";

// Needs the local AT network: `npm run stack:up`.
const env = loadLocalEnv();

beforeAll(async () => {
  const health = await fetch(`${env.PDS_URL}/xrpc/_health`).catch(() => null);
  if (health === null || !health.ok) {
    throw new Error(
      `No PDS at ${env.PDS_URL}. Start the local network with \`npm run stack:up\`.`,
    );
  }
});

test("publish, witness capture, and a fresh consumer's audit give accept", async () => {
  const stream = `e2e${Date.now().toString(36)}`;

  // The witness captures heads from the firehose and serves them over HTTP.
  const checkpoints = new CheckpointStore(":memory:");
  const witness = startWitness({
    env,
    store: checkpoints,
    allow: (did) => did === env.PUBLISHER_DID,
  });
  const api = await startWitnessApi({ store: checkpoints, port: 0 });
  // The feed starts at the live tail, so let the socket open before writing.
  await new Promise((resolve) => setTimeout(resolve, 1000));

  const session = await login(env);
  for (let seq = 1; seq <= 3; seq += 1) {
    await publishEvent(session, {
      stream,
      kind: "release",
      payload: {
        name: "pkg",
        version: `1.0.${seq}`,
        checksum: `sha256:${seq}`,
      },
      createdAt: new Date().toISOString(),
    });
  }
  await vi.waitFor(
    () => expect(checkpoints.list(env.PUBLISHER_DID, stream)).toHaveLength(3),
    { timeout: 10_000 },
  );

  // A fresh consumer has no memory: it rebuilds from a snapshot, then audits
  // every stream against the witness's checkpoints before following the feed.
  const store = new ConsumerStore(":memory:");
  const consumer = await startConsumer({
    env,
    store,
    allow: allowlistFromEnv(env).allow,
    witness: witnessClient(api.url, env.PLC_URL),
  });
  try {
    await vi.waitFor(
      () =>
        expect(
          store.latestVerdicts().find((v) => v.stream === stream)?.verdict,
        ).toEqual({ verdict: "accept", reason: "extends-witness" }),
      { timeout: 20_000 },
    );
  } finally {
    await consumer.stop();
    store.close();
    await witness.stop();
    await api.close();
    checkpoints.close();
  }
});
