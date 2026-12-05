import type { Verdict } from "@trustlab/contracts";
import type { WatchedAudit } from "./watchers.js";

/**
 * A CID short enough to read aloud: the six characters after the `bafyrei`
 * prefix every record CID shares.
 *
 * @param cid - A CID string.
 * @returns The short form, such as `htedkq`.
 */
export function shortCid(cid: string | undefined): string {
  if (cid === undefined) return "?";
  return cid.startsWith("bafyrei") ? cid.slice(7, 13) : cid.slice(0, 6);
}

/**
 * Say what a verdict means in plain words, with its evidence.
 *
 * @param verdict - An auditor verdict.
 * @returns One sentence.
 */
export function explainVerdict(verdict: Verdict): string {
  const seq = verdict.evidence?.seq;
  switch (`${verdict.verdict}/${verdict.reason}`) {
    case "accept/extends-witness":
      return "today's record extends everything it saw";
    case "accept/no-witness":
      return "nothing to compare against";
    case "conflict/truncated":
      return `it holds a signed snapshot of #${seq} (${shortCid(verdict.evidence?.witnessedCid)}), and the record now ends before it`;
    case "conflict/rewritten":
      return `it saw #${seq} as ${shortCid(verdict.evidence?.witnessedCid)}, and the record now has ${shortCid(verdict.evidence?.currentCid)}`;
    case "unknown/witness-unreachable":
      return "no watcher answered";
    case "unknown/pds-unreachable":
      return "the organizer's record could not be read";
    case "unknown/bad-evidence":
      return "a snapshot failed verification";
    default:
      return seq === undefined
        ? verdict.reason
        : `${verdict.reason} at #${seq}`;
  }
}

/**
 * Format a verdict as `verdict (reason)`.
 *
 * @param verdict - An auditor verdict.
 * @returns The verdict and its reason.
 */
export function verdictLabel(verdict: Verdict): string {
  return `${verdict.verdict} (${verdict.reason})`;
}

/**
 * One line per watcher, then the combined verdict, aligned for a terminal.
 *
 * @param audit - The result of `auditWithWatchers`.
 * @returns The lines to print.
 */
export function auditLines(audit: WatchedAudit): string[] {
  const rows = [
    ...audit.perWatcher.map((watcher) => ({
      name:
        watcher.checkpoints === undefined
          ? `${watcher.name} (no answer)`
          : `${watcher.name} (${watcher.checkpoints} snapshots)`,
      verdict: watcher.verdict,
    })),
    { name: "All watchers", verdict: audit.combined },
  ];
  const width = Math.max(...rows.map((row) => row.name.length));
  const labelWidth = Math.max(
    ...rows.map((row) => verdictLabel(row.verdict).length),
  );
  return rows.map(
    (row) =>
      `${row.name.padEnd(width)}  ${verdictLabel(row.verdict).padEnd(labelWidth)}  ${explainVerdict(row.verdict)}`,
  );
}
