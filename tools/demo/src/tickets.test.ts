import { EVENT_NSID, eventRkey, parseEventRecord } from "@trustlab/contracts";
import { describe, expect, test } from "vitest";
import {
  FIRST_SALES,
  LATE_SALES,
  RESALES,
  TICKET_STREAM,
  ticketPayload,
} from "./tickets.js";

describe("ticketPayload", () => {
  test("puts the show and seat in name and only a hash of the holder in checksum", () => {
    const payload = ticketPayload({
      show: "Dec 10 show",
      seat: "A12",
      holder: "you",
    });
    expect(payload.name).toBe("Dec 10 show, seat A12");
    expect(payload.version).toBe("ticket");
    expect(payload.checksum).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(JSON.stringify(payload)).not.toContain("you");
  });

  test("is deterministic, and a resold seat gets a different payload", () => {
    const [mine] = LATE_SALES;
    const [theirs] = RESALES;
    if (mine === undefined || theirs === undefined)
      throw new Error("fixtures missing");
    expect(ticketPayload(mine)).toEqual(ticketPayload({ ...mine }));
    expect(mine.seat).toBe(theirs.seat);
    expect(ticketPayload(theirs).checksum).not.toBe(
      ticketPayload(mine).checksum,
    );
  });

  test("passes the event contract unchanged (ADR-004)", () => {
    const tickets = [...FIRST_SALES, ...LATE_SALES];
    tickets.forEach((ticket, index) => {
      const seq = index + 1;
      const record = {
        $type: EVENT_NSID,
        stream: TICKET_STREAM,
        seq,
        ...(seq === 1
          ? {}
          : {
              prevEventCid:
                "bafyreihtedkqn4uhvk5hspdgvfg3hgfsf3bkpf3royq233hluywiyvrnjy",
            }),
        kind: "release",
        payload: ticketPayload(ticket),
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      expect(() =>
        parseEventRecord(record, eventRkey(TICKET_STREAM, seq)),
      ).not.toThrow();
    });
  });
});
