import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { type LocalEnv, loadLocalEnv, log } from "@trustlab/contracts";
import { allowlistFromEnv } from "./allowlist.js";
import { witnessClient } from "./audit.js";
import { startConsumer } from "./restart.js";
import { ConsumerStore, DEFAULT_DB } from "./store.js";

const USAGE = "usage: npm run consume -- [--fresh] [--db <path>] [--pds <url>]";

export { DEFAULT_DB } from "./store.js";

/**
 * Pick the database and PDS from `consume` arguments.
 *
 * `--fresh` gives an in-memory database: empty on every start and gone on
 * exit, so it never touches or deletes a file on disk. `--pds` replaces
 * `PDS_URL` from `.env.local`, for example with the fault proxy
 * (`npm run fault -- proxy consumer`).
 *
 * @param argv - The arguments after the command name.
 * @returns The database path and the PDS URL if given, or `null` when
 *   `--help` was asked for.
 * @throws If an option is unknown or `--fresh` is combined with `--db`.
 */
export function parseConsumeArgs(
  argv: readonly string[],
): { db: string; pds: string | undefined } | null {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      fresh: { type: "boolean" },
      db: { type: "string" },
      pds: { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) return null;
  if (values.fresh && values.db !== undefined) {
    throw new RangeError("--fresh and --db can't be used together");
  }
  return {
    db: values.fresh ? ":memory:" : (values.db ?? DEFAULT_DB),
    pds: values.pds,
  };
}

/**
 * Pick the PDS and PLC to use. `--pds` comes first, then the `PDS_URL` and
 * `PLC_URL` environment variables (Compose sets them to its service names),
 * then `.env.local`.
 *
 * @param localEnv - The values from `.env.local`.
 * @param pds - The `--pds` argument, if given.
 * @param vars - The process environment.
 * @returns `localEnv` with the PDS and PLC URLs picked.
 */
export function networkEnv(
  localEnv: LocalEnv,
  pds: string | undefined,
  vars: NodeJS.ProcessEnv,
): LocalEnv {
  return {
    ...localEnv,
    PDS_URL: pds ?? vars.PDS_URL ?? localEnv.PDS_URL,
    PLC_URL: vars.PLC_URL ?? localEnv.PLC_URL,
  };
}

/**
 * Run the consumer until Ctrl+C: follow the firehose and save verified
 * events from the publisher in `.env.local`.
 *
 * With no checkpoint (a first run, or `--fresh`), the view is rebuilt from a
 * verified snapshot first; with one, the feed resumes from its cursor. See
 * `startConsumer`.
 *
 * @param argv - The command-line arguments.
 * @returns The exit code: 0 on a clean stop, 2 for bad arguments.
 */
export async function main(argv: readonly string[]): Promise<number> {
  let args: ReturnType<typeof parseConsumeArgs>;
  try {
    args = parseConsumeArgs(argv);
  } catch (error) {
    log(
      "consumer",
      error instanceof Error ? error.message : String(error),
      console.error,
    );
    log("consumer", USAGE, console.error);
    return 2;
  }
  if (args === null) {
    console.log(USAGE);
    return 0;
  }

  const { db } = args;
  const env = networkEnv(loadLocalEnv(), args.pds, process.env);
  const store = new ConsumerStore(db);
  const firehose = await startConsumer({
    env,
    store,
    ...(process.env.WITNESS_URL
      ? { witness: witnessClient(process.env.WITNESS_URL, env.PLC_URL) }
      : {}),
    allow: allowlistFromEnv(env).allow,
  });
  log(
    "consumer",
    `consuming ${env.PDS_URL} into ${db === ":memory:" ? "memory (fresh)" : db}`,
    console.log,
  );

  await new Promise((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  await firehose.stop();
  store.close();
  log("consumer", "stopped", console.log);
  return 0;
}

/**
 * Whether this file was started directly, rather than imported.
 *
 * @returns True when run as a script.
 */
function isRunDirectly(): boolean {
  const script = process.argv[1];
  if (script === undefined) return false;
  try {
    return realpathSync(script) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isRunDirectly()) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    log("consumer", String(error), console.error);
    process.exitCode = 1;
  }
}
