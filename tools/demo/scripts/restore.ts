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
// which the unit tests cover, and the stack is ./demo-stack.ts.
import { join } from "node:path";
import {
  amendEvent,
  type Published,
  publishEvent,
  workloadCreatedAt,
} from "@trustlab/publisher";
import {
  formatResults,
  type RestoreSteps,
  runRestoreDemo,
  TICKET_STREAM,
  ticketPayload,
} from "../src/index.js";
import { DemoStack } from "./demo-stack.js";
import { beat, bold, dim, ROOT } from "./shared.js";

const OUT = join(ROOT, "demo-out", "restore");
const AUTO = process.argv.includes("--auto");

console.log(bold("Backup-restore demo") + dim(`  (logs in ${OUT})`));
console.log("Resetting the local AT network in Docker, as the harness does…");
const stack = await DemoStack.start(OUT);

/**
 * Say how the watchers came back after a PDS restart.
 *
 * @param sent - Heartbeats it took.
 */
function reconnected(sent: number): void {
  console.log(
    dim(
      `  every watcher reconnected on its own (${sent} heartbeat${sent === 1 ? "" : "s"} on a separate stream)`,
    ),
  );
}

const steps: RestoreSteps = {
  say: (line) => console.log(line),
  beat: (title) => beat(title, AUTO),
  async sell(tickets, seed) {
    const sold: Published[] = [];
    for (const ticket of tickets) {
      const published = await publishEvent(stack.session, {
        stream: TICKET_STREAM,
        kind: "release",
        payload: ticketPayload(ticket),
        createdAt: (seq) => workloadCreatedAt(seed, seq),
      });
      await stack.stored(TICKET_STREAM, published);
      sold.push(published);
    }
    return sold;
  },
  async refund(seq) {
    const published = await amendEvent(stack.session, {
      stream: TICKET_STREAM,
      kind: "withdraw",
      refSeq: seq,
      createdAt: (next) => workloadCreatedAt(1, next),
    });
    await stack.stored(TICKET_STREAM, published);
    return published;
  },
  backup: async () => reconnected(await stack.backup()),
  restore: async () => reconnected(await stack.restore()),
  addWatcher: (name) => stack.startWatcher(name, 2593),
  audit: () => stack.audit(TICKET_STREAM),
};

try {
  await stack.startWatcher("Marketplace", 2591);
  await stack.startWatcher("Fan's phone", 2592);
  console.log(
    `Watchers: ${stack.watchers.map((watcher) => watcher.name).join(", ")}`,
  );
  const results = await runRestoreDemo(steps);
  console.log(`\n${formatResults(results)}`);
  process.exitCode = results.every((result) => result.match) ? 0 : 1;
} finally {
  await stack.stop();
}
