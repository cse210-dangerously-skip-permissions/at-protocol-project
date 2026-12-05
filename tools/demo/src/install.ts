import { createHash } from "node:crypto";
import type { HeadRecord, StoredEvent } from "@trustlab/contracts";
import { findRelease, parseSpec } from "./release.js";
import { auditLines, explainVerdict } from "./report.js";
import type { WatchedAudit } from "./watchers.js";

/**
 * The side effects of an install. `scripts/get.ts` wires them inside a demo
 * container; tests pass fakes.
 */
export interface InstallDeps {
  /** Print one line. */
  say(line: string): void;
  /** Read the maintainer's stream from a verified `getRepo` snapshot. */
  readStream(): Promise<{
    did: string;
    events: StoredEvent[];
    head: HeadRecord | undefined;
  }>;
  /** Audit the stream against the watchers. Absent for the plain installer. */
  audit?: (
    events: StoredEvent[],
    head: HeadRecord | undefined,
  ) => Promise<WatchedAudit>;
  /** Download the tarball the artifact store serves for `name@version`. */
  download(name: string, version: string): Promise<Uint8Array>;
  /** Run `npm install` on the tarball, scripts included. Returns its exit code. */
  install(tarball: Uint8Array, file: string): Promise<number>;
}

/** Why an install was refused. */
export type RefusalReason =
  "not-found" | "withdrawn" | "watchers" | "checksum" | "npm";

/** What an install did. */
export type InstallOutcome =
  | { installed: true; seq: number; checksum: string }
  | { installed: false; reason: RefusalReason; detail: string };

/**
 * The sha256 of some bytes, as the contract's checksums write it.
 *
 * @param bytes - The data.
 * @returns `sha256:<hex>`.
 */
export function sha256(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/**
 * A checksum short enough to read: the first 12 hex digits.
 *
 * @param checksum - Such as `sha256:<hex>`.
 * @returns Such as `sha256:83fb0d830378…`.
 */
export function shortSum(checksum: string): string {
  return checksum.length > 19 ? `${checksum.slice(0, 19)}…` : checksum;
}

/**
 * Install `name@version` the way a careful package manager would: verify the
 * signed release record, check the tarball against its checksum, and only
 * then let npm run the package's scripts. With `audit`, it also refuses a
 * release that any watcher contradicts, before downloading anything.
 *
 * @param deps - The side effects to use.
 * @param spec - Such as `safe-merge@1.0.1`.
 * @returns Whether it installed, or why not.
 */
export async function runInstall(
  deps: InstallDeps,
  spec: string,
): Promise<InstallOutcome> {
  const { name, version } = parseSpec(spec);
  const refuse = (reason: RefusalReason, detail: string): InstallOutcome => {
    deps.say(`✕ ${detail}`);
    deps.say(`refusing to install ${spec}`);
    return { installed: false, reason, detail };
  };

  const { did, events, head } = await deps.readStream();
  deps.say(
    `✓ repo of ${did} verified: commit signed by the key its DID document lists`,
  );
  const release = findRelease(events, name, version);
  if (release === undefined) {
    return refuse("not-found", `${spec} has no signed release`);
  }
  deps.say(
    `  release #${release.seq}: ${name} ${version}, ${shortSum(release.checksum)}`,
  );
  if (release.withdrawn) {
    return refuse("withdrawn", `${spec} was withdrawn by a signed event`);
  }

  if (deps.audit === undefined) {
    deps.say("  watchers: not asked");
  } else {
    const audit = await deps.audit(events, head);
    for (const line of auditLines(audit)) deps.say(`  ${line}`);
    if (audit.combined.verdict !== "accept") {
      const what =
        audit.combined.verdict === "conflict"
          ? "this release changed after a watcher saw it"
          : "the watchers can't confirm this release";
      return refuse("watchers", `${what}: ${explainVerdict(audit.combined)}`);
    }
    const agreed = audit.perWatcher.filter(
      (watcher) => watcher.verdict.verdict === "accept",
    ).length;
    deps.say(
      `✓ ${agreed} watcher${agreed === 1 ? "" : "s"} saw this exact release`,
    );
  }

  const tarball = await deps.download(name, version);
  const actual = sha256(tarball);
  if (actual !== release.checksum) {
    return refuse(
      "checksum",
      `the tarball is ${shortSum(actual)}, the signed record says ${shortSum(release.checksum)}`,
    );
  }
  deps.say(`✓ checksum ${shortSum(actual)} matches the signed record`);

  const code = await deps.install(tarball, `${name}-${version}.tgz`);
  if (code !== 0) return refuse("npm", `npm install exited with ${code}`);
  deps.say(`installed ${spec}`);
  return { installed: true, seq: release.seq, checksum: release.checksum };
}
