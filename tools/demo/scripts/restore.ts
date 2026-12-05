// The backup-restore demo against the local stack (ADR-007, 2026-12-05
// amendment):
//
//   npm run demo:restore            # pauses for Enter between beats
//   npm run demo:restore -- --auto  # no pauses
//
// It resets the local Docker stack first, as the harness does, runs three
// watchers (the Compose witness and two witness processes), really stops,
// backs up, restores, and restarts the PDS container, and checks every audit
// against the amendment's predictions. It exits 1 if any differs. Logs, the
// watchers' databases, and the backup go to demo-out/restore/.
//
// This file is wiring only: the steps and checks are in ../src/restore.ts,
// which the unit tests cover.
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdir, rm } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { IdResolver } from "@atproto/identity";
import { ConsumerStore } from "@trustlab/consumer";
import {
  type HeadRecord,
  loadLocalEnv,
  type LocalEnv,
  type StoredEvent,
} from "@trustlab/contracts";
import { pinnedVerifier } from "@trustlab/harness";
import {
  amendEvent,
  login,
  type Published,
  publishEvent,
  type PublisherSession,
  workloadCreatedAt,
} from "@trustlab/publisher";
import { fetchSnapshot, planRebuild, SnapshotError } from "@trustlab/recovery";
import {
  askWatcher,
  auditWithWatchers,
  formatResults,
  type RestoreSteps,
  runRestoreDemo,
  TICKET_STREAM,
  ticketPayload,
  type Watcher,
} from "../src/index.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const OUT = join(ROOT, "demo-out", "restore");
const STACK_LOG = join(OUT, "stack.log");
const COMPOSE = ["compose", "-f", join(ROOT, "infra", "compose.yaml")];
const PDS_CONTAINER = "trustlab-pds-1";
const PDS_VOLUME = "trustlab_pds-data";
const WAIT_MS = 30_000;
const AUTO = process.argv.includes("--auto");
const tty = process.stdout.isTTY;
const bold = (text: string) => (tty ? `\x1b[1m${text}\x1b[0m` : text);
const dim = (text: string) => (tty ? `\x1b[2m${text}\x1b[0m` : text);

/**
 * Run a command in the repo root. Its output goes to `log` if given.
 *
 * @param command - The program.
 * @param args - Its arguments.
 * @param log - A file to append the output to.
 * @returns What it printed.
 * @throws If it exits with an error.
 */
async function run(
  command: string,
  args: string[],
  log?: string,
): Promise<string> {
  const child = spawn(command, args, {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += String(chunk)));
  child.stderr.on("data", (chunk: Buffer) => (output += String(chunk)));
  const [code] = (await once(child, "close")) as [number | null];
  if (log !== undefined) await appendFile(log, output);
  if (code !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed (exit ${code}):\n${output.slice(-2000)}`,
    );
  }
  return output;
}

/**
 * Wait until a condition holds.
 *
 * @param done - Checked every 250 ms.
 * @param what - Said in the error.
 * @throws If it does not hold within 30 s.
 */
async function waitFor(
  done: () => Promise<boolean>,
  what: string,
): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}

/** A watcher this run asks, and its process when this run started it. */
interface RunningWatcher {
  watcher: Watcher;
  child?: ChildProcess;
}

const running: RunningWatcher[] = [];

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });
console.log(bold("Backup-restore demo") + dim(`  (logs in ${OUT})`));
console.log("Resetting the local AT network in Docker, as the harness does…");
await run(
  process.execPath,
  [join(ROOT, "infra", "scripts", "stack.mjs"), "reset"],
  STACK_LOG,
);
await run(
  process.execPath,
  [join(ROOT, "infra", "scripts", "stack.mjs"), "up"],
  STACK_LOG,
);
const env: LocalEnv = loadLocalEnv();
let session: PublisherSession = await login(env);

const subject = () => ({ did: env.PUBLISHER_DID, stream: TICKET_STREAM });

/**
 * Wait until a watcher answers.
 *
 * @param watcher - The watcher.
 */
async function reachable(watcher: Watcher): Promise<void> {
  await waitFor(
    async () =>
      (await askWatcher(watcher, subject())).checkpoints !== "unreachable",
    `${watcher.name} to answer`,
  );
}

/**
 * Start a witness process on `port`, logging to demo-out/restore.
 *
 * @param name - What the story calls it.
 * @param port - Its API port.
 */
async function startWatcher(name: string, port: number): Promise<void> {
  const file = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const log = createWriteStream(join(OUT, `${file}.log`));
  const child = spawn(
    join(ROOT, "node_modules", ".bin", "tsx"),
    ["services/witness/src/main.ts", "--db", join(OUT, `${file}.db`)],
    {
      cwd: ROOT,
      env: { ...process.env, WITNESS_PORT: String(port) },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  const watcher = { name, url: `http://127.0.0.1:${port}` };
  running.push({ watcher, child });
  await reachable(watcher);
}

/**
 * Whether a watcher holds a checkpoint of `published` in `stream`.
 *
 * @param watcher - The watcher to ask.
 * @param stream - The stream.
 * @param published - What the publisher wrote.
 * @returns True once it has stored that head.
 */
async function holds(
  watcher: Watcher,
  stream: string,
  published: Published,
): Promise<boolean> {
  const answer = await askWatcher(watcher, { did: env.PUBLISHER_DID, stream });
  return (
    answer.checkpoints !== "unreachable" &&
    answer.checkpoints.some(
      (cp) => cp.seq === published.seq && cp.eventCid === published.cid,
    )
  );
}

/**
 * Wait until every watcher has stored the head at `seq` with `cid`, so each
 * audit sees the same snapshots.
 *
 * @param published - What the publisher wrote.
 */
async function stored(published: Published): Promise<void> {
  for (const { watcher } of running) {
    await waitFor(
      () => holds(watcher, TICKET_STREAM, published),
      `${watcher.name} to store #${published.seq}`,
    );
  }
}

let heartbeats = 0;

/**
 * After a PDS restart, wait until every watcher is following the PDS again.
 * A witness without a saved cursor misses whatever is published while it
 * reconnects (#78), so this publishes a heartbeat on its own stream, which
 * the tickets audit never reads, until each watcher has stored one.
 *
 * @returns How many heartbeats it took.
 * @throws If a watcher has not reconnected within 120 s.
 */
async function watchersBack(): Promise<number> {
  const deadline = Date.now() + 120_000;
  let missing = running.map(({ watcher }) => watcher);
  let sent = 0;
  while (missing.length > 0) {
    if (Date.now() > deadline) {
      throw new Error(
        `${missing.map((w) => w.name).join(", ")} did not reconnect to the PDS`,
      );
    }
    heartbeats += 1;
    sent += 1;
    const beat = await publishEvent(session, {
      stream: "heartbeat",
      kind: "release",
      payload: {
        name: "heartbeat",
        version: String(heartbeats),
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
          back: await holds(w, "heartbeat", beat),
        })),
      );
      missing = checks.filter((c) => !c.back).map((c) => c.w);
    }
  }
  return sent;
}

