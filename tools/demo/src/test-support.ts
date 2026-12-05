import {
  EVENT_NSID,
  eventRkey,
  HEAD_NSID,
  type EventRecord,
  type HeadRecord,
  type StoredEvent,
  type WitnessCheckpoint,
} from "@trustlab/contracts";

/** The publisher in every fixture. */
export const DID = "did:plc:seller";
/** The stream in every fixture. */
export const STREAM = "tickets";

/**
 * A stored ticket event linked to `prev`, with the CID `cid`.
 *
 * @param seq - Event position.
 * @param cid - The event's CID.
 * @param prev - The CID it links to.
 * @returns The event.
 */
export function event(
  seq: number,
  cid = `cid-${seq}`,
  prev = `cid-${seq - 1}`,
): StoredEvent {
  const record: EventRecord = {
    $type: EVENT_NSID,
    stream: STREAM,
    seq,
    ...(seq === 1 ? {} : { prevEventCid: prev }),
    kind: "release",
    payload: {
      name: `seat ${seq}`,
      version: "ticket",
      checksum: `sha256:${seq}`,
    },
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(),
  };
  return {
    did: DID,
    stream: STREAM,
    seq,
    rkey: eventRkey(STREAM, seq),
    cid,
    record,
  };
}

/**
 * A chain of `length` events whose CIDs come from `cid`.
 *
 * @param length - How many events.
 * @param cid - The CID at each seq.
 * @returns The events, lowest seq first.
 */
export function chain(
  length: number,
  cid: (seq: number) => string = (seq) => `cid-${seq}`,
): StoredEvent[] {
  return Array.from({ length }, (_unused, index) =>
    event(index + 1, cid(index + 1), cid(index)),
  );
}

/**
 * The head record of a chain.
 *
 * @param events - The chain.
 * @returns Its head, or `undefined` for an empty chain.
 */
export function headOf(events: readonly StoredEvent[]): HeadRecord | undefined {
  const last = events.at(-1);
  if (last === undefined) return undefined;
  return {
    $type: HEAD_NSID,
    stream: STREAM,
    seq: last.seq,
    eventCid: last.cid,
  };
}

/**
 * A checkpoint of the head at `seq` with event CID `eventCid`. The proof is
 * not real: tests pass a stub verifier.
 *
 * @param seq - The witnessed seq.
 * @param eventCid - The witnessed event CID.
 * @returns The checkpoint.
 */
export function checkpoint(
  seq: number,
  eventCid = `cid-${seq}`,
): WitnessCheckpoint {
  return {
    did: DID,
    stream: STREAM,
    seq,
    eventCid,
    headCid: `head-${seq}-${eventCid}`,
    commitCid: `commit-${seq}-${eventCid}`,
    rev: `rev-${seq}-${eventCid}`,
    proofCar: "c3R1Yg==",
    signingKey: "did:key:zStub",
    observedAt: new Date(Date.UTC(2026, 0, 1, 0, 1, seq)).toISOString(),
  };
}
