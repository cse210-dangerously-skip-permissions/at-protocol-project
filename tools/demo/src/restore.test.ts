import type { Verdict } from "@trustlab/contracts";
import type { Published } from "@trustlab/publisher";
import { describe, expect, test } from "vitest";
import {
  formatResults,
  LATE_WATCHER,
  matches,
  PREDICTIONS,
  type RestoreSteps,
  runRestoreDemo,
  walletLines,
} from "./restore.js";
import type { Ticket } from "./tickets.js";
import type { WatchedAudit } from "./watchers.js";

const ACCEPT: Verdict = { verdict: "accept", reason: "extends-witness" };
const TRUNCATED: Verdict = {
  verdict: "conflict",
  reason: "truncated",
  evidence: { seq: 6, witnessedCid: "bafyreihtedkqaaaa" },
};
const REWRITTEN: Verdict = {
  verdict: "conflict",
  reason: "rewritten",
  evidence: {
    seq: 6,
    witnessedCid: "bafyreihtedkqaaaa",
    currentCid: "bafyreico4qt7aaaa",
  },
};

/** An audit where every named watcher gives `verdict`. */
function audit(combined: Verdict, watchers: [string, Verdict][]): WatchedAudit {
  return {
    perWatcher: watchers.map(([name, verdict]) => ({
      name,
      checkpoints: 7,
      verdict,
    })),
    combined,
  };
}

const WATCHERS = ["Venue", "Marketplace", "Fan"];

/** Fake steps that publish seqs in order and answer each audit from `audits`. */
function fakeSteps(audits: WatchedAudit[]) {
  const calls: string[] = [];
  const lines: string[] = [];
  let seq = 0;
  const publish = (): Published => {
    seq += 1;
    return {
      seq,
      rkey: `tickets-${seq}`,
      cid: `bafyreiseq${seq}xxxxxx`,
      commitCid: "c",
      rev: "r",
    };
  };
  const steps: RestoreSteps = {
    say: (line) => lines.push(line),
    beat: async (title) => {
      calls.push(`beat: ${title}`);
    },
    sell: async (tickets: readonly Ticket[], seed) => {
      calls.push(`sell ${tickets.length} seed ${seed}`);
      return tickets.map(() => publish());
    },
    refund: async (target) => {
      calls.push(`refund #${target}`);
      return publish();
    },
    backup: async () => {
      calls.push("backup");
    },
    restore: async () => {
      calls.push("restore");
      seq = 5;
    },
    addWatcher: async (name) => {
      calls.push(`add ${name}`);
    },
    audit: async () => {
      calls.push("audit");
      const next = audits.shift();
      if (next === undefined) throw new Error("no more audits");
      return next;
    },
  };
  return { steps, calls, lines };
}

const all = (verdict: Verdict) =>
  WATCHERS.map((name): [string, Verdict] => [name, verdict]);

describe("runRestoreDemo", () => {
  test("runs the beats in order and every prediction matches the expected story", async () => {
    const { steps, calls, lines } = fakeSteps([
      audit(ACCEPT, all(ACCEPT)),
      audit(ACCEPT, all(ACCEPT)),
      audit(TRUNCATED, all(TRUNCATED)),
      audit(REWRITTEN, [...all(REWRITTEN), [LATE_WATCHER, ACCEPT]]),
    ]);
    const results = await runRestoreDemo(steps);
    expect(calls).toEqual([
      "beat: Selling tickets",
      "sell 4 seed 1",
      "refund #2",
      "audit",
      "beat: The nightly backup",
      "backup",
      "beat: More sales after the backup",
      "sell 2 seed 1",
      "audit",
      "beat: The database dies, and ops restores last night's backup",
      "restore",
      "audit",
      "beat: The app keeps selling",
      `add ${LATE_WATCHER}`,
      "sell 2 seed 2",
      "audit",
      "beat: Your ticket at the door",
    ]);
    expect(results.map((r) => [r.step, r.match])).toEqual([
      ["sales and a refund", true],
      ["after the backup", true],
      ["after the restore", true],
      ["after the resale", true],
      ["after the resale, late watcher", true],
    ]);
    expect(lines).toContain("  sold #6: seat A12 to you  (seq6xx)");
    expect(lines).toContain("  sold #6: seat A12 to Jordan  (seq6xx)");
    expect(lines.some((line) => line.includes("#5 refunds #2"))).toBe(true);
    expect(lines.some((line) => line.includes("The seat was sold twice"))).toBe(
      true,
    );
  });

  test("reports a mismatch, and a missing late watcher as unknown", async () => {
    const { steps } = fakeSteps([
      audit(ACCEPT, all(ACCEPT)),
      audit(ACCEPT, all(ACCEPT)),
      audit(ACCEPT, all(ACCEPT)),
      audit(REWRITTEN, all(REWRITTEN)),
    ]);
    const results = await runRestoreDemo(steps);
    expect(results.find((r) => r.step === "after the restore")?.match).toBe(
      false,
    );
    expect(results.at(-1)?.actual).toEqual({
      verdict: "unknown",
      reason: "late-watcher-missing",
    });
    expect(results.at(-1)?.match).toBe(false);
  });
});

