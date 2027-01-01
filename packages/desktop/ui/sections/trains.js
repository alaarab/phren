import { words } from "../git-words.js";
import { dispatches, repositories } from "../shell/resources.js";
import { el } from "../dom.js";
// Trains: release trains. Groups the open PRs waiting to ship per repository,
// along with the head commit's checks, the integrator for that computer and the
// owner's release authority. Merge and Publish appear only where the policy is
// ask-first; pressing one confirms the action through the Hook.
import { hookGet, hookPost } from "../api.js";
import { placeKey, shownPlace } from "../shell/place.js";
import { belongsTo, releaseSource, sameRepository } from "../shell/repository.js";
import { projectOf, sessions, store } from "../shell/store.js";
import { openReview, reviewLabel } from "./review-request.js";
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
  const match = /\/(?:pulls?|merge_requests)\/(\d+)/.exec(String(url ?? ""));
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
 * `open({ computer, store, project, forge, rows })` says which project, `forge` being its checkout's own read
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
    review: null,            // the request being reviewed, over the list
    returns: new Map(),      // computer -> returned requests with their sources
    pulls: new Map(),        // checkout -> { source, pulls, current, error }
    authority: new Map(),    // computer -> { source, byProject: Map, list }
    integrators: new Map(),  // computer -> Integrator | null
    selected: null,
    confirm: null,           // { groupKey, prKey, action, source, what, status, note }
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
      const returned = [];
      for (const receipt of Array.isArray(body?.dispatches) ? body.dispatches : []) {
        if (!Array.isArray(receipt.returned?.prs)) continue;
        for (const raw of receipt.returned.prs) {
          if (!raw || typeof raw !== "object") continue;
          const source = releaseSource({ computer, project: receipt.project, store: receipt.store }, { remote: raw.url || raw.repo });
          if (source?.project) returned.push({ source, raw, worker: receipt.label || receipt.project || receipt.id });
        }
      }
      state.returns.set(computer, returned);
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

  const pullTargets = new Map(); // checkout -> { at, target }, from the latest overview
  const readPulls = reader(async (key) => {
    const { at, target, cwd } = pullTargets.get(key);
    try {
      const [body, registry] = await Promise.all([
        hookPost(at.computer, "/v1/git/pulls", { target }),
        repositories.read(at.computer).catch(() => null),
      ]);
      // Only the Hook knows which registered package owns this session below the Git root.
      const project = (registry?.repos ?? []).find(repo => repo.sessionProjects?.[cwd])?.sessionProjects[cwd];
      state.pulls.set(key, {
        available: body?.available === true,
        pulls: Array.isArray(body?.pulls) ? body.pulls : [],
        host: body?.host, current: body?.current ?? null, source: releaseSource(project ? { ...at, project } : at, body), known: !!project, error: "",
      });
    } catch (err) {
      const last = state.pulls.get(key);
      if (last?.available) last.error = err?.message || String(err);
      else state.pulls.set(key, { available: false, pulls: [], current: null, error: err?.message || String(err) });
    }
  });

  /** The agents whose checkouts are read: every one, or the project's own. */
  const agentRows = () => (scoped ? state.scope?.rows ?? [] : sessions()).filter((row) => isOnline(row.computer));
  const place = (row) => row.place ?? { computer: row.computer, project: projectOf(row.child) };
  const pullsKey = (row) => JSON.stringify([placeKey(place(row)), row.child.cwd ?? row.child.id]);

  function loadPulls() {
    const keys = new Set();
    for (const row of agentRows()) {
      const key = pullsKey(row);
      if (keys.has(key)) continue;
      keys.add(key);
      pullTargets.set(key, { at: place(row), target: row.child.target, cwd: row.child.cwd });
    }
    return readPulls([...keys]);
  }

  async function poll() {
    // Older Hooks and dispatch receipts may give only a branch. It cannot identify a commit across reads.
    if (state.confirm && !state.confirm.headSha) state.confirm = null;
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
  function scopedRepo(groups, heads) {
    const { source, data } = state.scope.forge ?? {};
    if (!source) return [];
    const one = groupFor(source, source.project);
    addPulls(one, data, heads);
    // Prefer the selected checkout. A second answer can supply another request, never parts of this one.
    const local = (group) => Number(group.computer === source.computer);
    for (const group of groups.sort((a, b) => local(b) - local(a))) {
      if (!sameRepository(source, group.source)) continue;
      for (const [key, pr] of group.prs) {
        const own = one.prs.get(key);
        if (!own) one.prs.set(key, pr);
      }
    }
    return [one];
  }

  function authorityFor({ computer, project }, known) {
    const policy = state.authority.get(computer);
    if (!policy) return null;
    const entry = policy.byProject.get(project);
    if (entry && known) return entry;
    return known ? { project, listed: false, go: [...RELEASE_ACTIONS], ask: [] }
      : { project, listed: false, go: [], ask: [...RELEASE_ACTIONS] };
  }

  // One head per hosted request for this redraw. Once two answers disagree, no later answer can settle it.
  const headKey = (source, number) => JSON.stringify([source.host, source.path, number]);
  function noteHead(heads, source, number, sha) {
    if (!sha) return;
    const key = headKey(source, number);
    heads.set(key, heads.has(key) && heads.get(key) !== sha ? null : sha);
  }

  function mergePr(group, key, data, heads) {
    if (!key) return null;
    let pr = group.prs.get(key);
    if (!pr) {
      pr = { key, from: group.source, number: data.number ?? null, title: "", branch: "", url: "", worker: "", author: "",
        draft: false, state: "", updated: "", checks: null, tests: "" };
      group.prs.set(key, pr);
    }
    pr.known = group.known;
    if (data.number != null) pr.number = data.number;
    if (data.title) pr.title = data.title;
    if (data.head || data.branch) pr.branch = data.head || data.branch;
    noteHead(heads, group.source, pr.number, data.headSha);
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

  function groupFor(source, repo, known = true) {
    return { source, known, key: source.key, computer: source.computer, project: source.project, repo, prs: new Map() };
  }

  function addPulls(group, { pulls, current, host }, heads) {
    group.host = host;
    for (const pull of pulls ?? []) {
      if (pull?.number == null || !belongsTo(group.source, pull)) continue;
      const pr = mergePr(group, `#${pull.number}`, pull, heads);
      if (current?.number === pull.number && belongsTo(group.source, current)) {
        pr.checks = normalizeChecks(current.checks) ?? pr.checks;
        noteHead(heads, group.source, pr.number, current.headSha);
      }
    }
  }

  function buildRepos() {
    const heads = new Map();
    const groups = new Map();
    function ensure(source, label, known = true) {
      if (!groups.has(source.key)) groups.set(source.key, groupFor(source, label, known));
      const group = groups.get(source.key);
      group.known &&= known;
      return group;
    }
    for (const [computer, list] of state.returns) {
      if (!isOnline(computer)) continue;
      for (const { source, raw, worker } of list) {
        const number = prNumber(raw.url);
        if (number == null) continue;
        mergePr(ensure(source, source.path), `#${number}`, { ...raw, number, worker }, heads);
      }
    }
    for (const row of agentRows()) {
      const entry = state.pulls.get(pullsKey(row));
      if (entry?.available && entry.source) addPulls(ensure(entry.source, entry.source.project, entry.known), entry, heads);
    }

    const all = [...groups.values()];
    const list = scoped ? (state.scope ? scopedRepo(all, heads) : []) : all;
    for (const group of list) {
      for (const pr of group.prs.values()) {
        pr.authority = authorityFor(pr.from, pr.known);
        pr.headSha = heads.get(headKey(pr.from, pr.number));
        pr.target = JSON.stringify([pr.from.key, pr.number, pr.branch, pr.headSha]);
      }
      group.integrator = state.integrators.get(group.computer) ?? null;
      group.authority = authorityFor(group.source, group.known);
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
    // The host is said only where the same path stands on another one too.
    if (repos.some((other) => other.source.path === group.source.path && other.source.host !== group.source.host)) meta.append(el("span", "trains-row-host", group.source.host));
    main.append(meta);
    row.append(main, el("span", "trains-row-count", String(group.prs.size)));
    row.addEventListener("click", () => select(group.key));
    return row;
  }

  function renderRepos() {
    if (!repos.length) {
      const text = !onlineComputers().length ? "No computer online."
        : state.error || (state.settled ? `No open ${words(state.scope?.forge?.data?.host).request.plural} waiting.` : "Loading\u2026");
      patchChildren(reposEl, [{ key: "empty", node: el("div", "trains-empty", text) }]);
      return;
    }
    const head = el("div", "trains-group");
    head.append(el("span", "trains-group-label", "Repositories"), el("span", "trains-group-count", String(repos.length)));
    patchChildren(reposEl, [{ key: "head", node: head }, ...repos.map((group) => ({ key: `repo:${group.key}`, node: repoRow(group) }))]);
  }

  function prRow(group, pr) {
    const forge = state.scope?.forge;
    const request = words(forge?.data?.host ?? group.host).request;
    const wrap = el("div", "trains-pr");
    const main = el("div", "trains-pr-main");
    const body = el("div", "trains-pr-main-body");
    const title = pr.url ? el("a", "trains-pr-title") : el("div", "trains-pr-title");
    if (pr.url) { title.href = pr.url; title.target = "_blank"; title.rel = "noopener noreferrer"; }
    if (pr.number != null) title.append(el("span", "trains-pr-number", `${request.ref}${pr.number} `));
    title.append(document.createTextNode(pr.title || pr.branch || pr.url || request.long));
    body.append(title);

    const meta = el("div", "trains-pr-meta");
    if (pr.branch) meta.append(el("span", "trains-pr-branch", pr.branch));
    if (pr.from.computer !== group.computer) meta.append(el("span", "trains-row-host", pr.from.computer));
    const who = pr.worker || pr.author;
    if (who) meta.append(el("span", "trains-pr-author", who));
    if (pr.draft) meta.append(el("span", "trains-chip", "draft"));
    if (pr.checks) {
      const chip = checksChip(pr.checks);
      if (forge?.data?.host?.kind && !pr.checks.counts) {
        chip.textContent = cap(pr.checks.state);
        main.append(chip);
      } else meta.append(chip);
    }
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
    main.prepend(body);

    const actions = el("div", "trains-pr-actions");
    for (const action of ["merge", "publish"]) {
      if (actionVerdict(pr, action) !== "ask") continue;
      const btn = el("button", "trains-btn accent", cap(action));
      const busy = state.confirm?.status === "saving" && state.confirm?.groupKey === group.key && state.confirm?.prKey === pr.target;
      btn.disabled = busy;
      btn.addEventListener("click", shown.action(() => { if (btn.isConnected) askConfirm(group, pr, action); }));
      actions.append(btn);
    }
    const review = reviewPlace(pr);
    if (review) {
      const waiting = forge.data.reviews?.[pr.number] ?? 0;
      if (waiting) actions.prepend(el("span", "trains-drafts", `${waiting} draft${waiting === 1 ? "" : "s"}`));
      const btn = el("button", "trains-btn", reviewLabel(waiting, !!forge.data.account?.user && pr.author?.toLowerCase() === forge.data.account.user.toLowerCase()));
      btn.addEventListener("click", shown.action(() => { if (btn.isConnected) startReview(review); }));
      actions.append(btn);
    }
    if (actions.childNodes.length) main.append(actions);
    wrap.append(main);
    if (state.confirm?.groupKey === group.key && state.confirm?.prKey === pr.target) wrap.append(inlineConfirm());
    return wrap;
  }

  /** Where a request of this project is reviewed: on the computer whose list names it. Null where that Hook cannot. */
  function reviewPlace(pr) {
    const { source, data } = state.scope?.forge ?? {};
    if (!scoped || !source || pr.number == null || typeof data?.remote !== "string" || pr.from.computer !== source.computer) return null;
    if (!(data.pulls ?? []).some((pull) => pull.number === pr.number) || store.can(source.computer, "requestReview") !== true) return null;
    return { computer: source.computer, project: source.project, remote: data.remote, number: pr.number, host: data.host };
  }
  function startReview(place) {
    endReview();
    detailEl.replaceChildren();
    const data = state.scope.forge.data;
    state.review = openReview(detailEl, place, { onClose: () => { endReview(); render(); },
      onCount: (count) => { data.reviews = { ...data.reviews, [place.number]: count }; } });
    detailEl.scrollTop = 0;
  }
  function endReview() { state.review?.destroy(); state.review = null; }

  function actionVerdict(pr, action) {
    if (!pr.authority) return null;
    return (pr.authority.ask ?? []).includes(action) ? "ask" : "go";
  }

  function renderDetail() {
    if (state.review) return; // the page of one request stands here until it is left
    const group = repos.find((g) => g.key === state.selected) ?? null;
    if (!group) {
      const forge = state.scope?.forge;
      const missing = forge?.missing ? "No checkout of this project on this computer."
        : forge?.loading || !forge ? "Reading the checkout…"
        : forge.data?.message || forge.error || "This checkout names no repository on a git host.";
      patchChildren(detailEl, [{ key: "empty", node: el("div", "trains-empty", scoped ? missing : "Select a repository.") }]);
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
    label.append(document.createTextNode(cap(words(group.host).request.plural)), el("span", "trains-section-count", String(group.prs.size)));
    const live = patchChildren(detailEl, [{ key: `head:${group.key}`, node: head }, { key: `prs:${group.key}`, node: section }]);
    const body = patchChildren(live.get(`prs:${group.key}`), [{ key: "label", node: label }, prs.length
      ? { key: "list", node: el("div", "trains-prs") }
      : { key: "none", node: el("div", "trains-note", `No open ${words(group.host).request.plural} for this repository.`) }]);
    // A row carries its own confirmation, so it is redrawn when that changes and left alone otherwise.
    if (prs.length) patchChildren(body.get("list"), prs.map((pr) => shown.hold().row(pr.target, prRow(group, pr), rowData(pr))));
  }

  /** What a row's buttons use and its text does not show. */
  const rowData = (pr) => [pr.authority?.ask, state.scope?.forge?.data?.reviews?.[pr.number], state.scope?.forge?.data?.account?.user];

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
      return [shown.hold().row(JSON.stringify([group.key, key, rows.map((pr) => pr.target)]), section, rows.map(rowData))];
    };
    // The host did not answer, or nobody is signed in to it: what others know stays, and the reason is said.
    const data = state.scope.forge?.data;
    const unread = data?.available === false ? data.message || "The requests of this checkout could not be read." : "";
    patchChildren(detailEl, [
      ...list("ready", "Ready to merge", ready),
      ...(prs.length && !unread ? [] : [{ key: "none", node: el("div", "trains-note", unread || (state.settled ? `No open ${words(data?.host).request.plural}.` : "Loading\u2026")) }]),
      // Who ships it and what needs a yes: said only where a computer knows one of the two.
      ...(group.authority || group.integrator ? [{ key: `head:${group.key}`, node: head }] : []),
      ...list("work", "In work", prs.filter((pr) => !ready.includes(pr))),
    ]);
  }

  function render() {
    repos = buildRepos();
    if (!repos.some((g) => g.key === state.selected)) { state.selected = repos[0]?.key ?? null; state.confirm = null; }
    if (state.confirm) {
      const group = repos.find((one) => one.key === state.confirm.groupKey);
      const match = group && [...group.prs.values()].find((pr) => pr.target === state.confirm.prKey);
      if (!match || actionVerdict(match, state.confirm.action) !== "ask") state.confirm = null;
    }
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

  let confirmationId = 0;
  function askConfirm(group, pr, action) {
    state.confirm = {
      id: ++confirmationId, groupKey: group.key, prKey: pr.target, action, source: pr.from, headSha: pr.headSha,
      what: `${repoBasename(pr.from.path)} ${words(state.scope?.forge?.data?.host ?? group.host).request.ref}${pr.number} ${pr.title || pr.branch}`.trim(),
      status: "idle", note: "",
    };
    renderDetail();
  }

  function inlineConfirm() {
    const box = el("div", "trains-inline");
    const confirm = state.confirm;
    const { host, path, project, computer } = confirm.source;
    if (!project) {
      box.append(el("div", "trains-inline-text", "Identify the project on this computer before confirming a release."));
      const close = el("button", "trains-btn ghost", "Cancel");
      close.addEventListener("click", () => { state.confirm = null; renderDetail(); });
      box.append(close);
      return box;
    }
    box.append(el("div", "trains-inline-text", `Allow ${confirm.action} for ${confirm.what}? This lets one agent dispatch ${confirm.action} in ${project} on ${computer} (${host}/${path}) within the next 30 minutes. Nothing is ${confirm.action === "merge" ? "merged" : "published"} by this button itself; the integrator does it.`));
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
    if (state.confirm?.id !== confirm.id || confirm.status === "saving") return;
    confirm.status = "saving";
    confirm.note = "Confirming…";
    renderDetail();
    try {
      const body = await hookPost(confirm.source.computer, "/v1/authority/confirm", { project: confirm.source.project, actions: [confirm.action] });
      const confirmation = body?.confirmation;
      confirm.status = "done";
      confirm.note = confirmation?.expiresAt
        ? `Confirmed until ${new Date(confirmation.expiresAt).toLocaleTimeString()}.` : "Confirmed.";
    } catch (err) {
      confirm.status = "failed";
      confirm.note = err?.message || "Could not confirm.";
    }
    if (state.confirm?.id === confirm.id) renderDetail();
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
      if (other) endReview();
      if (other || (scope.forge?.loading && !state.confirm?.headSha)) state.confirm = null;
      if (other && state.visible) void poll(); else render();
    },
    show() { state.visible = true; timer.start(); void poll(); },
    hide() { state.visible = false; timer.stop(); },
    destroy() { endReview(); paint.cancel(); timer.stop(); unsubscribe(); },
  };
}
