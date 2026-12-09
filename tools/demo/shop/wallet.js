import { AS, withAs } from "./common.js";
import { mountWallet } from "./wallet-view.js";

if (AS !== "") document.getElementById("who").textContent = `${AS}'s tickets`;
document.getElementById("back").href = withAs("/shop");
mountWallet(document.getElementById("tickets"), AS);
