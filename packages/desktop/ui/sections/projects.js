import { knownHosts } from "../git-inventory.js";
import { hostMark } from "../changes/util.js";
import { signIn, needsLogin } from "../git-signin.js";
import { connectProjectHost } from "../project-host-token.js";
import { words } from "../git-words.js";
import { capitalize } from "../git-review.js";
import { repositories } from "../shell/resources.js";
import { el } from "../dom.js";
// Projects: every project of every store once (shell/store-projects.js). Each row
// opens a page with the project's memory (summary, open work, live
// sessions, skills, knobs). Add a repository to a computer, or launch an agent
// straight into a project. The store routes read a computer's phren store;
// the phone's Projects screen is the base, drawn with the desktop's variables.
import { hookGet } from "../api.js";
import { openLaunchSheet } from "../shell/launch.js";
import { sessions as allSessions, projectOf, store } from "../shell/store.js";
import { sectionHandle, showSection } from "../shell/sections.js";
import { storeBlobText, storeTree } from "../store-cache.js";
import { shownPlace } from "../shell/place.js";
import { markPanel, markTab, tabKeys, tabsId } from "../shell/tablist.js";
import { joinStores, placeOfCopy, projectCopies, projectKeyOf, storeDirectories } from "../shell/store-projects.js";
import { countActiveFindings, firstLine, mainCopy, mergeProjects, parseKnows, projectFiles } from "./projects/data.js";
import { createSheets } from "./projects/sheets.js";
import { createDialogs } from "./projects/dialogs.js";
import { createForge } from "./projects/forge.js";
import { createToday } from "./projects/today.js";
import { createDetail } from "./projects/detail.js";
import { computerMarks, createGrid } from "./projects/grid.js";
import { createIssues } from "./projects/issues.js";
import { mountChecks } from "./projects/checks.js";
import { mountCode } from "./code.js";
import { mountTrains } from "./trains.js";
import { hostColor } from "../shell/host-color.js";
import { insideCheckout } from "../shell/project-today.js";
import { createPaint, patchChildren } from "./refresh.js";

