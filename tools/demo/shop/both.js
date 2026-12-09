// Two buyers' wallets side by side, with the watchers under them. Each buyer
// buys at /shop?as=<name>, which keeps a separate wallet in this browser.
import { el, param } from "./common.js";
import { mountWallet } from "./wallet-view.js";
import { mountWatchers } from "./watchers-view.js";

const pair = document.getElementById("pair");
const names = [param("a"), param("b")];

if (names.some((name) => name === "")) {
  pair.replaceChildren(
    el(
      "p",
      "empty",
      "Name the two buyers in the address: /both?a=Riley&b=Jordan. Each buys at /shop?as=Riley and /shop?as=Jordan.",
    ),
  );
} else {
  for (const [index, name] of names.entries()) {
    const column = el("div", "phone-column");
    const list = el("div");
    column.append(
      el("div", "who", `Buyer ${index + 1} · ${name}`),
      el("div", "meta", `${name}'s wallet`),
      list,
    );
    pair.append(column);
    mountWallet(list, name);
  }
}
mountWatchers(document.getElementById("watchers"));
