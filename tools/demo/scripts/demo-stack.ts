// The local stack as the restore and shop demos drive it: the publisher's
// session, the watchers (the Compose witness plus witness processes), a real
// stop-and-start of the PDS container around a backup or a restore, and a
// fresh-consumer audit against every watcher.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { IdResolver } from "@atproto/identity";
import type { CheckpointVerifier } from "@trustlab/auditor";
import { ConsumerStore } from "@trustlab/consumer";
import {
  type HeadRecord,
  loadLocalEnv,
  type LocalEnv,
  type StoredEvent,
} from "@trustlab/contracts";
import { pinnedVerifier } from "@trustlab/harness";
import {
  login,
  type Published,
  publishEvent,
  type PublisherSession,
} from "@trustlab/publisher";
import { fetchSnapshot, planRebuild, SnapshotError } from "@trustlab/recovery";
import {
  askWatcher,
  auditWithWatchers,
  type WatchedAudit,
  type Watcher,
  type WatcherAnswer,
} from "../src/index.js";
import { resetStack, ROOT, run, waitFor } from "./shared.js";

const COMPOSE = ["compose", "-f", join(ROOT, "infra", "compose.yaml")];
const PDS_CONTAINER = "trustlab-pds-1";
const PDS_VOLUME = "trustlab_pds-data";
/** The Compose witness, which `stack:up` starts. */
export const VENUE: Watcher = { name: "Venue", url: "http://127.0.0.1:2590" };

/** What a fresh consumer reads of one stream. */
export interface StreamRead {
  events: StoredEvent[] | "unreachable";
  head: HeadRecord | undefined;
}

/** A watcher a demo asks, and its process when the demo started it. */
interface RunningWatcher {
  watcher: Watcher;
  child?: ChildProcess;
}

/** The local stack, its watchers, and the publisher's session. */
export class DemoStack {
  /** Every watcher the demo asks, in the order they started. */
  readonly running: RunningWatcher[] = [];
  /** Whether the PDS is stopped for a backup or a restore. */
  pdsDown = false;
  private heartbeats = 0;

  /**
   * @param env - The variables from `.env.local`.
   * @param session - The publisher's session.
   * @param out - Where logs, watcher databases, and the backup go.
   * @param log - The stack's log file.
   */
  private constructor(
    readonly env: LocalEnv,
    public session: PublisherSession,
    readonly out: string,
    readonly log: string,
  ) {}

  /**
   * Reset the stack, as the harness does, log in, and wait for the Compose
   * witness. `out` is emptied first.
   *
   * @param out - Where logs, watcher databases, and the backup go.
   * @returns The stack.
   */
  static async start(out: string): Promise<DemoStack> {
    await rm(out, { recursive: true, force: true });
    await mkdir(out, { recursive: true });
    const log = join(out, "stack.log");
    await resetStack(log);
    const env = loadLocalEnv();
    const stack = new DemoStack(env, await login(env), out, log);
    stack.running.push({ watcher: VENUE });
    await stack.reachable(VENUE);
    return stack;
  }

  /** The publisher's DID. */
  get did(): string {
    return this.env.PUBLISHER_DID;
  }

  /** The watchers, without their processes. */
  get watchers(): Watcher[] {
    return this.running.map(({ watcher }) => watcher);
  }

  /**
   * Wait until a watcher answers.
   *
   * @param watcher - The watcher.
   */
  async reachable(watcher: Watcher): Promise<void> {
    await waitFor(
      async () =>
        (await askWatcher(watcher, { did: this.did, stream: "health" }))
          .checkpoints !== "unreachable",
      `${watcher.name} to answer`,
    );
  }