const STYLE_ID = "projects-styles";
const TABS = [["overview", "Overview"], ["pulls", "Pull requests"], ["checks", "Checks"], ["code", "Code"]];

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
    tab: "overview", // of the open project's page
    detail: null, // { computer, ref, name }: one computer's copy of a project
    stores: 0, // how many stores the computers online have
    data: new Map(), // computer -> { projects: Map (ref -> copy), tree, at }
    loading: new Set(),
    todayOpen: new Set(), // Today groups expanded past TODAY_ROWS on the open page
    failures: new Map(), // computer -> message
  };

  const shell = el("div", "pj");
  const header = el("div", "pj-header");
  const tabBar = el("div", "bench-bar pj-tabs");
  const tabRow = el("div", "segments");
  const ids = tabsId();
  tabKeys(tabRow);
  tabBar.append(tabRow);
  const body = el("div", "pj-body");
  // Overview is `body`; each other tab has a panel immediately, with contents mounted on first use.
  markPanel(body, { ids, id: "overview" });
  const panes = new Map(); // tab -> { el, handle, on }
  const login = el("div", "pj-pane pj-login");
  login.setAttribute("role", "region");
  login.setAttribute("aria-label", "Sign in");
  shell.append(header, tabBar, login, body);
  for (const [id] of TABS.slice(1)) {
    const panel = el("div", `pj-pane ${id}`);
    markPanel(panel, { ids, id });
    panel.hidden = true;
    shell.append(panel);
    panes.set(id, { el: panel, handle: null, on: false });
  }
  root.replaceChildren(shell);

  function openInAgents(computer, child) {
    showSection("agents");
    sectionHandle("agents")?.openSession?.(computer, child);
  }

  function onlineComputers() {
    return (state.merged?.computers ?? []).filter((c) => c.state === "online");
  }

  /** Every copy of every project on the computers online, with its stores recognised across them. */
  function allCopies() {
    const copies = onlineComputers().flatMap((c) => [...(state.data.get(c.computer)?.projects.values() ?? [])]);
    state.stores = joinStores(copies).stores;
    return copies;
  }

  /** The agents of each project, by its key: those in one of its folders, and those in a folder of its name. */
  function sessionsByKey(copies = allCopies()) {
    const at = copies.map((copy) => ({ ...copy, folders: ctx.foldersOf(copy) }));
    const out = new Map();
    for (const row of allSessions(state.merged)) {
      const key = projectKeyOf(at, row.computer, { cwd: row.child.cwd, project: projectOf(row.child), inside: insideCheckout });
      if (!key) continue;
      if (!out.has(key)) out.set(key, []);
      out.get(key).push(row);
    }
    return out;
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
      const [body, directory, tree] = await Promise.all([
        repositories.read(computer, { force }).catch(() => null),
        storeDirectories.read(computer, { force }).catch(() => null),
        caps.memoryStore ? hookGet(computer, "/v1/store/head")
          .then((head) => storeTree(computer, head.sha)).catch(() => []) : [],
      ]);
      const names = new Set();
      for (const node of tree) {
        if (node.type !== "blob") continue;
        // A project is a top-level folder of the store; skip loose files and dot folders.
        const slash = node.path.indexOf("/");
        if (slash <= 0) continue;
        const name = node.path.slice(0, slash);
        // Only folders holding Phren's own files are projects (not profiles/, scripts/, templates/).
        const file = node.path.slice(slash + 1);
        if (!/^(FINDINGS\.md|summary\.md|phren\.project\.yaml)$/.test(file)) continue;
        if (name !== "global" && !name.startsWith(".")) names.add(name);
      }
      const projects = new Map(projectCopies(computer, { directory, names: [...names], repos: body?.repos ?? [] }).map((copy) => [copy.ref, copy]));
      // Show the cards as soon as the list is known; summaries and counts fill in after.
      const previous = state.data.get(computer)?.projects;
      for (const project of projects.values()) {
        const before = previous?.get(project.ref);
        if (before?.hydrated) Object.assign(project, { summaryLine: before.summaryLine, knows: before.knows, counts: before.counts });
        // The tree is the main store's: another store's project has no files in it.
        project.files = project.main ? projectFiles(tree, project.name) : new Map();
      }
      state.data.set(computer, { projects, tree, at: Date.now() });
      // A project opened before its computer was read: its page reads now.
      if (state.view === "detail" && (!copyAt(state.detail) || (state.detail.computer === computer && !previous))) openPage({ computer: state.detail.computer, name: state.detail.name, tab: state.tab });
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
    renderTabs();
    if (showLogin()) return;
    if (state.view !== "detail" || !state.detail) renderGrid();
    else if (shownTab() === "overview") renderDetail();
    else renderPane();
  }

  function showLogin() {
    const project = state.view === "detail" && copyAt(state.detail);
    const forge = project?.forge;
    const data = forge?.data;
    login.hidden = true;
    if (state.tab === "code" || (state.tab === "overview" && data?.reason !== "unknown-host") || !forge?.gitAccounts || !needsLogin(data, shown.hold().computer) || forge.dismissed) {
      delete login.dataset.key;
      login.replaceChildren();
      return false;
    }
    const at = shown.hold();
    const host = data.host;
    const key = JSON.stringify([at.key, data.repository, host, data.account?.id]);
    login.hidden = false;
    body.hidden = true;
    for (const pane of panes.values()) { pane.el.hidden = true; setOn(pane, false); }
    if (login.firstChild && login.dataset.key === key) return true;
    login.dataset.key = key;
    const here = () => state.visible && at.here() && login.dataset.key === key && store.can(at.computer, "gitAccounts");
    login.replaceChildren(signIn({ computer: at.computer, project: at.project, repository: data.repository, here,
      host: { ...host, saveToken: value => connectProjectHost(at.computer, at.project, host, data.directory, value) },
      cancel() { project.forge.dismissed = true; render(); },
      done() {
        project.forge = null;
        void ctx.loadForge({ force: true });
        void ctx.loadIssues({ force: true });
      },
    }));
    return true;
  }

  /** The tab whose page is on screen. Until the project is known that is the overview, which says so: never another project's. */
  const shownTab = () => (state.view === "detail" && copyAt(state.detail) ? state.tab : "overview");
  /** A tab's page reads only while it is on screen. */
  function setOn(pane, on) {
    if (pane.on === on) return;
    pane.on = on;
    if (on) pane.handle.show(); else pane.handle.hide();
  }

  function renderTabs() {
    const open = state.view === "detail" && Boolean(state.detail);
    if (tabBar.hidden === open) tabBar.hidden = !open;
    const page = shownTab();
    if (body.hidden !== (page !== "overview")) body.hidden = page !== "overview";
    for (const [id, pane] of panes) {
      if (id === page) continue; // renderPane shows it, once it knows which project it is about
      if (!pane.el.hidden) pane.el.hidden = true;
      setOn(pane, false);
    }
    if (!open) return;

    const forge = copyAt(state.detail)?.forge;
    const pulls = forge?.data?.pulls?.length;
    patchChildren(tabRow, TABS.map(([id, label]) => {
      if (forge?.gitAccounts && forge.data.host?.kind) {
        const info = words(forge.data.host);
        if (id === "pulls") label = capitalize(info.request.plural);
        if (id === "checks" && info.checks.one === "pipeline") label = info.checks.heading;
      } else if (id === "pulls" && forge?.gitAccounts && forge.data?.reason === "unknown-host") label = "Requests";
      const button = el("button", `segment${id === page ? " selected" : ""}`, label);
      button.type = "button";
      button.dataset.tab = id;
      markTab(button, { ids, id, on: id === page });
      if (id === "pulls" && pulls) button.append(el("span", "pj-count", String(pulls)));
      button.addEventListener("click", () => openTab(id));
      return { key: id, node: button };
    }));
  }

  function openTab(id) {
    state.tab = id;
    panes.get(id)?.handle?.home?.();
    render();
    tabRow.querySelector(`[data-tab="${id}"]`)?.focus();
  }

  /** The open tab other than Overview, told which project and computer it is about. */
  function renderPane() {
    const pane = panes.get(state.tab);
    if (!pane.handle) {
      const node = pane.el;
      pane.handle = state.tab === "code" ? mountCode(node, { scoped: true }) : state.tab === "pulls" ? mountTrains(node, { scoped: true }) : mountChecks(node, ctx);
    }
    const project = copyAt(state.detail);
    // It is told its project before it is shown: showing it starts its reads.
    if (state.tab === "checks") pane.handle.render(project);
    else {
      const copies = copiesOf(state.detail);
      const rows = (sessionsByKey().get(project.key) ?? []).map((row) => {
        const copy = copies.find((one) => one.computer === row.computer);
        return copy ? { ...row, place: placeOfCopy(copy) } : row;
      });
      pane.handle.open({ ...placeOfCopy(project), forge: project.forge, rows });
    }
    if (pane.el.hidden) pane.el.hidden = false;
    setOn(pane, true);
  }

  // The header keeps its nodes while what they show is the same: a read finishing must not take the filter being typed.
  const drawHeader = (nodes) => patchChildren(header, nodes.map((node, index) => ({ key: `${state.view}:${index}`, node, data: shown.hold().key })));

  function renderHeader() {
    if (state.view === "detail" && state.detail) {
      const back = el("button", "pj-back", "\u2039 Projects");
      back.addEventListener("click", () => { state.view = "grid"; state.detail = null; render(); });
      const title = el("h1", "pj-title", state.detail.name);
      const copies = copiesOf(state.detail);
      const here = copyAt(state.detail);
      const storeName = here?.store.title ? el("span", "pj-store", here.store.title) : "";
      if (storeName) storeName.title = "The store it belongs to";
      // Where its folder, branch and pull requests are read: one of the computers it is checked out on.
      const host = el("span", "pj-copies");
      host.setAttribute("role", "group");
      host.setAttribute("aria-label", "Computer");
      for (const copy of copies.filter((one) => one.directory)) {
        const on = copy.computer === state.detail.computer;
        const button = el("button", `pj-host${on ? " selected" : ""}`, copy.computer);
        button.type = "button";
        button.style.setProperty("--host-color", hostColor(copy.computer));
        button.setAttribute("aria-pressed", String(on));
        button.addEventListener("click", () => openPage({ computer: copy.computer, ref: copy.ref, name: copy.name }));
        host.append(button);
      }
      const spacer = el("span", "pj-spacer");
      const launch = el("button", "pj-btn accent", "New agent");
      launch.addEventListener("click", shown.action(at => openLaunchSheet({ ...at, title: `New agent in ${at.project}` })));
      const line = el("span", "pj-line", copies.find((copy) => copy.summaryLine)?.summaryLine ?? "");
      const git = here?.forge;
      if (git?.gitAccounts && git.data.host?.kind && knownHosts().size > 1) {
        const icon = hostMark(git.data.host.kind, 16);
        icon.title = git.data.host.domain;
        title.append(" ", icon);
      }
      const start = [back, title, ...(storeName ? [storeName] : []), line, spacer, ...(host.childElementCount ? [host] : [])];
      const folder = here?.directory;
      const shellBtn = el("button", "pj-btn", "Shell");
      shellBtn.disabled = !folder;
      shellBtn.title = folder ? `A shell in ${folder}` : "This computer has no folder of the project.";
      shellBtn.addEventListener("click", () => { const { computer } = state.detail; showSection("agents"); sectionHandle("agents")?.openShell?.(computer, folder); });
      const knobsBtn = el("button", "pj-btn", "Knobs");
      knobsBtn.addEventListener("click", () => openKnobs(state.detail));
      // Ask phren about this project from its memory, without tools.
      const chat = el("button", "pj-btn", "Quick chat");
      chat.addEventListener("click", shown.action(at => openLaunchSheet({ ...at, chat: true, title: `Quick chat about ${at.project}` })));
      // Knobs are a file of the main store: under another store's project they would be its namesake's.
      drawHeader([...start, ...(here && !here.main ? [] : [knobsBtn]), shellBtn, chat, launch]);
      return;
    }
    const title = el("h1", "pj-title", "Projects");
    const total = new Set(allCopies().map((copy) => copy.key)).size;
    const count = el("span", "pj-line", total ? String(total) : "");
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
  const copyAt = (detail) => detail && state.data.get(detail.computer)?.projects.get(detail.ref);
  /** The copy the page shows, for its actions, rows and answers. */
  const shown = shownPlace(() => {
    const copy = copyAt(state.detail);
    return copy ? placeOfCopy(copy) : { computer: state.detail?.computer, project: state.detail?.ref };
  });
  /** Every computer's copy of the project `detail` shows. */
  function copiesOf(detail) {
    const copies = allCopies();
    const key = copyAt(detail)?.key;
    return key ? copies.filter((copy) => copy.key === key) : [];
  }
  const projectList = () => { const copies = allCopies(); return mergeProjects(copies, sessionsByKey(copies)); };
  /**
   * One project's page: by its `key` from the list, else by the name an agent's folder or a pull request
   * gives. With a computer it opens there when it is checked out there, else where it is worked on.
   */
  function openPage({ computer, name, key, ref, tab }) {
    const copies = allCopies();
    const wanted = key ?? (ref && copies.find((copy) => copy.computer === computer && copy.ref === ref)?.key) ?? projectKeyOf(copies, computer, { project: name, inside: insideCheckout });
    const project = projectList().find((one) => one.key === wanted);
    const asked = project?.copies.find((copy) => copy.computer === computer);
    const copy = asked && (ref || asked.directory) ? asked : project ? mainCopy(project) : null;
    // Another computer's copy of the same project keeps the tab; another project starts at its overview.
    const same = state.view === "detail" && wanted && copyAt(state.detail)?.key === wanted;
    state.tab = tab ?? (same ? state.tab : "overview");
    state.view = "detail";
    state.detail = copy ? { computer: copy.computer, ref: copy.ref, name: copy.name } : { computer, ref: name, name };
    state.todayOpen.clear();
    state.issuesOpen = false;
    ctx.loadDetailFiles();
    ctx.loadForge();
    void ctx.loadToday();
    void ctx.loadIssues();
    render();
  }

  const ctx = { state, body, shown, copyAt, copiesOf, projectList, sessionsByKey, computerMarks, open: openPage, onlineComputers, openInAgents, loadComputer, render, renderDetail: render };
  ctx.sheets = createSheets();
  Object.assign(ctx, createDialogs(ctx));
  Object.assign(ctx, createForge(ctx), createToday(ctx), createIssues(ctx));
  ctx.detail = createDetail(ctx);
  Object.assign(ctx, ctx.detail, { renderDetail: render });
  const { renderGrid } = createGrid(ctx);
  const { renderDetail } = ctx.detail;
  const { loadToday, loadIssues, scheduleMidnight, stopMidnight } = ctx;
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
    hide() { state.visible = false; login.replaceChildren(); delete login.dataset.key; stopMidnight(); for (const pane of panes.values()) setOn(pane, false); },
    /** Every project loaded so far, each once (⌘K lists them), with the computer whose copy of its store answers for it. */
    projects() {
      return projectList().map((p) => {
        const copy = p.copies.find((one) => one.main) ?? p.copies[0];
        return { computer: copy.computer, name: p.name, key: p.key, storeId: copy.storeId, store: state.stores > 1 ? p.store : "", lastSeen: p.last };
      });
    },
    /** Load the online computers not loaded yet; resolves once those reads finish. */
    load() {
      return Promise.all(onlineComputers().filter((c) => !state.data.has(c.computer)).map((c) => loadComputer(c.computer)));
    },
    /** Open one project's page. */
    open: openPage,
    /** A pull request's or branch's runs on its project's Checks tab; false when no store has the project. */
    openChecks(scope) {
      if (!projectKeyOf(allCopies(), scope.computer, { project: scope.project, inside: insideCheckout })) return false;
      showSection("projects");
      openPage({ computer: scope.computer, name: scope.project, tab: "checks" });
      panes.get("checks")?.handle?.openRuns(scope);
      return true;
    },
    destroy() { for (const pane of panes.values()) pane.handle?.destroy?.(); paint.cancel(); unsubscribe(); closeSheet(); },
  };
}
