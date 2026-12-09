import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { access } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { IdResolver } from "@atproto/identity";
import { compareWithWitness } from "@trustlab/auditor";
import { ConsumerStore } from "@trustlab/consumer";
import {
  type HeadRecord,
  loadLocalEnv,
  type LocalEnv,
  type StoredEvent,
} from "@trustlab/contracts";
import {
  login,
  type PublisherSession,
  runAmend,
  runPublish,
  runTamper,
  type TamperArgs,
} from "@trustlab/publisher";
import { fetchSnapshot, planRebuild, SnapshotError } from "@trustlab/recovery";
import {
  CheckpointStore,
  type RunningWitness,
  startWitness,
} from "@trustlab/witness";
import { metricKeys, Metrics, pinnedVerifier } from "../metrics.js";
import { openBaselineLab } from "./baseline-lab.js";
import type {
  ExpectedVerdict,
  RunContext,
  Scenario,
  ScenarioOutcome,
} from "../runner.js";

/**
 * The workload every suite scenario starts from. The stream, seed, and
 * count are the same in every cell, so the events, rkeys, and CIDs are too
 * (ADR-007, "Same in all four cells"). The stack is reset before each run,
 * so one stream name is enough.
 */
export const WORKLOAD = { stream: "releases", seed: 1, events: 5 } as const;

/** How long the witness gets to connect: its feed starts at the live tail. */
const CONNECT_WAIT_MS = 1000;
/** How long to wait for the witness to store a head. */
const WITNESS_TIMEOUT_MS = 15_000;
const POLL_MS = 100;

const FAULT_SCRIPT = fileURLToPath(
  new URL("../../../../infra/scripts/fault.mjs", import.meta.url),
);

/** An event a step wrote: its seq and CID, the same on AT and S0. */
export interface LabEvent {
  seq: number;
  cid: string;
}

/** What a tamper step wrote. */
export interface LabTampered {
  /** The events written, lowest seq first, with their new CIDs. */
  events: LabEvent[];
  /** The head written, or `undefined` if the head was left alone. */
  head?: { seq: number; eventCid: string };
  /** The repo rev of the commit that carried the writes. S0 has none. */
  rev?: string;
}

/**
 * The steps a suite scenario can take, on the local AT stack (A0, A1) or a
 * signed HTTP server (S0, S1). Every step runs in every configuration; only
 * `startWitness` behaves differently, so the same failure happens at the
 * same seq in all four cells (ADR-007).
 */
export interface Lab {
  /**
   * In A1 and S1, start a witness and wait for it to connect. In A0 and S0,
   * nothing. With `after`, the A1 audit uses only checkpoints from later
   * repo revs; S1 needs no `after` (see `openBaselineLab`).
   */
  startWitness(options?: StartWitnessOptions): Promise<void>;
  /** Publish the next `count` workload events. A running witness must see the new head. */
  publish(count: number): Promise<LabEvent[]>;
  /** Change the event at `seq` in place (#65). The head is not touched. */
  edit(seq: number): Promise<LabTampered>;
  /** Rewrite every event from `from` to the head, with valid links (#65). */
  rewrite(from: number): Promise<LabTampered>;
  /** Delete the events after `to` and move the head back (#65). */
  truncate(to: number): Promise<LabTampered>;
  /** Append a signed withdrawal of the event at `seq`. */
  withdraw(seq: number): Promise<LabEvent>;
  /**
   * Cut the consumer off from the PDS with the fault tool (#56). On S0,
   * stop the signed HTTP server.
   */
  cutPds(): Promise<void>;
}

/** Options for `Lab.startWitness`. */
export interface StartWitnessOptions {
  /**
   * The last repo rev written before the witness started. The PDS sequencer
   * polls for new commits, so a witness that connects just after a commit
   * can still be sent it, or not. Checkpoints from this rev or earlier are
   * left out of the audit, so every run counts only what the witness saw
   * after it started. Revs are TIDs, so they sort as strings.
   */
  after?: string;
}

/** A lab scenario's steps and any verdicts ADR-007 predicts. */
export interface LabScenarioDefinition {
  name: string;
  /** The verdict and reason ADR-007 predicts for supported configurations. */
  expected: Partial<Record<RunContext["config"], ExpectedVerdict>>;
  /** Whether `steps` calls `cutPds`, so the fault tool must be present. */
  needsFault?: boolean;
  /** What the publisher, witness, and network do before the audit. */
  steps(lab: Lab): Promise<void>;
}

