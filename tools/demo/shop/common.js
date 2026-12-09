// Shared by the shop, wallet, door, watchers, and side-by-side pages.

const QUERY = new URLSearchParams(document.location.search);

/**
 * The buyer this page plays, from `?as=`. One browser profile is one phone;
 * `?as=` keeps a separate wallet per name, so one browser can show two.
 */
export const AS = (QUERY.get("as") ?? "").trim();

/** A value from this page's address, such as `?a=Riley`. */
export function param(name) {
  return (QUERY.get(name) ?? "").trim();
}

/** A link to another page that keeps this page's buyer. */
export function withAs(path) {
  return AS === "" ? path : `${path}?as=${encodeURIComponent(AS)}`;
}

/** Where this browser keeps one buyer's tickets. */
function walletKey(as) {
  return as === "" ? "trustlab-wallet" : `trustlab-wallet:${as}`;
}

/** A buyer's tickets, as the shop returned them. */
export function loadWallet(as = AS) {
  try {
    return JSON.parse(localStorage.getItem(walletKey(as)) ?? "[]");
  } catch {
    return [];
  }
}

/** Keep one more ticket in a buyer's wallet. */
export function addToWallet(ticket, as = AS) {
  localStorage.setItem(
    walletKey(as),
    JSON.stringify([...loadWallet(as), ticket]),
  );
}

/** How each check result is shown. */
export const STATUS = {
  valid: { label: "Valid", tone: "ok" },
  first: { label: "Issued first", tone: "proof" },
  second: { label: "Issued second", tone: "warn" },
  unproven: { label: "No proof", tone: "bad" },
  unknown: { label: "Can't verify", tone: "muted" },
  forged: { label: "Forged", tone: "bad" },
};

/** Call the demo server; with a body, as a JSON POST. */
export async function api(path, body) {
  const response = await fetch(
    path,
    body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  const data = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, data };
}

/** Make an element; text goes in as text, never as HTML. */
export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** A CID short enough to read aloud. */
export function short(cid) {
  return cid.startsWith("bafyrei") ? cid.slice(7, 13) : cid.slice(0, 6);
}

/**
 * The watchers behind a ticket check, one mark each: which hold a signed
 * snapshot of this exact ticket and, for a ticket issued second, which hold
 * the different ticket with the same number from before.
 */
export function watcherRows(check) {
  const rows = el("div", "watchers");
  const names = check.watchers ?? [];
  if (names.length === 0) return rows;
  const line = (caption, held, tone) => {
    const row = el("div", "wrow");
    row.append(el("div", "wcaption", caption));
    for (const name of names) {
      const has = held.includes(name);
      row.append(
        el("span", has ? `w ${tone}` : "w", `${has ? "✓" : "–"} ${name}`),
      );
    }
    return row;
  };
  rows.append(
    line(
      "Watchers holding a signed snapshot of this ticket",
      check.witnesses ?? [],
      "held",
    ),
  );
  if (check.status === "second" && (check.different ?? []).length > 0) {
    rows.append(
      line(
        "Watchers holding a different ticket with this number from before",
        check.different,
        "other",
      ),
    );
  }
  return rows;
}
