import { Secp256k1Keypair } from "@atproto/crypto";
import { verifyCheckpoint } from "@trustlab/auditor";
import {
  type BaselineHead,
  headBytes,
  isSignedHeadCheckpoint,
  parseSignedHeadProof,
  type SignedHead,
  signedHeadCid,
} from "@trustlab/contracts";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import { CheckpointStore } from "../store.js";
import {
  type RunningHttpWitness,
  signedHeadCheckpoint,
  startHttpWitness,
} from "./http.js";

const URL = "http://s0.test";
const CID = (n: number) =>
  `bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifviwxc4b5mmd6iur${String(n).padStart(3, "0")}`;

let server: Secp256k1Keypair;
let other: Secp256k1Keypair;

beforeAll(async () => {
  // Fixed keys, so a failure repeats.
  server = await Secp256k1Keypair.import("1".repeat(64));
  other = await Secp256k1Keypair.import("2".repeat(64));
});

/**
 * Sign a head.
 *
 * @param head - The head.
 * @param key - Who signs it. Defaults to the server.
 * @returns The signed head.
 */
async function sign(
  head: BaselineHead,
  key: Secp256k1Keypair = server,
): Promise<SignedHead> {
  const sig = await key.sign(headBytes(head));
  return { head, sig: Buffer.from(sig).toString("base64") };
}

/** What the fake S0 server answers for each stream's head. */
let answers: Map<string, () => Promise<Response>>;
let requests: string[];
let store: CheckpointStore;
let witness: RunningHttpWitness | undefined;

/** A fetch that serves `answers`. */
const fakeFetch: typeof globalThis.fetch = async (input) => {
  const url = String(input);
  requests.push(url);
  const stream = /\/streams\/([^/]+)\/head$/.exec(url)?.[1] ?? "";
  const answer = answers.get(stream);
  return answer ? answer() : new Response("not found", { status: 404 });
};

/**
 * Make the fake server serve a signed head for a stream.
 *
 * @param stream - The stream.
 * @param seq - The head's seq.
 * @param eventCid - The event it points at.
 * @param key - Who signs it. Defaults to the server.
 */
async function serve(
  stream: string,
  seq: number,
  eventCid = CID(seq),
  key: Secp256k1Keypair = server,
): Promise<void> {
  const signed = await sign({ stream, seq, eventCid }, key);
  answers.set(stream, async () => Response.json(signed));
}

/**
 * Start a witness that only polls when told to.
 *
 * @param streams - The streams to watch.
 * @returns The witness.
 */
function start(streams: string[] = ["releases"]): RunningHttpWitness {
  witness = startHttpWitness({
    url: `${URL}/`,
    publicKey: server.did(),
    streams,
    store,
    intervalMs: 3_600_000,
    fetch: fakeFetch,
  });
  return witness;
}

beforeEach(() => {
  answers = new Map();
  requests = [];
  store = new CheckpointStore(":memory:");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  await witness?.stop();
  witness = undefined;
  store.close();
  vi.restoreAllMocks();
});

describe("signedHeadCheckpoint", () => {
  test("builds an S1 checkpoint that verifies under the server's key", async () => {
    const signed = await sign({ stream: "releases", seq: 3, eventCid: CID(3) });
    const cp = await signedHeadCheckpoint(
      server.did(),
      signed,
      new Date("2026-12-01T00:00:00.000Z"),
    );

    const cid = await signedHeadCid(signed.head);
    expect(cp).toEqual({
      did: server.did(),
      stream: "releases",
      seq: 3,
      eventCid: CID(3),
      headCid: cid,
      commitCid: cid,
      rev: "3",
      proofCar: expect.any(String),
      signingKey: server.did(),
      observedAt: "2026-12-01T00:00:00.000Z",
    });
    expect(isSignedHeadCheckpoint(cp)).toBe(true);
    expect(parseSignedHeadProof(cp.proofCar)).toEqual(signed);
    expect(await verifyCheckpoint(cp)).toBe(true);
  });
});