/**
 * Turn a suite scenario into a harness `Scenario`. Each run takes the
 * scenario's steps, then audits the stream as a fresh consumer. On AT that
 * is an empty in-memory view rebuilt from a verified `getRepo` snapshot; in
 * A1 the audit gets the witness's checkpoints, checked against the key in
 * the publisher's DID document (ADR-003 rule 3). S0 and S1 run the same
 * steps on a fresh signed HTTP server (`openBaselineLab`). In A0 and S0
 * there is no witness to ask.
 *
 * @param definition - The scenario's name, predictions, and steps.
 * @returns A scenario for the runner.
 */
export function labScenario(definition: LabScenarioDefinition): Scenario {
  return {
    name: definition.name,
    expected: definition.expected,
    async unavailable(config) {
      // S0 has no PDS to cut off: the lab stops its own server instead.
      const usesFault = config === "A0" || config === "A1";
      if (usesFault && definition.needsFault && !(await exists(FAULT_SCRIPT))) {
        return `${definition.name} needs the fault tool (#56), and ${FAULT_SCRIPT} is missing`;
      }
      return undefined;
    },
    async run(ctx) {
      const stream = ctx.stream ?? WORKLOAD.stream;
      const lab =
        ctx.config === "S0" || ctx.config === "S1"
          ? await openBaselineLab({ ...WORKLOAD, stream }, ctx.config === "S1")
          : await openLab(loadLocalEnv(), ctx.config === "A1", stream);
      try {
        await definition.steps(lab);
        return await lab.audit();
      } finally {
        await lab.close();
      }
    },
  };
}

/**
 * Whether a file exists.
 *
 * @param path - The file.
 * @returns True if it can be read.
 */
async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** A `Lab` that can also audit and clean up after itself. */
export interface OpenLab extends Lab {
  /** Audit the stream as a fresh consumer and return the run's outcome. */
  audit(): Promise<ScenarioOutcome>;
  /** Stop whatever the lab started: the witness, a fault proxy, a server. */
  close(): Promise<void>;
}

/**
 * Log in as the seeded publisher and get ready to run a scenario's steps.
 *
 * @param env - The variables from `.env.local`.
 * @param withWitness - Whether `startWitness` starts one (A1) or not (A0).
 * @param stream - The fresh stream for this run.
 * @returns The lab.
 */
