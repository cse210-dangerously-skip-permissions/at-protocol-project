import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { loadLocalEnv, type LocalEnv } from "@trustlab/contracts";

// Story #24: as a consumer, I see `unknown` when the publisher's PDS is
// unreachable.
//
// The consumer reaches the PDS through the fault proxy (#56). While it is
// connected, each verified commit is a fresh check against the PDS, so
// `trustlab audit` shows the stored `accept`. Once the proxy blocks it, a new
// event can't reach it, its last check ages past `FRESHNESS_MS`, and the
// audit shows `unknown`/`stale`. After restore it catches up on that event
// and the audit shows `accept` again.
//
// No browser: this drives the command line. Needs the local AT network:
// `npm run stack:up`, and ports 2584-2585 free for the proxy.

const run = promisify(execFile);
const FAULT = "infra/scripts/fault.mjs";
const PROXY_URL = "http://127.0.0.1:2584";
const FRESHNESS_MS = "3000";
const WAIT = { timeout: 20_000 };

/**
 * Load `.env.local` and check the PDS answers.
 *
 * @returns The environment, or the reason the stack can't be used.
 */
async function findStack(): Promise<LocalEnv | string> {
  let env: LocalEnv;
  try {
    env = loadLocalEnv();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  const health = await fetch(`${env.PDS_URL}/xrpc/_health`).catch(() => null);
  return health?.ok
    ? env
    : `No PDS at ${env.PDS_URL}. Start the local network with \`npm run stack:up\`.`;
}

/**
 * Skip the test when the stack is down locally, and fail it in CI.
 *
 * @returns The environment.
 */
async function requireStack(): Promise<LocalEnv> {
  const stack = await findStack();
  if (typeof stack === "string") {
    expect(process.env.CI, stack).toBeFalsy();
    test.skip(true, stack);
  }
  return stack as LocalEnv;
}

/**
 * Publish one seeded event the way a publisher would.
 *
 * @param stream - The stream to publish to.
 */
async function publish(stream: string): Promise<void> {
  await run("npx", [
    "tsx",
    "services/publisher/src/cli.ts",
    "--stream",
    stream,
    "--count",
    "1",
    "--seed",
    "24",
  ]);
}

/**
 * Run `trustlab audit` on the consumer's database and return one stream's
 * verdict and reason.
 *
 * @param db - The consumer's database file.
 * @param stream - The stream to read.
 * @returns `verdict/reason`, or `missing` if the stream isn't listed yet.
 */
async function audit(db: string, stream: string): Promise<string> {
  const { stdout } = await run(
    "npx",
    ["tsx", "tools/cli/src/bin.ts", "audit", "--db", db],
    { env: { ...process.env, FRESHNESS_MS } },
  );
  const block = stdout
    .split("\n\n")
    .find((text) => text.startsWith(`stream ${stream} `));
  if (block === undefined) return "missing";
  const verdict = /verdict +(\S+)/.exec(block)?.[1];
  const reason = /reason +(\S+)/.exec(block)?.[1];
  return `${verdict}/${reason}`;
}

/**
 * Block or restore the consumer's connection to the PDS.
 *
 * @param command - `block` or `restore`.
 */
async function fault(command: "block" | "restore"): Promise<void> {
  await run(process.execPath, [FAULT, command, "consumer"]);
}

/**
 * Stop a child process and wait for it to exit.
 *
 * @param child - The process, if it started.
 */
async function stop(child: ChildProcess | undefined): Promise<void> {
  if (child === undefined || child.exitCode !== null) return;
  child.kill("SIGINT");
  await once(child, "exit");
}

test("a consumer cut off from the PDS reports unknown once its last check is too old", async () => {
  test.setTimeout(90_000);
  await requireStack();
  const stream = `pdsu${Date.now().toString(36)}`;
  const dir = mkdtempSync(join(tmpdir(), "pds-unreachable-"));
  const db = join(dir, "consumer.db");
  let proxy: ChildProcess | undefined;
  let consumer: ChildProcess | undefined;
  try {
    proxy = spawn(process.execPath, [FAULT, "proxy", "consumer"]);
    await once(proxy.stdout!, "data");
    // `node --import tsx`, not `npx`, so SIGINT reaches the consumer itself.
    consumer = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "services/consumer/src/main.ts",
        "--db",
        db,
        "--pds",
        PROXY_URL,
      ],
      { stdio: "ignore" },
    );
    // The consumer rebuilds, then follows the feed from now; give it a moment.
    await new Promise((resolve) => setTimeout(resolve, 3000));

    await test.step("connected: the stored verdict is shown", async () => {
      await publish(stream);
      await expect
        .poll(() => audit(db, stream), WAIT)
        .toBe("accept/no-witness");
    });

    await test.step("blocked past FRESHNESS_MS: unknown/stale", async () => {
      await fault("block");
      await publish(stream);
      await expect.poll(() => audit(db, stream), WAIT).toBe("unknown/stale");
    });

    await test.step("restored: it catches up and is fresh again", async () => {
      await fault("restore");
      await expect
        .poll(() => audit(db, stream), WAIT)
        .toBe("accept/no-witness");
    });
  } finally {
    await stop(consumer);
    await stop(proxy);
    rmSync(dir, { recursive: true, force: true });
  }
});