/**
 * Stop the PDS container, run `script` against its data volume, and start it
 * again. The publisher logs in again afterwards.
 *
 * @param script - A shell script run with the volume at /data and
 *   demo-out/restore at /backup.
 */
async function withPdsStopped(script: string): Promise<void> {
  const image = (
    await run("docker", ["inspect", "-f", "{{.Config.Image}}", PDS_CONTAINER])
  ).trim();
  await run("docker", [...COMPOSE, "stop", "pds"], STACK_LOG);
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
      `${OUT}:/backup`,
      image,
      "-c",
      script,
    ],
    STACK_LOG,
  );
  await run("docker", [...COMPOSE, "start", "pds"], STACK_LOG);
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
  session = await login(env);
  const sent = await watchersBack();
  console.log(
    dim(
      `  every watcher reconnected on its own (${sent} heartbeat${sent === 1 ? "" : "s"} on a separate stream)`,
    ),
  );
}

const steps: RestoreSteps = {
  say: (line) => console.log(line),
  async beat(title) {
    console.log(`\n${bold(`== ${title}`)}`);
    if (AUTO) {
      await sleep(1500);
      return;
    }
    const prompt = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    await prompt.question(dim("   press Enter "));
    prompt.close();
  },
  async sell(tickets, seed) {
    const sold: Published[] = [];
    for (const ticket of tickets) {
      const published = await publishEvent(session, {
        stream: TICKET_STREAM,
        kind: "release",
        payload: ticketPayload(ticket),
        createdAt: (seq) => workloadCreatedAt(seed, seq),
      });
      await stored(published);
      sold.push(published);
    }
    return sold;
  },
  async refund(seq) {
    const published = await amendEvent(session, {
      stream: TICKET_STREAM,
      kind: "withdraw",
      refSeq: seq,
      createdAt: (next) => workloadCreatedAt(1, next),
    });
    await stored(published);
    return published;
  },
  backup: () => withPdsStopped("cd /data && tar czf /backup/pds-backup.tgz ."),
  restore: () =>
    withPdsStopped(
      "cd /data && find . -mindepth 1 -delete && tar xzf /backup/pds-backup.tgz",
    ),
  addWatcher: (name) => startWatcher(name, 2593),
  async audit() {
    let events: StoredEvent[] | "unreachable" = "unreachable";
    let head: HeadRecord | undefined;
    try {
      const snapshot = await fetchSnapshot({
        pdsUrl: env.PDS_URL,
        plcUrl: env.PLC_URL,
        did: env.PUBLISHER_DID,
      });
      const view = new ConsumerStore(":memory:");
      try {
        view.replaceRepo(
          env.PUBLISHER_DID,
          snapshot.rev,
          planRebuild(snapshot).events,
        );
        events = view.getEvents(env.PUBLISHER_DID, TICKET_STREAM);
        head = snapshot.head[TICKET_STREAM];
      } finally {
        view.close();
      }
    } catch (error) {
      if (
        !(error instanceof SnapshotError) ||
        error.problem !== "pds-unreachable"
      )
        throw error;
    }
    const answers = await Promise.all(
      running.map(({ watcher }) => askWatcher(watcher, subject())),
    );
    const resolver = new IdResolver({
      plcUrl: env.PLC_URL,
      fetch: globalThis.fetch,
    });
    const verify = pinnedVerifier(
      await resolver.did.resolveAtprotoKey(env.PUBLISHER_DID),
    );
    return auditWithWatchers(subject(), events, head, answers, verify);
  },
};

const venue = { name: "Venue", url: "http://127.0.0.1:2590" };
running.push({ watcher: venue });
await reachable(venue);
await startWatcher("Marketplace", 2591);
await startWatcher("Fan's phone", 2592);
console.log(
  `Watchers: ${running.map(({ watcher }) => watcher.name).join(", ")}`,
);

try {
  const results = await runRestoreDemo(steps);
  console.log(`\n${formatResults(results)}`);
  process.exitCode = results.every((result) => result.match) ? 0 : 1;
} finally {
  const children = running.flatMap(({ child }) =>
    child === undefined ? [] : [child],
  );
  await Promise.all(
    children.map(async (child) => {
      if (child.exitCode !== null) return;
      const exited = once(child, "exit");
      child.kill("SIGINT");
      await exited;
    }),
  );
}
