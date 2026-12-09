// The ticket shop demo: a mock shop, a wallet, and a door scanner in the
// browser, over a real ticket stream on the local stack.
//
//   npm run demo:shop      # then open http://localhost:8792
//
// It resets the local stack, starts three watchers, sells seats A1-A8, and
// takes the "nightly backup". Buying a seat in the shop really publishes the
// ticket; the wallet keeps the buyer's own copy. At the ops> prompt in this
// terminal, `restore` really restores the PDS from that backup: the shop
// comes back thinking the seats sold since are free, and sells them again.
// The wallet and the door check tickets using only the holder's copy, the
// watchers, and the PLC directory, never the shop's database (they run in
// this process only for convenience).
//
// This file is wiring only: the checks are in ../src/shop.ts and
// ../src/watchers.ts, which the unit tests cover.
import { readFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { extname, join } from "node:path";
import { createInterface } from "node:readline";
import type { CheckpointVerifier } from "@trustlab/auditor";
import { eventRkey, parseEventRecord, type Verdict } from "@trustlab/contracts";
import {
  publishEvent,
  readEvent,
  recordCid,
  workloadCreatedAt,
} from "@trustlab/publisher";
import {
  auditLines,
  checkTicket,
  explainVerdict,
  type HeldTicket,
  soldSeats,
  TICKET_STREAM,
  ticketPayload,
  verdictLabel,
} from "../src/index.js";
import { DemoStack } from "./demo-stack.js";
import { bold, dim, ROOT } from "./shared.js";

const OUT = join(ROOT, "demo-out", "shop");
const PAGES = join(ROOT, "tools", "demo", "shop");
const PORT = 8792;
const SHOW = "Dec 10 show";
const SEATS = Array.from({ length: 16 }, (_unused, index) => `A${index + 1}`);
const PRESOLD = ["Priya", "Marco", "Dana", "Lee", "Sam", "Ari", "Noor", "Kai"];

/** A ticket shown at the door, and when. */
interface Presented {
  ticket: HeldTicket;
  at: string;
}

console.log(bold("Ticket shop demo") + dim(`  (logs in ${OUT})`));
console.log("Resetting the local AT network in Docker, as the harness does…");
const stack = await DemoStack.start(OUT);
await stack.startWatcher("Marketplace", 2591);
await stack.startWatcher("Fan's phone", 2592);
let verify: CheckpointVerifier = await stack.verifier();
let careful = false;
let incident = false;
const presented: Presented[] = [];

let queue: Promise<unknown> = Promise.resolve();
/**
 * Run writes and incidents one at a time, so no two touch the repo at once.
 *
 * @param task - The work.
 * @returns Its result.
 */
function exclusive<T>(task: () => Promise<T>): Promise<T> {
  const next = queue.then(task, task);
  queue = next.catch(() => undefined);
  return next;
}

/**
 * Publish a ticket and wait until every watcher stored it.
 *
 * @param seat - The seat.
 * @param holder - The buyer's name; only a hash of it is published.
 * @returns The holder's copy.
 */
async function sell(seat: string, holder: string): Promise<HeldTicket> {
  const published = await publishEvent(stack.session, {
    stream: TICKET_STREAM,
    kind: "release",
    payload: ticketPayload({ show: SHOW, seat, holder }),
    createdAt: (seq) => workloadCreatedAt(1, seq),
  });
  await stack.stored(TICKET_STREAM, published);
  const record = await readEvent(stack.session, TICKET_STREAM, published.seq);
  if (record === null) throw new Error(`#${published.seq} vanished`);
  return {
    did: stack.did,
    stream: TICKET_STREAM,
    seq: published.seq,
    cid: published.cid,
    record,
    seat,
    holder,
  };
}

/**
 * Check a held ticket against the watchers and the current record.
 *
 * @param ticket - The holder's copy.
 * @returns What the check found, and the name of every watcher asked.
 */
async function check(ticket: HeldTicket) {
  const { events } = await stack.read(TICKET_STREAM);
  const answers = await stack.ask(TICKET_STREAM);
  const found = await checkTicket(
    ticket,
    await recordCid(ticket.record),
    events,
    answers,
    verify,
  );
  return { ...found, watchers: answers.map((answer) => answer.name) };
}

/**
 * A verdict as the pages show it: the parts, the label, and a plain sentence.
 *
 * @param verdict - The verdict.
 * @returns The verdict for JSON.
 */
function verdictRow(verdict: Verdict) {
  return {
    verdict: verdict.verdict,
    reason: verdict.reason,
    evidence: verdict.evidence ?? null,
    label: verdictLabel(verdict),
    text: explainVerdict(verdict),
  };
}

/**
 * What every watcher says about the ticket record now: the `audit` command
 * as JSON, for the watchers page and for anything drawn outside this repo.
 *
 * @returns Each watcher's verdict and the combined one, or `online: false`
 *   while the organizer cannot be read.
 */
async function watcherVerdicts() {
  const offline = {
    online: false,
    watchers: stack.watchers.map(({ name }) => ({ name })),
    combined: null,
  };
  if (incident || stack.pdsDown) return offline;
  try {
    const audit = await stack.audit(TICKET_STREAM);
    return {
      online: true,
      watchers: audit.perWatcher.map((watcher) => ({
        name: watcher.name,
        snapshots: watcher.checkpoints ?? null,
        ...verdictRow(watcher.verdict),
      })),
      combined: verdictRow(audit.combined),
    };
  } catch {
    return offline;
  }
}

/**
 * Read a held ticket from a request body, checking its shape and record.
 *
 * @param value - The parsed body's `ticket`.
 * @returns The ticket.
 * @throws If it is not a ticket.
 */
function parseTicket(value: unknown): HeldTicket {
  const t = value as Partial<HeldTicket> | null;
  if (
    typeof t !== "object" ||
    t === null ||
    typeof t.did !== "string" ||
    t.stream !== TICKET_STREAM ||
    typeof t.seq !== "number" ||
    typeof t.cid !== "string" ||
    typeof t.seat !== "string" ||
    typeof t.holder !== "string"
  ) {
    throw new Error("not a ticket");
  }
  const record = parseEventRecord(t.record, eventRkey(TICKET_STREAM, t.seq));
  return { ...(t as HeldTicket), record };
}

/**
 * Read a JSON request body.
 *
 * @param req - The request.
 * @returns The parsed body.
 */
async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let text = "";
  for await (const chunk of req) {
    text += String(chunk);
    if (text.length > 100_000) throw new Error("body too large");
  }
  const parsed: unknown = JSON.parse(text || "{}");
  if (typeof parsed !== "object" || parsed === null)
    throw new Error("not an object");
  return parsed as Record<string, unknown>;
}

