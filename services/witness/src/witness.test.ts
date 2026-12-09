import { createHash } from "node:crypto";
import { Secp256k1Keypair } from "@atproto/crypto";
import {
  blocksToCarFile,
  cidForRecord,
  MemoryBlockstore,
  readCarWithRoot,
  Repo,
  WriteOpAction,
} from "@atproto/repo";
import { checkCheckpoint } from "@trustlab/auditor";
import {
  HEAD_NSID,
  headRkey,
  type LocalEnv,
  type WitnessCheckpoint,
} from "@trustlab/contracts";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { COMMIT_TYPE } from "./capture.js";
import { startWitness } from "./witness.js";

// Stand-ins for the network: the frames the PDS would send, and the key
// lookup on PLC.
const lib = vi.hoisted(() => ({
  frames: [] as unknown[],
  subscriptionError: undefined as Error | undefined,
  resolveKey: vi.fn<(did: string, force?: boolean) => Promise<string>>(),
}));
vi.mock("@atproto/xrpc-server", () => ({
  Subscription: class {
    constructor(
      private readonly options: { validate: (value: unknown) => unknown },
    ) {}

    async *[Symbol.asyncIterator]() {
      for (const frame of lib.frames) yield this.options.validate(frame);
      if (lib.subscriptionError) throw lib.subscriptionError;
    }
  },
}));
vi.mock("@atproto/identity", () => ({
  IdResolver: class {
    did = { resolveAtprotoKey: lib.resolveKey };
  },
  MemoryCache: class {},
}));

const DID = "did:plc:publisher";
const STREAM = "releases";
// Any well-formed CID; this one is the example in lexicons/README.md.
const EVENT_CID = "bafyreidfayvfuwqa7qlnopdjiqrxzs6blmoeu4rujcjtnci5beludirz2a";
const env = {
  PDS_URL: "http://localhost:2583",
  PLC_URL: "http://localhost:2582",
} as LocalEnv;

let key: Secp256k1Keypair;
let frame: Record<string, unknown>;
let headCid: string;
let added: WitnessCheckpoint[];
let receipts: WitnessCheckpoint[];
let receiptWriterFailure: Error | undefined;

/**
 * A secp256k1 key derived from a label, so tests need no random keys.
 *
 * @param label - Any text; the same label gives the same key.
 * @returns The keypair.
 */
function fixedKey(label: string): Promise<Secp256k1Keypair> {
  return Secp256k1Keypair.import(createHash("sha256").update(label).digest());
}

/**
 * Feed frames through a witness and wait until it has handled them all.
 *
 * @param frames - What the PDS sends.
 */
async function run(...frames: unknown[]): Promise<void> {
  await runWithResult("stored", ...frames);
}

async function runWithResult(
  result: "stored" | "duplicate",
  ...frames: unknown[]
): Promise<void> {
  await runWithOptions(result, true, ...frames);
}

async function runWithOptions(
  result: "stored" | "duplicate",
  withReceiptWriter: boolean,
  ...frames: unknown[]
): Promise<void> {
  lib.frames = frames;
  await startWitness({
    env,
    store: {
      add: (cp) => {
        added.push(cp);
        return result;
      },
    },
    allow: (did) => did === DID,
    ...(withReceiptWriter
      ? {
          receiptWriter: {
            publish: async (checkpoint: WitnessCheckpoint) => {
              if (receiptWriterFailure) throw receiptWriterFailure;
              receipts.push(checkpoint);
            },
          },
        }
      : {}),
  }).stop();
}

beforeAll(async () => {
  // A signed commit that creates the head, as the PDS would emit it.
  key = await fixedKey("publisher");
  const head = {
    $type: HEAD_NSID,
    stream: STREAM,
    seq: 1,
    eventCid: EVENT_CID,
  };
  const commit = await Repo.formatInitCommit(
    new MemoryBlockstore(),
    DID,
    key,
    [
      {
        action: WriteOpAction.Create,
        collection: HEAD_NSID,
        rkey: headRkey(STREAM),
        record: head,
      },
    ],
    "3m5k2aaaaaa22",
  );
  const cid = await cidForRecord(head);
  headCid = cid.toString();
  frame = {
    $type: COMMIT_TYPE,
    repo: DID,
    commit: commit.cid,
    rev: commit.rev,
    blocks: await blocksToCarFile(commit.cid, commit.newBlocks),
    ops: [{ action: "create", path: `${HEAD_NSID}/${headRkey(STREAM)}`, cid }],
  };
});

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  lib.resolveKey.mockReset().mockResolvedValue(key.did());
  lib.subscriptionError = undefined;
  added = [];
  receipts = [];
  receiptWriterFailure = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
});