  /**
   * Start a witness process on `port`, logging into `out`.
   *
   * @param name - What the story calls it.
   * @param port - Its API port.
   */
  async startWatcher(name: string, port: number): Promise<void> {
    const file = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const log = createWriteStream(join(this.out, `${file}.log`));
    const child = spawn(
      join(ROOT, "node_modules", ".bin", "tsx"),
      ["services/witness/src/main.ts", "--db", join(this.out, `${file}.db`)],
      {
        cwd: ROOT,
        env: { ...process.env, WITNESS_PORT: String(port) },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    child.stdout.pipe(log);
    child.stderr.pipe(log);
    const watcher = { name, url: `http://127.0.0.1:${port}` };
    this.running.push({ watcher, child });
    await this.reachable(watcher);
  }

  /**
   * Whether a watcher holds a checkpoint of `published` in `stream`.
   *
   * @param watcher - The watcher to ask.
   * @param stream - The stream.
   * @param published - What the publisher wrote.
   * @returns True once it has stored that head.
   */
  async holds(
    watcher: Watcher,
    stream: string,
    published: Published,
  ): Promise<boolean> {
    const answer = await askWatcher(watcher, { did: this.did, stream });
    return (
      answer.checkpoints !== "unreachable" &&
      answer.checkpoints.some(
        (cp) => cp.seq === published.seq && cp.eventCid === published.cid,
      )
    );
  }

  /**
   * Wait until every watcher has stored the head `published` wrote, so each
   * audit sees the same snapshots.
   *
   * @param stream - The stream.
   * @param published - What the publisher wrote.
   */
  async stored(stream: string, published: Published): Promise<void> {
    for (const watcher of this.watchers) {
      await waitFor(
        () => this.holds(watcher, stream, published),
        `${watcher.name} to store #${published.seq}`,
      );
    }
  }

  /**
   * After a PDS restart, wait until every watcher follows the PDS again. A
   * witness without a saved cursor misses whatever is published while it
   * reconnects (#78), so this publishes a heartbeat on its own stream, which
   * no demo audit reads, until each watcher has stored one.
   *
   * @returns How many heartbeats it took.
   * @throws If a watcher has not reconnected within 120 s.
   */
  async watchersBack(): Promise<number> {
    const deadline = Date.now() + 120_000;
    let missing = this.watchers;
    let sent = 0;
    while (missing.length > 0) {
      if (Date.now() > deadline) {
        throw new Error(
          `${missing.map((w) => w.name).join(", ")} did not reconnect to the PDS`,
        );
      }
      this.heartbeats += 1;
      sent += 1;
      const beat = await publishEvent(this.session, {
        stream: "heartbeat",
        kind: "release",
        payload: {
          name: "heartbeat",
          version: String(this.heartbeats),
          checksum: `probe:${Date.now()}`,
        },
        createdAt: new Date().toISOString(),
      });
      const until = Date.now() + 5_000;
      while (missing.length > 0 && Date.now() < until) {
        await sleep(250);
        const checks = await Promise.all(
          missing.map(async (w) => ({
            w,
            back: await this.holds(w, "heartbeat", beat),
          })),
        );
        missing = checks.filter((c) => !c.back).map((c) => c.w);
      }
    }
    return sent;
  }

  /**
   * Stop the PDS container, run `script` against its data volume, and start
   * it again; then log in and wait for every watcher.
   *
   * @param script - A shell script run with the volume at /data and `out`
   *   at /backup.
   * @returns How many heartbeats the watchers needed.
   */
  private async withPdsStopped(script: string): Promise<number> {
    const image = (
      await run("docker", ["inspect", "-f", "{{.Config.Image}}", PDS_CONTAINER])
    ).trim();
    this.pdsDown = true;
    try {
      await run("docker", [...COMPOSE, "stop", "pds"], this.log);
      await run(
        "docker",
        [
          "run",
          "--rm",
          "--entrypoint",
          "sh",
          "-v",
          `${PDS_VOLUME}:/data`,
          "-v",
          `${this.out}:/backup`,
          image,
          "-c",
          script,
        ],
        this.log,
      );
      await run("docker", [...COMPOSE, "start", "pds"], this.log);
      await waitFor(
        async () =>
          (
            await run("docker", [
              "inspect",
              "-f",
              "{{.State.Health.Status}}",
              PDS_CONTAINER,
            ])
          ).trim() === "healthy",
        "the PDS to be healthy",
      );
      this.session = await login(this.env);
      return await this.watchersBack();
    } finally {
      this.pdsDown = false;
    }
  }

  /**
   * Stop the PDS, archive its volume into `out`, and start it again.
   *
   * @returns How many heartbeats the watchers needed afterwards.
   */
  backup(): Promise<number> {
    return this.withPdsStopped("cd /data && tar czf /backup/pds-backup.tgz .");
  }

  /**
   * Stop the PDS, replace its volume with the backup, and start it again.
   *
   * @returns How many heartbeats the watchers needed afterwards.
   */
  restore(): Promise<number> {
    return this.withPdsStopped(
      "cd /data && find . -mindepth 1 -delete && tar xzf /backup/pds-backup.tgz",
    );
  }

  /**
   * Read one stream as a fresh consumer: a verified `getRepo` snapshot,
   * rebuilt in memory.
   *
   * @param stream - The stream.
   * @returns Its events and head, or `"unreachable"` while the PDS is down.
   */
  async read(stream: string): Promise<StreamRead> {
    if (this.pdsDown) return { events: "unreachable", head: undefined };
    try {
      const snapshot = await fetchSnapshot({
        pdsUrl: this.env.PDS_URL,
        plcUrl: this.env.PLC_URL,
        did: this.did,
      });
      const view = new ConsumerStore(":memory:");
      try {
        view.replaceRepo(this.did, snapshot.rev, planRebuild(snapshot).events);
        return {
          events: view.getEvents(this.did, stream),
          head: snapshot.head[stream],
        };
      } finally {
        view.close();
      }
    } catch (error) {
      if (
        error instanceof SnapshotError &&
        error.problem === "pds-unreachable"
      ) {
        return { events: "unreachable", head: undefined };
      }
      throw error;
    }
  }

  /**
   * A verifier pinned to the key in the publisher's DID document, from the
   * PLC directory.
   *
   * @returns The verifier.
   */
  async verifier(): Promise<CheckpointVerifier> {
    const resolver = new IdResolver({
      plcUrl: this.env.PLC_URL,
      fetch: globalThis.fetch,
    });
    return pinnedVerifier(await resolver.did.resolveAtprotoKey(this.did));
  }

  /**
   * Ask every watcher for its checkpoints of `stream`.
   *
   * @param stream - The stream.
   * @returns Each watcher's answer.
   */
  ask(stream: string): Promise<WatcherAnswer[]> {
    return Promise.all(
      this.watchers.map((watcher) =>
        askWatcher(watcher, { did: this.did, stream }),
      ),
    );
  }

  /**
   * Audit `stream` as a fresh consumer against every watcher.
   *
   * @param stream - The stream.
   * @returns Each watcher's verdict and the combined one.
   */
  async audit(stream: string): Promise<WatchedAudit> {
    const { events, head } = await this.read(stream);
    return auditWithWatchers(
      { did: this.did, stream },
      events,
      head,
      await this.ask(stream),
      await this.verifier(),
    );
  }

  /** Stop the witness processes this demo started. */
  async stop(): Promise<void> {
    await Promise.all(
      this.running.map(async ({ child }) => {
        if (child === undefined || child.exitCode !== null) return;
        const exited = once(child, "exit");
        child.kill("SIGINT");
        await exited;
      }),
    );
  }
}
