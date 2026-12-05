import { randomUUID } from "node:crypto";
import { compareWithWitness } from "@trustlab/auditor";
import { workloadCreatedAt } from "@trustlab/publisher";
import {
  CheckpointStore,
  type RunningHttpWitness,
  startHttpWitness,
} from "@trustlab/witness";
import {
  type BaselineClient,
  baselineClient,
  publishWorkload,
} from "../baseline/client.js";
import {
  type RunningBaseline,
  startBaselineServer,
} from "../baseline/server.js";
import { metricKeys, Metrics, pinnedVerifier } from "../metrics.js";
import { baselineSource } from "../baseline/source.js";
import type { StreamRead } from "../source.js";
import type { LabEvent, LabTampered, OpenLab } from "./lab.js";

/**
 * The S1 witness is polled by hand after each write, the way the A1 run
 * waits for its witness to store each head, so its timer never fires.
 */
const NEVER_MS = 3_600_000;

/** Thrown inside the timed read so an unreachable server records no time. */
class Unreachable extends Error {}

/**
 * Start a fresh signed HTTP server (#83) and get ready to run a scenario's
 * steps on it, for S0 and S1. The steps and the audit mirror `openLab` on
 * AT (ADR-007, "Same in all four cells"):
 *
 * - The workload, tampers, and withdrawal give the same records and CIDs.
 * - In S1 a witness (#85) is polled after each write that moves the head,
 *   each published event included, and the run checks it stored that head,
 *   as A1 waits for its witness.
 *   It starts at the live tail like the AT witness: a head the server held
 *   before `startWitness` is left out of the audit, so `after` is not needed.
 * - The audit reads the stream as a fresh consumer configured with the URL
 *   and public key (`baselineSource`, #84), and checks every checkpoint
 *   against that key, never the one the witness stored.
 * - `cutPds` stops the server, so the consumer's next read fails to connect.
 *   On AT only the consumer's link is cut; the witness has already stored
 *   every head by then, so the verdict does not depend on the difference.
 *
 * @param workload - The stream and seed every scenario publishes.
 * @param withWitness - Whether `startWitness` starts one (S1) or not (S0).
 * @returns The lab. `close` stops the witness and the server.
 */
export async function openBaselineLab(
  workload: { stream: string; seed: number },
  withWitness: boolean,
): Promise<OpenLab> {
  const { stream, seed } = workload;
  const publisherToken = randomUUID();
  const server: RunningBaseline = await startBaselineServer({ publisherToken });
  const did = server.publicKey;
  const publisher: BaselineClient = baselineClient(server.url, publisherToken);
  let witness:
    | {
        store: CheckpointStore;
        running: RunningHttpWitness;
        before: Set<string>;
      }
    | undefined;

  /**
   * Poll the running witness and check it stored the head at `seq` with
   * `eventCid`, so the audit sees the same checkpoints in every run.
   */
  async function witnessed(seq: number, eventCid: string): Promise<void> {
    if (witness === undefined) return;
    await witness.running.poll();
    if (
      !witness.store
        .list(did, stream)
        .some((cp) => cp.seq === seq && cp.eventCid === eventCid)
    ) {
      throw new Error(
        `the witness did not store ${stream} seq=${seq} cid=${eventCid}`,
      );
    }
  }

  /** Wait for the witness to see the head a tamper wrote, if it wrote one. */
  async function tampered(result: LabTampered): Promise<LabTampered> {
    if (result.head !== undefined) {
      await witnessed(result.head.seq, result.head.eventCid);
    }
    return result;
  }

  return {
    async startWitness() {
      if (!withWitness || witness !== undefined) return;
      const store = new CheckpointStore(":memory:");
      const running = startHttpWitness({
        url: server.url,
        publicKey: did,
        streams: [stream],
        store,
        intervalMs: NEVER_MS,
      });
      // The first poll starts at once. Let it finish, so later polls see
      // later writes, and leave out what it found.
      await running.poll();
      const before = new Set(store.list(did, stream).map((cp) => cp.headCid));
      witness = { store, running, before };
    },

    async publish(count) {
      // One event at a time, so the S1 witness captures every head, as the
      // AT witness sees every commit (ADR-007, "same capture trigger").
      const published: LabEvent[] = [];
      for (let i = 0; i < count; i++) {
        for (const event of await publishWorkload(publisher, {
          stream,
          count: 1,
          seed,
        })) {
          published.push(event);
          await witnessed(event.seq, event.cid);
        }
      }
      return published;
    },

    edit: async (seq) => tampered(await publisher.edit(stream, seq)),
    rewrite: async (from) => tampered(await publisher.rewrite(stream, from)),
    truncate: async (to) => tampered(await publisher.truncate(stream, to)),

    async withdraw(seq) {
      // The same record runAmend writes on AT: the target's payload, and the
      // workload time for the new seq, so the CID matches too.
      const events = await publisher.events(stream);
      const target = events.find((event) => event.seq === seq);
      if (target === undefined) {
        throw new RangeError(
          `${stream} has no event at seq ${seq} to withdraw`,
        );
      }
      const event = await publisher.append(stream, {
        kind: "withdraw",
        refSeq: seq,
        payload: target.record.payload,
        createdAt: workloadCreatedAt(seed, events.length + 1),
      });
      await witnessed(event.seq, event.cid);
      return event;
    },

    async cutPds() {
      await server.close();
    },

    async audit() {
      const metrics = new Metrics();
      const source = baselineSource({ url: server.url, publicKey: did });
      let read: StreamRead | "unreachable";
      try {
        read = await metrics.time(metricKeys.recovery, async () => {
          const result = await source.read(stream);
          if (result === "unreachable") throw new Unreachable();
          return result;
        });
      } catch (error) {
        if (!(error instanceof Unreachable)) throw error;
        read = "unreachable";
      }
      // In S0 no witness was started, so there is nothing to ask.
      const checkpoints = (witness?.store.list(did, stream) ?? []).filter(
        (cp) => !witness?.before.has(cp.headCid),
      );
      // S0 names the publisher by its key, so the configured key is the
      // only one a checkpoint may be signed with.
      const verify = pinnedVerifier(did);
      await metrics.verifyCheckpoints(checkpoints, verify);
      const verdict = await compareWithWitness(
        { did, stream },
        read === "unreachable" ? read : read.events,
        checkpoints,
        verify,
        read === "unreachable" ? undefined : read.head,
      );
      return { verdict, ...metrics.outcome() };
    },

    async close() {
      if (witness !== undefined) {
        await witness.running.stop();
        witness.store.close();
        witness = undefined;
      }
      // Does nothing if `cutPds` already stopped it.
      await server.close();
    },
  };
}
