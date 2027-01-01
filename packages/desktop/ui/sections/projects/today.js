// The Projects page's Today block: pull requests and memory from the local day.
import { el } from "../../dom.js";
import { capitalize, hostTerms } from "../../git-review.js";
import { todayGroups, TODAY_ROWS } from "../../shell/project-today.js";
import { loadFindings, openSaved } from "../home/saved-today.js";
import { savedAgo } from "../../time.js";
import { checksPill, pullRow } from "./forge.js";

export function createToday(ctx) {
  const { state } = ctx;
  const renderDetail = () => ctx.renderDetail();

  /** The project's findings for the Today block: the shared five-minute cache, so at most one memory read per page view. */
  async function loadToday() {
    const detail = state.detail;
    const at = ctx.shown.hold(); // the page may be opened again meanwhile: the same place is still shown
    const project = ctx.copyAt(detail);
    if (!project) return;
    try {
      project.todayFindings = await loadFindings(detail.computer, project.name, { fetchStale: true, storeId: project.storeId });
      project.todayError = false;
    } catch { project.todayError = true; }
    if (at.here()) renderDetail();
  }

  /** Where a copy's code is on its computer: its folders, the host data's directory and any listed worktrees. */
  function foldersOf(copy) {
    const git = copy.forge?.data;
    const listed = Array.isArray(git?.worktrees) ? git.worktrees.map((w) => w?.path ?? w?.directory) : [];
    return [...copy.folders, git?.directory, ...listed].filter((d) => typeof d === "string" && d);
  }

  let midnight = null;
  function stopMidnight() { clearTimeout(midnight); midnight = null; }
  function scheduleMidnight() {
    clearTimeout(midnight);
    const d = new Date();
    const end = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
    midnight = setTimeout(() => { if (state.view === "detail" && state.detail) renderDetail(); scheduleMidnight(); }, Math.max(1000, end - Date.now() + 1000));
  }

  /** Pull requests and memory from today, from what this page already holds; its chats stand above, under Agents. Hidden with no activity. */
  function todayBlock(detail, project) {
    const git = project.forge?.data;
    const groups = todayGroups({
      pulls: Array.isArray(git?.pulls) ? git.pulls : [],
      current: git?.current ?? null,
      findings: project.todayFindings ?? [],
      computer: detail.computer, project: project.name,
    });
    if (!groups.total && !project.todayError) return null;
    const terms = hostTerms(git?.host);
    const block = el("section", "pj-block pj-today");
    block.dataset.block = "project-today";
    block.append(el("h2", "section-label", "Today"));
    if (project.todayError) block.append(el("div", "pj-empty slim danger", "Couldn't read today's memory."));
    const now = Date.now();
    const section = (id, label, items, makeRow) => {
      if (!items.length) return;
      const group = el("div", "pj-today-group");
      group.dataset.group = id;
      const head = el("h3", "pj-subhead", label);
      head.append(el("span", "pj-count", String(items.length)));
      group.append(head);
      const list = el("div", "pj-list");
      const open = state.todayOpen.has(id);
      for (const item of open ? items : items.slice(0, TODAY_ROWS)) list.append(makeRow(item));
      group.append(list);
      if (items.length > TODAY_ROWS) {
        const more = el("button", "pj-today-more", open ? "Show fewer" : `Show all ${items.length}`);
        more.type = "button";
        more.addEventListener("click", () => { if (open) state.todayOpen.delete(id); else state.todayOpen.add(id); renderDetail(); });
        group.append(more);
      }
      block.append(group);
    };
    section("prs", `${capitalize(terms.long)}s updated today`, groups.prs, ({ pull, at, merged }) => {
      const row = pullRow(pull, terms);
      row.querySelector(".pj-row-meta")?.replaceChildren(...[
        merged ? el("span", "pj-checks passing", "Merged") : "",
        checksPill(pull.checks, terms),
        el("span", "", savedAgo(at, now)),
      ].filter(Boolean));
      return row;
    });
    section("memory", "Memory", groups.memory, (entry) => {
      const button = el("button", "pj-row");
      const main = el("div", "pj-row-main");
      main.append(el("span", "pj-row-title", entry.text));
      button.append(main, el("span", "pj-row-meta", savedAgo(entry.at, now)));
      button.title = entry.text;
      button.addEventListener("click", () => openSaved(entry));
      return button;
    });
    return block;
  }

  return { loadToday, scheduleMidnight, stopMidnight, todayBlock, foldersOf };
}
