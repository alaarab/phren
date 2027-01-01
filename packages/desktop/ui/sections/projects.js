import { repositories } from "../shell/resources.js";
import { openForge } from "./forge.js";
import { el } from "../dom.js";
// Projects: every project once, whichever computers have it. Each row
// opens a page with the project's memory (summary, open work, live
// sessions, skills, knobs). Add a repository to a computer, or launch an agent
// straight into a project. The store routes read a computer's phren store;
// the phone's Projects screen is the base, drawn with the desktop's variables.
import { hookGet } from "../api.js";
import { openLaunchSheet } from "../shell/launch.js";
import { sessions as allSessions, projectOf, store } from "../shell/store.js";
import { sectionHandle, showSection } from "../shell/sections.js";
import { storeBlobText, storeTree } from "../store-cache.js";
import { countActiveFindings, firstLine, mainCopy, mergeProjects, parseKnows, projectFiles } from "./projects/data.js";
import { createSheets } from "./projects/sheets.js";
import { createDialogs } from "./projects/dialogs.js";
import { createForge } from "./projects/forge.js";
import { createToday } from "./projects/today.js";
import { createDetail } from "./projects/detail.js";
import { computerMarks, createGrid } from "./projects/grid.js";
import { createIssues } from "./projects/issues.js";
import { hostColor } from "../shell/host-color.js";
import { sessionsForProject } from "../shell/project-today.js";
import { createPaint, patchChildren } from "./refresh.js";

const STYLE_ID = "projects-styles";

function installStyles() {
  if (document.getElementById(STYLE_ID)) return;
  const link = document.createElement("link");
  link.id = STYLE_ID;
  link.rel = "stylesheet";
  link.href = new URL("projects.css", import.meta.url).href;
  document.head.append(link);
}

