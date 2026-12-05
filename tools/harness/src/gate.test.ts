import { execFileSync } from "node:child_process";
import { runPublish } from "@trustlab/publisher";
import { expect, test, vi } from "vitest";
import { runGate } from "./gate.js";
import { runScenario } from "./runner.js";
import { runCrashRecovery } from "./scenarios/crash-recovery.js";

vi.mock("node:child_process", { spy: true });
vi.mock("@trustlab/contracts", () => ({ loadLocalEnv: vi.fn() }));
vi.mock("@trustlab/publisher", () => ({ runPublish: vi.fn() }));
vi.mock("./scenarios/crash-recovery.js", () => ({ runCrashRecovery: vi.fn() }));
vi.mock("./runner.js", () => ({ runScenario: vi.fn() }));

test.each([false, true])(
  "reports every check with a first-run failure of %s",
  async (fail) => {
    const lines: string[] = [];
    const record = (label: string) => lines.push(label);
    vi.spyOn(console, "log").mockImplementation(record);
    vi.spyOn(console, "error").mockImplementation(record);
    vi.mocked(runScenario).mockImplementation(async (scenario, options) => {
      expect(options).toEqual({ runs: 3, config: "A0" });
      if (typeof scenario === "string") throw new Error("expected the gate");
      const rows = [];
      for (let run = 1; run <= options.runs; run++) {
        const ctx = { run, config: options.config, runId: String(run) };
        rows.push({
          ...ctx,
          scenario: scenario.name,
          startedAt: "",
          outcome: await scenario.run(ctx),
        });
      }
      return rows;
    });
    const event = {
      seq: 1,
      cid: "cid",
      rkey: "rkey",
      commitCid: "commit",
      rev: "rev",
    };
    vi.mocked(runPublish).mockResolvedValue([event, { ...event, seq: 2 }]);
    const recovered = {
      published: 20,
      missing: 0,
      extra: 0,
      atKill: 1,
      restartMs: 10,
    };
    vi.mocked(runCrashRecovery).mockResolvedValue(recovered);
    vi.mocked(execFileSync).mockReturnValue(Buffer.alloc(0));
    if (fail)
      vi.mocked(runCrashRecovery).mockResolvedValueOnce({
        ...recovered,
        missing: 1,
      });
    try {
      expect(await runGate()).toBe(fail ? 1 : 0);
      expect(lines).toHaveLength(12);
      expect(lines.filter((line) => line.startsWith("FAIL"))).toEqual(
        fail
          ? ["FAIL run 1/3 step 3/4 recover the reference view after a crash"]
          : [],
      );
      expect(lines.at(-1)).toBe(
        "PASS run 3/3 step 4/4 reject every tampered fixture",
      );
    } finally {
      vi.restoreAllMocks();
    }
  },
);
