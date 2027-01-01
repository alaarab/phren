// Quiet: the chats that neither work nor wait, one muted line each.
import { stopLine } from "../../shell/stopped.js";
import { el } from "../../dom.js";
import { asksForYou, projectOf, sessionKind, sessions } from "../../shell/store.js";
import { stableOrder } from "../refresh.js";

const SHOWN = 8;
const QUIET = new Set(["idle", "unknown", "error"]);

export function createQuiet({ state, block, sessionRow, rowSig, cacheOf, fill }) {
  let all = false;
  const order = stableOrder();
  return function render() {
    const at = (row) => Date.parse(row.child.lastChangedAt) || 0;
    const rows = order(sessions(state.merged).filter((row) => QUIET.has(sessionKind(row.child)) && !asksForYou(row)).sort((a, b) => at(b) - at(a)), (row) => row.key);
    const scope = block("quiet");
    if (scope.hidden !== !rows.length) scope.hidden = !rows.length;
    if (!rows.length) return;
    const nodes = (all ? rows : rows.slice(0, SHOWN)).map((row) => cacheOf("quiet").get(row.key, rowSig(row), () => {
      const reply = row.child.agentStatus === "error" ? stopLine(row.child) : String(row.child.lastReply ?? "").split("\n").find((line) => line.trim());
      return sessionRow(row, { tone: row.child.agentStatus === "error" ? "failed" : "idle", sub: reply ? el("span", "home-row-sub", reply) : undefined });
    }));
    if (rows.length > SHOWN) {
      const text = all ? "Show fewer" : `${rows.length - SHOWN} more idle`;
      nodes.push(cacheOf("quiet").get("more", text, () => {
        const more = el("button", "home-more", text);
        more.type = "button";
        more.addEventListener("click", () => { all = !all; render(); });
        return more;
      }));
    }
    fill("quiet", nodes, "", rows.length);
  };
}
