import { ChildProcess, spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPublish } from "@trustlab/publisher";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { listScenarios, runScenario, ScenarioSkippedError } from "./runner.js";

vi.mock("node:child_process", { spy: true });
vi.mock("node:fs/promises", { spy: true });
vi.mock("@trustlab/publisher", () => ({ runPublish: vi.fn() }));

/** Return a child that completes on the next event loop turn. */
function successfulStep() {
  const child = new ChildProcess();
  setImmediate(() => child.emit("close", 0));
  return child;
}

const cwd = process.cwd();
const published = [
  { seq: 1, rkey: "event", cid: "record", commitCid: "commit", rev: "rev" },
];
let dir: string;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-19T12:00:00Z"));
  dir = await mkdtemp(join(tmpdir(), "trustlab-harness-"));
  process.chdir(dir);
  vi.mocked(spawn).mockImplementation(successfulStep);
  vi.mocked(runPublish).mockResolvedValue(published);
});
afterEach(async () => {
  process.chdir(cwd);
  await rm(dir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.resetAllMocks();
});

test("resets and seeds before every publish and retains earlier configurations", async () => {
  const events: string[] = [];
  const runIds: (string | undefined)[] = [];
  const parentId = process.env.RUN_ID;
  vi.mocked(spawn).mockImplementation((_file, args) => {
    runIds.push(process.env.RUN_ID);
    if (Array.isArray(args)) events.push(args[1]);
    return successfulStep();
  });
  vi.mocked(runPublish).mockImplementation(async () => {
    runIds.push(process.env.RUN_ID);
    events.push("publish");
    return published;
  });
  const first = await runScenario("smoke", { runs: 2, config: "A0" });
  expect(events).toEqual(["reset", "up", "publish", "reset", "up", "publish"]);
  expect(new Set(first.map((row) => row.runId)).size).toBe(2);
  expect(runIds).toEqual(
    first.flatMap((row) => [row.runId, row.runId, row.runId]),
  );
  expect(process.env.RUN_ID).toBe(parentId);
  expect(first.map((row) => row.run)).toEqual([1, 2]);
  const second = await runScenario("smoke", { runs: 1, config: "S1" });
  expect(second[0]).toMatchObject({
    scenario: "smoke",
    config: "S1",
    run: 1,
    outcome: {
      counts: { published: 1 },
      timingsMs: { publish: expect.any(Number) },
    },
  });
  const path = join(
    dir,
    "results",
    first[0]!.startedAt.slice(0, 10),
    "smoke.json",
  );
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual([
    ...first,
    ...second,
  ]);
});

test("lists the checkpoint cost measurements as selectable scenarios", () => {
  expect(listScenarios().map((scenario) => scenario.name)).toContain(
    "checkpoint-cost-100",
  );
  expect(listScenarios().map((scenario) => scenario.name)).toContain(
    "checkpoint-cost-2000",
  );
});

test("rejects invalid requests before reset and releases the lock after failure", async () => {
  await expect(
    runScenario("unknown", { runs: 1, config: "A1" }),
  ).rejects.toThrow("Unknown scenario");
  await expect(runScenario("smoke", { runs: 0, config: "A1" })).rejects.toThrow(
    "positive integer",
  );
  expect(spawn).not.toHaveBeenCalled();
  vi.mocked(spawn).mockImplementationOnce(() => {
    throw new Error("reset failed");
  });
  await expect(runScenario("smoke", { runs: 1, config: "A1" })).rejects.toThrow(
    "reset failed",
  );
  expect(runPublish).not.toHaveBeenCalled();
  await expect(
    runScenario("smoke", { runs: 1, config: "A1" }),
  ).resolves.toHaveLength(1);
});

test("lists smoke, the recovery checks, and then the suite", () => {
  expect(listScenarios().map((scenario) => scenario.name)).toEqual([
    "smoke",
    "crash-recovery",
    "checkpoint-cost-100",
    "checkpoint-cost-2000",
    "recovery-100",
    "recovery-2000",
    "publish-during-rebuild",
    "interior-edit",
    "suffix-rewrite",
    "truncation",
    "rewrite-before-witness",
    "signed-withdrawal",
    "pds-unreachable",
  ]);
});

test("skips a scenario that cannot run in a configuration before resetting", async () => {
  vi.mocked(access).mockRejectedValueOnce(new Error("ENOENT"));
  const run = runScenario("pds-unreachable", { runs: 1, config: "A1" });
  await expect(run).rejects.toBeInstanceOf(ScenarioSkippedError);
  await expect(run).rejects.toThrow("#56");
  expect(spawn).not.toHaveBeenCalled();
  // No lock was taken, so the next run can start.
  await expect(
    runScenario("smoke", { runs: 1, config: "S1" }),
  ).resolves.toHaveLength(1);
});

test("keeps an existing lock and stops before resetting the stack", async () => {
  const lock = join("results", ".running");
  await mkdir(lock, { recursive: true });
  await expect(runScenario("smoke", { runs: 1, config: "A0" })).rejects.toThrow(
    "Wait for the active run to finish",
  );
  expect(spawn).not.toHaveBeenCalled();
  await expect(mkdir(lock)).rejects.toMatchObject({ code: "EEXIST" });
});

test("a failed stack setup stops a standalone gate and restores the caller's run ID", async () => {
  vi.stubEnv("RUN_ID", "parent");
  const gate = { name: "week-1-gate", run: vi.fn() };
  vi.mocked(spawn).mockImplementationOnce(() => {
    const child = new ChildProcess();
    setImmediate(() => child.emit("close", 1));
    return child;
  });
  try {
    await expect(runScenario(gate, { runs: 3, config: "A0" })).rejects.toThrow(
      "stack:reset failed (exit 1)",
    );
    expect(gate.run).not.toHaveBeenCalled();
    expect(process.env.RUN_ID).toBe("parent");
  } finally {
    vi.unstubAllEnvs();
  }
});