/**
 * Send JSON.
 *
 * @param res - The response.
 * @param status - The HTTP status.
 * @param value - The body.
 */
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(value));
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};
const ROUTES: Record<string, string> = {
  "/": "shop.html",
  "/shop": "shop.html",
  "/wallet": "wallet.html",
  "/door": "door.html",
  "/both": "both.html",
  "/watchers": "watchers.html",
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://shop");
  // Reads are open to pages on other origins, so a visual built outside this
  // repo can show live data. Nothing that changes the shop is.
  if (req.method === "GET" && url.pathname.startsWith("/api/")) {
    res.setHeader("access-control-allow-origin", "*");
  }
  try {
    if (req.method === "GET" && url.pathname === "/api/state") {
      const { events } = await stack.read(TICKET_STREAM);
      const online = events !== "unreachable" && !incident;
      const sold = online ? soldSeats(events) : new Map<string, number>();
      return json(res, 200, {
        show: SHOW,
        online,
        careful,
        seats: SEATS.map((seat) => ({ seat, sold: sold.has(seat) })),
      });
    }
    if (req.method === "POST" && url.pathname === "/api/buy") {
      const { seat, holder } = await body(req);
      if (typeof seat !== "string" || !SEATS.includes(seat)) {
        return json(res, 400, { error: "Pick a seat." });
      }
      if (
        typeof holder !== "string" ||
        holder.trim() === "" ||
        holder.length > 40
      ) {
        return json(res, 400, { error: "Enter your name." });
      }
      if (incident || stack.pdsDown) {
        return json(res, 503, {
          error: "The shop is offline. Try again in a moment.",
        });
      }
      const result = await exclusive(async () => {
        const { events } = await stack.read(TICKET_STREAM);
        if (events === "unreachable")
          return {
            status: 503,
            error: "The shop is offline. Try again in a moment.",
          };
        if (soldSeats(events).has(seat))
          return { status: 409, error: `Seat ${seat} is sold.` };
        if (careful) {
          const audit = await stack.audit(TICKET_STREAM);
          if (audit.combined.verdict !== "accept") {
            return {
              status: 423,
              error:
                "Sales are paused: the watchers say our ticket record went backwards. Tickets sold since the last backup are in dispute.",
            };
          }
        }
        const ticket = await sell(seat, holder.trim());
        console.log(
          `\n  sold #${ticket.seq}: seat ${seat} to ${ticket.holder}`,
        );
        return { status: 201, ticket };
      });
      return json(res, result.status, result);
    }
    if (req.method === "POST" && url.pathname === "/api/check") {
      const ticket = parseTicket((await body(req)).ticket);
      return json(res, 200, await check(ticket));
    }
    if (req.method === "POST" && url.pathname === "/api/door/present") {
      const ticket = parseTicket((await body(req)).ticket);
      presented.unshift({ ticket, at: new Date().toISOString() });
      presented.splice(6);
      return json(res, 200, { ok: true });
    }
    if (req.method === "GET" && url.pathname === "/api/audit") {
      return json(res, 200, await watcherVerdicts());
    }
    if (req.method === "GET" && url.pathname === "/api/door") {
      const scans = await Promise.all(
        presented.map(async (scan) => ({
          ...scan,
          check: await check(scan.ticket),
        })),
      );
      return json(res, 200, { scans });
    }
    const file = ROUTES[url.pathname] ?? url.pathname.slice(1);
    if (req.method === "GET" && /^[a-z-]+\.(js|css|html)$/.test(file)) {
      const content = await readFile(join(PAGES, file));
      res.writeHead(200, {
        "content-type": TYPES[extname(file)] ?? "text/plain",
        "cache-control": "no-store",
      });
      return res.end(content);
    }
    json(res, 404, { error: "not found" });
  } catch (error) {
    json(res, 400, {
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

console.log("Selling seats A1-A8…");
for (const [index, holder] of PRESOLD.entries()) {
  await sell(SEATS[index] ?? "", holder);
}
console.log(
  "Taking the nightly backup (the PDS stops, its volume is archived, it starts again)…",
);
await stack.backup();
verify = await stack.verifier();
await new Promise<void>((resolve) => server.listen(PORT, "127.0.0.1", resolve));
console.log(`
${bold("Ready.")} Seats A1-A8 are sold, and the nightly backup is taken.
  Shop:  http://localhost:${PORT}/shop
  Wallet http://localhost:${PORT}/wallet   (each browser profile is one buyer's phone)
  Door:  http://localhost:${PORT}/door
  Watchers: http://localhost:${PORT}/watchers
  Two buyers in one browser: /shop?as=Riley and /shop?as=Jordan, then /both?a=Riley&b=Jordan
Commands: restore, backup, audit, careful on|off, quit`);

const ops = createInterface({
  input: process.stdin,
  output: process.stdout,
  prompt: "ops> ",
});
ops.prompt();
ops.on("line", async (line) => {
  const [command, arg] = line.trim().split(/\s+/);
  try {
    if (command === "restore" || command === "backup") {
      incident = true;
      console.log(
        command === "restore"
          ? "The ticket database crashed. Restoring last night's backup: the PDS stops, its volume is replaced, it starts again…"
          : "Backing up: the PDS stops, its volume is archived, it starts again…",
      );
      const sent = await exclusive(() =>
        command === "restore" ? stack.restore() : stack.backup(),
      );
      incident = false;
      verify = await stack.verifier();
      console.log(
        dim(
          `Done. Every watcher reconnected on its own (${sent} heartbeat${sent === 1 ? "" : "s"}).`,
        ),
      );
    } else if (command === "audit") {
      for (const row of auditLines(await stack.audit(TICKET_STREAM)))
        console.log(`  ${row}`);
    } else if (command === "careful") {
      careful = arg === "on";
      console.log(
        careful
          ? "The shop now audits itself before every sale."
          : "The shop sells without checking the watchers.",
      );
    } else if (command === "quit") {
      ops.close();
      return;
    } else if (command) {
      console.log("Commands: restore, backup, audit, careful on|off, quit");
    }
  } catch (error) {
    incident = false;
    console.log(
      `  failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  ops.prompt();
});
ops.on("close", async () => {
  server.close();
  await stack.stop();
  process.exit(0);
});
