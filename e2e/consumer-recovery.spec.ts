import { expect, test } from "@playwright/test";
import { loadLocalEnv, type LocalEnv } from "@trustlab/contracts";
import { runCrashRecovery } from "@trustlab/harness";

// Story #19: as a consumer, I can recover after a crash without losing or
// duplicating events.
//
// A consumer runs as its own process on a database file. While the publisher
// writes 10 events, the consumer is killed with SIGKILL (no clean stop) as
// soon as it has stored one, the publisher writes 10 more while it is down,
// and the consumer is restarted on the same file. Its view must hold exactly
// the seq and CID pairs the publisher returned. The view's key is
// (did, stream, seq), so it can't hold an event twice: no missing and no
// extra events is the whole check. The harness's `crash-recovery` scenario
// (#52) runs the same steps on a reset stack.
//
// No browser: this drives the consumer process. Needs the local AT network:
// `npm run stack:up`.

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

test("a consumer killed mid-stream recovers with no missing or extra events", async () => {
  test.setTimeout(90_000);
  const env = await requireStack();
  const result = await runCrashRecovery(env, {
    stream: `crash${Date.now().toString(36)}`,
    seed: 19,
  });
  expect(result).toMatchObject({
    published: 20,
    missing: 0,
    extra: 0,
  });
});
