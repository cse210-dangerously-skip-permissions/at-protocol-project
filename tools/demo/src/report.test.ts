import { describe, expect, test } from "vitest";
import {
  auditLines,
  explainVerdict,
  shortCid,
  verdictLabel,
} from "./report.js";

describe("shortCid", () => {
  test("keeps the six characters after the shared bafyrei prefix", () => {
    expect(
      shortCid("bafyreihtedkqn4uhvk5hspdgvfg3hgfsf3bkpf3royq233hluywiyvrnjy"),
    ).toBe("htedkq");
    expect(shortCid("cid-6-long")).toBe("cid-6-");
    expect(shortCid(undefined)).toBe("?");
  });
});

describe("explainVerdict", () => {
  test("says each verdict in plain words with its evidence", () => {
    const cases: [Parameters<typeof explainVerdict>[0], string][] = [
      [
        { verdict: "accept", reason: "extends-witness" },
        "today's record extends everything it saw",
      ],
      [
        { verdict: "accept", reason: "no-witness" },
        "nothing to compare against",
      ],
      [
        {
          verdict: "conflict",
          reason: "truncated",
          evidence: { seq: 6, witnessedCid: "bafyreihtedkqxxxx" },
        },
        "it holds a signed snapshot of #6 (htedkq), and the record now ends before it",
      ],
      [
        {
          verdict: "conflict",
          reason: "rewritten",
          evidence: {
            seq: 6,
            witnessedCid: "bafyreihtedkqxxxx",
            currentCid: "bafyreico4qt7xxxx",
          },
        },
        "it saw #6 as htedkq, and the record now has co4qt7",
      ],
      [
        { verdict: "unknown", reason: "witness-unreachable" },
        "no watcher answered",
      ],
      [
        { verdict: "unknown", reason: "pds-unreachable" },
        "the organizer's record could not be read",
      ],
      [
        { verdict: "unknown", reason: "bad-evidence" },
        "a snapshot failed verification",
      ],
      [
        { verdict: "conflict", reason: "broken-link", evidence: { seq: 4 } },
        "broken-link at #4",
      ],
      [{ verdict: "unknown", reason: "stale" }, "stale"],
    ];
    for (const [verdict, text] of cases)
      expect(explainVerdict(verdict)).toBe(text);
  });
});

describe("auditLines", () => {
  test("aligns one line per watcher and the combined verdict", () => {
    const lines = auditLines({
      perWatcher: [
        {
          name: "Venue",
          checkpoints: 7,
          verdict: {
            verdict: "conflict",
            reason: "truncated",
            evidence: { seq: 6, witnessedCid: "bafyreihtedkq" },
          },
        },
        {
          name: "Fan",
          checkpoints: undefined,
          verdict: { verdict: "unknown", reason: "witness-unreachable" },
        },
      ],
      combined: {
        verdict: "conflict",
        reason: "truncated",
        evidence: { seq: 6, witnessedCid: "bafyreihtedkq" },
      },
    });
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(
      /^Venue \(7 snapshots\) +conflict \(truncated\) +it holds a signed snapshot of #6 \(htedkq\)/,
    );
    expect(lines[1]).toMatch(
      /^Fan \(no answer\) +unknown \(witness-unreachable\) +no watcher answered$/,
    );
    expect(lines[2]).toMatch(/^All watchers +conflict \(truncated\)/);
    const verdictColumn = lines.map((line) =>
      line.indexOf(
        verdictLabel({ verdict: "conflict", reason: "x" }).slice(0, 3),
      ),
    );
    expect(new Set(verdictColumn.filter((i) => i > 0)).size).toBe(1);
  });
});
