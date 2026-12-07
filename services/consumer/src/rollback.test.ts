import type { StoredEvent } from "@trustlab/contracts";
import { describe, expect, test } from "vitest";
import { findRollbacks } from "./rollback.js";

const DID = "did:plc:publisher";

/** A stored event, with the fields the comparison reads. */
function event(seq: number, cid = `cid-${seq}`, stream = "releases") {
  return { did: DID, stream, seq, rkey: `${stream}-${seq}`, cid, record: {} };
}

/** Events 1 to `count` of a stream. */
function events(count: number, stream = "releases"): StoredEvent[] {
  return Array.from({ length: count }, (_unused, index) =>
    event(index + 1, `cid-${index + 1}`, stream),
  );
}

describe("findRollbacks", () => {
  test("finds nothing when the snapshot holds everything stored", () => {
    expect(findRollbacks(events(5), events(5))).toEqual([]);
  });

  test("finds nothing when the snapshot extends the view", () => {
    expect(findRollbacks(events(5), events(8))).toEqual([]);
    expect(
      findRollbacks(events(5), [...events(5), ...events(3, "builds")]),
    ).toEqual([]);
    expect(findRollbacks([], events(3))).toEqual([]);
  });

  test("a repo restored to an older state is truncated at the first lost event", () => {
    // Seven were stored; the backup had five.
    expect(findRollbacks(events(7), events(5))).toEqual([
      {
        stream: "releases",
        reason: "truncated",
        seq: 6,
        witnessedCid: "cid-6",
      },
    ]);
  });

  test("a stream that is gone entirely is truncated from its first event", () => {
    expect(findRollbacks(events(2), [])).toEqual([
      {
        stream: "releases",
        reason: "truncated",
        seq: 1,
        witnessedCid: "cid-1",
      },
    ]);
  });

  test("a reused seq is rewritten, with both CIDs", () => {
    const resold = [...events(5), event(6, "cid-6-resold"), event(7, "cid-7")];

    expect(findRollbacks(events(7), resold)).toEqual([
      {
        stream: "releases",
        reason: "rewritten",
        seq: 6,
        witnessedCid: "cid-6",
        currentCid: "cid-6-resold",
      },
    ]);
  });

  test("an event missing from the middle is rewritten, with no current CID", () => {
    const holed = events(5).filter((e) => e.seq !== 3);

    expect(findRollbacks(events(5), holed)).toEqual([
      {
        stream: "releases",
        reason: "rewritten",
        seq: 3,
        witnessedCid: "cid-3",
      },
    ]);
  });

  test("reports the lowest contradicted seq of each stream, in any input order", () => {
    const stored = [...events(4, "zeta"), ...events(6), ...events(2, "builds")];
    const snapshot = [
      ...events(2, "builds"),
      ...events(3),
      event(1, "cid-1", "zeta"),
      event(2, "other", "zeta"),
      event(3, "another", "zeta"),
    ];

    expect(findRollbacks([...stored].reverse(), snapshot.reverse())).toEqual([
      {
        stream: "releases",
        reason: "truncated",
        seq: 4,
        witnessedCid: "cid-4",
      },
      {
        stream: "zeta",
        reason: "rewritten",
        seq: 2,
        witnessedCid: "cid-2",
        currentCid: "other",
      },
    ]);
  });

  test("does not change its inputs", () => {
    const stored = [event(2), event(1)];
    const before = structuredClone(stored);

    findRollbacks(stored, []);

    expect(stored).toEqual(before);
  });
});
