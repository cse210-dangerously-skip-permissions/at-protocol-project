import {
  EVENT_NSID,
  eventRkey,
  type EventRecord,
  type StoredEvent,
  type WitnessCheckpoint,
} from "@trustlab/contracts";
import { describe, expect, test } from "vitest";
import { checkTicket, type HeldTicket, seatOf, soldSeats } from "./shop.js";
import { checkpoint, DID, STREAM } from "./test-support.js";
import { ticketPayload } from "./tickets.js";
import type { WatcherAnswer } from "./watchers.js";

/** A ticket record for `seat`, sold to `holder`. */
function record(
  seq: number,
  seat: string,
  holder: string,
  kind: EventRecord["kind"] = "release",
  refSeq?: number,
): EventRecord {
  return {
    $type: EVENT_NSID,
    stream: STREAM,
    seq,
    ...(seq === 1 ? {} : { prevEventCid: `cid-${seq - 1}` }),
    kind,
    ...(refSeq === undefined ? {} : { refSeq }),
    payload: ticketPayload({ show: "Dec 10 show", seat, holder }),
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

/** A stored event with CID `cid`. */
function stored(rec: EventRecord, cid = `cid-${rec.seq}`): StoredEvent {
  return {
    did: DID,
    stream: STREAM,
    seq: rec.seq,
    rkey: eventRkey(STREAM, rec.seq),
    cid,
    record: rec,
  };
}

const mine: HeldTicket = {
  did: DID,
  stream: STREAM,
  seq: 6,
  cid: "bafyreimineaaaa",
  record: record(6, "A12", "you"),
  seat: "A12",
  holder: "you",
};
const answer = (
  name: string,
  checkpoints: WitnessCheckpoint[] | "unreachable",
): WatcherAnswer => ({ name, checkpoints });
const sawMine = (name: string) =>
  answer(name, [checkpoint(6, mine.cid), checkpoint(5)]);
const valid = async () => true;
const before = [1, 2, 3, 4, 5].map((seq) =>
  stored(record(seq, `A${seq}`, "someone")),
);

describe("seatOf and soldSeats", () => {
  test("reads the seat from the ticket name", () => {
    expect(seatOf(record(1, "A12", "you"))).toBe("A12");
    expect(
      seatOf({
        ...record(1, "A1", "x"),
        payload: { name: "heartbeat", version: "1", checksum: "x" },
      }),
    ).toBeUndefined();
  });

  test("a seat is sold by its latest release and freed by a signed withdrawal", () => {
    const events = [
      stored(record(1, "A1", "Priya")),
      stored(record(2, "A2", "Marco")),
      stored(record(3, "A2", "Marco", "withdraw", 2)),
      stored(record(4, "A3", "Dana")),
    ];
    expect([...soldSeats(events)]).toEqual([
      ["A1", 1],
      ["A3", 4],
    ]);
  });
});

describe("checkTicket", () => {
  test("is valid when the record still has it, naming the watchers that saw it", async () => {
    const current = [...before, stored(mine.record, mine.cid)];
    const check = await checkTicket(
      mine,
      mine.cid,
      current,
      [sawMine("Venue"), sawMine("Fan")],
      valid,
    );
    expect(check).toMatchObject({
      status: "valid",
      witnesses: ["Venue", "Fan"],
      different: [],
    });
    expect(check.detail).toBe(
      "In the organizer's record. Venue, Fan hold a signed snapshot of it, and this copy matches.",
    );
  });

  test("after a restore, the holder's copy plus the watchers prove the ticket came first", async () => {
    const gone = await checkTicket(
      mine,
      mine.cid,
      before,
      [sawMine("Venue")],
      valid,
    );
    expect(gone).toMatchObject({
      status: "first",
      headline: "Issued first, then lost by the organizer",
    });
    expect(gone.detail).toBe(
      "The organizer's record no longer has a ticket #6. Venue holds a signed snapshot of it, and this copy matches.",
    );
    const replaced = await checkTicket(
      mine,
      mine.cid,
      [...before, stored(record(6, "A12", "Jordan"), "bafyreitheirsbbb")],
      [sawMine("Venue")],
      valid,
    );
    expect(replaced.status).toBe("first");
    expect(replaced.detail).toContain("now has a different ticket #6 (theirs)");
  });

  test("the resold ticket is in the record but the watchers saw an earlier #6", async () => {
    const theirs: HeldTicket = {
      ...mine,
      cid: "bafyreitheirsbbb",
      record: record(6, "A12", "Jordan"),
      holder: "Jordan",
    };
    const current = [...before, stored(theirs.record, theirs.cid)];
    const late = answer("Late", [checkpoint(6, theirs.cid)]);
    const check = await checkTicket(
      theirs,
      theirs.cid,
      current,
      [sawMine("Venue"), late],
      valid,
    );
    expect(check).toMatchObject({
      status: "second",
      witnesses: ["Late"],
      different: ["Venue"],
    });
    expect(check.detail).toBe(
      "Venue holds a different ticket #6 from earlier (mineaa). This one replaced it.",
    );
  });

  test("a missing ticket nobody witnessed is unproven", async () => {
    const check = await checkTicket(
      mine,
      mine.cid,
      before,
      [answer("Venue", [checkpoint(5)])],
      valid,
    );
    expect(check).toMatchObject({ status: "unproven", witnesses: [] });
  });

  test("an unreachable organizer gives unknown, still saying what the watchers hold", async () => {
    const check = await checkTicket(
      mine,
      mine.cid,
      "unreachable",
      [sawMine("Venue"), answer("Fan", "unreachable")],
      valid,
    );
    expect(check).toMatchObject({
      status: "unknown",
      headline: "Can't reach the organizer",
      witnesses: ["Venue"],
    });
  });

  test("a copy that doesn't match its fingerprint is forged, whatever the watchers say", async () => {
    const check = await checkTicket(
      mine,
      "bafyreisomethingelse",
      before,
      [sawMine("Venue")],
      valid,
    );
    expect(check.status).toBe("forged");
  });

  test("snapshots that fail verification, or are for another stream, don't count", async () => {
    const forged = answer("Bad", [checkpoint(6, mine.cid)]);
    const otherStream = answer("Other", [
      { ...checkpoint(6, mine.cid), stream: "elsewhere" },
    ]);
    const throwing = async () => {
      throw new Error("bad key");
    };
    expect(
      (await checkTicket(mine, mine.cid, before, [forged], async () => false))
        .status,
    ).toBe("unproven");
    expect(
      (await checkTicket(mine, mine.cid, before, [forged], throwing)).status,
    ).toBe("unproven");
    expect(
      (await checkTicket(mine, mine.cid, before, [otherStream], valid)).status,
    ).toBe("unproven");
  });

  test("a watcher with several snapshots of the same seq is named once", async () => {
    const twice = answer("Venue", [
      checkpoint(6, mine.cid),
      checkpoint(6, mine.cid),
      checkpoint(6, "bafyreiotherccc"),
      checkpoint(6, "bafyreiotherddd"),
    ]);
    const check = await checkTicket(mine, mine.cid, before, [twice], valid);
    expect(check.witnesses).toEqual(["Venue"]);
  });
});
