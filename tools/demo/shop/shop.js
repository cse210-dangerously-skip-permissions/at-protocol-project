import { addToWallet, api, AS, el, withAs } from "./common.js";

const seats = document.getElementById("seats");
const banner = document.getElementById("banner");
const message = document.getElementById("message");
const go = document.getElementById("go");
const holder = document.getElementById("holder");
const summary = document.getElementById("picked");
let picked;
let online = false;

// With ?as=<name>, this tab is that buyer: their name is filled in, and the
// ticket goes to their own wallet.
if (AS !== "") holder.value = AS;
document.getElementById("wallet").href = withAs("/wallet");

function say(text, error = false) {
  message.textContent = text;
  message.className = error ? "message error" : "message";
}

async function refresh() {
  const { ok, data } = await api("/api/state").catch(() => ({ ok: false }));
  online = ok && data.online;
  banner.replaceChildren();
  if (!online) {
    banner.append(
      el(
        "div",
        "banner offline",
        "The shop is offline. Try again in a moment.",
      ),
    );
  } else if (data.careful) {
    banner.append(
      el(
        "div",
        "banner paused",
        "This shop checks its watchers before every sale.",
      ),
    );
  }
  seats.replaceChildren(
    ...(ok ? data.seats : []).map(({ seat, sold }) => {
      const button = el(
        "button",
        seat === picked ? "seat picked" : "seat",
        seat,
      );
      button.type = "button";
      button.disabled = sold || !online;
      button.addEventListener("click", () => {
        picked = seat;
        refresh();
      });
      return button;
    }),
  );
  if (picked && data?.seats?.find((s) => s.seat === picked)?.sold)
    picked = undefined;
  go.disabled = !online || !picked;
  go.textContent = picked ? `Buy seat ${picked}` : "Buy";
  summary.textContent = picked ?? "Pick a seat";
}

document.getElementById("buy").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!picked) return;
  go.disabled = true;
  say(`Buying seat ${picked}…`);
  const { status, data } = await api("/api/buy", {
    seat: picked,
    holder: holder.value,
  });
  if (status === 201) {
    addToWallet(data.ticket);
    say(
      `Seat ${data.ticket.seat} is yours: ticket #${data.ticket.seq}. It's in your wallet.`,
    );
    picked = undefined;
  } else {
    say(data.error ?? "Something went wrong.", true);
  }
  refresh();
});

refresh();
setInterval(refresh, 1500);
