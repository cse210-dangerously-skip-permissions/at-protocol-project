import {
  parseCheckpointsResponse,
  type WitnessCheckpoint,
} from "@trustlab/contracts";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  answer,
  DEFAULT_WITNESS_PORT,
  type RunningWitnessApi,
  startWitnessApi,
  witnessPort,
} from "./api.js";
import { CheckpointStore } from "./store.js";

const DID = "did:plc:publisher";
const STREAM = "releases";
const CID = "bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifviwxc4b5mmd6iurgy";
const KEY = "did:key:zQ3shXjHeiBuRCKmM36cuYnm7YEMzhGnCmCyW92sRJ9pribSF";

/**
 * A checkpoint for `seq`, with a proof that is not checked here.
 *
 * @param seq - The head's seq.
 * @param over - Fields to change.
 * @returns The checkpoint.
 */
function checkpoint(
  seq: number,
  over: Partial<WitnessCheckpoint> = {},
): WitnessCheckpoint {
  return {
    did: DID,
    stream: STREAM,
    seq,
    eventCid: CID,
    headCid: CID,
    commitCid: `${CID}-c${seq}`,
    rev: `rev-${seq}`,
    proofCar: "OqJlcm9vdHM=",
    signingKey: KEY,
    observedAt: `2026-11-19T18:00:0${seq}.000Z`,
    ...over,
  };
}

/**
 * The query for one stream.
 *
 * @param did - Publisher DID.
 * @param stream - Stream name.
 * @returns The request target.
 */
function query(did: string, stream: string): string {
  return `/checkpoints?${new URLSearchParams({ did, stream }).toString()}`;
}

let store: CheckpointStore;
let api: RunningWitnessApi;

beforeEach(async () => {
  store = new CheckpointStore(":memory:");
  api = await startWitnessApi({ store, port: 0 });
});

afterEach(async () => {
  await api.close();
  store.close();
  vi.restoreAllMocks();
});

describe("GET /checkpoints", () => {
  test("returns the latest and past checkpoints, newest first, as the contract says", async () => {
    store.add(checkpoint(1));
    store.add(checkpoint(3));
    // A rollback: the publisher now claims seq 2, and seq 3 stays as evidence.
    store.add(checkpoint(2));
    store.add(checkpoint(9, { stream: "other" }));
    store.add(checkpoint(9, { did: "did:plc:someoneelse" }));

    const response = await fetch(api.url + query(DID, STREAM));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^application\/json/);
    const body = parseCheckpointsResponse(await response.json());
    expect(body.checkpoints.map((cp) => cp.seq)).toEqual([2, 3, 1]);
    expect(body).toEqual({ checkpoints: store.list(DID, STREAM) });
    expect(body.checkpoints[0]?.proofCar).toBe("OqJlcm9vdHM=");
  });

  test("returns an empty list for a stream it has not seen", async () => {
    store.add(checkpoint(1));

    const response = await fetch(api.url + query(DID, "unknown"));

    expect(response.status).toBe(200);
    expect(parseCheckpointsResponse(await response.json())).toEqual({
      checkpoints: [],
    });
  });

  test("serves a checkpoint for a did:key publisher, as the S0 source stores", async () => {
    store.add(checkpoint(1, { did: KEY }));

    const response = await fetch(api.url + query(KEY, STREAM));

    expect((await response.json()) as unknown).toEqual({
      checkpoints: [checkpoint(1, { did: KEY })],
    });
  });

  test.each([
    ["no query", "/checkpoints"],
    ["no stream", `/checkpoints?did=${DID}`],
    ["no did", `/checkpoints?stream=${STREAM}`],
    ["a bad did", query("not-a-did", STREAM)],
    ["a bad stream", query(DID, "Bad-Stream")],
    ["did twice", `${query(DID, STREAM)}&did=${encodeURIComponent(DID)}`],
    ["stream twice", `${query(DID, STREAM)}&stream=other`],
  ])("answers 400 for %s", async (_case, target) => {
    const response = await fetch(api.url + target);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "InvalidRequest" });
  });

  test("answers HEAD with the headers only", async () => {
    store.add(checkpoint(1));

    const response = await fetch(api.url + query(DID, STREAM), {
      method: "HEAD",
    });

    expect(response.status).toBe(200);
    expect(Number(response.headers.get("content-length"))).toBeGreaterThan(0);
    expect(await response.text()).toBe("");
  });
});

describe("other requests", () => {
  test.each(["POST", "PUT", "DELETE"])(
    "refuses %s: the API is read-only",
    async (method) => {
      const response = await fetch(api.url + query(DID, STREAM), { method });

      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("GET, HEAD");
      expect(store.list(DID, STREAM)).toEqual([]);
    },
  );

  test("answers 404 for any other path", async () => {
    const response = await fetch(`${api.url}/checkpoints/extra`);

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: "NotFound" });
  });

  test("answers 500 without details when the store fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = await startWitnessApi({
      store: {
        list: () => {
          throw new Error("database is locked");
        },
      },
      port: 0,
    });
    try {
      const response = await fetch(failing.url + query(DID, STREAM));

      expect(response.status).toBe(500);
      const text = await response.text();
      expect(text).not.toContain("locked");
      expect(JSON.parse(text)).toMatchObject({ error: "InternalServerError" });
    } finally {
      await failing.close();
    }
  });
});

describe("answer", () => {
  test("reads only the path and query of the target", () => {
    store.add(checkpoint(1));

    expect(answer(store, "GET", query(DID, STREAM))).toEqual({
      status: 200,
      body: { checkpoints: store.list(DID, STREAM) },
    });
  });
});

describe("witnessPort", () => {
  test("defaults to 2590 and takes WITNESS_PORT", () => {
    expect(witnessPort({})).toBe(DEFAULT_WITNESS_PORT);
    expect(DEFAULT_WITNESS_PORT).toBe(2590);
    expect(witnessPort({ WITNESS_PORT: "" })).toBe(2590);
    expect(witnessPort({ WITNESS_PORT: "3001" })).toBe(3001);
    expect(witnessPort({ WITNESS_PORT: "0" })).toBe(0);
  });

  test.each(["abc", "-1", "1.5", "65536", " 80"])(
    "rejects WITNESS_PORT=%j",
    (raw) => {
      expect(() => witnessPort({ WITNESS_PORT: raw })).toThrow(RangeError);
    },
  );

  test("listens on WITNESS_PORT when no port is given", async () => {
    // 0 asks for a free port, so a port other than 2590 shows it was read.
    vi.stubEnv("WITNESS_PORT", "0");
    try {
      const fromEnv = await startWitnessApi({ store });
      expect(new URL(fromEnv.url).port).not.toBe(String(DEFAULT_WITNESS_PORT));
      await fromEnv.close();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test("closing twice is the same as closing once", async () => {
    const extra = await startWitnessApi({ store, port: 0 });
    const first = extra.close();
    expect(extra.close()).toBe(first);
    await first;
  });
});
