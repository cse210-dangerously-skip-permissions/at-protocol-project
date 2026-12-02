import { inspect } from "node:util";
import { checkCheckpoint } from "@trustlab/auditor";
import {
  isStreamName,
  log,
  parseSignedHead,
  type SignedHead,
  signedHeadCid,
  signedHeadProof,
  type WitnessCheckpoint,
} from "@trustlab/contracts";
import type { RunningWitness, WitnessStore } from "../witness.js";

/** How often `startHttpWitness` polls by default, in milliseconds. */
export const DEFAULT_POLL_MS = 1000;

/** What `startHttpWitness` needs. */
export interface HttpWitnessOptions {
  /** The S0 server's base URL, configured by hand. */
  url: string;
  /** The server's public key as a `did:key`, configured by hand. */
  publicKey: string;
  /** The streams to watch. S0 has no feed, so the witness asks for each. */
  streams: readonly string[];
  /** Where verified checkpoints are saved, as for the AT source. */
  store: WitnessStore;
  /** Time between polls. Defaults to `DEFAULT_POLL_MS`. */
  intervalMs?: number;
  /** Sends the requests. Defaults to the global `fetch`. */
  fetch?: typeof globalThis.fetch;
}

/** A running S0 witness. */
export interface RunningHttpWitness extends RunningWitness {
  /**
   * Poll every stream once now, without waiting for the timer. Resolves
   * when the poll in progress, or this one, is done.
   */
  poll(): Promise<void>;
}

/**
 * Turn a signed S0 head into an S1 checkpoint, in the shape
 * `isSignedHeadCheckpoint` describes. Nothing here checks the signature;
 * run `checkCheckpoint` on the result.
 *
 * @param publicKey - The server's public key as a `did:key`.
 * @param signed - The head and signature the server returned.
 * @param observedAt - When the witness saw it. Defaults to now.
 * @returns The checkpoint.
 */
export async function signedHeadCheckpoint(
  publicKey: string,
  signed: SignedHead,
  observedAt: Date = new Date(),
): Promise<WitnessCheckpoint> {
  const cid = await signedHeadCid(signed.head);
  return {
    did: publicKey,
    stream: signed.head.stream,
    seq: signed.head.seq,
    eventCid: signed.head.eventCid,
    headCid: cid,
    commitCid: cid,
    rev: String(signed.head.seq),
    proofCar: signedHeadProof(signed),
    signingKey: publicKey,
    observedAt: observedAt.toISOString(),
  };
}

/**
 * Witness an S0 signed HTTP server (#83) for S1 (#85): poll
 * `GET /streams/:stream/head` for each stream and save a checkpoint whose
 * proof is the signed head, in the same store the AT source writes, so the
 * same API serves it (#76).
 *
 * Each head must pass `checkCheckpoint` against the configured key before it
 * is stored; a head that fails is logged and dropped, as on AT. The store
 * keeps every new head, a lower seq too, since that is evidence of a
 * rollback, and the same head polled again is a duplicate. A stream with no
 * head yet (404) is skipped. An unreachable server or an error status is
 * logged when it starts and when it ends, and the next poll tries again.
 *
 * A head that changes and changes back between two polls is never seen;
 * the interval is how long a rewrite has to go unnoticed.
 *
 * @param opts - The server, its key, the streams, and the store.
 * @returns A handle to poll now or stop.
 * @throws RangeError if a stream name or the interval is not valid.
 */
export function startHttpWitness(opts: HttpWitnessOptions): RunningHttpWitness {
  const interval = opts.intervalMs ?? DEFAULT_POLL_MS;
  if (!Number.isFinite(interval) || interval <= 0) {
    throw new RangeError(`intervalMs must be positive: ${interval}`);
  }
  for (const stream of opts.streams) {
    if (!isStreamName(stream)) {
      throw new RangeError(`not a stream name: ${JSON.stringify(stream)}`);
    }
  }
  const base = opts.url.replace(/\/+$/, "");
  const abort = new AbortController();
  // Streams whose last poll failed, so a server that stays down logs once.
  const failing = new Set<string>();
  let current: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  /**
   * Read one stream's head and store it if it verifies.
   *
   * @param stream - The stream name.
   * @returns What happened, for the log.
   */
  async function capture(stream: string): Promise<string | null> {
    const response = await (opts.fetch ?? globalThis.fetch)(
      `${base}/streams/${stream}/head`,
      { signal: abort.signal },
    );
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const signed = parseSignedHead(await response.json());
    if (signed.head.stream !== stream) {
      throw new Error(
        `asked for ${stream}, got the head of ${signed.head.stream}`,
      );
    }
    const cp = await signedHeadCheckpoint(opts.publicKey, signed);
    const check = await checkCheckpoint(cp);
    if (!check.valid) throw new Error(check.problem);
    const result = opts.store.add(cp);
    return result === "stored"
      ? `witness: stored did=${cp.did} stream=${cp.stream} seq=${cp.seq}`
      : null;
  }

  /** Poll every stream once, in the order given. */
  async function pollAll(): Promise<void> {
    for (const stream of opts.streams) {
      if (stopped) return;
      try {
        const line = await capture(stream);
        if (failing.delete(stream)) {
          log(
            "witness",
            `witness: ${base} ${stream} readable again`,
            console.log,
          );
        }
        if (line !== null) log("witness", line, console.log);
      } catch (error) {
        if (stopped) return;
        if (!failing.has(stream)) {
          failing.add(stream);
          log(
            "witness",
            `witness: not stored url=${base} stream=${stream}: ${inspect(error)}`,
            console.error,
          );
        }
      }
    }
  }

  /**
   * Run one poll, or join the one in progress.
   *
   * @returns Resolves when that poll is done.
   */
  function poll(): Promise<void> {
    current ??= pollAll().finally(() => {
      current = undefined;
    });
    return current;
  }

  /** Poll, then schedule the next one, until stopped. */
  function tick(): void {
    void poll().then(() => {
      if (!stopped) timer = setTimeout(tick, interval);
    });
  }
  tick();

  return {
    poll,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      abort.abort();
      await current;
    },
  };
}