export function mountProjects(root) {
  installStyles();
  root.classList.add("section-projects");

  const state = {
    merged: null,
    visible: false, // hidden, nothing is drawn: show() draws what came in meanwhile
    query: "",
    computer: "all",
    view: "grid",
    detail: null, // { computer, name }
    data: new Map(), // computer -> { projects: Map, tree, at }
    loading: new Set(),
    todayOpen: new Set(), // Today groups expanded past TODAY_ROWS on the open page
    failures: new Map(), // computer -> message
  };

  const shell = el("div", "pj");
  const header = el("div", "pj-header");
  const body = el("div", "pj-body");
  shell.append(header, body);
  root.replaceChildren(shell);

  function openInAgents(computer, child) {
    showSection("agents");
    sectionHandle("agents")?.openSession?.(computer, child);
  }

  function onlineComputers() {
    return (state.merged?.computers ?? []).filter((c) => c.state === "online");
  }

  /** The project's agents: those that carry its name, and those that run inside one of its folders. */
  function sessionsFor(name) {
    const rows = allSessions(state.merged);
    const inside = new Set(sessionsForProject(rows, { name, checkouts: ctx.checkoutsOf(name) }));
    return rows.filter((row) => inside.has(row) || projectOf(row.child) === name);
  }

  // ------------------------------------------------------------- loading

  /** One project's card facts: the summary line, the counts. Assigned together, so a render mid-read keeps the last values. */
  async function hydrate(computer, project) {
    const files = project.files;
    const counts = { findings: null };
    let knowsText = null, summaryLine;
    const summaryNode = files.get("summary.md");
    if (summaryNode) {
      try {
        const summary = await storeBlobText(computer, summaryNode.sha);
        const knows = parseKnows(summary);
        knowsText = knows?.text ?? null;
        summaryLine = knows?.summaryLine || firstLine(summary);
        if (knows?.counts.findings !== null && knows?.counts.findings !== undefined) counts.findings = knows.counts.findings;
      } catch { /* summary is optional detail */ }
    }
    const findings = files.get("FINDINGS.md");
    const findingText = counts.findings === null && findings ? await storeBlobText(computer, findings.sha).catch(() => null) : null;
    if (findingText !== null) counts.findings = countActiveFindings(findingText);
    Object.assign(project, { knows: knowsText, summaryLine, counts, hydrated: true });
    return project;
  }


  const paint = createPaint(render);
  // A second caller (⌘K) waits for the same read instead of returning early.
  const inflight = new Map();
  function loadComputer(computer, options = {}) {
    if (inflight.has(computer)) return inflight.get(computer);
    const read = readComputer(computer, options).finally(() => inflight.delete(computer));
    inflight.set(computer, read);
    return read;
  }

  async function readComputer(computer, { force = false } = {}) {
    if (state.loading.has(computer)) return;
    if (state.data.has(computer) && !force) return;
    state.loading.add(computer);
    state.failures.delete(computer);
    paint.schedule();
    try {
      const caps = await store.capabilities(computer);
      const projects = new Map();
      const [body, tree] = await Promise.all([
        repositories.read(computer, { force }).catch(() => null),
        caps.memoryStore ? hookGet(computer, "/v1/store/head")
          .then((head) => storeTree(computer, head.sha)).catch(() => []) : [],
      ]);
      if (body) {
        for (const repo of body.repos ?? []) {
          if (repo.registered) projects.set(repo.name, { name: repo.name, directory: repo.directory, computer, lastSeen: repo.lastSeen });
        }
      }
      for (const node of tree) {
        if (node.type !== "blob") continue;
        // A project is a top-level folder of the store; skip loose files and dot folders.
        const slash = node.path.indexOf("/");
        if (slash <= 0) continue;
        const name = node.path.slice(0, slash);
        // Only folders holding Phren's own files are projects (not profiles/, scripts/, templates/).
        const file = node.path.slice(slash + 1);
        if (!/^(FINDINGS\.md|summary\.md|phren\.project\.yaml)$/.test(file)) continue;
        if (name !== "global" && !name.startsWith(".") && !projects.has(name)) projects.set(name, { name, computer });
      }
      const wasDetail = state.detail && state.detail.computer === computer ? state.detail.name : null;
      // Show the cards as soon as the list is known; summaries and counts fill in after.
      const previous = state.data.get(computer)?.projects;
      for (const project of projects.values()) {
        const before = previous?.get(project.name);
        if (before?.hydrated) Object.assign(project, { summaryLine: before.summaryLine, knows: before.knows, counts: before.counts });
        project.files = projectFiles(tree, project.name);
      }
      state.data.set(computer, { projects, tree, at: Date.now() });
      if (wasDetail) state.detail = { computer, name: wasDetail };
      // A project opened before its computer was read: its page reads now.
      if (wasDetail && !previous) { ctx.loadDetailFiles(); ctx.loadForge(); void ctx.loadToday(); void ctx.loadIssues(); }
      paint.schedule();
      await Promise.all([...projects.values()].map((project) => hydrate(computer, project)));
    } catch (err) {
      state.failures.set(computer, err?.message ?? String(err));
    } finally {
      state.loading.delete(computer);
      paint.schedule();
    }
  }

  function ensureLoaded({ force = false } = {}) {
    for (const c of onlineComputers()) {
      if (force || !state.data.has(c.computer)) void loadComputer(c.computer, { force });
    }
  }

  // ------------------------------------------------------------- rendering

  function render() {
    if (!state.visible) return;
    renderHeader();
    if (state.view === "detail" && state.detail) renderDetail();
    else renderGrid();
  }

  // The header keeps its nodes while what they show is the same: a read finishing must not take the filter being typed.
  const drawHeader = (nodes) => patchChildren(header, nodes.map((node, index) => ({ key: `${state.view}:${index}`, node })));

  function renderHeader() {
    if (state.view === "detail" && state.detail) {
      const back = el("button", "pj-back", "\u2039 Projects");
      back.addEventListener("click", () => { state.view = "grid"; state.detail = null; render(); });
      const title = el("h1", "pj-title", state.detail.name);
      // Where its folder, branch and pull requests are read: one of the computers that have it.
      const copies = copiesOf(state.detail.name);
      const host = el("span", "pj-copies");
      host.setAttribute("role", "group");
      host.setAttribute("aria-label", "Computer");
      for (const copy of copies) {
        const on = copy.computer === state.detail.computer;
        const button = el("button", `pj-host${on ? " selected" : ""}`, copy.computer);
        button.type = "button";
        button.style.setProperty("--host-color", hostColor(copy.computer));
        button.setAttribute("aria-pressed", String(on));
        button.addEventListener("click", () => openPage({ computer: copy.computer, name: state.detail.name }));
        host.append(button);
      }
      const spacer = el("span", "pj-spacer");
      const launch = el("button", "pj-btn accent", "New agent");
      launch.addEventListener("click", () => openLaunchSheet({ project: state.detail.name, computer: state.detail.computer, title: `New agent in ${state.detail.name}` }));
      const line = el("span", "pj-line", copies.find((copy) => copy.summaryLine)?.summaryLine ?? "");
      const start = [back, title, line, spacer, host];
      const folder = state.data.get(state.detail.computer)?.projects.get(state.detail.name)?.directory;
      const shellBtn = el("button", "pj-btn", "Shell");
      shellBtn.disabled = !folder;
      shellBtn.title = folder ? `A shell in ${folder}` : "This computer has no folder of the project.";
      shellBtn.addEventListener("click", () => { const { computer } = state.detail; showSection("agents"); sectionHandle("agents")?.openShell?.(computer, folder); });
      const knobsBtn = el("button", "pj-btn", "Knobs");
      knobsBtn.addEventListener("click", () => openKnobs(state.detail));
      // Ask phren about this project from its memory, without tools.
      const chat = el("button", "pj-btn", "Quick chat");
      chat.addEventListener("click", () => openLaunchSheet({ chat: true, project: state.detail.name, computer: state.detail.computer, title: `Quick chat about ${state.detail.name}` }));
      const ci = el("button", "pj-btn", "Checks");
      ci.addEventListener("click", () => {
        const detail = state.detail;
        const data = state.data.get(detail.computer)?.projects.get(detail.name)?.forge?.data;
        openForge({ computer: detail.computer, project: detail.name, host: data?.host, webUrl: data?.host?.webUrl });
      });
      drawHeader([...start, ci, knobsBtn, shellBtn, chat, launch]);
      return;
    }
    const title = el("h1", "pj-title", "Projects");
    const loaded = onlineComputers().flatMap((c) => [...(state.data.get(c.computer)?.projects.keys() ?? [])]);
    const count = el("span", "pj-line", loaded.length ? String(new Set(loaded).size) : "");
    const spacer = el("span", "pj-spacer");
    const search = document.createElement("input");
    search.type = "search";
    search.className = "pj-search";
    search.placeholder = "Filter projects";
    search.setAttribute("aria-label", "Filter projects");
    search.value = state.query;
    search.addEventListener("input", () => { state.query = search.value; renderGrid(); });
    if (state.computer !== "all" && !onlineComputers().some((c) => c.computer === state.computer)) state.computer = "all";
    // Which colour is which computer; a press shows that computer's projects only.
    const filter = el("span", "pj-copies");
    filter.setAttribute("role", "group");
    filter.setAttribute("aria-label", "Show one computer");
    if (onlineComputers().length > 1) for (const { computer } of onlineComputers()) {
      const on = state.computer === computer;
      const button = el("button", `pj-host${on ? " selected" : ""}`, computer);
      button.type = "button";
      button.style.setProperty("--host-color", hostColor(computer));
      button.setAttribute("aria-pressed", String(on));
      button.addEventListener("click", () => { state.computer = on ? "all" : computer; render(); });
      filter.append(button);
    }
    const add = el("button", "pj-btn", "Add project");
    add.addEventListener("click", openAddProject);
    const refresh = el("button", "pj-icon", "\u21bb");
    refresh.title = "Refresh";
    refresh.setAttribute("aria-label", "Refresh projects");
    refresh.addEventListener("click", () => ensureLoaded({ force: true }));
    drawHeader([title, count, spacer, filter, search, add, refresh]);
  }

  // Each feature is a factory over this context; every one adds what the next needs.
  const copiesOf = (name) => onlineComputers().map((c) => state.data.get(c.computer)?.projects.get(name)).filter(Boolean);
  const merged = (name) => mergeProjects(copiesOf(name), sessionsFor)[0];
  /** One project's page. Without a computer it opens where the project is worked on. */
  function openPage({ computer, name }) {
    const project = merged(name);
    // A computer that lacks it (an agent's folder can carry the name) leads to one that has it.
    const at = computer && (!project || project.computers.includes(computer)) ? computer : project ? mainCopy(project) : computer;
    state.view = "detail";
    state.detail = { computer: at, name };
    state.todayOpen.clear();
    ctx.loadDetailFiles();
    ctx.loadForge();
    void ctx.loadToday();
    void ctx.loadIssues();
    render();
  }

  const ctx = { state, body, copiesOf, computerMarks, open: openPage, onlineComputers, sessionsFor, openInAgents, loadComputer, render, renderDetail: () => ctx.detail.renderDetail() };
  ctx.sheets = createSheets();
  Object.assign(ctx, createDialogs(ctx));
  Object.assign(ctx, createForge(ctx), createToday(ctx), createIssues(ctx));
  ctx.detail = createDetail(ctx);
  Object.assign(ctx, ctx.detail);
  const { renderGrid } = createGrid(ctx);
  const { renderDetail, loadToday, loadIssues, scheduleMidnight, stopMidnight } = ctx;
  const { openKnobs, openAddProject } = ctx;
  const { closeSheet } = ctx.sheets;

  // ------------------------------------------------------------- lifecycle

  const unsubscribe = store.subscribe((merged) => {
    state.merged = merged;
    ensureLoaded();
    paint.schedule();
  });
  ensureLoaded();
  render();

  return {
    show() {
      state.visible = true;
      ensureLoaded();
      render();
      if (state.view === "detail" && state.detail) { void loadToday(); void loadIssues(); } // cache-respecting: a read only when stale or failed
      scheduleMidnight();
    },
    hide() { state.visible = false; stopMidnight(); },
    /** Every project loaded so far, across computers (⌘K lists them). */
    projects() {
      return [...state.data.values()].flatMap((entry) => [...entry.projects.values()].map((p) => ({ computer: p.computer, name: p.name, lastSeen: p.lastSeen })));
    },
    /** Load the online computers not loaded yet; resolves once those reads finish. */
    load() {
      return Promise.all(onlineComputers().filter((c) => !state.data.has(c.computer)).map((c) => loadComputer(c.computer)));
    },
    /** Open one project's page. */
    open: openPage,
    destroy() { paint.cancel(); unsubscribe(); closeSheet(); },
  };
}
