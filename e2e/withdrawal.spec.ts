import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { validateChain } from "@trustlab/auditor";
import { loadLocalEnv, type LocalEnv } from "@trustlab/contracts";
import { fetchSnapshot } from "@trustlab/recovery";

// Story #22: a signed withdrawal is accepted as a valid event in the chain.
// No browser: this drives the publisher command and audits a verified repo
// snapshot with the chain validator. Needs the local AT network:
// `npm run stack:up`.

const run = promisify(execFile);
const EVENTS = 3;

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
 * Require the local AT stack, skipping locally and failing in CI when absent.
 *
 * @returns The seeded environment.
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
 * Run a publisher CLI command and return its structured message.
 *
 * @param args - Arguments after the publisher command name.
 * @returns The `msg` field from each output line.
 */
async function publisher(...args: string[]): Promise<string[]> {
  const { stdout } = await run("npx", [
    "tsx",
    "services/publisher/src/cli.ts",
    ...args,
  ]);
  return stdout
    .trim()
    .split("\n")
    .map((line) => (JSON.parse(line) as { msg: string }).msg);
}

/**
 * Publish a deterministic workload to a new stream.
 *
 * @param stream - Stream name to publish.
 * @returns The published events.
 */
async function publish(stream: string): Promise<void> {
  const lines = await publisher(
    "--stream",
    stream,
    "--count",
    String(EVENTS),
    "--seed",
    "22",
  );
  expect(lines).toHaveLength(EVENTS);
  for (const [index, line] of lines.entries()) {
    expect(line).toMatch(
      new RegExp(`^published ${stream} seq=${index + 1} cid=\\S+$`),
    );
  }
}

test("a signed withdrawal is accepted by the chain auditor", async () => {
  test.setTimeout(60_000);
  const env = await requireStack();
  const stream = `e2d${Date.now().toString(36)}`;

  await publish(stream);

  const withdrawalLines = await publisher(
    "withdraw",
    "--stream",
    stream,
    "--seq",
    "2",
    "--seed",
    "22",
  );
  expect(withdrawalLines).toHaveLength(1);
  expect(withdrawalLines[0]).toMatch(
    new RegExp(
      `^published ${stream} seq=${EVENTS + 1} cid=\\S+ kind=withdraw refSeq=2$`,
    ),
  );

  // fetchSnapshot verifies the PDS commit signature against the PLC DID key.
  const snapshot = await fetchSnapshot({
    pdsUrl: env.PDS_URL,
    plcUrl: env.PLC_URL,
    did: env.PUBLISHER_DID,
  });
  const events = snapshot.events.filter((event) => event.stream === stream);
  expect(events.map((event) => event.seq)).toEqual([1, 2, 3, EVENTS + 1]);
  const withdrawal = events.at(-1);
  expect(withdrawal?.record).toMatchObject({
    kind: "withdraw",
    refSeq: 2,
  });

  // validateChain accepts a chain with no head, so check the head separately:
  // it must point at the withdrawal.
  const head = snapshot.head[stream];
  expect(head).toMatchObject({
    stream,
    seq: EVENTS + 1,
    eventCid: withdrawal?.cid,
  });

  expect(validateChain(events, head)).toEqual({
    verdict: "accept",
    reason: "ok",
  });
});