test("stores a checkpoint of a head update that verifies offline", async () => {
  await run(frame);

  expect(added).toHaveLength(1);
  const [cp] = added;
  expect(cp).toMatchObject({
    did: DID,
    stream: STREAM,
    seq: 1,
    eventCid: EVENT_CID,
    headCid,
    rev: frame.rev,
    signingKey: key.did(),
  });
  expect(await checkCheckpoint(cp!)).toEqual({ valid: true });
  expect(receipts).toEqual([cp]);
});

test("does not publish another receipt for a duplicate checkpoint", async () => {
  await runWithResult("duplicate", frame);

  expect(added).toHaveLength(1);
  expect(receipts).toEqual([]);
});

test("does not publish receipts when no writer is configured", async () => {
  await runWithOptions("stored", false, frame);

  expect(added).toHaveLength(1);
  expect(receipts).toEqual([]);
});

test("keeps a verified checkpoint when receipt publication fails", async () => {
  receiptWriterFailure = new Error("PDS unavailable");

  await run(frame);

  expect(added).toHaveLength(1);
  expect(receipts).toEqual([]);
  expect(console.error).toHaveBeenCalledWith(
    expect.stringContaining("witness: receipt not published"),
  );
});

test("logs and stores nothing when one byte of the frame is changed", async () => {
  const blocks = Buffer.from(frame.blocks as Uint8Array);
  const record = (await readCarWithRoot(blocks)).blocks.get(
    (frame.ops as { cid: never }[])[0]!.cid,
  );
  const last = blocks.indexOf(record!) + record!.length - 1;
  blocks.writeUInt8(blocks.readUInt8(last) ^ 0x01, last);

  await run({ ...frame, blocks: new Uint8Array(blocks) });

  expect(added).toEqual([]);
  expect(console.error).toHaveBeenCalledWith(
    expect.stringContaining(
      `witness: not stored did=${DID} rev=${String(frame.rev)} stream=${STREAM}:`,
    ),
  );
});

test("logs the underlying cause when a signing key lookup fails", async () => {
  lib.resolveKey.mockRejectedValueOnce(
    new Error("fetch failed", { cause: new Error("PLC connection refused") }),
  );

  await run(frame);

  expect(console.error).toHaveBeenCalledWith(
    expect.stringContaining("PLC connection refused"),
  );
});

test("refetches the key once when the cached one fails", async () => {
  const stale = await fixedKey("old key");
  lib.resolveKey.mockResolvedValueOnce(stale.did());

  await run(frame);

  expect(lib.resolveKey).toHaveBeenLastCalledWith(DID, true);
  expect(added.map((cp) => cp.signingKey)).toEqual([key.did()]);
});

test("ignores other DIDs and skips malformed frames", async () => {
  await run(
    { ...frame, repo: "did:plc:stranger" },
    { $type: COMMIT_TYPE, repo: DID, rev: 5 },
    { $type: "com.atproto.sync.subscribeRepos#identity", did: DID },
    frame,
  );

  expect(added).toHaveLength(1);
  expect(console.error).toHaveBeenCalledWith(
    expect.stringContaining("witness: skipped frame:"),
  );
});

test("logs subscription failures unless shutdown was requested", async () => {
  lib.subscriptionError = new Error("PDS stream failed");
  const witness = startWitness({
    env,
    store: {
      add: (checkpoint) => {
        added.push(checkpoint);
        return "stored";
      },
    },
    allow: (did) => did === DID,
    receiptWriter: { publish: async () => {} },
  });

  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await witness.stop();

  expect(console.error).toHaveBeenCalledWith(
    expect.stringContaining("witness: subscription: Error: PDS stream failed"),
  );
});
