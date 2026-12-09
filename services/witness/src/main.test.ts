import type { LocalEnv } from "@trustlab/contracts";
import { afterEach, expect, test, vi } from "vitest";
import { DEFAULT_DB, main, parseWitnessArgs } from "./main.js";

// The capture needs a PDS; this file tests the wiring around it.
const lib = vi.hoisted(() => ({
  stop: vi.fn(async () => {}),
  startWitness: vi.fn(),
  createReceiptWriter: vi.fn(async () => ({ publish: vi.fn(async () => {}) })),
}));
vi.mock("./witness.js", () => ({ startWitness: lib.startWitness }));
vi.mock("./receipts.js", () => ({
  createReceiptWriter: lib.createReceiptWriter,
}));
vi.mock("@trustlab/contracts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@trustlab/contracts")>()),
  loadLocalEnv: (): Partial<LocalEnv> => ({
    PDS_URL: "http://localhost:2583",
    PLC_URL: "http://localhost:2582",
    PUBLISHER_DID: "did:plc:publisher",
  }),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  lib.startWitness.mockReset();
  lib.createReceiptWriter.mockClear();
  lib.stop.mockClear();
});

test("uses witness.db by default, or the database given", () => {
  expect(parseWitnessArgs([])).toEqual({ db: DEFAULT_DB });
  expect(DEFAULT_DB).toBe("witness.db");
  expect(parseWitnessArgs(["--db", "other.db"])).toEqual({ db: "other.db" });
});

test("--help prints usage and exits 0", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  expect(await main(["--help"])).toBe(0);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("--db"));
});

test("exits 2 for an unknown option", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(await main(["--nope"])).toBe(2);
  expect(error).toHaveBeenCalledWith(expect.stringContaining("usage"));
});

test("exits 2 for a bad WITNESS_PORT before opening anything", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubEnv("WITNESS_PORT", "not-a-port");
  expect(await main([])).toBe(2);
  expect(error).toHaveBeenCalledWith(expect.stringContaining("WITNESS_PORT"));
  expect(lib.startWitness).not.toHaveBeenCalled();
});

test("captures the publisher's heads and serves them until Ctrl+C", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  lib.startWitness.mockReturnValue({ stop: lib.stop });
  vi.stubEnv("WITNESS_PORT", "0");

  const running = main(["--db", ":memory:"]);
  await vi.waitFor(() =>
    expect(log).toHaveBeenCalledWith(expect.stringContaining("/checkpoints")),
  );
  const { msg } = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
    msg: string;
  };
  const url = /serving (\S+)/.exec(msg)?.[1] as string;
  const allow = (
    lib.startWitness.mock.calls[0]?.[0] as { allow: (did: string) => boolean }
  ).allow;
  expect(allow("did:plc:publisher")).toBe(true);
  expect(allow("did:plc:other")).toBe(false);

  const response = await fetch(`${url}?did=did:plc:publisher&stream=releases`);
  expect(await response.json()).toEqual({ checkpoints: [] });

  process.emit("SIGINT");
  expect(await running).toBe(0);
  expect(lib.stop).toHaveBeenCalledOnce();
  await expect(fetch(url)).rejects.toThrow();
});

test("publishes receipts when WITNESS_PUBLISH_RECEIPTS is enabled", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const receiptWriter = { publish: vi.fn(async () => {}) };
  lib.createReceiptWriter.mockResolvedValue(receiptWriter);
  lib.startWitness.mockReturnValue({ stop: lib.stop });
  vi.stubEnv("WITNESS_PORT", "0");
  vi.stubEnv("WITNESS_PUBLISH_RECEIPTS", "true");

  const running = main([]);
  await vi.waitFor(() =>
    expect(log).toHaveBeenCalledWith(expect.stringContaining("/checkpoints")),
  );

  expect(lib.createReceiptWriter).toHaveBeenCalledOnce();
  expect(lib.startWitness.mock.calls[0]?.[0]).toMatchObject({ receiptWriter });
  process.emit("SIGINT");
  expect(await running).toBe(0);
});
