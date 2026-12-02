import type { Verdict } from "@trustlab/contracts";

/** One audited stream, as `trustlab audit` prints it. */
export interface StreamVerdict {
  did: string;
  stream: string;
  verdict: Verdict;
  /** ISO 8601 time of the last successful check against the PDS. */
  verifiedAsOf?: string | null;
}

/**
 * Format audit results for a person to read: one block per stream with the
 * verdict, its reason, the evidence (what the witness saw versus what the
 * repo has now), and when the PDS was last checked. A missing value prints
 * as `-`.
 *
 * The line format is stable: Playwright specs match on it, so change it only
 * together with them.
 *
 * @example
 * ```text
 * stream releases did=did:plc:abc
 *   verdict   conflict
 *   reason    witness-mismatch
 *   witnessed seq=3 cid=bafy...x
 *   current   seq=3 cid=bafy...y
 *   verified  2026-12-01T02:41:18.919Z
 * ```
 *
 * @param results - The audited streams, in the order to print them.
 * @returns The text, ending in a newline.
 */
export function formatAudit(results: readonly StreamVerdict[]): string {
  if (results.length === 0) return "no streams audited\n";
  const blocks = results.map(({ did, stream, verdict, verifiedAsOf }) => {
    const seq = verdict.evidence?.seq ?? "-";
    // Only claim a witnessed seq when the witness actually has a CID there.
    const witnessedSeq =
      verdict.evidence?.witnessedCid === undefined ? "-" : seq;
    return [
      `stream ${stream} did=${did}`,
      `  verdict   ${verdict.verdict}`,
      `  reason    ${verdict.reason}`,
      `  witnessed seq=${witnessedSeq} cid=${verdict.evidence?.witnessedCid ?? "-"}`,
      `  current   seq=${seq} cid=${verdict.evidence?.currentCid ?? "-"}`,
      `  verified  ${verifiedAsOf ?? "-"}`,
    ].join("\n");
  });
  return `${blocks.join("\n\n")}\n`;
}