describe("matches", () => {
  test("needs the same verdict and reason, and the evidence seq when one is predicted", () => {
    expect(matches(PREDICTIONS.restored, TRUNCATED)).toBe(true);
    expect(
      matches(PREDICTIONS.restored, { ...TRUNCATED, evidence: { seq: 7 } }),
    ).toBe(false);
    expect(matches(PREDICTIONS.resold, TRUNCATED)).toBe(false);
    expect(matches(PREDICTIONS.sold, ACCEPT)).toBe(true);
  });
});

describe("walletLines", () => {
  const ticket: Ticket = { show: "Dec 10 show", seat: "A12", holder: "you" };
  const issued: Published = {
    seq: 6,
    rkey: "tickets-6",
    cid: "bafyreihtedkqaaaa",
    commitCid: "c",
    rev: "r",
  };

  test("names the watchers holding proof of the original and what the record has now", () => {
    const lines = walletLines(
      ticket,
      issued,
      audit(REWRITTEN, [
        ["Venue", REWRITTEN],
        ["Fan", REWRITTEN],
        [LATE_WATCHER, ACCEPT],
      ]),
    );
    expect(lines).toEqual([
      "  Ticket #6, seat A12, issued to you (htedkq)",
      "  The organizer's record now has co4qt7 at #6.",
      "  Venue, Fan hold a snapshot of the original, signed with the organizer's own key.",
      "  The seat was sold twice. The holder isn't a fake, and the proof shows who was first.",
    ]);
  });

  test("says nothing contradicts the record when no watcher does, or nothing at the seq", () => {
    expect(walletLines(ticket, issued, audit(ACCEPT, all(ACCEPT)))).toEqual([
      "  Ticket #6, seat A12, issued to you (htedkq)",
      "  No watcher contradicts the organizer's record.",
    ]);
    const truncatedOnly = walletLines(
      ticket,
      issued,
      audit({ ...TRUNCATED, evidence: { seq: 6 } }, [
        ["Venue", { ...TRUNCATED, evidence: { seq: 6 } }],
      ]),
    );
    expect(truncatedOnly[1]).toBe(
      "  The organizer's record now has nothing at #6.",
    );
    expect(walletLines(undefined, undefined, audit(ACCEPT, []))).toEqual([
      "  No ticket was issued to you.",
    ]);
  });
});

describe("formatResults", () => {
  test("tables the predictions against what happened and counts the matches", () => {
    const text = formatResults([
      {
        step: "after the restore",
        expected: PREDICTIONS.restored,
        actual: TRUNCATED,
        match: true,
      },
      {
        step: "after the resale",
        expected: PREDICTIONS.resold,
        actual: ACCEPT,
        match: false,
      },
    ]);
    expect(text).toContain("conflict (truncated) at #6");
    expect(text).toContain("MISMATCH");
    expect(text.trim().split("\n").at(-1)).toBe(
      "1 of 2 match ADR-007's 2026-12-05 amendment.",
    );
  });
});
