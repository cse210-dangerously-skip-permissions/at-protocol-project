// Helpers the demo scripts share: running commands in the repo root, waiting,
// pausing between beats, and resetting the local stack as the harness does.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

/** The repo root. */
export const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

const tty = process.stdout.isTTY;

/**
 * Bold text on a terminal.
 *
 * @param text - The text.
 * @returns It, bold when stdout is a terminal.
 */
export const bold = (text: string) => (tty ? `\x1b[1m${text}\x1b[0m` : text);

/**
 * Dim text on a terminal.
 *
 * @param text - The text.
 * @returns It, dim when stdout is a terminal.
 */
export const dim = (text: string) => (tty ? `\x1b[2m${text}\x1b[0m` : text);

/**
 * Run a command in the repo root. Its output goes to `log` if given.
 *
 * @param command - The program.
 * @param args - Its arguments.
 * @param log - A file to append the output to.
 * @returns What it printed.
 * @throws If it exits with an error.
 */
export async function run(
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
 * @param timeoutMs - How long to wait.
 * @throws If it does not hold in time.
 */
export async function waitFor(
  done: () => Promise<boolean>,
  what: string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}

/**
 * Print a beat's title, then wait for Enter, or a moment with `auto`.
 *
 * @param title - The beat.
 * @param auto - Whether to run without pauses.
 */
export async function beat(title: string, auto: boolean): Promise<void> {
  console.log(`\n${bold(`== ${title}`)}`);
  if (auto) {
    await sleep(1500);
    return;
  }
  const prompt = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  await prompt.question(dim("   press Enter "));
  prompt.close();
}

/**
 * Reset the local AT network and start it again, as the harness does.
 *
 * @param log - Where the stack's output goes.
 */
export async function resetStack(log: string): Promise<void> {
  const stack = join(ROOT, "infra", "scripts", "stack.mjs");
  await run(process.execPath, [stack, "reset"], log);
  await run(process.execPath, [stack, "up"], log);
}
