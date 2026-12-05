import { createHash } from "node:crypto";
import type { Payload } from "@trustlab/contracts";

/** A ticket for a show. Only a hash of the holder goes on the record. */
export interface Ticket {
  show: string;
  seat: string;
  holder: string;
}

/** The stream the ticket seller publishes to. */
export const TICKET_STREAM = "tickets";

/**
 * Carry a ticket in the release payload ADR-004 defines, without a contract
 * change: the show and seat in `name`, `ticket` in `version`, and a hash of
 * the show, seat, and holder in `checksum`, so no holder's name is published.
 *
 * @param ticket - The ticket.
 * @returns The payload to publish.
 */
export function ticketPayload(ticket: Ticket): Payload {
  const digest = createHash("sha256")
    .update(`${ticket.show}|${ticket.seat}|${ticket.holder}`)
    .digest("hex");
  return {
    name: `${ticket.show}, seat ${ticket.seat}`,
    version: "ticket",
    checksum: `sha256:${digest}`,
  };
}

const SHOW = "Dec 10 show";

/** Sold first, before the nightly backup. Ticket #2 is refunded afterwards. */
export const FIRST_SALES: readonly Ticket[] = [
  { show: SHOW, seat: "A1", holder: "Priya" },
  { show: SHOW, seat: "A2", holder: "Marco" },
  { show: SHOW, seat: "A3", holder: "Dana" },
  { show: SHOW, seat: "A4", holder: "Lee" },
];

/** Sold after the backup: #6 is the viewer's ticket. */
export const LATE_SALES: readonly Ticket[] = [
  { show: SHOW, seat: "A12", holder: "you" },
  { show: SHOW, seat: "A13", holder: "Sam" },
];

/** Sold again after the restore, to other people, at the same seqs and seats. */
export const RESALES: readonly Ticket[] = [
  { show: SHOW, seat: "A12", holder: "Jordan" },
  { show: SHOW, seat: "A13", holder: "Ari" },
];
