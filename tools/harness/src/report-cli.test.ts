import { afterEach, expect, test, vi } from "vitest";
import { exportResults } from "./report.js";

vi.mock("./report.js", () => ({ exportResults: vi.fn() }));

const argv = process.argv;

afterEach(() => {
  process.argv = argv;
  process.exitCode = undefined;
  vi.resetModules();
  vi.restoreAllMocks();
});

test("exports the directories given and prints the report", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.mocked(exportResults).mockResolvedValue({ report: "tables", rows: 3 });
  process.argv = ["node", "report-cli.ts", "results/2026-12-02"];

  await import("./report-cli.js");
  expect(exportResults).toHaveBeenCalledWith(["results/2026-12-02"], "results");
  expect(log.mock.calls.map(([line]) => line)).toEqual([
    "tables",
    "3 run(s) written to results/results.csv and results/results.json.",
  ]);
  expect(process.exitCode).toBeUndefined();
});

test("prints the error and exits 1", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(exportResults).mockRejectedValue(new Error("Usage: x"));
  process.argv = ["node", "report-cli.ts"];

  await import("./report-cli.js");
  expect(error).toHaveBeenCalledWith("Usage: x");
  expect(process.exitCode).toBe(1);
});
