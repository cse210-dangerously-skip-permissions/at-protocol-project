import type { CheckpointVerifier } from "@trustlab/auditor";
import type { EventRecord, StoredEvent } from "@trustlab/contracts";
import { shortCid } from "./report.js";
import type { WatcherAnswer } from "./watchers.js";

/** A ticket as its holder keeps it: the signed record and where it sits. */
export interface HeldTicket {
  did: string;
  stream: string;
  seq: number;
  /** The event CID the shop returned when it was sold. */
  cid: string;
  /** The event record, as published. */
  record: EventRecord;
  seat: string;
  holder: string;
}

/**
 * The seat a ticket record is for, from its `name` (`<show>, seat <seat>`).
 *
 * @param record - A ticket event record.
 * @returns The seat, or `undefined` if the name has none.
 */
export function seatOf(record: EventRecord): string | undefined {
  return /, seat ([A-Z]+[0-9]+)$/.exec(record.payload.name)?.[1];
}

/**
 * Which seats a stream has sold: the latest release of each seat, unless a
 * later signed withdrawal names it.
 *
 * @param events - The stream's events, from a verified snapshot.
 * @returns Each sold seat and the seq of its ticket.
 */
export function soldSeats(events: readonly StoredEvent[]): Map<string, number> {
  const sold = new Map<string, number>();
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    const record = event.record as EventRecord;
    const seat = seatOf(record);
    if (record.kind === "release" && seat !== undefined) {
      sold.set(seat, event.seq);
    } else if (record.kind === "withdraw") {
      for (const [taken, seq] of sold) {
        if (seq === record.refSeq) sold.delete(taken);
      }
    }
  }
  return sold;
}

/** What a ticket check found. */
export type TicketStatus =
  "valid" | "first" | "second" | "unproven" | "unknown" | "forged";

/** The result of checking a held ticket, for the wallet and the door. */
export interface TicketCheck {
  status: TicketStatus;
  headline: string;
  detail: string;
  /** Watchers holding a verified snapshot of this exact ticket. */
  witnesses: string[];
  /**
   * Watchers holding a verified snapshot of a different ticket with this
   * number. For a `second` ticket, that other ticket came before it.
   */
  different: string[];
}

const plural = (names: string[]) =>
  names.length === 1 ? `${names[0]} holds` : `${names.join(", ")} hold`;

/**
 * Check a ticket using only the holder's copy, the watchers, and the
 * organizer's current record: never the organizer's own database. A watcher
 * counts only for checkpoints that pass `verify` (the key in the organizer's
 * DID document), so a bad watcher cannot make a ticket look witnessed.
 *
 * @param ticket - The holder's copy.
 * @param copyCid - The CID of the copy's record, recomputed from its bytes.
 * @param current - The organizer's stream now, or `"unreachable"`.
 * @param answers - What each watcher holds for the stream.
 * @param verify - Checks a checkpoint against the organizer's key.
 * @returns What the check found.
 */
export async function checkTicket(
  ticket: HeldTicket,
  copyCid: string,
  current: readonly StoredEvent[] | "unreachable",
  answers: readonly WatcherAnswer[],
  verify: CheckpointVerifier,
): Promise<TicketCheck> {
  if (copyCid !== ticket.cid) {
    return {
      status: "forged",
      headline: "This copy doesn't match its own fingerprint",
      detail: "The ticket was changed after it was issued.",
      witnesses: [],
      different: [],
    };
  }
  const sawMine: string[] = [];
  const sawOther: { name: string; cid: string }[] = [];
  for (const answer of answers) {
    if (answer.checkpoints === "unreachable") continue;
    for (const cp of answer.checkpoints) {
      if (
        cp.did !== ticket.did ||
        cp.stream !== ticket.stream ||
        cp.seq !== ticket.seq
      ) {
        continue;
      }
      const valid = await verify(cp).catch(() => false);
      if (!valid) continue;
      if (cp.eventCid === ticket.cid) {
        if (!sawMine.includes(answer.name)) sawMine.push(answer.name);
      } else if (!sawOther.some((other) => other.name === answer.name)) {
        sawOther.push({ name: answer.name, cid: cp.eventCid });
      }
    }
  }
  const different = sawOther.map((other) => other.name);
  const seen = sawMine.length > 0;
  const seenLine = seen
    ? `${plural(sawMine)} a signed snapshot of it, and this copy matches.`
    : "No watcher has a snapshot of it.";

  if (current === "unreachable") {
    return {
      status: "unknown",
      headline: "Can't reach the organizer",
      detail: seenLine,
      witnesses: sawMine,
      different,
    };
  }
  const now = current.find((event) => event.seq === ticket.seq);
  if (now?.cid === ticket.cid) {
    const [other] = sawOther;
    if (other !== undefined) {
      return {
        status: "second",
        headline: "Issued after the record went backwards",
        detail: `${plural(different)} a different ticket #${ticket.seq} from earlier (${shortCid(other.cid)}). This one replaced it.`,
        witnesses: sawMine,
        different,
      };
    }
    return {
      status: "valid",
      headline: "Valid",
      detail: `In the organizer's record. ${seenLine}`,
      witnesses: sawMine,
      different,
    };
  }
  const what =
    now === undefined
      ? `no longer has a ticket #${ticket.seq}`
      : `now has a different ticket #${ticket.seq} (${shortCid(now.cid)})`;
  if (seen) {
    return {
      status: "first",
      headline: "Issued first, then lost by the organizer",
      detail: `The organizer's record ${what}. ${seenLine}`,
      witnesses: sawMine,
      different,
    };
  }
  return {
    status: "unproven",
    headline: "Not in the record, and nothing proves it",
    detail: `The organizer's record ${what}, and no watcher saw this ticket.`,
    witnesses: [],
    different,
  };
}
