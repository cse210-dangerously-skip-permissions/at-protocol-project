import { api, el, loadWallet, short, STATUS } from "./common.js";

const list = document.getElementById("tickets");
const shown = new Set();

async function card(ticket) {
  const { ok, data } = await api("/api/check", { ticket }).catch(() => ({
    ok: false,
  }));
  const status = ok ? STATUS[data.status] : STATUS.unknown;
  const node = el("section", `card ${status.tone}`);
  node.append(
    el("div", "seatname", `Seat ${ticket.seat}`),
    el("div", "meta", `Dec 10 show · ticket #${ticket.seq} · ${ticket.holder}`),
    el("div", "meta mono", `fingerprint ${short(ticket.cid)}`),
    el("span", `chip ${status.tone}`, status.label),
    el("div", "headline", ok ? data.headline : "Can't reach the checker"),
    el("div", "detail", ok ? data.detail : ""),
  );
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
  node.append(show);
  return node;
}

async function refresh() {
  const tickets = loadWallet();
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
