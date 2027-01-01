import { words } from "../../git-words.js";
import { stableOrder } from "../refresh.js";
import { el } from "../../dom.js";
import { rowShell, age, rowCache, setText } from "./rows.js";
import { checksWord, hostTerms, pullStanding } from "../../git-review.js";
import { createPullsFeed } from "../../shell/project-pulls.js";
import { countOf } from "../../text.js";

export const PULLS_SHOWN = 8;

const REVIEW = { APPROVED: "Approved", CHANGES_REQUESTED: "Changes requested", REVIEW_REQUIRED: "Review required" };

/** Which group a request sorts in: 0 conflicts, 1 changes requested, 2 failing checks, 3 ready to merge, 4 the rest. */
export function pullRank(row) {
  if (row.conflicts) return 0;
  if (row.review === "CHANGES_REQUESTED") return 1;
  if (row.checks === "failing") return 2;
  if (row.review === "APPROVED" && row.checks === "passing" && !row.draft) return 3;
  return 4;
}

/** Ranks 0 to 3 are the ones that need someone. */
export const needsAction = (row) => row.rank < 4;

/**
 * One row per open request across every project the feeds answered: the same
 * repository seen from several computers (same host, repository and number)
 * counts once, taking the richer read. Sorted by `pullRank`, newest first
 * within a rank.
 */
export function inboxRows(reads) {
  const byKey = new Map();
  for (const { computer, project, directory, data, at = 0, stale = false } of reads) {
    const host = data?.host ?? null;
    // The repository is its web address, else domain + remote + project: never the domain alone.
    const repo = String(host?.webUrl || (host?.domain ? `${host.domain}/${host.remote ?? ""}/${project}` : `${computer}/${project}`)).toLowerCase().replace(/\/+$/, "").replace(/\.git$/, "");
    const viewer = String(data?.account?.user ?? "").toLowerCase();
    const current = data?.current && typeof data.current.number === "number" ? data.current : null;
    for (const listed of Array.isArray(data?.pulls) ? data.pulls : []) {
      if (typeof listed?.number !== "number") continue;
      // The checked-out branch's own request is read in full; the list is thinner.
      const pull = current && current.number === listed.number ? { ...listed, ...current } : listed;
      const row = {
        key: `${repo}#${pull.number}`, computer, project, directory, host, accountId: data.account?.id, terms: hostTerms(host),
        number: pull.number, title: String(pull.title ?? ""), author: String(pull.author ?? ""), url: String(pull.url ?? ""),
        checks: CHECKS.has(pull.checks) ? pull.checks : "", review: pull.reviewDecision ?? "", mergeState: pull.mergeState ?? "",
        conflicts: pull.conflicts === true || pull.mergeState === "DIRTY", behind: pull.mergeState === "BEHIND",
        draft: pull.draft === true || pull.mergeState === "DRAFT", comments: Number(pull.comments) || 0,
        updated: String(pull.updated ?? ""), pipeline: words(host).checks.one === "pipeline",
        standing: pullStanding(pull), stale, at, mine: !!viewer && String(pull.author ?? "").toLowerCase() === viewer,
      };
      // A read that may be out of date is listed but never counted as needing you.
      row.rank = stale ? 5 : pullRank(row);
      const seen = byKey.get(row.key);
      if (!seen || better(row, seen)) byKey.set(row.key, row);
    }
  }
  const time = (row) => Date.parse(row.updated) || 0;
  return [...byKey.values()].sort((a, b) => a.rank - b.rank || time(b) - time(a) || b.number - a.number);
}

// How much one read says about a request, to pick between copies of the same one.
const detail = (row) => (row.checks ? 1 : 0) + (row.review ? 1 : 0) + (row.mergeState ? 1 : 0) + (row.draft ? 1 : 0) + (row.comments > 0 ? 1 : 0);
// Copies of one request: a current read over a stale one, then the fuller read, then the fresher.
const better = (a, b) => (a.stale ? 1 : 0) < (b.stale ? 1 : 0) || (a.stale === b.stale && (detail(a) > detail(b) || (detail(a) === detail(b) && a.at > b.at)));
const CHECKS = new Set(["failing", "pending", "passing"]);

