// The project's open issues, from its repository on the git host (`/v1/issues`,
// capability `issues`). Read when the page opens, kept for five minutes.
import { el } from "../../dom.js";
import { hookGet } from "../../api.js";
import { store } from "../../shell/store.js";
import { age } from "./data.js";

const FRESH_MS = 300_000;
const SHOWN = 14;
const LIMIT = 100;
const NEW_PATH = { github: "/issues/new", gitlab: "/-/issues/new" };

export function createIssues(ctx) {
  const { state } = ctx;
  const open = (url) => { if (/^https?:\/\//.test(url ?? "")) window.open(url, "_blank", "noopener"); };

  async function loadIssues({ force = false } = {}) {
    const detail = state.detail;
    const at = ctx.shown.hold(); // the page may be opened again meanwhile: the same place is still shown
    const project = ctx.copyAt(detail);
    if (!project || project.shadowed || project.issues?.loading || (!force && project.issues?.at && Date.now() - project.issues.at < FRESH_MS)) return;
    const caps = await store.capabilities(detail.computer);
    if (!caps.issues) { project.issues = null; return; }
    project.issues = { ...project.issues, loading: true };
    try {
      const body = await hookGet(detail.computer, "/v1/issues", { project: detail.name, limit: LIMIT });
      const rows = (Array.isArray(body?.issues) ? body.issues : []).filter((issue) => issue.state !== "closed");
      rows.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      project.issues = { rows, more: body?.truncated === true || rows.length >= LIMIT, at: Date.now() };
    } catch (error) {
      // What was read before stays; a first read that failed says why.
      project.issues = { rows: project.issues?.rows, error: error?.message ?? String(error), at: Date.now() };
    }
    if (at.here()) ctx.renderDetail();
  }

  function issuesBlock(project) {
    const issues = project.issues;
    if (!issues) return null;
    const block = el("section", "pj-block pj-issues");
    const head = el("div", "pj-block-head");
    const label = el("h2", "section-label", "Open issues");
    const rows = issues.rows ?? [];
    label.append(el("span", "pj-count", rows.length ? `${rows.length}${issues.more ? "+" : ""}` : ""));
    head.append(label, el("span", "pj-spacer"));
    const host = project.forge?.data?.host;
    if (host?.webUrl && NEW_PATH[host.kind]) {
      const add = el("button", "pj-btn small", "New issue");
      add.addEventListener("click", () => open(host.webUrl.replace(/\/$/, "") + NEW_PATH[host.kind]));
      head.append(add);
    }
    block.append(head);
    const list = el("div", "pj-list");
    for (const issue of state.issuesOpen ? rows : rows.slice(0, SHOWN)) {
      const row = el("button", "pj-row pj-issue");
      row.type = "button";
      row.title = issue.url ?? "";
      row.append(el("span", "pj-mono", `#${issue.number}`), el("span", "pj-row-title", issue.title));
      const meta = el("span", "pj-row-meta");
      if (issue.claimedBy) meta.append(el("span", "pj-tag", "in work"));
      if ((issue.labels ?? []).includes("bug")) meta.append(el("span", "pj-tag bug", "bug"));
      meta.append(el("span", "", age(issue.updatedAt)));
      row.append(meta);
      row.addEventListener("click", () => open(issue.url));
      list.append(row);
    }
    if (!rows.length) list.append(el("div", `pj-empty slim${issues.error ? " danger" : ""}`, issues.error ?? (issues.at ? "No open issues." : "Reading\u2026")));
    block.append(list);
    if (rows.length > SHOWN) {
      const more = el("button", "pj-today-more", state.issuesOpen ? "Show fewer" : `Show all ${rows.length}`);
      more.type = "button";
      more.addEventListener("click", () => { state.issuesOpen = !state.issuesOpen; ctx.renderDetail(); });
      block.append(more);
    }
    return block;
  }

  return { loadIssues, issuesBlock };
}
