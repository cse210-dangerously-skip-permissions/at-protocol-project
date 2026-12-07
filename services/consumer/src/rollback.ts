import type { StoredEvent } from "@trustlab/contracts";

// A consumer that keeps its view is its own witness for what it saw
// (ADR-003). When the publisher's repo no longer holds events the consumer
// stored, the repo went backwards: restored from an older backup, truncated,
// or rewritten. The stored view is then the evidence, so it is kept, and the
// rollback is recorded and reported instead of being rebuilt over (#199).

/** How a stream the consumer stored differs from the publisher's repo now. */
export interface Rollback {
  stream: string;
  /**
   * `truncated`: the repo's stream ends before an event the consumer stored.
   * `rewritten`: the repo has another event, or none, at a stored seq that
   * is not past its end.
   */
  reason: "truncated" | "rewritten";
  /** The lowest stored seq the repo contradicts. */
  seq: number;
  /** The CID the consumer stored at that seq. */
  witnessedCid: string;
  /** The CID the repo has at that seq now, if it has one. */
  currentCid?: string;
}

/**
 * Find the streams where a snapshot of a repo contradicts what the consumer
 * already stored from it. Pure: no I/O.
 *
 * Only stored events are checked, so a snapshot that extends the view (more
 * events, or streams the consumer has not seen) contradicts nothing. Each
 * stream reports its lowest contradicted seq, as the auditor does for a
 * witness checkpoint.
 *
 * @param stored - Every event the consumer stored for the repo, any order.
 * @param snapshot - Every event in the snapshot of that repo, any order.
 * @returns One entry per contradicted stream, ordered by stream name.
 */
export function findRollbacks(
  stored: readonly StoredEvent[],
  snapshot: readonly StoredEvent[],
): Rollback[] {
  const now = new Map<string, Map<number, string>>();
  for (const event of snapshot) {
    const stream = now.get(event.stream) ?? new Map<number, string>();
    now.set(event.stream, stream);
    stream.set(event.seq, event.cid);
  }

  const rollbacks = new Map<string, Rollback>();
  for (const event of [...stored].sort((a, b) => a.seq - b.seq)) {
    if (rollbacks.has(event.stream)) continue;
    const current = now.get(event.stream);
    const currentCid = current?.get(event.seq);
    if (currentCid === event.cid) continue;
    const head = Math.max(0, ...(current?.keys() ?? []));
    rollbacks.set(event.stream, {
      stream: event.stream,
      reason: event.seq > head ? "truncated" : "rewritten",
      seq: event.seq,
      witnessedCid: event.cid,
      ...(currentCid === undefined ? {} : { currentCid }),
    });
  }
  // One entry per stream, so two entries never compare equal.
  return [...rollbacks.values()].sort((a, b) => (a.stream < b.stream ? -1 : 1));
}