async function openLab(
  env: LocalEnv,
  withWitness: boolean,
  stream: string,
): Promise<OpenLab> {
  const session: PublisherSession = await login(env);
  const { seed } = WORKLOAD;
  let witness: { store: CheckpointStore; running: RunningWitness } | undefined;
  let startRev: string | undefined;
  let proxy: { child: ChildProcess; exited: Promise<void> } | undefined;
  let pdsUrl = env.PDS_URL;

  /**
   * Wait until the running witness holds the head at `seq` with `eventCid`,
   * so the audit sees the same checkpoints in every run. With `rev`, only a
   * checkpoint from that commit counts: a truncation can write a head the
   * witness already holds from an earlier commit.
   */
  async function witnessed(
    seq: number,
    eventCid: string,
    rev?: string,
  ): Promise<void> {
    if (witness === undefined) return;
    const { store } = witness;
    const deadline = Date.now() + WITNESS_TIMEOUT_MS;
    while (
      !store
        .list(env.PUBLISHER_DID, stream)
        .some(
          (cp) =>
            cp.seq === seq &&
            cp.eventCid === eventCid &&
            (rev === undefined || cp.rev === rev),
        )
    ) {
      if (Date.now() > deadline) {
        throw new Error(
          `the witness did not store ${stream} seq=${seq} cid=${eventCid} within ${WITNESS_TIMEOUT_MS} ms`,
        );
      }
      await sleep(POLL_MS);
    }
  }

  /** Run a tamper tool and wait for the witness to see the head it wrote. */
  async function tamper(args: TamperArgs): Promise<LabTampered> {
    const result = await runTamper(args, { session });
    if (result.head !== undefined) {
      await witnessed(result.head.seq, result.head.eventCid, result.rev);
    }
    return result;
  }

  return {
    async startWitness(options = {}) {
      if (!withWitness || witness !== undefined) return;
      startRev = options.after;
      const store = new CheckpointStore(":memory:");
      const running = startWitness({
        env,
        store,
        allow: (did) => did === env.PUBLISHER_DID,
      });
      witness = { store, running };
      await sleep(CONNECT_WAIT_MS);
    },

    async publish(count) {
      const published = await runPublish({ stream, count, seed }, { session });
      const last = published.at(-1);
      if (last !== undefined) await witnessed(last.seq, last.cid);
      return published;
    },

    edit: (seq) => tamper({ tool: "edit", stream, seq }),
    rewrite: (from) => tamper({ tool: "rewrite", stream, from }),
    truncate: (to) => tamper({ tool: "truncate", stream, to }),

    async withdraw(seq) {
      const event = await runAmend(
        { kind: "withdraw", stream, seq, seed },
        { session },
      );
      await witnessed(event.seq, event.cid);
      return event;
    },

    async cutPds() {
      if (proxy === undefined) {
        const child = spawn(
          process.execPath,
          [FAULT_SCRIPT, "proxy", "consumer"],
          { stdio: ["ignore", "pipe", "inherit"] },
        );
        // Listen from the start: the proxy can exit before anything waits on it.
        const exited = new Promise<void>((resolve) => {
          child.once("exit", () => resolve());
        });
        proxy = { child, exited };
        pdsUrl = await proxyUrl(child);
      }
      await blockPds();
    },

    async audit() {
      const metrics = new Metrics();
      const did = env.PUBLISHER_DID;
      const view = new ConsumerStore(":memory:");
      try {
        let events: StoredEvent[] | "unreachable" = "unreachable";
        let head: HeadRecord | undefined;
        try {
          head = await metrics.time(metricKeys.recovery, async () => {
            const snapshot = await fetchSnapshot({
              pdsUrl,
              plcUrl: env.PLC_URL,
              did,
            });
            view.replaceRepo(did, snapshot.rev, planRebuild(snapshot).events);
            return snapshot.head[stream];
          });
          events = view.getEvents(did, stream);
        } catch (error) {
          if (
            !(error instanceof SnapshotError) ||
            error.problem !== "pds-unreachable"
          ) {
            throw error;
          }
        }
        // In A0 no witness was started, so there is nothing to ask.
        const checkpoints = (witness?.store.list(did, stream) ?? []).filter(
          (cp) => startRev === undefined || cp.rev > startRev,
        );
        // Plain fetch: the library's default refuses the local PLC.
        const resolver = new IdResolver({
          plcUrl: env.PLC_URL,
          fetch: globalThis.fetch,
        });
        const verify = pinnedVerifier(
          await resolver.did.resolveAtprotoKey(did),
        );
        await metrics.verifyCheckpoints(checkpoints, verify);
        const verdict = await compareWithWitness(
          { did, stream },
          events,
          checkpoints,
          verify,
          head,
        );
        return { verdict, ...metrics.outcome() };
      } finally {
        view.close();
      }
    },

    async close() {
      if (witness !== undefined) {
        await witness.running.stop();
        witness.store.close();
        witness = undefined;
      }
      if (proxy !== undefined) {
        // Does nothing if the proxy has already exited.
        proxy.child.kill("SIGINT");
        await proxy.exited;
        proxy = undefined;
      }
    },
  };
}

/**
 * Read the address the fault proxy prints when it starts.
 *
 * @param proxy - The `fault.mjs proxy` process.
 * @returns The proxy's URL, to use in place of the PDS's.
 * @throws If the proxy exits or prints something else first.
 */
function proxyUrl(proxy: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    const onExit = (code: number | null) => {
      reject(
        new Error(`the fault proxy exited before it started (exit ${code})`),
      );
    };
    proxy.once("exit", onExit);
    proxy.stdout?.once("data", (chunk: Buffer) => {
      proxy.off("exit", onExit);
      const url = /http:\/\/\S+/.exec(String(chunk))?.[0];
      if (url === undefined) {
        reject(new Error(`unexpected fault proxy output: ${String(chunk)}`));
      } else {
        resolve(url);
      }
    });
  });
}

/**
 * Run `fault.mjs block consumer`: the proxy drops its connections and
 * refuses new ones, while the PDS keeps running.
 *
 * @throws If the tool exits with an error.
 */
async function blockPds(): Promise<void> {
  const child = spawn(process.execPath, [FAULT_SCRIPT, "block", "consumer"], {
    stdio: "inherit",
  });
  const [code] = await once(child, "close");
  if (code !== 0) throw new Error(`fault block failed (exit ${code})`);
}
