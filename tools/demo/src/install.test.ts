import {
  EVENT_NSID,
  eventRkey,
  type EventRecord,
  type StoredEvent,
  type Verdict,
} from "@trustlab/contracts";
import { describe, expect, test } from "vitest";
import { type InstallDeps, runInstall, sha256, shortSum } from "./install.js";
import { findRelease, PACKAGE_STREAM, parseSpec } from "./release.js";
import type { WatchedAudit } from "./watchers.js";

const DID = "did:plc:maintainer";
const GENUINE = new TextEncoder().encode("the real tarball");
const MALICIOUS = new TextEncoder().encode("a different tarball");

/** A stored event in the packages stream. */
function stored(
  seq: number,
  payload: EventRecord["payload"],
  kind: EventRecord["kind"] = "release",
  refSeq?: number,
): StoredEvent {
  const record: EventRecord = {
    $type: EVENT_NSID,
    stream: PACKAGE_STREAM,
    seq,
    ...(seq === 1 ? {} : { prevEventCid: `cid-${seq - 1}` }),
    kind,
    ...(refSeq === undefined ? {} : { refSeq }),
    payload,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  return {
    did: DID,
    stream: PACKAGE_STREAM,
    seq,
    rkey: eventRkey(PACKAGE_STREAM, seq),
    cid: `cid-${seq}`,
    record,
  };
}

const release = (seq: number, version: string, bytes: Uint8Array) =>
  stored(seq, { name: "safe-merge", version, checksum: sha256(bytes) });

const STREAM = [
  stored(1, { name: "date-kit", version: "2.0.0", checksum: "sha256:aa" }),
  release(2, "1.0.1", GENUINE),
];

const audit = (combined: Verdict): WatchedAudit => ({
  perWatcher: [{ name: "Mirror", checkpoints: 2, verdict: combined }],
  combined,
});

/** Fake deps that record what ran. */
function fakes(
  events: StoredEvent[],
  tarball: Uint8Array,
  watched?: WatchedAudit,
  npmCode = 0,
) {
  const ran: string[] = [];
  const lines: string[] = [];
  const deps: InstallDeps = {
    say: (line) => lines.push(line),
    readStream: async () => {
      ran.push("read");
      return { did: DID, events, head: undefined };
    },
    download: async (name, version) => {
      ran.push(`download ${name}@${version}`);
      return tarball;
    },
    install: async (bytes, file) => {
      ran.push(`npm ${file} ${sha256(bytes) === sha256(tarball)}`);
      return npmCode;
    },
    ...(watched === undefined
      ? {}
      : {
          audit: async () => {
            ran.push("audit");
            return watched;
          },
        }),
  };
  return { deps, ran, lines };
}

describe("runInstall", () => {
  test("the plain installer verifies the record and the checksum, then lets npm run the scripts", async () => {
    const { deps, ran, lines } = fakes(STREAM, GENUINE);
    const outcome = await runInstall(deps, "safe-merge@1.0.1");
    expect(outcome).toEqual({
      installed: true,
      seq: 2,
      checksum: sha256(GENUINE),
    });
    expect(ran).toEqual([
      "read",
      "download safe-merge@1.0.1",
      "npm safe-merge-1.0.1.tgz true",
    ]);
    expect(lines).toContain("  watchers: not asked");
    expect(lines.at(-1)).toBe("installed safe-merge@1.0.1");
  });

  test("a swapped build passes the plain installer, because the signed record names it", async () => {
    const swapped = [STREAM[0], release(2, "1.0.1", MALICIOUS)].filter(
      (e): e is StoredEvent => e !== undefined,
    );
    const { deps } = fakes(swapped, MALICIOUS);
    expect((await runInstall(deps, "safe-merge@1.0.1")).installed).toBe(true);
  });

  test("the watched installer refuses a contradicted release before downloading anything", async () => {
    const conflict: Verdict = {
      verdict: "conflict",
      reason: "rewritten",
      evidence: {
        seq: 2,
        witnessedCid: "bafyreigoodaaa",
        currentCid: "bafyreibadbbbb",
      },
    };
    const { deps, ran, lines } = fakes(STREAM, MALICIOUS, audit(conflict));
    const outcome = await runInstall(deps, "safe-merge@1.0.1");
    expect(outcome).toMatchObject({ installed: false, reason: "watchers" });
    expect(ran).toEqual(["read", "audit"]);
    expect(lines.at(-2)).toBe(
      "✕ this release changed after a watcher saw it: it saw #2 as goodaa, and the record now has badbbb",
    );
  });

  test("the watched installer holds when the watchers can't confirm, and installs when they agree", async () => {
    const unknown = fakes(
      STREAM,
      GENUINE,
      audit({ verdict: "unknown", reason: "witness-unreachable" }),
    );
    expect(await runInstall(unknown.deps, "safe-merge@1.0.1")).toMatchObject({
      installed: false,
      reason: "watchers",
      detail: "the watchers can't confirm this release: no watcher answered",
    });
    const agreed = fakes(
      STREAM,
      GENUINE,
      audit({ verdict: "accept", reason: "extends-witness" }),
    );
    expect((await runInstall(agreed.deps, "safe-merge@1.0.1")).installed).toBe(
      true,
    );
    expect(agreed.lines).toContain("✓ 1 watcher saw this exact release");
  });

  test("refuses a tarball that doesn't match the signed checksum", async () => {
    const { deps, ran } = fakes(STREAM, MALICIOUS);
    expect(await runInstall(deps, "safe-merge@1.0.1")).toMatchObject({
      installed: false,
      reason: "checksum",
    });
    expect(ran).not.toContain("npm safe-merge-1.0.1.tgz true");
  });

  test("refuses a release that isn't there, one that was withdrawn, and a failed npm", async () => {
    expect(
      await runInstall(fakes(STREAM, GENUINE).deps, "safe-merge@9.9.9"),
    ).toMatchObject({
      reason: "not-found",
    });
    const withdrawn = [
      ...STREAM,
      stored(
        3,
        { name: "safe-merge", version: "1.0.1", checksum: sha256(GENUINE) },
        "withdraw",
        2,
      ),
    ];
    expect(
      await runInstall(fakes(withdrawn, GENUINE).deps, "safe-merge@1.0.1"),
    ).toMatchObject({
      reason: "withdrawn",
    });
    expect(
      await runInstall(
        fakes(STREAM, GENUINE, undefined, 1).deps,
        "safe-merge@1.0.1",
      ),
    ).toMatchObject({
      reason: "npm",
      detail: "npm install exited with 1",
    });
  });
});

describe("release helpers", () => {
  test("parseSpec splits name@version and rejects anything else", () => {
    expect(parseSpec("safe-merge@1.0.1")).toEqual({
      name: "safe-merge",
      version: "1.0.1",
    });
    expect(parseSpec("@scope/pkg@2.0.0")).toEqual({
      name: "@scope/pkg",
      version: "2.0.0",
    });
    expect(() => parseSpec("safe-merge")).toThrow(RangeError);
    expect(() => parseSpec("safe-merge@")).toThrow(RangeError);
  });

  test("findRelease takes the latest release of a version and sees a withdrawal", () => {
    const again = [...STREAM, release(3, "1.0.1", MALICIOUS)];
    expect(findRelease(again, "safe-merge", "1.0.1")).toMatchObject({
      seq: 3,
      checksum: sha256(MALICIOUS),
      withdrawn: false,
    });
    expect(findRelease(again, "safe-merge", "2.0.0")).toBeUndefined();
  });

  test("shortSum keeps the first 12 hex digits", () => {
    expect(shortSum(sha256(GENUINE))).toMatch(/^sha256:[0-9a-f]{12}…$/);
    expect(shortSum("sha256:ab")).toBe("sha256:ab");
  });
});
