import { ChildProcess, spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { compareWithWitness } from "@trustlab/auditor";
import { loadLocalEnv, type WitnessCheckpoint } from "@trustlab/contracts";
import { runAmend, runPublish, runTamper } from "@trustlab/publisher";
import { fetchSnapshot, planRebuild, SnapshotError } from "@trustlab/recovery";
import { startWitness } from "@trustlab/witness";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { RunContext } from "../runner.js";
import { openBaselineLab } from "./baseline-lab.js";
import { type Lab, labScenario, type OpenLab, WORKLOAD } from "./lab.js";

const fakes = vi.hoisted(() => ({
  witnessStore: { list: vi.fn(), close: vi.fn() },
  resolveAtprotoKey: vi.fn(),
}));

vi.mock("node:child_process", { spy: true });
vi.mock("node:fs/promises", { spy: true });
// The clock moves on by the time asked for, so polling never waits.
vi.mock("node:timers/promises", () => ({
  setTimeout: vi.fn(async (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
  }),
}));
vi.mock("@atproto/identity", () => ({
  IdResolver: vi.fn(function () {
    return { did: { resolveAtprotoKey: fakes.resolveAtprotoKey } };
  }),
}));
vi.mock("@trustlab/auditor", () => ({ compareWithWitness: vi.fn() }));
vi.mock("@trustlab/contracts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@trustlab/contracts")>()),
  loadLocalEnv: vi.fn(),
}));
vi.mock("@trustlab/publisher", () => ({
  login: vi.fn(async () => ({ did: "did:plc:publisher" })),
  runAmend: vi.fn(),
  runPublish: vi.fn(),
  runTamper: vi.fn(),
}));
vi.mock("@trustlab/recovery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@trustlab/recovery")>()),
  fetchSnapshot: vi.fn(),
  planRebuild: vi.fn(),
}));
vi.mock("./baseline-lab.js", () => ({ openBaselineLab: vi.fn() }));
vi.mock("@trustlab/witness", () => ({
  CheckpointStore: vi.fn(function () {
    return fakes.witnessStore;
  }),
  startWitness: vi.fn(),
}));

const env = {
  PDS_URL: "http://pds.test",
  PLC_URL: "http://plc.test",
  PUBLISHER_DID: "did:plc:publisher",
  PUBLISHER_HANDLE: "publisher.test",
  PUBLISHER_PASSWORD: "unused",
  WITNESS_DID: "did:plc:witness",
  WITNESS_HANDLE: "witness.test",
  WITNESS_PASSWORD: "unused",
};
const event = {
  did: env.PUBLISHER_DID,
  stream: "releases",
  seq: 1,
  rkey: "releases-000000000001",
  cid: "event1",
  record: { seq: 1 },
};
const head = {
  $type: "dev.trustlab.head" as const,
  stream: "releases",
  seq: 1,
  eventCid: "event1",
};
const accepted = { verdict: "accept" as const, reason: "no-witness" };
const stopWitness = vi.fn();

/**
 * A checkpoint of the stream's head, with just the fields the lab reads.
 *
 * @param seq - The head's seq.
 * @param eventCid - The event the head names.
 * @param rev - The repo rev of the commit that carried it.
 * @returns The checkpoint.
 */
function checkpoint(
  seq: number,
  eventCid: string,
  rev = "rev",
): WitnessCheckpoint {
  return { seq, eventCid, rev } as WitnessCheckpoint;
}

/**
 * Run a scenario with the given steps in one configuration.
 *
 * @param steps - What the scenario does before the audit.
 * @param config - The configuration.
 * @returns The outcome.
 */
function runSteps(
  steps: (lab: Lab) => Promise<void>,
  config: RunContext["config"] = "A0",
) {
  return labScenario({
    name: "example",
    expected: {
      S0: accepted,
      S1: accepted,
      A0: accepted,
      A1: accepted,
    },
    steps,
  }).run({ config, run: 1, runId: "run" });
}

/**
 * A child process that exits with `code` on the next turn.
 *
 * @param code - The exit code.
 * @returns The child.
 */
function finishedChild(code: number): ChildProcess {
  const child = new ChildProcess();
  setImmediate(() => child.emit("close", code));
  return child;
}

