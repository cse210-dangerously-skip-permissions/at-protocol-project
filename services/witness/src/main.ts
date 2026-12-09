import { realpathSync } from "node:fs";
import { createReceiptWriter } from "./receipts.js";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadLocalEnv, log } from "@trustlab/contracts";
import { startWitnessApi, witnessPort } from "./api.js";
import { CheckpointStore } from "./store.js";
import { startWitness } from "./witness.js";

/** Default on-disk checkpoint database. */
export const DEFAULT_DB = "witness.db";

const USAGE = "usage: npm run witness -- [--db <path>]";

/**
 * Pick the database from `witness` arguments.
 *
 * @param argv - The arguments after the command name.
 * @returns The database path, or `null` when `--help` was asked for.
 * @throws If an option is unknown.
 */
export function parseWitnessArgs(
  argv: readonly string[],
): { db: string } | null {
  const { values } = parseArgs({
    args: [...argv],
    options: { db: { type: "string" }, help: { type: "boolean" } },
  });
  if (values.help) return null;
  return { db: values.db ?? DEFAULT_DB };
}

/**
 * Run the witness until Ctrl+C: capture the publisher's heads from the PDS
 * in `.env.local` into the checkpoint store, and serve them at
 * `GET /checkpoints` on `WITNESS_PORT` (2590 by default). Point the
 * consumer's `WITNESS_URL` at the printed URL for A1.
 *
 * @param argv - The command-line arguments.
 * @returns The exit code: 0 on a clean stop, 2 for bad arguments or a bad
 *   `WITNESS_PORT`.
 */
export async function main(argv: readonly string[]): Promise<number> {
  let args: ReturnType<typeof parseWitnessArgs>;
  let port: number;
  try {
    args = parseWitnessArgs(argv);
    port = witnessPort();
  } catch (error) {
    log(
      "witness",
      error instanceof Error ? error.message : String(error),
      console.error,
    );
    log("witness", USAGE, console.error);
    return 2;
  }
  if (args === null) {
    console.log(USAGE);
    return 0;
  }

  const localEnv = loadLocalEnv();
  const env = {
    ...localEnv,
    PDS_URL: process.env.PDS_URL ?? localEnv.PDS_URL,
    PLC_URL: process.env.PLC_URL ?? localEnv.PLC_URL,
  };
  const store = new CheckpointStore(args.db);
  const api = await startWitnessApi({
    store,
    port,
    host: process.env.WITNESS_HOST,
  });
  const receiptWriter =
    process.env.WITNESS_PUBLISH_RECEIPTS === "true"
      ? await createReceiptWriter(env)
      : undefined;
  const witness = startWitness({
    env,
    store,
    allow: (did) => did === env.PUBLISHER_DID,
    ...(receiptWriter === undefined ? {} : { receiptWriter }),
  });
  log(
    "witness",
    `witnessing ${env.PUBLISHER_DID} on ${env.PDS_URL} into ${args.db}, serving ${api.url}/checkpoints`,
    console.log,
  );

  await new Promise((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  await witness.stop();
  await api.close();
  store.close();
  log("witness", "stopped", console.log);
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
    log("witness", String(error), console.error);
    process.exitCode = 1;
  }
}
