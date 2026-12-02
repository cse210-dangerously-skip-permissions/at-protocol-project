import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LocalEnv } from "@trustlab/contracts";
import { afterEach, expect, test, vi } from "vitest";
import { DEFAULT_DB, main, networkEnv, parseConsumeArgs } from "./main.js";
import { ConsumerStore } from "./store.js";

// Following the feed needs a PDS; this file tests the wiring around it.
const lib = vi.hoisted(() => ({
  stop: vi.fn(async () => {}),
  startConsumer: vi.fn(),
}));
vi.mock("./restart.js", () => ({ startConsumer: lib.startConsumer }));
vi.mock("@trustlab/contracts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@trustlab/contracts")>()),
  loadLocalEnv: (): Partial<LocalEnv> => ({
    PDS_URL: "http://localhost:2583",
    PLC_URL: "http://localhost:2582",
    PUBLISHER_DID: "did:plc:publisher",
  }),
}));

let dir: string | undefined;

afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true });
  dir = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  lib.startConsumer.mockReset();
  lib.stop.mockClear();
});

test("uses the database on disk by default, or the one given", () => {
  expect(parseConsumeArgs([])?.db).toBe(DEFAULT_DB);
  expect(parseConsumeArgs(["--db", "other.db"])?.db).toBe("other.db");
});

test("--pds overrides the PDS URL, and is unset otherwise", () => {
  expect(parseConsumeArgs([])?.pds).toBeUndefined();
  expect(parseConsumeArgs(["--pds", "http://127.0.0.1:2584"])?.pds).toBe(
    "http://127.0.0.1:2584",
  );
});

test("--pds comes before PDS_URL, and the environment before .env.local", () => {
  const local = {
    PDS_URL: "http://localhost:2583",
    PLC_URL: "http://localhost:2582",
    PUBLISHER_DID: "did:plc:publisher",
    PUBLISHER_HANDLE: "publisher.test",
    PUBLISHER_PASSWORD: "publisher-pass",
    WITNESS_DID: "did:plc:witness",
    WITNESS_HANDLE: "witness.test",
    WITNESS_PASSWORD: "witness-pass",
  };
  const compose = { PDS_URL: "http://pds:2583", PLC_URL: "http://plc:2582" };

  expect(networkEnv(local, undefined, {})).toEqual(local);
  expect(networkEnv(local, undefined, compose)).toEqual({
    ...local,
    ...compose,
  });
  expect(networkEnv(local, "http://127.0.0.1:2584", compose)).toEqual({
    ...local,
    PDS_URL: "http://127.0.0.1:2584",
    PLC_URL: "http://plc:2582",
  });
});

test("--fresh starts empty and leaves the saved database alone", () => {
  dir = mkdtempSync(join(tmpdir(), "consume-"));
  const path = join(dir, "consumer.db");
  const saved = new ConsumerStore(path);
  saved.applyCommit({ cursor: 7, did: "did:plc:p", rev: "rev-a", events: [] });
  saved.close();

  const fresh = new ConsumerStore(parseConsumeArgs(["--fresh"])!.db);
  expect(fresh.getCheckpoint()).toEqual({ cursor: null, revs: {} });
  fresh.close();

  const reopened = new ConsumerStore(parseConsumeArgs(["--db", path])!.db);
  expect(reopened.getCheckpoint().cursor).toBe(7);
  reopened.close();
});

test("rejects --fresh with --db and unknown options", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  expect(() => parseConsumeArgs(["--fresh", "--db", "x.db"])).toThrow(
    RangeError,
  );
  expect(await main(["--fresh", "--db", "x.db"])).toBe(2);
  expect(await main(["--nope"])).toBe(2);
});

test("--help prints usage and exits 0", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  expect(await main(["--help"])).toBe(0);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("--fresh"));
});

test("follows the PDS it is given into memory until Ctrl+C", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  lib.startConsumer.mockResolvedValue({ stop: lib.stop });
  vi.stubEnv("PLC_URL", "http://plc:2582");
  vi.stubEnv("WITNESS_URL", "");

  const running = main(["--fresh", "--pds", "http://127.0.0.1:2584"]);
  await vi.waitFor(() =>
    expect(log).toHaveBeenCalledWith(expect.stringContaining("consuming")),
  );
  const options = lib.startConsumer.mock.calls[0]?.[0] as {
    env: LocalEnv;
    witness?: unknown;
    allow: (did: string) => boolean;
  };
  expect(options.env).toMatchObject({
    PDS_URL: "http://127.0.0.1:2584",
    PLC_URL: "http://plc:2582",
  });
  expect(options.witness).toBeUndefined();
  expect(options.allow("did:plc:publisher")).toBe(true);
  expect(options.allow("did:plc:other")).toBe(false);
  expect(log).toHaveBeenCalledWith(
    expect.stringContaining("into memory (fresh)"),
  );

  process.emit("SIGINT");
  expect(await running).toBe(0);
  expect(lib.stop).toHaveBeenCalledOnce();
  expect(log).toHaveBeenLastCalledWith(expect.stringContaining("stopped"));
});
