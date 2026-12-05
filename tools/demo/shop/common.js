// Shared by the shop, wallet, and door pages.

/** Where this browser keeps its buyer's tickets: one profile is one phone. */
const WALLET_KEY = "trustlab-wallet";

/** The buyer's tickets, as the shop returned them. */
export function loadWallet() {
  try {
    return JSON.parse(localStorage.getItem(WALLET_KEY) ?? "[]");
  } catch {
    return [];
  }
}

/** Keep one more ticket in this browser's wallet. */
export function addToWallet(ticket) {
  localStorage.setItem(WALLET_KEY, JSON.stringify([...loadWallet(), ticket]));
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