/** What the card calls its requests: "pull requests", "merge requests" (every host GitLab) or both. */
export function inboxWords(rows) {
  const longs = new Set(rows.map((row) => row.terms.long));
  if (longs.size === 1) {
    const { plural, shortPlural } = words(rows[0].host).request;
    return { plural, short: shortPlural };
  }
  return { plural: "pull and merge requests", short: "requests" };
}

const capital = (text) => text[0].toUpperCase() + text.slice(1);

export function createPulls({ hosts, renderChecks, changed, block, computers, openProject, isVisible, active, ready, now = () => Date.now() }) {
  let result = { pulls: [], loading: false, failed: false, unread: 0, unreadComputers: 0 };
  let expanded = false;
  let timer = null;
  let order = stableOrder();
  /** Read everything now; a refresh somebody asked for also sorts anew. */
  const reread = () => feed.read({ force: true }).then(() => { order = stableOrder(); render(); });
  const feed = createPullsFeed({
    computers, active, ready,
    onUpdate(update) {
      result = update;
      changed(update.loading);
    },
    canRead: () => isVisible() && document.visibilityState !== "hidden",
    now,
  });
  // The card's foot (built when first needed): what could not be read, and a Refresh that forces one round.
  let footer = null;
  function foot() {
    if (footer) return footer;
    const node = el("div", "home-pulls-foot");
    const note = el("span", "home-pulls-note");
    note.setAttribute("role", "status");
    const refresh = el("button", "home-pulls-refresh", "Refresh");
    refresh.type = "button";
    refresh.title = "Read every project's requests now";
    refresh.addEventListener("click", () => { void reread(); render(); });
    node.append(note, refresh);
    footer = { node, note, refresh };
    return footer;
  }
  function paintFoot(text) {
    const { node, note, refresh } = foot();
    setText(note, text);
    const busy = feed.busy();
    if (refresh.disabled !== busy) refresh.disabled = busy;
    setText(refresh, busy ? "Refreshing\u2026" : "Refresh");
    return node;
  }

  function row(item) {
    const shell = rowShell({ tone: item.rank < 3 ? "failed" : item.rank === 3 ? "done" : undefined, sub: undefined });
    shell.button.classList.add("home-pull");
    hosts?.mark(shell.button, item.host);
    if (item.stale) { shell.button.classList.add("stale"); shell.button.title = "This computer could not be read just now; showing what it said earlier."; }
    shell.button.dataset.key = item.key;
    shell.title.textContent = `${item.terms.ref}${item.number} ${item.title}`;
    shell.title.title = [item.standing, item.comments ? countOf(item.comments, "comment") : "", item.url].filter(Boolean).join(" · ");
    const meta = el("span", "home-row-meta home-pull-meta");
    const project = el("span", "home-project", item.project);
    project.title = `${item.project} · ${item.computer}`;
    meta.append(project);
    if (item.author) meta.append(el("span", `home-pull-author${item.mine ? " mine" : ""}`, item.mine ? "you" : `@${item.author}`));
    const word = checksWord(item.checks, words(item.host).checks.status);
    if (word) meta.append(el("span", `home-pull-checks ${item.checks}`, word));
    if (REVIEW[item.review]) meta.append(el("span", `home-pull-chip review-${item.review.toLowerCase()}`, REVIEW[item.review]));
    if (item.conflicts) meta.append(el("span", "home-pull-chip conflicts", "Conflicts"));
    else if (item.behind) meta.append(el("span", "home-pull-chip behind", "Behind"));
    if (item.draft) meta.append(el("span", "home-pull-chip draft", "Draft"));
    const when = age(item.updated);
    if (when) meta.append(el("span", "home-age", when));
    shell.button.append(meta);
    shell.button.addEventListener("click", () => { if (isVisible() && shell.button.isConnected) openProject(item); });
    return shell.button;
  }

  const cache = rowCache();
  function render() {
    const scope = block("pulls");
    if (!scope) return;
    hosts?.update(result.pulls);
    hosts?.renderIssues();
    renderChecks?.();
    const rows = order(inboxRows(result.pulls), (item) => item.key).filter(row => !hosts || hosts.include(row.host));
    // Rows keep their place only within their group: one that needs you never lands below the rest,
    // and a failed refresh still ranks stale answers below current ones.
    rows.sort((a, b) => Number(a.stale) - Number(b.stale) || a.rank - b.rank);
    const words = inboxWords(rows.length ? rows : [{ host: hosts?.single, terms: hostTerms(hosts?.single) }]);
    const loadingOnly = result.loading && !rows.length;
    const hidden = !(hosts?.mixed || rows.length || loadingOnly || result.failed);
    scope.classList.toggle?.("awaiting-work", loadingOnly);
    if (scope.hidden !== hidden) scope.hidden = hidden;
    setText(scope.querySelector(".pulls-title"), hosts?.mixed ? "Requests" : capital(words.plural));
    setText(scope.querySelector(".count"), rows.length ? String(rows.length) : "");
    const list = scope.querySelector(".home-list");
    if (!rows.length) {
      if (hosts?.mixed && !result.loading) {
        cache.place(list, [el("div", "home-empty", "No open requests."), paintFoot("")]);
        return;
      }
      const note = (text, tone = "") => cache.get("note", text, () => el("div", `home-empty${tone}`, text));
      cache.place(list, result.failed ? [note(`Could not read ${words.plural} from your computers.`, " danger"), paintFoot("")] : [note(`Reading ${words.plural}\u2026`)]);
      return;
    }
    const shown = expanded ? rows : rows.slice(0, PULLS_SHOWN);
    const nodes = shown.map((item) => cache.get(item.key, JSON.stringify([{ ...item, mixed: hosts?.mixed, at: 0 }, age(item.updated)]), () => row(item)));
    if (rows.length > PULLS_SHOWN) {
      const text = expanded ? "Show fewer" : `Show all ${rows.length} ${words.short}`;
      nodes.push(cache.get("more", text, () => {
        const more = el("button", "home-more", text);
        more.type = "button";
        more.addEventListener("click", () => { expanded = !expanded; render(); });
        return more;
      }));
    }
    const lost = [result.unread ? countOf(result.unread, "project") : "", result.unreadComputers ? countOf(result.unreadComputers, "computer") : ""].filter(Boolean).join(" and ");
    nodes.push(paintFoot(lost ? `Couldn\u2019t read ${lost}` : ""));
    cache.place(list, nodes);
  }

  function schedule() {
    clearTimeout(timer);
    // Past the cadence a project is read at, so the round finds it due: 5 minutes focused, 15 without focus.
    timer = setTimeout(() => { void feed.read().then(() => { if (timer !== null) schedule(); }); }, feed.nextIn() + 1000);
  }
  const onVisibility = () => { if (isVisible() && document.visibilityState !== "hidden") void feed.read(); };
  const onFocus = () => { if (isVisible()) { void feed.read(); schedule(); } };

  return {
    render,
    /** Home's online computers changed (or Home opened): read what is missing or stale. */
    update() { if (isVisible()) void feed.read(); },
    /** One forced round; resolves when it ends. */
    reload() { return reread(); },
    show() {
      document.addEventListener("visibilitychange", onVisibility);
      globalThis.window?.addEventListener?.("focus", onFocus);
      void feed.read();
      schedule();
      render();
    },
    hide() {
      clearTimeout(timer);
      timer = null;
      document.removeEventListener("visibilitychange", onVisibility);
      globalThis.window?.removeEventListener?.("focus", onFocus);
    },
  };
}
