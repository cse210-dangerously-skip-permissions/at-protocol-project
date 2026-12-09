// One buyer's wallet: each ticket, checked against the watchers and the
// organizer's record. The wallet page shows one; the side-by-side page, two.
import {
  api,
  el,
  identicon,
  loadWallet,
  short,
  STATUS,
  watcherRows,
} from "./common.js";

const shown = new Set();

async function card(ticket) {
  const { ok, data } = await api("/api/check", { ticket }).catch(() => ({
    ok: false,
  }));
  const status = ok ? STATUS[data.status] : STATUS.unknown;
  const node = el("section", `card ticket ${status.tone}`);
  const top = el("div", "ticket-top");
  top.append(el("span", "", "Riverside Hall"), el("span", "", "Dec 10 show"));
  const seat = el("div", "ticket-seat");
  const where = el("div");
  where.append(
    el("div", "seatname", `Seat ${ticket.seat}`),
    el("div", "meta", `${ticket.holder} · ticket #${ticket.seq}`),
  );
  const print = el("div", "print");
  print.append(
    identicon(ticket.cid),
    el("div", "meta mono", `fingerprint ${short(ticket.cid)}`),
  );
  seat.append(where, print);
  const result = el("div", "ticket-result");
  result.append(
    el("span", `chip ${status.tone}`, status.label),
    el("div", "headline", ok ? data.headline : "Can't reach the checker"),
    el("div", "detail", ok ? data.detail : ""),
  );
  if (ok) result.append(watcherRows(data));
  const show = el(
    "button",
    "",
    shown.has(ticket.cid) ? "Shown at the door" : "Show at the door",
  );
  show.type = "button";
  show.addEventListener("click", async () => {
    await api("/api/door/present", { ticket });
    shown.add(ticket.cid);
    show.textContent = "Shown at the door";
  });
  result.append(show);
  node.append(top, seat, result);
  return node;
}

/** Show a buyer's tickets in `list`, and keep them up to date. */
export function mountWallet(list, as) {
  async function refresh() {
    const tickets = loadWallet(as);
    if (tickets.length === 0) {
      list.replaceChildren(
        el("p", "empty", "No tickets yet. Buy one in the shop."),
      );
      return;
    }
    list.replaceChildren(...(await Promise.all(tickets.map(card))));
  }
  refresh();
  setInterval(refresh, 3000);
}