/**
 * A `fault.mjs proxy` process that prints `line` when it starts and exits
 * when killed. Like a real process, it exits only once: killing one that
 * has already exited does nothing.
 *
 * @param line - What it prints, or `null` to exit with code 1 instead.
 * @returns The child.
 */
function proxyChild(line: string | null): ChildProcess {
  const child = new ChildProcess();
  const stdout = new PassThrough();
  let exited = false;
  const exit = (code: number) => {
    if (exited) return;
    exited = true;
    child.emit("exit", code);
  };
  Object.assign(child, {
    stdout,
    kill: vi.fn(() => {
      if (exited) return false;
      setImmediate(() => exit(0));
      return true;
    }),
  });
  setImmediate(() => {
    if (line === null) exit(1);
    else stdout.write(line);
  });
  return child;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.mocked(loadLocalEnv).mockReturnValue(env);
  vi.mocked(fetchSnapshot).mockResolvedValue({
    did: env.PUBLISHER_DID,
    rev: "rev1",
    commitCid: "commit1",
    events: [event],
    head: { releases: head },
  });
  vi.mocked(planRebuild).mockReturnValue({ events: [event], gaps: [] });
  vi.mocked(compareWithWitness).mockResolvedValue(accepted);
  vi.mocked(startWitness).mockReturnValue({ stop: stopWitness });
  fakes.witnessStore.list.mockReturnValue([]);
  fakes.resolveAtprotoKey.mockResolvedValue("did:key:publisher");
});
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

test("every configuration can run", async () => {
  const scenario = labScenario({
    name: "example",
    expected: { S0: accepted, S1: accepted, A0: accepted, A1: accepted },
    steps: async () => {},
  });
  for (const config of ["S0", "S1", "A0", "A1"] as const) {
    expect(await scenario.unavailable?.(config)).toBeUndefined();
  }
});

test("S0 and S1 run the steps on a baseline lab, without the AT stack", async () => {
  const outcome = { verdict: accepted };
  const lab = {
    audit: vi.fn(async () => outcome),
    close: vi.fn(async () => {}),
  } as unknown as OpenLab;
  vi.mocked(openBaselineLab).mockResolvedValue(lab);
  const steps = vi.fn(async () => {});

  expect(await runSteps(steps, "S0")).toBe(outcome);
  expect(await runSteps(steps, "S1")).toBe(outcome);
  expect(vi.mocked(openBaselineLab).mock.calls).toEqual([
    [WORKLOAD, false],
    [WORKLOAD, true],
  ]);
  expect(steps).toHaveBeenCalledWith(lab);
  expect(lab.close).toHaveBeenCalledTimes(2);
  expect(loadLocalEnv).not.toHaveBeenCalled();
});