describe("startHttpWitness", () => {
  test("stores each stream's signed head as a checkpoint, once", async () => {
    await serve("releases", 2);
    await serve("builds", 1);
    const running = start(["releases", "builds"]);

    await running.poll();
    await running.poll();

    expect(requests).toContain(`${URL}/streams/releases/head`);
    const [cp] = store.list(server.did(), "releases");
    expect(store.list(server.did(), "releases")).toHaveLength(1);
    expect(cp).toMatchObject({ seq: 2, eventCid: CID(2), rev: "2" });
    expect(await verifyCheckpoint(cp!)).toBe(true);
    expect(store.list(server.did(), "builds")).toMatchObject([{ seq: 1 }]);
  });

  test("keeps every head it saw: a new one, a rewrite at a seen seq, and a lower seq", async () => {
    const running = start();
    await serve("releases", 3);
    await running.poll();
    await serve("releases", 4);
    await running.poll();
    // The publisher rewrites seq 4, then rolls back to seq 2.
    await serve("releases", 4, CID(40));
    await running.poll();
    await serve("releases", 2);
    await running.poll();

    expect(
      store.list(server.did(), "releases").map((cp) => [cp.seq, cp.eventCid]),
    ).toEqual([
      [2, CID(2)],
      [4, CID(40)],
      [4, CID(4)],
      [3, CID(3)],
    ]);
  });

  test("skips a stream with no head yet", async () => {
    const running = start();

    await running.poll();

    expect(store.list(server.did(), "releases")).toEqual([]);
    expect(console.error).not.toHaveBeenCalled();
  });

  test.each([
    [
      "a head signed by another key",
      () => serve("releases", 1, CID(1), other),
      "not signed by",
    ],
    [
      "the head of another stream",
      () =>
        serve("builds", 1).then(() => {
          answers.set("releases", answers.get("builds")!);
        }),
      "got the head of builds",
    ],
    [
      "a malformed head",
      async () => {
        answers.set("releases", async () => Response.json({ head: {} }));
      },
      "invalid signed head",
    ],
    [
      "an error status",
      async () => {
        answers.set("releases", async () => new Response("", { status: 503 }));
      },
      "HTTP 503",
    ],
    [
      "a failed connection",
      async () => {
        answers.set("releases", async () => {
          throw new TypeError("fetch failed");
        });
      },
      "fetch failed",
    ],
  ])(
    "stores nothing for %s, and logs it once",
    async (_case, setUp, problem) => {
      await setUp();
      const running = start();

      await running.poll();
      await running.poll();

      expect(store.list(server.did(), "releases")).toEqual([]);
      expect(console.error).toHaveBeenCalledOnce();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining(problem),
      );
    },
  );

  test("goes on after a failure and says when the stream is readable again", async () => {
    answers.set("releases", async () => new Response("", { status: 503 }));
    const running = start();
    await running.poll();

    await serve("releases", 1);
    await running.poll();

    expect(store.list(server.did(), "releases")).toHaveLength(1);
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("readable again"),
    );
  });

  test("polls on its own every intervalMs", async () => {
    await serve("releases", 1);
    witness = startHttpWitness({
      url: URL,
      publicKey: server.did(),
      streams: ["releases"],
      store,
      intervalMs: 5,
      fetch: fakeFetch,
    });

    await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(3));
    expect(store.list(server.did(), "releases")).toHaveLength(1);
  });

  test("a poll asked for while one runs joins it", async () => {
    await serve("releases", 1);
    const running = start();

    await Promise.all([running.poll(), running.poll()]);

    // The poll started by `start` and the two joined it: one request.
    expect(requests).toHaveLength(1);
  });

  test("stop waits for the poll in progress and polls no more", async () => {
    let release!: () => void;
    answers.set(
      "releases",
      () =>
        new Promise((resolve) => {
          release = () => resolve(new Response("", { status: 404 }));
        }),
    );
    const running = start();
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    const stopping = running.stop();
    release();
    await stopping;
    await running.poll();

    expect(requests).toHaveLength(1);
  });

  test.each([
    [{ streams: ["Bad-Name"] }, "not a stream name"],
    [{ intervalMs: 0 }, "intervalMs"],
  ])("rejects %j", (over, message) => {
    expect(() =>
      startHttpWitness({
        url: URL,
        publicKey: server.did(),
        streams: ["releases"],
        store,
        fetch: fakeFetch,
        ...over,
      }),
    ).toThrow(message);
  });
});
