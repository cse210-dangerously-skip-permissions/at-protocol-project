import type { Verdict, VerdictKind } from "@trustlab/contracts";
import type { Published } from "@trustlab/publisher";
import { auditLines, shortCid, verdictLabel } from "./report.js";
import { FIRST_SALES, LATE_SALES, RESALES, type Ticket } from "./tickets.js";
import type { WatchedAudit } from "./watchers.js";

/**
 * The side effects of the backup-restore demo. `scripts/restore.ts` wires
 * them to the local stack; tests pass fakes.
 */
export interface RestoreSteps {
  /** Print one line of the story. */
  say(line: string): void;
  /** Start a new beat: wait for Enter, or a moment with `--auto`. */
  beat(title: string): Promise<void>;
  /** Publish one ticket per entry, waiting until every watcher stored each head. */
  sell(tickets: readonly Ticket[], seed: number): Promise<Published[]>;
  /** Publish a signed withdrawal of the ticket at `seq`. */
  refund(seq: number): Promise<Published>;
  /** Stop the PDS, back up its volume, and start it again. */
  backup(): Promise<void>;
  /** Stop the PDS, restore the backup, and start it again. */
  restore(): Promise<void>;
  /** Start one more watcher, from now on. */
  addWatcher(name: string): Promise<void>;
  /** Audit the stream as a fresh consumer against every watcher. */
  audit(): Promise<WatchedAudit>;
}

/** A predicted verdict, with the seq its evidence must name when it has one. */
export interface ExpectedVerdict {
  verdict: VerdictKind;
  reason: string;
  seq?: number;
}

/** ADR-007's 2026-12-05 amendment, as the checks the demo runs. */
export const PREDICTIONS = {
  sold: { verdict: "accept", reason: "extends-witness" },
  restored: { verdict: "conflict", reason: "truncated", seq: 6 },
  resold: { verdict: "conflict", reason: "rewritten", seq: 6 },
  lateWatcher: { verdict: "accept", reason: "extends-witness" },
} as const satisfies Record<string, ExpectedVerdict>;

/** The watcher started after the restore. */
export const LATE_WATCHER = "Late watcher";

/** One prediction checked against what happened. */
export interface CheckResult {
  step: string;
  expected: ExpectedVerdict;
  actual: Verdict;
  match: boolean;
}

/**
 * Whether a verdict is the predicted one: the same kind and reason, and the
 * same evidence seq when the prediction names one.
 *
 * @param expected - The prediction.
 * @param actual - The verdict.
 * @returns True when they agree.
 */
export function matches(expected: ExpectedVerdict, actual: Verdict): boolean {
  return (
    expected.verdict === actual.verdict &&
    expected.reason === actual.reason &&
    (expected.seq === undefined || actual.evidence?.seq === expected.seq)
  );
}

/**
 * Describe a sale for the story.
 *
 * @param published - What the publisher wrote.
 * @param ticket - The ticket it carries.
 * @returns One line.
 */
function soldLine(published: Published, ticket: Ticket | undefined): string {
  const who =
    ticket === undefined ? "" : `: seat ${ticket.seat} to ${ticket.holder}`;
  return `  sold #${published.seq}${who}  (${shortCid(published.cid)})`;
}

/**
 * Run the backup-restore demo: sales and a refund, a backup, more sales, a
 * restore from the backup, and sales that reuse the lost seqs. Every audit is
 * checked against ADR-007's 2026-12-05 amendment.
 *
 * @param steps - The side effects to use.
 * @returns Each prediction and what happened.
 */