test("a scenario that cuts the PDS is skipped when the fault tool is missing", async () => {
  const scenario = labScenario({
    name: "cut",
    expected: { S0: accepted, S1: accepted, A0: accepted, A1: accepted },
    needsFault: true,
    steps: async () => {},
  });
  vi.mocked(access).mockResolvedValueOnce();
  expect(await scenario.unavailable?.("A0")).toBeUndefined();
  vi.mocked(access).mockRejectedValueOnce(new Error("ENOENT"));
  expect(await scenario.unavailable?.("A1")).toMatch(
    /cut needs the fault tool \(#56\).*fault\.mjs is missing/,
  );
  // S0 stops its own server instead, so it never looks for the tool.
  vi.mocked(access).mockClear();
  expect(await scenario.unavailable?.("S1")).toBeUndefined();
  expect(access).not.toHaveBeenCalled();
});

test("A0 audits a fresh view of the snapshot with no witness", async () => {
  vi.mocked(runPublish).mockResolvedValue([
    { seq: 1, rkey: event.rkey, cid: "event1", commitCid: "c", rev: "r" },
  ]);
  const outcome = await runSteps(async (lab) => {
    await lab.startWitness();
    await lab.publish(1);
  });

  expect(startWitness).not.toHaveBeenCalled();
  expect(runPublish).toHaveBeenCalledWith(
    { stream: "releases", count: 1, seed: 1 },
    { session: { did: env.PUBLISHER_DID } },
  );
  expect(fetchSnapshot).toHaveBeenCalledWith({
    pdsUrl: env.PDS_URL,
    plcUrl: env.PLC_URL,
    did: env.PUBLISHER_DID,
  });
  expect(compareWithWitness).toHaveBeenCalledWith(
    { did: env.PUBLISHER_DID, stream: "releases" },
    [event],
    [],
    expect.any(Function),
    head,
  );
  expect(outcome).toEqual({
    verdict: accepted,
    counts: {
      checkpoints: 0,
      checkpointsValid: 0,
      proofBytesTotal: 0,
      proofBytesMax: 0,
    },
    timingsMs: { recovery: expect.any(Number), verification: 0 },
  });
});

test("A1 waits for the witness to see each head and audits its checkpoints", async () => {
  const seen = [checkpoint(5, "event5"), checkpoint(6, "withdraw6")];
  fakes.witnessStore.list.mockReturnValueOnce([]).mockReturnValue(seen);
  vi.mocked(runPublish).mockResolvedValue([
    { seq: 5, rkey: "r5", cid: "event5", commitCid: "c", rev: "r" },
  ]);
  vi.mocked(runAmend).mockResolvedValue({
    seq: 6,
    rkey: "r6",
    cid: "withdraw6",
    commitCid: "c",
    rev: "r",
  });

  await runSteps(async (lab) => {
    await lab.startWitness();
    await lab.startWitness();
    await lab.publish(5);
    await lab.withdraw(2);
  }, "A1");

  expect(startWitness).toHaveBeenCalledOnce();
  expect(
    vi.mocked(startWitness).mock.calls[0]?.[0].allow(env.PUBLISHER_DID),
  ).toBe(true);
  expect(
    vi.mocked(startWitness).mock.calls[0]?.[0].allow(env.WITNESS_DID),
  ).toBe(false);
  expect(runAmend).toHaveBeenCalledWith(
    { kind: "withdraw", stream: "releases", seq: 2, seed: 1 },
    { session: { did: env.PUBLISHER_DID } },
  );
  expect(vi.mocked(compareWithWitness).mock.calls[0]?.[2]).toEqual(seen);
  expect(stopWitness).toHaveBeenCalledOnce();
  expect(fakes.witnessStore.close).toHaveBeenCalledOnce();
});

test("a tamper waits for the witness only when it moves the head", async () => {
  fakes.witnessStore.list.mockReturnValue([checkpoint(5, "rewritten5", "r")]);
  vi.mocked(runTamper)
    .mockResolvedValueOnce({ events: [], commitCid: "c", rev: "r" })
    .mockResolvedValueOnce({
      events: [],
      head: { seq: 5, eventCid: "rewritten5" },
      commitCid: "c",
      rev: "r",
    })
    .mockResolvedValueOnce({
      events: [],
      head: { seq: 3, eventCid: "never" },
      commitCid: "c",
      rev: "r",
    });

  await expect(
    runSteps(async (lab) => {
      await lab.startWitness();
      await lab.edit(3);
      await lab.rewrite(3);
      await lab.truncate(3);
    }, "A1"),
  ).rejects.toThrow("the witness did not store releases seq=3 cid=never");

  expect(vi.mocked(runTamper).mock.calls.map(([args]) => args)).toEqual([
    { tool: "edit", stream: "releases", seq: 3 },
    { tool: "rewrite", stream: "releases", from: 3 },
    { tool: "truncate", stream: "releases", to: 3 },
  ]);
  // The witness is stopped even though a step failed.
  expect(stopWitness).toHaveBeenCalledOnce();
  expect(compareWithWitness).not.toHaveBeenCalled();
});

test("a truncation back to a witnessed head waits for its own commit", async () => {
  const earlier = checkpoint(3, "event3", "rev3");
  const truncated = checkpoint(3, "event3", "rev6");
  fakes.witnessStore.list
    .mockReturnValueOnce([earlier])
    .mockReturnValueOnce([earlier])
    .mockReturnValue([truncated, earlier]);
  vi.mocked(runTamper).mockResolvedValue({
    events: [],
    head: { seq: 3, eventCid: "event3" },
    commitCid: "c",
    rev: "rev6",
  });

  await runSteps(async (lab) => {
    await lab.startWitness();
    await lab.truncate(3);
  }, "A1");

  // Two polls found only the earlier commit, the third the truncation.
  expect(vi.mocked(sleep).mock.calls.filter(([ms]) => ms === 100)).toHaveLength(
    2,
  );
  expect(vi.mocked(compareWithWitness).mock.calls[0]?.[2]).toEqual([
    truncated,
    earlier,
  ]);
});

test("with after, the audit leaves out checkpoints up to that rev", async () => {
  const before = checkpoint(5, "event5", "3aaaaaaaaaa22");
  const at = checkpoint(5, "rewritten5", "3bbbbbbbbbb22");
  const after = checkpoint(6, "event6", "3cccccccccc22");
  fakes.witnessStore.list.mockReturnValue([after, at, before]);
  vi.mocked(runPublish).mockResolvedValue([
    { seq: 6, rkey: "r6", cid: "event6", commitCid: "c", rev: after.rev },
  ]);

  await runSteps(async (lab) => {
    await lab.startWitness({ after: at.rev });
    await lab.publish(1);
  }, "A1");

  // The witness may or may not have been sent the commit at `after`.
  expect(vi.mocked(compareWithWitness).mock.calls[0]?.[2]).toEqual([after]);
});

test("cutting the PDS audits through the blocked fault proxy", async () => {
  const proxy = proxyChild(
    "Proxying http://127.0.0.1:2584 to the PDS for consumer. Stop with Ctrl+C.\n",
  );
  vi.mocked(spawn)
    .mockReturnValueOnce(proxy)
    .mockImplementationOnce(() => finishedChild(0));
  vi.mocked(fetchSnapshot).mockRejectedValue(
    new SnapshotError("pds-unreachable", "connection refused"),
  );

  const outcome = await runSteps((lab) => lab.cutPds());

  expect(vi.mocked(spawn).mock.calls.map(([, args]) => args?.slice(1))).toEqual(
    [
      ["proxy", "consumer"],
      ["block", "consumer"],
    ],
  );
  expect(vi.mocked(fetchSnapshot).mock.calls[0]?.[0].pdsUrl).toBe(
    "http://127.0.0.1:2584",
  );
  expect(compareWithWitness).toHaveBeenCalledWith(
    { did: env.PUBLISHER_DID, stream: "releases" },
    "unreachable",
    [],
    expect.any(Function),
    undefined,
  );
  // No snapshot arrived, so there is no rebuild time to report.
  expect(outcome.timingsMs).toEqual({ verification: 0 });
  expect(proxy.kill).toHaveBeenCalledWith("SIGINT");
});

test("the fault tool's failures stop the run", async () => {
  // The proxy exits on its own, so cleanup must not wait for another exit.
  const early = proxyChild(null);
  vi.mocked(spawn).mockReturnValueOnce(early);
  await expect(runSteps((lab) => lab.cutPds())).rejects.toThrow(
    "the fault proxy exited before it started (exit 1)",
  );
  expect(early.kill).toHaveReturnedWith(false);

  vi.mocked(spawn).mockReturnValueOnce(proxyChild("something else\n"));
  await expect(runSteps((lab) => lab.cutPds())).rejects.toThrow(
    "unexpected fault proxy output: something else",
  );

  vi.mocked(spawn)
    .mockReturnValueOnce(proxyChild("Proxying http://127.0.0.1:2584\n"))
    .mockImplementationOnce(() => finishedChild(1));
  await expect(runSteps((lab) => lab.cutPds())).rejects.toThrow(
    "fault block failed (exit 1)",
  );
});

test("a snapshot that fails for another reason stops the run", async () => {
  vi.mocked(fetchSnapshot).mockRejectedValue(
    new SnapshotError("invalid-repo", "bad signature"),
  );
  await expect(runSteps(async () => {})).rejects.toThrow("bad signature");
  vi.mocked(fetchSnapshot).mockRejectedValue(new Error("boom"));
  await expect(runSteps(async () => {})).rejects.toThrow("boom");
  expect(compareWithWitness).not.toHaveBeenCalled();
});
