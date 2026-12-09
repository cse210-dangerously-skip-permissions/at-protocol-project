import { api, el, short, STATUS, watcherRows } from "./common.js";

const scans = document.getElementById("scans");
const ACTION = {
  valid: "Let them in",
  first: "Let them in: this ticket was issued first",
  second: "Box office: this seat was sold again after a rollback",
  unproven: "Box office: nothing proves this ticket existed",
  unknown: "Can't verify right now",
  forged: "Refuse: the ticket was altered",
};

async function refresh() {
  const { ok, data } = await api("/api/door").catch(() => ({ ok: false }));
  if (!ok || data.scans.length === 0) {
    scans.replaceChildren(
      el(
        "p",
        "empty",
        ok
          ? "Waiting for a ticket. In a wallet, press Show at the door."
          : "Can't reach the checker.",
      ),
    );
    return;
  }
  scans.replaceChildren(
    ...data.scans.map(({ ticket, check }, index) => {
      const status = STATUS[check.status];
      const node = el("section", `card ${status.tone}`);
      if (index === 0) node.append(el("div", "action", ACTION[check.status]));
      node.append(
        el(
          "div",
          index === 0 ? "seatname" : "headline",
          `Seat ${ticket.seat} · ticket #${ticket.seq} · ${ticket.holder}`,
        ),
        el("span", `chip ${status.tone}`, status.label),
        el("div", "headline", check.headline),
        el(
          "div",
          "detail",
          `${check.detail} Fingerprint ${short(ticket.cid)}.`,
        ),
        watcherRows(check),
      );
      return node;
    }),
  );
}

refresh();
setInterval(refresh, 2000);
