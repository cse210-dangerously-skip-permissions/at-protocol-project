import type { WitnessCheckpoint } from "@trustlab/contracts";
import { describe, expect, test } from "vitest";
import { chain, checkpoint, DID, headOf, STREAM } from "./test-support.js";
import {
  askWatcher,
  auditWithWatchers,
  type WatcherAnswer,
} from "./watchers.js";

const SUBJECT = { did: DID, stream: STREAM };
const valid = async () => true;

/** Checkpoints of the heads 1 to `to`, newest first, as a witness lists them. */
function seen(
  to: number,
  cid = (seq: number) => `cid-${seq}`,
): WitnessCheckpoint[] {
  return Array.from({ length: to }, (_unused, index) =>
    checkpoint(to - index, cid(to - index)),
  );
}

const answer = (
  name: string,
  checkpoints: WatcherAnswer["checkpoints"],
): WatcherAnswer => ({
  name,
  checkpoints,
});

describe("askWatcher", () => {
  test("asks GET /checkpoints for the DID and stream and returns what it holds", async () => {
    const checkpoints = seen(2);
    const asked: string[] = [];
    const fetchFn = async (url: string | URL | Request) => {
      asked.push(String(url));
      return Response.json({ checkpoints });
    };
    const result = await askWatcher(
      { name: "Venue", url: "http://127.0.0.1:2590" },
      SUBJECT,
      fetchFn,
    );
    expect(result).toEqual({ name: "Venue", checkpoints });
    const url = new URL(asked[0] ?? "http://missing");
    expect(url.pathname).toBe("/checkpoints");
    expect(url.searchParams.get("did")).toBe(DID);
    expect(url.searchParams.get("stream")).toBe(STREAM);
  });

  test("counts an error status, a failed request, or a malformed answer as unreachable", async () => {
    const watcher = { name: "Fan", url: "http://127.0.0.1:2592" };
    const statuses = await askWatcher(
      watcher,
      SUBJECT,
      async () => new Response("no", { status: 500 }),
    );
    const failed = await askWatcher(watcher, SUBJECT, async () => {
      throw new TypeError("fetch failed");
    });
    const malformed = await askWatcher(watcher, SUBJECT, async () =>
      Response.json({ checkpoints: [{ seq: "x" }] }),
    );
    for (const result of [statuses, failed, malformed]) {
      expect(result).toEqual({ name: "Fan", checkpoints: "unreachable" });
    }
  });
});

describe("auditWithWatchers", () => {
  test("accepts when every watcher's snapshots are extended by the record", async () => {
    const events = chain(5);
    const audit = await auditWithWatchers(
      SUBJECT,
      events,
      headOf(events),
      [answer("Venue", seen(5)), answer("Fan", seen(3))],
      valid,
    );
    expect(audit.combined).toEqual({
      verdict: "accept",
      reason: "extends-witness",
    });
    expect(
      audit.perWatcher.map((w) => [w.name, w.checkpoints, w.verdict.reason]),
    ).toEqual([
      ["Venue", 5, "extends-witness"],
      ["Fan", 3, "extends-witness"],
    ]);
  });

  test("reports a restore to an older state as truncated, from every watcher that saw more", async () => {
    const events = chain(5);
    const audit = await auditWithWatchers(
      SUBJECT,
      events,
      headOf(events),
      [answer("Venue", seen(7)), answer("Fan", seen(7))],
      valid,
    );
    for (const verdict of [
      audit.combined,
      ...audit.perWatcher.map((w) => w.verdict),
    ]) {
      expect(verdict).toMatchObject({
        verdict: "conflict",
        reason: "truncated",
        evidence: { seq: 6, witnessedCid: "cid-6" },
      });
    }
  });

  test("reports reused seqs as rewritten, while a watcher that started later accepts", async () => {
    const resold = (seq: number) => (seq >= 6 ? `resold-${seq}` : `cid-${seq}`);
    const events = chain(7, resold);
    const late = [checkpoint(7, "resold-7"), checkpoint(6, "resold-6")];
    const audit = await auditWithWatchers(
      SUBJECT,
      events,
      headOf(events),
      [answer("Venue", [...late, ...seen(7)]), answer("Late watcher", late)],
      valid,
    );
    expect(audit.combined).toMatchObject({
      verdict: "conflict",
      reason: "rewritten",
      evidence: { seq: 6, witnessedCid: "cid-6", currentCid: "resold-6" },
    });
    expect(audit.perWatcher[1]?.verdict).toEqual({
      verdict: "accept",
      reason: "extends-witness",
    });
  });

  test("combines only the watchers that answered", async () => {
    const events = chain(5);
    const audit = await auditWithWatchers(
      SUBJECT,
      events,
      headOf(events),
      [answer("Venue", "unreachable"), answer("Fan", seen(7))],
      valid,
    );
    expect(audit.perWatcher[0]).toEqual({
      name: "Venue",
      checkpoints: undefined,
      verdict: { verdict: "unknown", reason: "witness-unreachable" },
    });
    expect(audit.combined).toMatchObject({
      verdict: "conflict",
      reason: "truncated",
    });
  });

  test("is unknown when no watcher answered, and chain-only with no watchers at all", async () => {
    const events = chain(3);
    const none = await auditWithWatchers(
      SUBJECT,
      events,
      headOf(events),
      [answer("Venue", "unreachable")],
      valid,
    );
    expect(none.combined).toEqual({
      verdict: "unknown",
      reason: "witness-unreachable",
    });
    const empty = await auditWithWatchers(
      SUBJECT,
      events,
      headOf(events),
      [],
      valid,
    );
    expect(empty.combined).toEqual({ verdict: "accept", reason: "no-witness" });
  });

  test("a snapshot that fails verification makes that watcher and the combined verdict unknown", async () => {
    const events = chain(5);
    const forged = checkpoint(6, "forged-6");
    const verify = async (cp: WitnessCheckpoint) => cp.eventCid !== "forged-6";
    const audit = await auditWithWatchers(
      SUBJECT,
      events,
      headOf(events),
      [answer("Venue", seen(5)), answer("Bad", [forged])],
      verify,
    );
    expect(audit.perWatcher[0]?.verdict.verdict).toBe("accept");
    expect(audit.perWatcher[1]?.verdict).toMatchObject({
      verdict: "unknown",
      reason: "bad-evidence",
    });
    expect(audit.combined).toMatchObject({
      verdict: "unknown",
      reason: "bad-evidence",
    });
  });

  test("is unknown when the record cannot be read", async () => {
    const audit = await auditWithWatchers(
      SUBJECT,
      "unreachable",
      undefined,
      [answer("Venue", seen(5))],
      valid,
    );
    expect(audit.combined).toEqual({
      verdict: "unknown",
      reason: "pds-unreachable",
    });
  });
});
