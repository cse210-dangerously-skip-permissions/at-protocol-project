// What each watcher says about the organizer's ticket record right now.
import { api, el } from "./common.js";

const TONE = { accept: "ok", conflict: "bad", unknown: "muted" };
const WORD = { accept: "Accept", conflict: "Conflict", unknown: "Unknown" };

const sentence = (text) => text.charAt(0).toUpperCase() + text.slice(1) + ".";

function card(watcher, online) {
  const tone = online ? (TONE[watcher.verdict] ?? "muted") : "muted";
  const node = el("section", `card watcher ${tone}`);
  node.append(el("div", "wname", watcher.name));
  if (!online) {
    node.append(
      el("span", "chip muted", "Waiting"),
      el(
        "div",
        "detail",
        "The organizer is offline, so there is no record to compare.",
      ),
    );
    return node;
  }
  node.append(
    el(
      "div",
      "meta",
      watcher.snapshots === null
        ? "No answer"
        : `${watcher.snapshots} signed snapshots`,
    ),
    el("span", `chip ${tone}`, WORD[watcher.verdict] ?? watcher.verdict),
    el("div", "meta mono", watcher.reason),
    el("div", "detail", sentence(watcher.text)),
  );
  return node;
}

/** Show every watcher's verdict in `target`, and keep it up to date. */
export function mountWatchers(target) {
  async function refresh() {
    const { ok, data } = await api("/api/audit").catch(() => ({ ok: false }));
    if (!ok) {
      target.replaceChildren(el("p", "empty", "Can't reach the checker."));
      return;
    }
    target.replaceChildren(
      ...data.watchers.map((watcher) => card(watcher, data.online)),
    );
  }
  refresh();
  setInterval(refresh, 2500);
}
