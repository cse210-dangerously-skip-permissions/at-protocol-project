import { loadLocalEnv } from "@trustlab/contracts";
import {
  allowlistFromEnv,
  ConsumerStore,
  startConsumer,
} from "@trustlab/consumer";
import { login, publishEvent, type Published } from "@trustlab/publisher";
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

test("a consumer that starts while the publisher is writing misses nothing and repeats nothing", async () => {
  const session = await login(env);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});

  // A race that shows up once in a few runs still counts, so start several
  // fresh consumers, each against a publisher that never pauses.
  for (let round = 1; round <= 3; round += 1) {
    const stream = `co${Date.now().toString(36)}${round}`;
    const published: Published[] = [];
    let publishing = true;
    const publisher = (async () => {
      while (publishing) {
        const n = published.length + 1;
        published.push(
          await publishEvent(session, {
            stream,
            kind: "release",
            payload: {
              name: "pkg",
              version: `1.0.${n}`,
              checksum: `sha256:${n}`,
            },
            createdAt: new Date().toISOString(),
          }),
        );
      }
    })();

    // Some history first, so the snapshot has something in it.
    await vi.waitFor(() => expect(published.length).toBeGreaterThan(5), {
      timeout: 10_000,
    });
    const store = new ConsumerStore(":memory:");
    const consumer = await startConsumer({
      env,
      store,
      allow: allowlistFromEnv(env).allow,
    });
    // Keep writing after the cutover too, so both sides of it are covered.
    const atCutover = published.length;
    await vi.waitFor(
      () => expect(published.length).toBeGreaterThan(atCutover + 5),
      { timeout: 10_000 },
    );
    publishing = false;
    await publisher;

    await vi.waitFor(
      () =>
        expect(store.getEvents(env.PUBLISHER_DID, stream)).toHaveLength(
          published.length,
        ),
      { timeout: 15_000 },
    );
    // Every event once, in order, with the CID the PDS gave it.
    expect(
      store
        .getEvents(env.PUBLISHER_DID, stream)
        .map((e) => `${e.seq}:${e.cid}`),
    ).toEqual(published.map((p) => `${p.seq}:${p.cid}`));
    expect(
      store.auditEvents(env.PUBLISHER_DID, stream).map((e) => e.seq),
    ).toEqual(published.map((p) => p.seq));

    await consumer.stop();
    store.close();
  }
  log.mockRestore();
}, 120_000);
