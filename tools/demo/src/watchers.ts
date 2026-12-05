import { type CheckpointVerifier, compareWithWitness } from "@trustlab/auditor";
import {
  type HeadRecord,
  parseCheckpointsResponse,
  type StoredEvent,
  type Verdict,
  type WitnessCheckpoint,
} from "@trustlab/contracts";

/** A watcher the demo asks: a name to show people, and its witness API. */
export interface Watcher {
  name: string;
  /** Base URL of its witness API, such as `http://127.0.0.1:2590`. */
  url: string;
}

/** The publisher stream being audited. */
export interface StreamSubject {
  did: string;
  stream: string;
}

/** What one watcher answered for a stream. */
export interface WatcherAnswer {
  name: string;
  /** Its checkpoints, newest first, or `"unreachable"` if it did not answer. */
  checkpoints: readonly WitnessCheckpoint[] | "unreachable";
}

/** One watcher's verdict. */
export interface WatcherVerdict {
  name: string;
  /** How many checkpoints it held, or `undefined` if it did not answer. */
  checkpoints: number | undefined;
  verdict: Verdict;
}

/** Each watcher's verdict and the combined one (ADR-003, 2026-12-05 amendment). */
export interface WatchedAudit {
  perWatcher: WatcherVerdict[];
  combined: Verdict;
}

/**
 * Ask one watcher for its checkpoints of a stream. A failed request, an
 * error status, or a malformed answer counts as unreachable, so a broken
 * watcher can only make a verdict `unknown`, never a `conflict`.
 *
 * @param watcher - The watcher to ask.
 * @param subject - The publisher DID and stream.
 * @param fetchFn - The fetch to use.
 * @returns Its checkpoints, or `"unreachable"`.
 */
export async function askWatcher(
  watcher: Watcher,
  subject: StreamSubject,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<WatcherAnswer> {
  const url = new URL("/checkpoints", watcher.url);
  url.searchParams.set("did", subject.did);
  url.searchParams.set("stream", subject.stream);
  try {
    const response = await fetchFn(url);
    if (!response.ok) return { name: watcher.name, checkpoints: "unreachable" };
    const { checkpoints } = parseCheckpointsResponse(await response.json());
    return { name: watcher.name, checkpoints };
  } catch {
    return { name: watcher.name, checkpoints: "unreachable" };
  }
}

/**
 * Audit a stream against several watchers: each on its own, then together.
 * Together means the checkpoints of every watcher that answered; when none
 * did, the result is `unknown` (`witness-unreachable`). Every checkpoint is
 * checked with `verify`, so one that fails makes that verdict `unknown`
 * (`bad-evidence`), as ADR-003 rule 4 says.
 *
 * @param subject - The publisher DID and stream.
 * @param events - The stream's events from a fresh snapshot, or
 *   `"unreachable"` when the PDS could not be read.
 * @param head - The stream's head record, when the snapshot has one.
 * @param answers - What each watcher answered.
 * @param verify - Checks a checkpoint against the publisher's key.
 * @returns Each watcher's verdict and the combined one.
 */
export async function auditWithWatchers(
  subject: StreamSubject,
  events: readonly StoredEvent[] | "unreachable",
  head: HeadRecord | undefined,
  answers: readonly WatcherAnswer[],
  verify: CheckpointVerifier,
): Promise<WatchedAudit> {
  const perWatcher: WatcherVerdict[] = [];
  for (const answer of answers) {
    perWatcher.push({
      name: answer.name,
      checkpoints:
        answer.checkpoints === "unreachable"
          ? undefined
          : answer.checkpoints.length,
      verdict: await compareWithWitness(
        subject,
        events,
        answer.checkpoints,
        verify,
        head,
      ),
    });
  }
  const answered = answers.flatMap((answer) =>
    answer.checkpoints === "unreachable" ? [] : [answer.checkpoints],
  );
  const combined = await compareWithWitness(
    subject,
    events,
    answers.length > 0 && answered.length === 0
      ? "unreachable"
      : answered.flat(),
    verify,
    head,
  );
  return { perWatcher, combined };
}