export async function runRestoreDemo(
  steps: RestoreSteps,
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const check = (step: string, expected: ExpectedVerdict, actual: Verdict) => {
    results.push({ step, expected, actual, match: matches(expected, actual) });
  };
  const audit = async (step: string, expected: ExpectedVerdict) => {
    steps.say("Audit as a fresh consumer:");
    const result = await steps.audit();
    for (const line of auditLines(result)) steps.say(`  ${line}`);
    check(step, expected, result.combined);
    return result;
  };

  await steps.beat("Selling tickets");
  const first = await steps.sell(FIRST_SALES, 1);
  first.forEach((sale, index) => steps.say(soldLine(sale, FIRST_SALES[index])));
  const refund = await steps.refund(2);
  steps.say(
    `  #${refund.seq} refunds #2 with a signed withdrawal: history only grows`,
  );
  await audit("sales and a refund", PREDICTIONS.sold);

  await steps.beat("The nightly backup");
  steps.say("  stopping the PDS, backing up its volume, starting it again");
  await steps.backup();

  await steps.beat("More sales after the backup");
  const late = await steps.sell(LATE_SALES, 1);
  late.forEach((sale, index) => steps.say(soldLine(sale, LATE_SALES[index])));
  await audit("after the backup", PREDICTIONS.sold);

  await steps.beat("The database dies, and ops restores last night's backup");
  steps.say(
    "  stopping the PDS, restoring its volume from the backup, starting it again",
  );
  await steps.restore();
  await audit("after the restore", PREDICTIONS.restored);

  await steps.beat("The app keeps selling");
  await steps.addWatcher(LATE_WATCHER);
  steps.say(`  ${LATE_WATCHER} starts now, after the restore`);
  const resold = await steps.sell(RESALES, 2);
  resold.forEach((sale, index) => steps.say(soldLine(sale, RESALES[index])));
  const final = await audit("after the resale", PREDICTIONS.resold);
  const lateVerdict = final.perWatcher.find(
    (watcher) => watcher.name === LATE_WATCHER,
  )?.verdict ?? { verdict: "unknown", reason: "late-watcher-missing" };
  check("after the resale, late watcher", PREDICTIONS.lateWatcher, lateVerdict);

  await steps.beat("Your ticket at the door");
  for (const line of walletLines(LATE_SALES[0], late[0], final)) {
    steps.say(line);
  }
  return results;
}

/**
 * What the holder's wallet can show at the door, from the last audit.
 *
 * @param ticket - The holder's ticket.
 * @param issued - What the publisher wrote when it was sold.
 * @param audit - The latest audit.
 * @returns The lines to show.
 */
export function walletLines(
  ticket: Ticket | undefined,
  issued: Published | undefined,
  audit: WatchedAudit,
): string[] {
  if (ticket === undefined || issued === undefined) {
    return ["  No ticket was issued to you."];
  }
  const witnesses = audit.perWatcher
    .filter(
      (watcher) =>
        watcher.verdict.verdict === "conflict" &&
        watcher.verdict.evidence?.seq === issued.seq,
    )
    .map((watcher) => watcher.name);
  const heading = `  Ticket #${issued.seq}, seat ${ticket.seat}, issued to ${ticket.holder} (${shortCid(issued.cid)})`;
  if (witnesses.length === 0) {
    return [heading, "  No watcher contradicts the organizer's record."];
  }
  const current = audit.combined.evidence?.currentCid;
  return [
    heading,
    `  The organizer's record now has ${current === undefined ? "nothing" : shortCid(current)} at #${issued.seq}.`,
    `  ${witnesses.join(", ")} hold a snapshot of the original, signed with the organizer's own key.`,
    "  The seat was sold twice. The holder isn't a fake, and the proof shows who was first.",
  ];
}

/**
 * The predictions against what happened, as a table and a summary line.
 *
 * @param results - From `runRestoreDemo`.
 * @returns Text to print.
 */
export function formatResults(results: readonly CheckResult[]): string {
  const expected = (e: ExpectedVerdict) =>
    `${e.verdict} (${e.reason})${e.seq === undefined ? "" : ` at #${e.seq}`}`;
  const actual = (v: Verdict) =>
    `${verdictLabel(v)}${v.evidence === undefined ? "" : ` at #${v.evidence.seq}`}`;
  const rows = [
    ["step", "predicted", "actual", "result"],
    ...results.map((r) => [
      r.step,
      expected(r.expected),
      actual(r.actual),
      r.match ? "match" : "MISMATCH",
    ]),
  ];
  const widths = [0, 1, 2].map((column) =>
    Math.max(...rows.map((row) => row[column]?.length ?? 0)),
  );
  const lines = rows.map((row) =>
    row
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join("  ")
      .trimEnd(),
  );
  const matched = results.filter((r) => r.match).length;
  lines.push(
    "",
    `${matched} of ${results.length} match ADR-007's 2026-12-05 amendment.`,
  );
  return lines.join("\n");
}
