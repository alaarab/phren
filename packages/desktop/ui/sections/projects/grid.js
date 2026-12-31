// The Projects grid: filtered project cards.
import { el } from "../../dom.js";
import { skeleton } from "../../shell/skeleton.js";
import { age } from "./data.js";
import { patchChildren, stableOrder } from "../refresh.js";
import { countOf } from "../../text.js";

export function createGrid(ctx) {
  const { state, body, onlineComputers, sessionsFor, loadDetailFiles, loadForge, loadToday, render } = ctx;

  /** Every card row for the current computer filter and search text. */
  function visibleProjects() {
    const query = state.query.trim().toLowerCase();
    const rows = [];
    const computers = state.computer === "all" ? onlineComputers().map((c) => c.computer) : [state.computer];
    for (const computer of computers) {
      const entry = state.data.get(computer);
      if (!entry) continue;
      for (const project of entry.projects.values()) {
        if (query && !project.name.toLowerCase().includes(query)) continue;
        rows.push(project);
      }
    }
    rows.sort((a, b) => a.name.localeCompare(b.name) || a.computer.localeCompare(b.computer));
    return rows;
  }
  const order = stableOrder();
  const key = (project) => `${project.computer}/${project.name}`;
  function renderGrid() {
    if (!state.visible) return;
    const rows = order(visibleProjects(), key);
    const loading = onlineComputers().some((c) => state.loading.has(c.computer));
    const failures = [...state.failures.values()];
    if (!rows.length) {
      const waiting = loading || !state.data.size;
      patchChildren(body, [waiting && loading
        ? { key: "loading", node: skeleton({ count: 6, wrapClass: "pj-grid", itemClass: "pj-card", widths: ["40%", "22%", "92%", "68%"], label: "Reading projects\u2026" }) }
        : { key: "empty", node: el("div", "pj-empty", waiting ? "No computers are online." : state.query.trim() ? "No matching projects." : "No projects yet. Add one from a computer.") }]);
      return;
    }
    // Overview frames arrive on every agent change: only the cards that changed are swapped.
    const live = patchChildren(body, [{ key: "grid", node: el("div", "pj-grid") },
      ...failures.map((message) => ({ key: `failure:${message}`, node: el("div", "pj-error", message) }))]);
    const cards = rows.map((project) => ({ key: key(project), node: projectCard(project) }));
    for (const { computer } of onlineComputers()) {
      if (state.computer !== "all" && state.computer !== computer) continue;
      if (state.loading.has(computer) && !state.data.has(computer)) {
        const node = el("div", "pj-card");
        node.setAttribute("aria-hidden", "true");
        cards.push({ key: `pending:${computer}`, node });
      }
    }
    patchChildren(live.get("grid"), cards);
  }

  function projectCard(project) {
    const card = el("button", "pj-card");
    const head = el("div", "pj-card-head");
    head.append(el("span", "pj-card-name", project.name));
    const sessions = sessionsFor(project.computer, project.name);
    const working = sessions.filter((row) => row.child.agentStatus === "working").length;
    if (working) head.append(el("span", "pj-dot working"));
    else if (sessions.some((row) => row.child.agentStatus === "blocked" || row.child.approvalPending)) head.append(el("span", "pj-dot waiting"));
    card.append(head);
    card.append(el("div", "pj-card-sub muted", project.computer));
    const summary = el("div", "pj-card-summary", project.summaryLine || (project.hydrated ? "No summary yet." : "\u00a0"));
    card.append(summary);
    const stats = el("div", "pj-card-stats");
    if (typeof project.counts?.findings === "number") stats.append(el("span", "pj-stat", countOf(project.counts.findings, "finding")));
    if (sessions.length) stats.append(el("span", "pj-stat", countOf(sessions.length, "session")));
    const last = sessions.map((row) => row.child.lastChangedAt).filter(Boolean).sort().pop() || project.lastSeen;
    if (last) stats.append(el("span", "pj-stat", `active ${age(last)}`));
    card.append(stats);
    card.addEventListener("click", () => { state.view = "detail"; state.detail = { computer: project.computer, name: project.name }; state.todayOpen.clear(); loadDetailFiles(); loadForge(); loadToday(); render(); });
    return card;
  }

  return { renderGrid };
}
