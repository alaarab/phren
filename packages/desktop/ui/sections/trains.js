import { dispatches } from "../shell/resources.js";
import { el } from "../dom.js";
// Trains: release trains. Groups the open PRs waiting to ship per repository,
// along with the head commit's checks, the integrator for that computer and the
// owner's release authority. Merge and Publish appear only where the policy is
// ask-first; pressing one confirms the action through the Hook.
import { hookGet, hookPost } from "../api.js";
import { placeKey, shownPlace } from "../shell/place.js";
import { repositoryOf, sameRepository } from "../shell/repository.js";
import { projectOf, sessions, store } from "../shell/store.js";
import { createPaint, createPoll, createReads, patchChildren, setText } from "./refresh.js";

const CSS_ID = "trains-css";
const POLL_MS = 15_000;
const RELEASE_ACTIONS = ["merge", "publish", "deploy", "app-store", "github-admin"];
const RC_RE = /release[_\s-]?candidate|(^|[^a-z0-9])rc([^a-z0-9]|$)/i;

function ensureCss() {
  if (document.getElementById(CSS_ID)) return;
  const link = document.createElement("link");
  link.id = CSS_ID;
  link.rel = "stylesheet";
  link.href = "./sections/trains.css";
  document.head.append(link);
}

/** A short age: "now", "5m", "3h", "2d". */
function age(iso) {
  const at = Date.parse(iso ?? "");
  if (!Number.isFinite(at)) return "";
  const seconds = Math.max(0, (Date.now() - at) / 1000);
  if (seconds < 45) return "now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

const repoBasename = (repo) => String(repo ?? "").split("/").filter(Boolean).pop() ?? "";

function prNumber(url) {
  const match = /\/pull\/(\d+)/.exec(String(url ?? ""));
  return match ? Number(match[1]) : null;
}

/** A single check's word: failing, pending or passing. */
function checkWord(value) {
  if (typeof value === "string") {
    const v = value.toLowerCase();
    if (["failing", "failure", "failed", "error", "timed_out", "cancelled"].includes(v)) return "failing";
    if (["passing", "success", "successful", "completed", "neutral", "skipped"].includes(v)) return "passing";
    return "pending";
  }
  if (value && typeof value === "object") {
    const conclusion = String(value.conclusion ?? "").toUpperCase();
    const state = String(value.state ?? "").toUpperCase();
    const status = String(value.status ?? "").toUpperCase();
    if (["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"].includes(conclusion)
      || ["FAILURE", "ERROR"].includes(state)) return "failing";
    if (state && !status) return state === "SUCCESS" ? "passing" : "pending";
    if (status && status !== "COMPLETED") return "pending";
    if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(conclusion)) return "passing";
    return "pending";
  }
  return "pending";
}

/**
 * A check rollup in the shape the Hook exposes (a single word on `current`) or
 * a richer one (an array or name map of checks). Returns `{ state, counts, rc }`
 * where `rc` names a release-candidate check when one is present, or null.
 */
function normalizeChecks(raw) {
  if (raw == null) return null;
  if (typeof raw === "string") {
    return { state: checkWord(raw), counts: null, rc: null };
  }
  const entries = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item && typeof item === "object") entries.push({ name: String(item.name ?? item.context ?? ""), value: item });
      else entries.push({ name: "", value: item });
    }
  } else if (typeof raw === "object") {
    for (const [name, value] of Object.entries(raw)) entries.push({ name, value });
  } else return null;
  if (!entries.length) return null;
  const counts = { passing: 0, failing: 0, pending: 0 };
  let rc = null;
  for (const { name, value } of entries) {
    const state = checkWord(value);
    counts[state] += 1;
    if (name && RC_RE.test(name)) rc = { name, state };
  }
  const state = counts.failing ? "failing" : counts.pending ? "pending" : "passing";
  return { state, counts, rc };
}

