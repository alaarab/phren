// The Projects list: every project once, whichever computers have it.
import { el } from "../../dom.js";
import { skeleton } from "../../shell/skeleton.js";
import { hostColor } from "../../shell/host-color.js";
import { sessionKind } from "../../shell/store.js";
import { age, mergeProjects } from "./data.js";
import { patchChildren, stableOrder } from "../refresh.js";

const KINDS = [["needs", "needs you"], ["done", "finished"], ["working", "working"], ["idle", "idle"]];

/** One small square per computer, in its colour where it has the project. */
export function computerMarks(names, has) {
  const marks = el("span", "pj-marks");
  for (const name of names) {
    const mark = el("i", has.includes(name) ? "conn-mark" : "conn-mark none");
    mark.style.setProperty("--host-color", hostColor(name));
    marks.append(mark);
  }
  marks.title = has.join(", ");
  marks.append(el("span", "sr-only", `on ${has.join(", ")}`));
  return marks;
}

export function createGrid(ctx) {
  const { state, body, onlineComputers, sessionsFor } = ctx;

  /** Every project for the current computer filter and search text, each once. */
  function visibleProjects() {
    const query = state.query.trim().toLowerCase();
    const loaded = onlineComputers().map((c) => state.data.get(c.computer)).filter(Boolean);
    return mergeProjects(loaded.flatMap((entry) => [...entry.projects.values()]), sessionsFor)
      .filter((p) => (!query || p.name.toLowerCase().includes(query)) && (state.computer === "all" || p.computers.includes(state.computer)))
      .sort((a, b) => b.last.localeCompare(a.last) || a.name.localeCompare(b.name));
  }

  const orders = { live: stableOrder(), rest: stableOrder() };
  const key = (project) => project.name;
  function renderGrid() {
    if (!state.visible) return;
    const rows = visibleProjects();
    const loading = onlineComputers().some((c) => state.loading.has(c.computer));
    const failures = [...state.failures.values()];
    if (!rows.length) {
      const waiting = loading || !state.data.size;
      patchChildren(body, [waiting && loading
        ? { key: "loading", node: skeleton({ count: 12, wrapClass: "pj-rows", itemClass: "pj-card", widths: ["22%"], label: "Reading projects\u2026" }) }
        : { key: "empty", node: el("div", "pj-empty", waiting ? "No computers are online." : state.query.trim() ? "No matching projects." : "No projects yet. Add one from a computer.") }]);
      return;
    }
    const groups = [["live", "With agents", orders.live(rows.filter((p) => p.sessions.length), key)], ["rest", "Others", orders.rest(rows.filter((p) => !p.sessions.length), key)]]
      .filter(([, , list]) => list.length);
    // Overview frames arrive on every agent change: only the rows that changed are swapped.
    const blocks = patchChildren(body, [...groups.map(([id]) => ({ key: id, node: el("section", "pj-group") })),
      ...failures.map((message) => ({ key: `failure:${message}`, node: el("div", "pj-error", message) }))]);
    const names = onlineComputers().map((c) => c.computer);
    for (const [id, label, list] of groups) {
      const head = el("h2", "pj-group-head", label);
      head.append(el("span", "pj-group-count", String(list.length)));
      const inner = patchChildren(blocks.get(id), [{ key: "head", node: head }, { key: "rows", node: el("div", "pj-rows") }]);
      patchChildren(inner.get("rows"), list.map((project) => ({ key: project.name, node: projectRow(project, names), data: project.computers })));
    }
  }

  function projectRow(project, names) {
    const row = el("button", "pj-card");
    row.type = "button";
    row.dataset.project = project.name;
    row.append(el("span", "pj-card-name", project.name));
    const agents = el("span", "pj-agents");
    for (const [kind, word] of KINDS) {
      const count = project.sessions.filter((session) => sessionKind(session.child) === kind).length;
      if (!count) continue;
      const part = el("span", `pj-agent ${kind}`, String(count));
      part.title = `${count} ${word}`;
      agents.append(part);
    }
    row.append(agents, el("span", "pj-card-summary", project.summaryLine || ""));
    row.append(el("span", "pj-stat", project.findings > 1 ? `${project.findings} remembered` : ""));
    row.append(computerMarks(names, project.computers), el("span", "pj-age", age(project.last)));
    row.addEventListener("click", () => ctx.open({ name: project.name }));
    return row;
  }

  return { renderGrid, visibleProjects };
}