/**
 * Release trains. `scoped` is one project's own Pull requests tab: no list of repositories;
 * `open({ computer, store, project, git, rows })` says which project, `git` being its checkout's own read
 * (`/v1/projects/<name>/git`), so its pull requests stand here with no agent in it too, and `rows` its agents.
 */
export function mountTrains(container, { scoped = false } = {}) {
  ensureCss();
  container.innerHTML = `
    <div class="trains">
      <aside class="trains-repos">
        <div class="trains-repos-head">
          <span class="trains-title">Trains</span>
          <span class="trains-sub" data-sub></span>
        </div>
        <div class="trains-repos-list" data-repos></div>
      </aside>
      <section class="trains-detail" data-detail></section>
    </div>`;

  const subEl = container.querySelector("[data-sub]");
  const reposEl = container.querySelector("[data-repos]");
  const detailEl = container.querySelector("[data-detail]");

  container.querySelector(".trains").classList.toggle("scoped", scoped);

  const state = {
    scope: null,
    returns: new Map(),      // computer -> receipts[]
    pulls: new Map(),        // "computer\0project" -> { available, pulls, current, error }
    authority: new Map(),    // computer -> { source, byProject: Map, list }
    integrators: new Map(),  // computer -> Integrator | null
    selected: null,
    confirm: null,           // { groupKey, prKey, action, project, computer, status, note }
    visible: false,
    settled: false,          // every computer has answered (or failed) at least once
    error: "",
  };

  // What the list on screen is about: the project, or the repository picked on the page of all.
  const shown = shownPlace(() => (scoped ? state.scope : { project: state.selected }));
  const onlineComputers = () => (store.merged?.computers ?? []).filter((c) => c.state === "online").map((c) => c.computer);
  const isOnline = (computer) => (store.merged?.computers ?? []).some((c) => c.computer === computer && c.state === "online");

  // ---- data -----------------------------------------------------------

  // Reads go to every computer at once and each lands as it answers, one at a time per computer and
  // route. A failed read keeps the last answer; only a Hook without the route (404) has none.
  const paint = createPaint(render);
  const reader = (read) => createReads(async (computer) => { await read(computer); paint.schedule(); });

  const loadReturns = reader(async (computer) => {
    try {
      const body = await dispatches.read(computer);
      state.returns.set(computer, Array.isArray(body?.dispatches) ? body.dispatches : []);
    } catch (err) { if (err?.status === 404) state.returns.delete(computer); }
  });

  const loadAuthority = reader(async (computer) => {
    try {
      const body = await hookGet(computer, "/v1/authority");
      const list = Array.isArray(body?.projects) ? body.projects : [];
      state.authority.set(computer, { source: body?.source, list, byProject: new Map(list.map((p) => [p.project, p])) });
    } catch (err) { if (err?.status === 404) state.authority.delete(computer); }
  });

  const loadIntegrator = reader(async (computer) => {
    try {
      const body = await hookGet(computer, "/v1/conductor/integrator");
      state.integrators.set(computer, body?.integrator ?? null);
    } catch (err) { if (err?.status === 404) state.integrators.set(computer, null); }
  });

  const pullTargets = new Map(); // computer + project -> { computer, target }, from the latest overview
  const readPulls = reader(async (key) => {
    const { computer, target } = pullTargets.get(key);
    try {
      const body = await hookPost(computer, "/v1/git/pulls", { target });
      state.pulls.set(key, {
        available: body?.available === true,
        pulls: Array.isArray(body?.pulls) ? body.pulls : [],
        current: body?.current ?? null, webUrl: body?.host?.webUrl ?? "", error: "",
      });
    } catch (err) {
      const last = state.pulls.get(key);
      if (last?.available) last.error = err?.message || String(err);
      else state.pulls.set(key, { available: false, pulls: [], current: null, error: err?.message || String(err) });
    }
  });

  /** The agents whose checkouts are read: every one, or the project's own. */
  const agentRows = () => (scoped ? state.scope?.rows ?? [] : sessions()).filter((row) => isOnline(row.computer) && projectOf(row.child));
  const pullsKey = (row) => `${row.computer}\u0000${projectOf(row.child)}${scoped ? `\u0000${placeKey(state.scope)}` : ""}`;

  function loadPulls() {
    const keys = new Set();
    for (const row of agentRows()) {
      const key = pullsKey(row);
      if (keys.has(key)) continue;
      keys.add(key);
      pullTargets.set(key, { computer: row.computer, target: row.child.target });
    }
    return readPulls([...keys]);
  }

  async function poll() {
    const computers = onlineComputers();
    render();
    await Promise.all([loadReturns(computers), loadAuthority(computers), loadIntegrator(computers), loadPulls()]);
    if (computers.length) state.settled = true;
    paint.schedule();
    paint.flush();
  }

  // ---- grouping -------------------------------------------------------

  /**
   * The scope's one repository: what each computer knows of it in one list, the chosen computer's word first.
   * Only copies of the same repository count, never another one of the same name. Each request keeps the
   * computer that knows it: that one's rights say what may happen, and that one is asked.
   */
  function scopedRepo(groups) {
    const { computer, store: inStore, project, git } = state.scope;
    const own = { computer, project };
    const named = (group) => [group.project, repoBasename(group.repo)].some((name) => name?.toLowerCase() === project.toLowerCase());
    let id = repositoryOf(git?.host?.webUrl) ?? repositoryOf(git?.pulls?.[0]?.url);
    const mine = [];
    for (const group of [...groups].sort((a, b) => Number(b.computer === computer) - Number(a.computer === computer) || Number(b.agents) - Number(a.agents))) {
      const same = id && group.id ? sameRepository(id, group.id) : group.agents || (group.computer === computer && !inStore && named(group));
      if (!same) continue;
      id ??= group.id;
      mine.push(group);
    }
    const one = { key: shown.hold().key, computer, repo: mine.find((group) => group.repo.includes("/"))?.repo ?? project, project, prs: new Map() };
    for (const group of mine) for (const [key, pr] of group.prs) {
      const known = one.prs.get(key);
      if (!known) one.prs.set(key, { ...pr, from: group.computer === computer ? own : { computer: group.computer, project: group.project } });
      else for (const [field, value] of Object.entries(pr)) if (!known[field] && value) known[field] = value;
    }
    for (const pull of git?.available === false ? [] : git?.pulls ?? []) if (pull?.number != null) mergePr(one, `#${pull.number}`, pull).from = own;
    const current = git?.current;
    if (current?.number != null && one.prs.has(`#${current.number}`)) mergePr(one, `#${current.number}`, { number: current.number, checks: current.checks });
    return [one];
  }

  function authorityFor(computer, project, repo) {
    const policy = state.authority.get(computer);
    if (!policy) return null;
    const slug = project || repoBasename(repo);
    const entry = policy.byProject.get(slug) ?? policy.byProject.get(repoBasename(repo)) ?? null;
    if (entry) return entry;
    return { project: slug, listed: false, go: [...RELEASE_ACTIONS], ask: [] };
  }

  function mergePr(group, key, data) {
    if (!key) return null;
    let pr = group.prs.get(key);
    if (!pr) {
      pr = { key, number: data.number ?? null, title: "", branch: "", url: "", worker: "", author: "",
        draft: false, state: "", updated: "", checks: null, tests: "" };
      group.prs.set(key, pr);
    }
    if (data.number != null) pr.number = data.number;
    if (data.title) pr.title = data.title;
    if (data.branch || data.head) pr.branch = data.branch || data.head;
    if (data.url) pr.url = data.url;
    if (data.worker) pr.worker = data.worker;
    if (data.author) pr.author = data.author;
    if (data.draft != null) pr.draft = !!data.draft;
    if (data.state) pr.state = data.state;
    if (data.updated) pr.updated = data.updated;
    if (data.tests) pr.tests = data.tests;
    if (data.checks != null) pr.checks = normalizeChecks(data.checks) ?? pr.checks;
    return pr;
  }

  function buildRepos() {
    const groups = [];
    /** A computer's group for one repository. A name stands for it only while no address says otherwise. */
    const ensure = (computer, name, seed) => {
      const here = groups.filter((group) => group.computer === computer);
      const named = here.filter((group) => group.name === name.toLowerCase() && !(seed.id && group.id));
      let group = (seed.id && here.find((one) => sameRepository(one.id, seed.id))) || (named.length === 1 ? named[0] : null);
      if (!group) {
        group = { computer, name: name.toLowerCase(), id: null, repo: seed.repo || name, project: seed.project || name, agents: false, prs: new Map() };
        groups.push(group);
      } else {
        if (seed.repo && seed.repo.includes("/")) group.repo = seed.repo;
        if (seed.project) group.project = seed.project;
      }
      group.id ??= seed.id;
      return group;
    };

    for (const [computer, list] of state.returns) {
      if (!isOnline(computer)) continue;
      for (const receipt of list) {
        const prs = receipt.returned?.prs;
        if (!Array.isArray(prs) || !prs.length) continue;
        const project = String(receipt.project ?? "");
        for (const raw of prs) {
          if (!raw || typeof raw !== "object") continue;
          const repo = String(raw.repo ?? "");
          const name = repoBasename(repo) || project;
          if (!name) continue;
          const group = ensure(computer, name, { repo, project, id: repositoryOf(raw.url) ?? repositoryOf(repo) });
          const number = prNumber(raw.url);
          const prKey = number != null ? `#${number}` : (raw.url || raw.branch || "");
          mergePr(group, prKey, { number, branch: String(raw.branch ?? ""), url: String(raw.url ?? ""),
            worker: String(receipt.label || receipt.project || receipt.id || ""), tests: String(raw.tests ?? "") });
        }
      }
    }

    for (const row of agentRows()) {
      const project = projectOf(row.child);
      const entry = state.pulls.get(pullsKey(row));
      if (!entry?.available) continue;
      const group = ensure(row.computer, project, { repo: project, project, id: repositoryOf(entry.webUrl) ?? repositoryOf(entry.pulls[0]?.url) });
      group.agents = true;
      for (const pull of entry.pulls) if (pull && pull.number != null) mergePr(group, `#${pull.number}`, pull);
      const current = entry.current;
      if (current && current.number != null) {
        const pr = group.prs.get(`#${current.number}`);
        if (pr) pr.checks = normalizeChecks(current.checks) ?? pr.checks;
      }
    }

    for (const group of groups) group.key = `${group.computer}\u0000${group.id?.path ?? group.name}`;
    const list = scoped ? (state.scope ? scopedRepo(groups) : []) : groups;
    for (const group of list) {
      for (const pr of group.prs.values()) {
        pr.from ??= { computer: group.computer, project: group.project };
        pr.authority = authorityFor(pr.from.computer, pr.from.project, group.repo);
      }
      group.integrator = state.integrators.get(group.computer) ?? null;
      group.authority = authorityFor(group.computer, group.project, group.repo);
    }
    list.sort((a, b) => a.repo.localeCompare(b.repo));
    return list;
  }

  // ---- render ---------------------------------------------------------

  let repos = [];
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

  function worstChecks(group) {
    let seen = null;
    for (const pr of group.prs.values()) {
      if (!pr.checks) continue;
      if (pr.checks.state === "failing") return "failing";
      if (pr.checks.state === "pending") seen = "pending";
      else if (!seen) seen = "passing";
    }
    return seen;
  }

  function checksChip(checks) {
    const label = checks.counts
      ? [`${checks.counts.passing} pass`, checks.counts.failing ? `${checks.counts.failing} fail` : "",
        checks.counts.pending ? `${checks.counts.pending} pending` : ""].filter(Boolean).join(" · ")
      : (checks.state === "passing" ? "checks pass" : checks.state === "failing" ? "checks fail" : "checks pending");
    return el("span", `trains-chip ${checks.state}`, label);
  }

  function integratorLabel(group) {
    const it = group.integrator;
    if (!it) return "none set";
    const target = it.target ?? {};
    const session = String(target.session || "").replace(/^sess[-_]?/, "");
    const where = session || target.workspace || target.pane || "";
    return where ? `${it.computer || group.computer} · ${where}` : (it.computer || group.computer);
  }

  function authorityLine(group) {
    const wrap = el("div", "trains-authority");
    if (!group.authority) {
      wrap.append(el("span", "trains-note", `Release authority is not available on ${group.computer}.`));
      return wrap;
    }
    for (const action of RELEASE_ACTIONS) {
      const ask = (group.authority.ask ?? []).includes(action);
      wrap.append(el("span", `trains-chip ${ask ? "ask" : "go"}`, `${action}: ${ask ? "ask-first" : "autonomous"}`));
    }
    return wrap;
  }

  function repoRow(group) {
    const row = el("button", `trains-row${group.key === state.selected ? " selected" : ""}`);
    const main = el("div", "trains-row-main");
    main.append(el("div", "trains-row-title", group.repo));
    const meta = el("div", "trains-row-meta");
    const checks = worstChecks(group);
    if (checks) meta.append(el("span", `trains-chip ${checks}`, checks));
    meta.append(el("span", "trains-row-host", group.computer));
    main.append(meta);
    row.append(main, el("span", "trains-row-count", String(group.prs.size)));
    row.addEventListener("click", () => select(group.key));
    return row;
  }

  function renderRepos() {
    if (!repos.length) {
      const text = !onlineComputers().length ? "No computer online."
        : state.error || (state.settled ? "No open pull requests waiting." : "Loading\u2026");
      patchChildren(reposEl, [{ key: "empty", node: el("div", "trains-empty", text) }]);
      return;
    }
    const head = el("div", "trains-group");
    head.append(el("span", "trains-group-label", "Repositories"), el("span", "trains-group-count", String(repos.length)));
    patchChildren(reposEl, [{ key: "head", node: head }, ...repos.map((group) => ({ key: `repo:${group.key}`, node: repoRow(group) }))]);
  }

  function prRow(group, pr) {
    const wrap = el("div", "trains-pr");
    const main = el("div", "trains-pr-main");
    const body = el("div", "trains-pr-main-body");
    const title = pr.url ? el("a", "trains-pr-title") : el("div", "trains-pr-title");
    if (pr.url) { title.href = pr.url; title.target = "_blank"; title.rel = "noopener noreferrer"; }
    if (pr.number != null) title.append(el("span", "trains-pr-number", `#${pr.number} `));
    title.append(document.createTextNode(pr.title || pr.branch || pr.url || "Pull request"));
    body.append(title);

    const meta = el("div", "trains-pr-meta");
    if (pr.branch) meta.append(el("span", "trains-pr-branch", pr.branch));
    if (pr.from.computer !== group.computer) meta.append(el("span", "trains-row-host", pr.from.computer));
    const who = pr.worker || pr.author;
    if (who) meta.append(el("span", "trains-pr-author", who));
    if (pr.draft) meta.append(el("span", "trains-chip", "draft"));
    if (pr.checks) meta.append(checksChip(pr.checks));
    if (pr.checks?.rc) meta.append(el("span", "trains-chip rc", `RC ${pr.checks.rc.state}`));
    if (pr.tests) { const note = el("span", "trains-autonomous", pr.tests); note.title = pr.tests; meta.append(note); }
    const updated = age(pr.updated);
    if (updated) meta.append(el("span", "trains-pr-age", updated));
    for (const action of ["merge", "publish"]) {
      if (actionVerdict(pr, action) === "go") {
        meta.append(el("span", "trains-autonomous", action === "merge" ? "The integrator merges this" : "The integrator publishes this"));
      }
    }
    body.append(meta);
    main.append(body);

    const actions = el("div", "trains-pr-actions");
    for (const action of ["merge", "publish"]) {
      if (actionVerdict(pr, action) !== "ask") continue;
      const btn = el("button", "trains-btn accent", cap(action));
      const busy = state.confirm?.status === "saving" && state.confirm?.groupKey === group.key && state.confirm?.prKey === pr.key;
      btn.disabled = busy;
      btn.addEventListener("click", shown.action(() => askConfirm(group, pr, action)));
      actions.append(btn);
    }
    if (actions.childNodes.length) main.append(actions);
    wrap.append(main);
    if (state.confirm?.groupKey === group.key && state.confirm?.prKey === pr.key) wrap.append(inlineConfirm(group, pr));
    return wrap;
  }

  function actionVerdict(pr, action) {
    if (!pr.authority) return null;
    return (pr.authority.ask ?? []).includes(action) ? "ask" : "go";
  }

  function renderDetail() {
    const group = repos.find((g) => g.key === state.selected) ?? null;
    if (!group) {
      patchChildren(detailEl, [{ key: "empty", node: el("div", "trains-empty", "Select a repository.") }]);
      return;
    }

    const head = el("div", "trains-head");
    const top = el("div", "trains-head-top");
    top.append(el("div", "trains-head-title", scoped ? "Next version" : group.repo));
    head.append(top);
    const meta = el("div", "trains-head-meta");
    meta.append(el("span", "trains-meta-label", "on"), el("span", "trains-row-host", group.computer));
    if (group.project && !scoped) meta.append(el("span", "trains-row-repo mono", group.project));
    meta.append(el("span", "trains-meta-label", "integrator"), el("span", "trains-integrator", integratorLabel(group)));
    head.append(meta);
    head.append(authorityLine(group));

    const prs = [...group.prs.values()].sort((a, b) => (b.number ?? 0) - (a.number ?? 0));
    if (scoped) { renderScoped(group, head, prs); return; }
    const section = el("section");
    const label = el("h3", "trains-section-label");
    label.append(document.createTextNode("Pull requests"), el("span", "trains-section-count", String(group.prs.size)));
    const live = patchChildren(detailEl, [{ key: `head:${group.key}`, node: head }, { key: `prs:${group.key}`, node: section }]);
    const body = patchChildren(live.get(`prs:${group.key}`), [{ key: "label", node: label }, prs.length
      ? { key: "list", node: el("div", "trains-prs") }
      : { key: "none", node: el("div", "trains-note", "No open pull requests for this repository.") }]);
    // A row carries its own confirmation, so it is redrawn when that changes and left alone otherwise.
    if (prs.length) patchChildren(body.get("list"), prs.map((pr) => shown.hold().row(pr.key, prRow(group, pr), rowData(pr))));
  }

  /** What a row's buttons use and its text does not show. */
  const rowData = (pr) => [pr.key, pr.from, pr.authority?.project];

  /** A project's own pull requests: what can be merged, what the next version takes, what is still in work. */
  function renderScoped(group, head, prs) {
    const ready = prs.filter((pr) => !pr.draft && pr.checks?.state === "passing");
    const list = (key, title, rows) => {
      if (!rows.length) return [];
      const section = el("section", `trains-set ${key}`);
      const label = el("h3", "section-label", title);
      label.append(el("span", "count", String(rows.length)));
      const box = el("div", "trains-prs");
      box.append(...rows.map((pr) => prRow(group, pr)));
      section.append(label, box);
      return [shown.hold().row(key, section, rows.map(rowData))];
    };
    const unread = state.scope.git?.available === false ? state.scope.git.message : "";
    patchChildren(detailEl, [
      ...list("ready", "Ready to merge", ready),
      ...(prs.length ? [] : [{ key: "none", node: el("div", "trains-note", unread || (state.settled ? "No open pull requests." : "Loading\u2026")) }]),
      // Who ships it and what needs a yes: said only where a computer knows one of the two.
      ...(group.authority || group.integrator ? [{ key: `head:${group.key}`, node: head }] : []),
      ...list("work", "In work", prs.filter((pr) => !ready.includes(pr))),
    ]);
  }

  function render() {
    repos = buildRepos();
    if (!repos.some((g) => g.key === state.selected)) { state.selected = repos[0]?.key ?? null; state.confirm = null; }
    setText(subEl, onlineComputers().length
      ? `${repos.length} repositor${repos.length === 1 ? "y" : "ies"}` : "No computer online");
    renderRepos();
    renderDetail();
  }

  function select(key) {
    if (state.selected === key) return;
    state.selected = key;
    state.confirm = null;
    renderRepos();
    renderDetail();
  }

  // ---- actions --------------------------------------------------------

  function askConfirm(group, pr, action) {
    state.confirm = {
      groupKey: group.key, prKey: pr.key, action,
      project: pr.authority?.project ?? pr.from.project,
      computer: pr.from.computer, status: "idle", note: "",
    };
    renderDetail();
  }

  function inlineConfirm(group, pr) {
    const box = el("div", "trains-inline");
    const confirm = state.confirm;
    const what = `${group.repo}${pr.number != null ? ` #${pr.number}` : ""}${pr.title ? ` ${pr.title}` : pr.branch ? ` ${pr.branch}` : ""}`;
    box.append(el("div", "trains-inline-text", `Allow ${confirm.action} for ${what}? This lets one agent dispatch ${confirm.action} in ${confirm.project} on ${confirm.computer} within the next 30 minutes. Nothing is ${confirm.action === "merge" ? "merged" : "published"} by this button itself; the integrator does it.`));
    const actions = el("div", "trains-inline-actions");
    const go = el("button", "trains-btn accent", `Allow ${confirm.action}`);
    go.disabled = confirm.status === "saving";
    go.addEventListener("click", () => { void confirmAction(confirm); });
    const cancel = el("button", "trains-btn ghost", "Cancel");
    cancel.addEventListener("click", () => { state.confirm = null; renderDetail(); });
    actions.append(go, cancel);
    if (confirm.note) actions.append(el("span", `trains-inline-note ${confirm.status}`, confirm.note));
    box.append(actions);
    return box;
  }

  async function confirmAction(confirm) {
    if (state.confirm !== confirm || confirm.status === "saving") return;
    confirm.status = "saving";
    confirm.note = "Confirming…";
    renderDetail();
    try {
      const body = await hookPost(confirm.computer, "/v1/authority/confirm", { project: confirm.project, actions: [confirm.action] });
      const confirmation = body?.confirmation;
      confirm.status = "done";
      confirm.note = confirmation?.expiresAt
        ? `Confirmed until ${new Date(confirmation.expiresAt).toLocaleTimeString()}.` : "Confirmed.";
    } catch (err) {
      confirm.status = "failed";
      confirm.note = err?.message || "Could not confirm.";
    }
    if (state.confirm === confirm) renderDetail();
  }

  // ---- wiring ---------------------------------------------------------

  const timer = createPoll(poll, POLL_MS);

  // Overview frames arrive on every agent change; only a computer coming or going
  // needs a poll ahead of the timer.
  let onlineKey = "";
  const unsubscribe = store.subscribe(() => {
    const key = [...onlineComputers()].sort().join("\n");
    if (key === onlineKey) return;
    onlineKey = key;
    if (state.visible) void poll();
  });

  return {
    /** The project shown (its page's Pull requests tab). */
    open(scope) {
      const other = placeKey(state.scope) !== placeKey(scope);
      state.scope = scope;
      if (other) state.confirm = null;
      if (other && state.visible) void poll(); else render();
    },
    show() { state.visible = true; timer.start(); void poll(); },
    hide() { state.visible = false; timer.stop(); },
    destroy() { paint.cancel(); timer.stop(); unsubscribe(); },
  };
}
