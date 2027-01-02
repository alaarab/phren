import { words as hostWords } from "./git-words.js";
import { createLedger, reviewItem, readChanges } from './changes/review.js';
import { changeDraftKey, noteAt, noteCard, noteDraft, notesTray } from './changes/notes.js';
import { watchChanges } from './changes/live.js';
import { openWorktreeSessions, removalSheet } from './changes/worktrees.js';
import { openWorktreeWindow } from './changes/worktree-window.js';
// Changes workbench pane: working tree, history, branches, pull requests and
// worktrees, each scoped to the session (or a worker's worktree). Its CSS
// (changes/styles.js) is injected once; helpers live in changes/util.js. Each
// render draws the whole pane from module state and swaps it in only when
// something differs; an open diff keeps its nodes until its patch changes.
import { runsButton } from "./sections/forge.js";
import { isShown, watchShown } from "./shown.js";
import { hookGet, hookPost, readRepoFile } from "./api.js";
import { store, projectOf } from "./shell/store.js";
import { hookDrift, updateCommand } from "./shell/hook-drift.js";
import { ahead, background } from "./shell/background-reads.js";
import { noteOwnAction } from "./shell/ci-watch.js";
import { ADDED_FILE_MAX_LINES, additionHunks, parsePatch, wordSegments } from "./patch.js";
import { hostTokenError, tokenDestinationText } from "./project-host-token.js";
import { branchProblem, capitalize, checksSummary, checksWord, durationText, fixItPrompt, groupRuns, hostTerms, localForRemote, mergeAvailability, mergeMethods, pipelineSegments, pullStanding, syncAction, tokenPage, trackingText } from "./git-review.js";
import { announceGitChange } from "./diff-doc.js";
import { openLaunchSheet } from "./shell/launch.js";
import { needsLogin, signIn, verifiedLogin, withPhone } from "./git-signin.js";
import { armMerge, disarmMerge, isArmed, onArmedChange } from "./shell/merge-when-green.js";
import { createStaging } from "./changes/stage.js";
import { branchPull, cardChecks, cardCounts, commitFiles, commitMoves, commitPicks, nextStep, stagedMatches, statusStamp } from "./changes/git-card.js";
import { choiceDiff, choiceScope, offeredChoices, openByDefault } from "./changes/diff-choice.js";
import { eye, WATCH_CSS, watchWords } from "./pull-watch.js";
import { createRun, runAll, runPlan } from "./changes/run-all.js";
import { age } from "./time.js";
import { CHANGES_CSS } from "./changes/styles.js";
import { basename, button as makeButton, dirname, div as makeDiv, escapeHtml, hostMark, hunkHeader, icon, isDefaultBranch, planPublish, span, stagePlan, tileClass } from "./changes/util.js";
import { countOf } from "./text.js";
import { keyText } from "./shell/key-text.js";

// The phone's Changes tabs, minus Working tree (the Files pane owns that here).
// "Session" is what this agent changed, from the Hook's per-call capture.
// Short labels so six fit the panel; each carries its full name as a title.
// They stand under two tabs of the agent page, Result and History (sections/agents.js).
// "changes" is the diff; the choice above it says of what (changes/diff-choice.js).
const VIEWS = [["changes", "", "", "result"], ["pulls", "", "", "result"],
  ["history", "Commits", "Commit history", "history"], ["session", "This agent", "Every edit this agent made", "history"], ["branches", "Branches", "Branches", "history"], ["worktrees", "Workers", "Other worktrees and the workers in them", "history"]];
const groupOf = (view) => VIEWS.find(([key]) => key === view)[3];
// gitboy's /memory/files contract takes up to 500 paths; a working tree past that is a bulk change.
const KNOWS_MAX_PATHS = 200;
// The pulls label follows the remote's host ("MRs" on GitLab) once /v1/git/pulls answers.


// The last answer of each Git route, per computer, checkout and question, across tabs and chats.
const answers = new Map();
const MAX_ANSWERS = 48;
function keepAnswer(key, answer) {
  answers.delete(key);
  answers.set(key, answer);
  if (answers.size > MAX_ANSWERS) answers.delete(answers.keys().next().value);
}

export function openChanges(el, ctx) {
  const computer = ctx.computer;
  const target = ctx.child && ctx.child.target;
  const state = {
    view: "changes", status: null, expanded: null, diffs: {}, addedText: {},
    draft: "", confirm: null, error: "", landed: "",
    log: null, logRef: null,
    branches: null, pulls: null, worktrees: null,
    worktree: null, worktreeTitle: null,
    rowMenu: null, sheet: null, notice: null, copyToast: null, busy: null,
    commit: null, session: null, sessionOpen: null,
    // The diff's choice, its answer, the picked commit, and the files opened or closed by hand.
    choice: "open", choiceData: null, choiceStamp: null, picked: null, folds: {}, choiceMenu: false, noteMenu: null,
    // New folders opened under "Not committed": path to the rows in it; null while read, a text when it could not be.
    folders: {},
    connect: null, merge: null,
    // Phren findings about the changed files: `key` is the project and paths asked for.
    knows: { key: "", findings: [], open: false, file: null, full: null },
    // "Seen this before" for the current request's failing checks: `key` is the head and the failures asked about.
    seen: { key: "", results: [] },
  };
  const ledger = createLedger();
  let items = [];
  let diffTruncated = false;
  // `run` numbers the reads: a tab or worktree change starts its own and drops the one before.
  let loading = false, queued = false, run = 0;
  let notes = noteDraft(computer, target);
  let commitKey;
  const onNotes = () => { if (visible && !typing()) render(); };
  let stopNotes = notes.subscribe(onNotes);

  function bindDrafts() {
    const repository = state.status?.repository;
    const key = changeDraftKey("commit", computer, target, state.worktree, repository);
    if (key === commitKey) return;
    commitKey = key;
    state.draftTree = state.status?.indexTree;
    state.draft = "";
    try { state.draft = localStorage.getItem(key) || ""; } catch { /* storage unavailable */ }
    stopNotes();
    notes = noteDraft(computer, target, state.worktree, repository);
    stopNotes = notes.subscribe(onNotes);
  }

  function setDraft(text) {
    if (!state.draft) state.draftTree = state.status?.indexTree;
    state.draft = text;
    try {
      if (text) localStorage.setItem(commitKey, text);
      else localStorage.removeItem(commitKey);
    } catch { /* keep the in-memory draft */ }
  }

  const reviewCheckout = (repository = state.status?.repository) => (store.merged?.computers?.find(c => c.computer === computer)?.overview?.phren?.computer?.id || computer) + "\x01" + (repository || state.worktree || JSON.stringify(target));
  let timer = null;
  let toastTimer = null;
  let visible = true;
  // The footer's PR action needs the branch's pull request; loaded quietly once.
  let pullsRequested = false, pullsAsked = null;
  let login = null;
  let dismissed = "";
  const hasAccounts = () => store.can(computer, "gitAccounts") === true;
  const identity = account => account?.id && account.user ? `@${account.user} on ${computer}` : "";
  let pullRead = 0;

  async function accountChanged(error) {
    if (error.status !== 409 || error.code !== "git-account-changed") return false;
    state.sheet = null;
    state.merge = null;
    state.pulls = null;
    try { acceptPulls(await reader()("/v1/git/pulls")); }
    catch (e) { if (e === SUPERSEDED) return true; }
    const who = identity(state.pulls?.account);
    state.notice = { title: "The account changed", message: who ? `Now using ${who}. Review it and try again.` : "Check your account before trying again." };
    return true;
  }

  injectStyle();

  const scopeBody = (extra = {}) => {
    const b = { target, ...extra };
    if (state.worktree) b.worktree = state.worktree;
    return b;
  };
  const repo = () => (state.status && state.status.repository) || undefined;
  // What the remote's host calls its requests; generic until /v1/git/pulls says.
  const terms = () => hostTerms(state.pulls && state.pulls.host);
  // Only this pane's own commit box counts: the chat composer beside it is a
  // textarea too, and is focused most of the time.
  const typing = () => { const a = document.activeElement; return !!a && (a.tagName === "TEXTAREA" || a.tagName === "INPUT" || a.tagName === "SELECT") && el.contains(a); };
  // Keep reading while a merge is open so a new head withdraws the question.
  const canPoll = () => visible && document.visibilityState === "visible" && isShown(el) && !state.confirm && !state.sheet && !state.removing && !typing()
    && !(state.connect && state.connect.token);

  // Retain the elements we draw instead of rediscovering the pane's DOM.
  // This also lets lightweight hosts render Changes without selector APIs.
  const newRenderRefs = () => ({ scroll: [], rows: [], lines: [], buttons: [], notes: [], commit: null });
  let renderRefs = newRenderRefs();
  // What is on screen: its root and the data its handlers were made from.
  let shown = null;
  // The open diff's nodes, reused while its patch is the same: { key, wrap, refs }.
  let openDiff = null, diffStub = null;
  function div(cls, text) {
    const node = makeDiv(cls, text);
    const classes = (cls || '').split(' ');
    if (classes.includes('chg-body') || classes.includes('chg-diff')) renderRefs.scroll.push(node);
    if (classes.includes('chg-row')) renderRefs.rows.push(node);
    if (classes.includes('chg-line')) renderRefs.lines.push(node);
    return node;
  }
  function button(label, cls, onclick) {
    const node = makeButton(label, cls, onclick);
    renderRefs.buttons.push(node);
    return node;
  }

  function render() {
    if (!visible || state.removing) return;
    const lastRefs = renderRefs;
    renderRefs = newRenderRefs(); diffStub = null;
    const root = draw();
    // Handlers read the state objects they were drawn from, so a tree that only
    // looks the same is not enough: the data behind it must be the same too.
    const data = JSON.stringify([state, items, diffTruncated, notes.notes, notes.busy, notes.error]);
    // The commit box on screen carries the height autosize gave it.
    if (renderRefs.commit && lastRefs.commit) renderRefs.commit.style.height = lastRefs.commit.style.height;
    if (shown && shown.data === data && shown.root.parentNode === el && sameTree(shown.root, root)) {
      renderRefs = lastRefs;
      return;
    }
    const scroll = lastRefs.scroll.map(n => [n.scrollTop,n.scrollLeft]);
    const focused = el.contains(document.activeElement) ? document.activeElement : null;
    const field = focused && ['INPUT','TEXTAREA','SELECT'].includes(focused.tagName)
      ? { tag: focused.tagName, name: fieldName(focused), from: focused.selectionStart, to: focused.selectionEnd, dir: focused.selectionDirection } : null;
    const focusLabel = focused?.getAttribute?.('aria-label');
    const focusRow = focused?.closest('[data-review-row]')?.dataset.reviewRow;
    const selection = window.getSelection?.();
    let selected = null;
    if (!field && selection?.rangeCount && el.contains(selection.anchorNode) && el.contains(selection.focusNode)) {
      const range = selection.getRangeAt(0), before = range.cloneRange();
      before.selectNodeContents(el); before.setEnd(range.startContainer,range.startOffset);
      selected = [before.toString().length,range.toString().length];
    }
    // Keep a selected diff's text anchored to its file/side line, even if earlier rows change.
    const anchorRow = selection?.anchorNode?.parentElement?.closest('[data-diff-line]');
    const focusTextRow = selection?.focusNode?.parentElement?.closest('[data-diff-line]');
    const endpoint = (row, node, at) => {
      if (!row || !el.contains(row)) return null;
      const r = document.createRange(); r.selectNodeContents(row); r.setEnd(node,at);
      return [row.dataset.diffLine,r.toString().length];
    };
    const endpoints = !field && selection?.rangeCount ? [endpoint(anchorRow,selection.anchorNode,selection.anchorOffset),endpoint(focusTextRow,selection.focusNode,selection.focusOffset)] : [];
    el.innerHTML = "";
    if (diffStub) diffStub.replaceWith(openDiff.wrap);
    el.appendChild(root);
    shown = { root, data };
    const ta = renderRefs.commit;
    if (ta) autosize(ta);
    renderRefs.scroll.forEach((n,i) => { if (scroll[i]) { n.scrollTop=scroll[i][0]; n.scrollLeft=scroll[i][1]; } });
    if (field) {
      const next = [...el.querySelectorAll(field.tag)].find(n => fieldName(n) === field.name);
      next?.focus({preventScroll:true});
      if (next && field.from != null) { try { next.setSelectionRange(field.from,field.to,field.dir); } catch { /* a field without a caret */ } }
    } else if (focusLabel) {
      const row = focusRow ? renderRefs.rows.find(n => n.dataset.reviewRow === focusRow) : null;
      renderRefs.buttons.find(n => n.getAttribute?.('aria-label') === focusLabel && (!focusRow || row?.contains(n)))?.focus?.({preventScroll:true});
    }
    const resolveEndpoint = value => {
      if (!value) return null;
      const row = renderRefs.lines.find(n => n.dataset.diffLine === value[0]);
      if (!row) return null;
      const walker = document.createTreeWalker(row,NodeFilter.SHOW_TEXT); let left=value[1], n;
      while ((n=walker.nextNode())) { if (left<=n.length) return [n,left]; left-=n.length; }
      return null;
    };
    const anchor = resolveEndpoint(endpoints[0]), focus = resolveEndpoint(endpoints[1]);
    if (anchor && focus) selection.setBaseAndExtent(...anchor,...focus);
    else if (selected) {
      const walker = document.createTreeWalker(el,NodeFilter.SHOW_TEXT);
      const range = document.createRange(); let offset=0, start=false, n;
      while ((n=walker.nextNode())) {
        const end=offset+n.length;
        if (!start && selected[0]<=end) { range.setStart(n,Math.max(0,selected[0]-offset)); start=true; }
        if (start && selected[0]+selected[1]<=end) { range.setEnd(n,Math.max(0,selected[0]+selected[1]-offset)); selection.removeAllRanges(); selection.addRange(range); break; }
        offset=end;
      }
    }
  }

  function draw() {
    const root = div("chg");
    root.appendChild(renderTop());
    root.appendChild(renderBody());
    if (state.view === "changes" && ((state.error && (state.choice === "open" || state.choiceData)) || state.confirm?.kind === "stage")) root.appendChild(renderFooter());
    root.appendChild(notesTray(notes, renderRefs.notes));
    if (state.notice) root.appendChild(renderNotice());
    if (state.copyToast) root.appendChild(renderToast());
    if (state.sheet) root.appendChild(renderSheet());
    return root;
  }

  const fieldName = (n) => `${n.className}\x01${n.dataset.key || ""}\x01${n.placeholder || ""}`;

  // isEqualNode, with the stub of a reused diff standing for the diff on screen.
  function sameTree(old, next) {
    if (next === diffStub) return old === openDiff.wrap;
    if (!diffStub || !next.contains(diffStub)) return !!old.isEqualNode?.(next);
    return old.childNodes.length === next.childNodes.length && old.cloneNode(false).isEqualNode(next.cloneNode(false))
      && [...next.childNodes].every((child, i) => sameTree(old.childNodes[i], child));
  }

  // "Loading…" fades in late (styles.js), so a quick answer never flashes it.
  // A view that could not load says why, with what helps: the update command, or another try.
  function loadingNote() {
    if (!state.error) return div("chg-empty chg-wait", "Loading…");
    const note = div("chg-empty", state.error);
    const { newest } = hookDrift(store.merged?.computers ?? []);
    if (!state.outdated) note.appendChild(button("Try again", "chg-btn", () => void refresh()));
    else if (newest) {
      const copy = button("Copy the update command", "chg-btn", () => { void navigator.clipboard.writeText(updateCommand(newest)).then(() => toast("Copied. Run it on that computer.")); });
      copy.title = updateCommand(newest);
      note.appendChild(copy);
    }
    return note;
  }

  function toast(text) {
    state.copyToast = text;
    render();
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { state.copyToast = null; render(); }, 1600);
  }

  function copy(text, label) {
    const done = () => toast("Copied " + (label || text));
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done, done);
    else done();
  }

  const lastView = { result: "changes", history: "history" }; // each tab comes back to what it showed
  function showGroup(group) { if (groupOf(state.view) !== group) selectView(lastView[group]); }
  function selectView(key) {
    if (state.view === key) return;
    if (key !== "pulls") login = null;
    lastView[groupOf(key)] = state.view = key;
    ctx.onGroup?.(groupOf(key));
    state.expanded = null; state.rowMenu = null; state.gitMenu = false; state.choiceMenu = false; state.noteMenu = null; state.error = ""; state.confirm = null;
    if (key !== "history") { if (state.logRef) state.log = null; state.logRef = null; state.commit = null; }
    render();
    refresh(true);
  }

  // Everything read for one checkout; the next one starts empty.
  function clearScope() {
    pullRead++; login = null; dismissed = "";
    state.status = null; state.expanded = null; state.diffs = {}; state.addedText = {}; state.folders = {}; items = []; diffTruncated = false;
    state.choice = "open"; state.choiceData = null; state.picked = null; state.folds = {}; state.choiceMenu = false; state.noteMenu = null;
    state.log = null; state.branches = null; state.pulls = null; state.merge = null; state.worktrees = null;
    // The left checkout's read gives its place to the one just opened.
    state.error = ""; pullsRequested = false; pullsAsked?.abort();
    bindDrafts();
  }

  function openWorktree(wt) {
    state.worktree = wt.id;
    state.worktreeTitle = worktreeTitle(wt);
    clearScope();
    // A worktree opens on its own changes, under Result; its History starts at the commits.
    lastView.result = state.view = "changes"; lastView.history = "history"; state.confirm = null;
    ctx.onGroup?.("result");
    render();
    refresh(true);
  }

  function closeWorktree() {
    state.worktree = null; state.worktreeTitle = null;
    clearScope();
    lastView.history = state.view = "worktrees";
    ctx.onGroup?.("history");
    render();
    refresh(true);
  }

  // `now`: the view or checkout moved, so a slow read of the old one is not waited for.
  async function refresh(now = false) {
    if (!visible) return;
    if (loading && !now) { queued = true; return; }
    const mine = ++run;
    loading = true; queued = false;
    try { await refreshOnce(mine); }
    finally { if (mine === run) { loading = false; if (queued) { queued = false; refresh(); } } }
  }

  // Read a git route for the checkout (and, given one, the run) that asked. A
  // late answer for another throws SUPERSEDED instead of being stored.
  const SUPERSEDED = {};
  const MISSING = {};
  const answerKey = (route, extra) => JSON.stringify([computer, route, scopeBody(extra)]);
  const LOG = ["/v1/git/log", { limit: 60 }];
  // Result and History are one click apart. Once one is drawn, what the other opens with is read in the background,
  // once for each checkout, so the click finds it there and only refreshes it.
  function readAheadOfSwitch() {
    for (const [route, extra] of state.view === "history" ? [["/v1/git/status"], ["/v1/diff"]] : state.view === "changes" ? [LOG] : []) {
      const key = answerKey(route, extra);
      if (answers.has(key)) continue;
      const body = scopeBody(extra);
      void ahead(computer, () => { if (visible && !answers.has(key)) return hookPost(computer, route, body).then((answer) => { if (!answers.has(key)) keepAnswer(key, answer); }); })
        .catch(() => { /* the view says so itself when it is opened */ });
    }
  }
  // What a route answered last time, for a first look while the same is read again.
  const keptReader = async (route, extra) => {
    const kept = answers.get(answerKey(route, extra));
    if (!kept) throw MISSING;
    return kept;
  };
  function reader(mine = null) {
    const scope = state.worktree;
    return async (route, extra, options) => {
      const ticket = route === "/v1/git/pulls" ? ++pullRead : null;
      const current = () => visible && scope === state.worktree && (mine == null || mine === run)
        && (ticket === null || ticket === pullRead);
      try {
        const key = answerKey(route, extra);
        let res = await hookPost(computer, route, scopeBody(extra), options);
        if (current() && ticket && hasAccounts() && res.account?.id && !res.account.user) {
          const previous = state.pulls?.account;
          const id = res.account.id;
          const user = (previous?.id === id && previous.user) || await verifiedLogin(computer, id);
          if (user) res = { ...res, account: { ...res.account, user } };
        }
        // Kept with its account, so the next look shows the request and who opens it together.
        if (ticket === null || ticket === pullRead) keepAnswer(key, res);
        if (current()) return res;
      } catch (e) { if (current()) throw e; }
      throw SUPERSEDED;
    };
  }

  async function refreshOnce(mine) {
    if (!target) { state.error = "This session has no target."; render(); return; }
    const read = reader(mine), current = () => mine === run && visible;
    const readView = {
      changes: (from) => state.choice !== "open" ? loadChoice(from, current) : loadChanges(from, current),
      history: async (from) => { state.log = await from(LOG[0], { ...LOG[1], ...(state.logRef ? { ref: state.logRef } : {}) }); },
      session: async (from) => { state.session = await from("/v1/git/session-changes"); },
      branches: async (from) => { state.branches = await from("/v1/git/branches"); },
      pulls: async (from) => acceptPulls(await from("/v1/git/pulls")),
      worktrees: async (from) => { state.worktrees = await from("/v1/git/worktrees"); },
    }[state.view];
    const drawn = { changes: state.choice !== "open" ? state.choiceData : state.status && state.diffs, history: state.log }[state.view] ?? state[state.view];
    try {
      if (!drawn && readView) {
        try { await readView(keptReader); if (current()) render(); }
        catch { /* not asked before: "Loading…" stays until the answer is here */ }
        if (!current()) return;
      }
      await readView?.(read);
      if (state.view === "history" && state.commit && !state.commit.data) await loadCommit(state.commit.sha);
      if (["branches", "pulls"].includes(state.view) || (state.view === "session" && !state.status)) await loadStatusQuiet();
      if (mine !== run) return;
      state.error = "";
      loadPullsQuiet();
      readAheadOfSwitch();
    } catch (e) {
      if (e === SUPERSEDED || mine !== run) return;
      state.outdated = e.code === "route-not-found";
      state.error = e.message || String(e);
    }
    render();
  }

  async function loadChanges(read, current) {
    const [res, diff] = await readChanges(read);
    const diffs = Object.fromEntries((diff.files || []).map(f => [f.path,f]));
    const truncated = diff.truncated === true;
    const checkout = reviewCheckout(res.repository);
    const reviewed = await Promise.all((res.files || []).map(async f => ({ path: f.path, staged: !!f.staged, ...await reviewItem(checkout,f,
      diffs[f.path]?.sections?.find(s => s.kind === (f.staged ? 'staged' : 'unstaged')),truncated) })));
    const asked = Object.keys(state.folders), folders = await readFolders(read, res.files || []);
    const rows = [...(res.files || []), ...Object.values(folders).filter(Array.isArray).flat()];
    const open = state.expanded && rows.find((x) => x.path === state.expanded.path && !!x.staged === state.expanded.staged);
    const text = open && isAdded(open) && !hasHunks(diffs[open.path]) ? await readAdded(open) : undefined;
    if (!current()) throw SUPERSEDED;
    // One step, so nothing drawn meanwhile pairs new rows with old patches.
    state.status = res; bindDrafts(); state.diffs = diffs; diffTruncated = truncated; items = reviewed;
    // A folder opened while this was being read keeps what it has.
    state.folders = Object.fromEntries(Object.entries(state.folders).filter(([path]) => path in folders || !asked.includes(path)).map(([path, old]) => [path, folders[path] ?? old]));
    if (text !== undefined) state.addedText[open.path] = text;
    if (state.expanded && !rows.some((x) => x.path === state.expanded.path && !!x.staged === state.expanded.staged)) state.expanded = null;
    loadPullsQuiet();
    loadKnowsQuiet();
  }

  // A commit never changes, so its answer is read once. The whole branch costs a
  // Git call per file, so it is read again only when the cheap status says it moved.
  async function loadChoice(read, current) {
    const { choice, picked } = state;
    const status = await read("/v1/git/status");
    state.status = status; bindDrafts();
    // The status does not look inside a new folder, so it cannot vouch for one.
    const stamp = choice === "branch" && !status.truncated && !(status.files || []).some(f => f.directory) ? JSON.stringify([statusStamp(status), status.base]) : null;
    if (state.choiceData && (choice === "commit" || (stamp && stamp === state.choiceStamp))) return;
    const data = choice === "commit" ? await read("/v1/git/show", { sha: picked.sha })
      : choice === "turn" ? await read("/v1/git/session-changes", { lastTurn: true }) : await read("/v1/git/branch-diff");
    // A new file nobody staged comes without a patch: its text is read, as for one not committed.
    const { files } = choiceDiff(choice, data), open = openByDefault(files);
    const fresh = files.filter(f => needsText(f) && (state.folds[f.path] ?? open.has(f.path)));
    const texts = choice === "commit" ? [] : await Promise.all(fresh.map(async f => [f.path, await readAdded(f)]));
    if (!current()) throw SUPERSEDED;
    // A closed file's text is read when it opens, so an old one is not kept.
    state.choiceData = data; state.choiceStamp = stamp; state.addedText = Object.fromEntries(texts);
  }
  const needsText = (f) => state.choice !== "commit" && !f.directory && isAdded(f) && !hasHunks(f) && !f.binary && !f.redacted && !f.sections.length;

  function choose(choice, picked = null) {
    state.choiceMenu = false; state.noteMenu = null; state.sheet = null;
    if (state.view === "changes" && state.choice === choice && state.picked?.sha === picked?.sha) { render(); return; }
    lastView.result = state.view = "changes";
    state.choice = choice; state.picked = picked; state.choiceData = null; state.folds = {};
    state.expanded = null; state.rowMenu = null; state.confirm = null; state.error = "";
    render();
    refresh(true);
  }

  async function openCommitPicker() {
    const sheet = state.sheet = { kind: "picker", commits: null, error: "" };
    state.choiceMenu = false;
    render();
    try { sheet.commits = (await reader()("/v1/git/log", { limit: 60 })).commits || []; }
    catch (e) { if (e === SUPERSEDED) return; sheet.error = e.message || String(e); }
    if (state.sheet === sheet) { render(); el.querySelector(".chg-pick[aria-checked=true], .chg-pick")?.focus(); }
  }

  // gitboy's "Phren remembers": findings citing the files being changed, or a
  // function in them. Asked again only when the set of files changes; best effort.
  async function loadKnowsQuiet() {
    const project = ctx.child ? projectOf(ctx.child) : "";
    const paths = [...new Set((state.status?.files || []).map((f) => f.path))].sort().slice(0, KNOWS_MAX_PATHS);
    const key = project + "\u0000" + paths.join("\u0000");
    if (key === state.knows.key) return;
    state.knows.key = key;
    state.knows.findings = [];
    if (state.knows.file && !paths.includes(state.knows.file)) state.knows.file = null;
    if (!project || !paths.length) return;
    let findings = [];
    try {
      const body = await hookGet(computer, `/v1/projects/${encodeURIComponent(project)}/memory/files`, paths.map((p) => ["path", p]));
      findings = Array.isArray(body?.findings) ? body.findings : [];
    } catch { /* an older Hook or a project outside the store: no card */ }
    if (state.knows.key !== key) return;
    state.knows.findings = findings;
    if (findings.length && !typing()) render();
  }

  // The branch bar shows on every view; other views read status quietly.
  async function loadStatusQuiet() {
    try { state.status = await reader()("/v1/git/status"); bindDrafts(); } catch { /* the bar just hides */ }
  }

  async function loadCommit(sha) {
    // Answers go to the commit they were asked for, which may no longer be the open one.
    const commit = state.commit = { sha, data: null, error: "" };
    try { commit.data = await hookPost(computer, "/v1/git/show", scopeBody({ sha })); }
    catch (e) { commit.error = e.code === "route-not-found" ? "Update Phren on this computer to open commits." : e.message || String(e); }
  }

  // The branch's pull request drives the footer's PR action; best effort.
  async function loadPullsQuiet() {
    if (pullsRequested || state.view === "pulls") return;
    pullsRequested = true;
    pullsAsked?.abort();
    const { signal } = pullsAsked = new AbortController();
    try {
      // Nobody clicked for it and the Git host may take seconds: it waits its turn, ahead of the other projects'.
      const read = reader();
      acceptPulls(await background(computer, () => { signal.throwIfAborted(); return read("/v1/git/pulls", undefined, { signal }); }, { first: true }));
      // The branch bar's pull request chip shows on every view.
      if (!typing()) render();
    } catch { /* optional: the PRs tab reports its own failure */ }
  }

  /** Open a file from the checkout on screen: the session's own, or the worktree entered. */
  const openHere = (path, options = {}) => ctx.openFile(path, { ...options, ...(state.worktree ? { worktree: state.worktree } : {}) });
  const isAdded = (f) => f.status === "?" || f.status === "A";
  const hasHunks = (data) => ((data && data.sections) || []).some((s) => !s.binary && parsePatch(s.patch || "").length > 0);
  // A new file has no diff hunks until it is staged; its content is read instead. null: unreadable.
  async function readAdded(f) {
    try { return (await readRepoFile(computer, state.worktree ? {...target,worktree:state.worktree} : target, f.path)).text || ""; }
    catch { return null; }
  }

  // What stands in a new folder nobody staged, one level at a time.
  async function readFolder(read, path) {
    try {
      const { files = [], totalFiles = 0 } = await read("/v1/git/status", { untrackedPath: path.replace(/\/$/, "") });
      // The Hook lists so many entries of one folder and says how many there are.
      return totalFiles > files.length ? Object.assign(files, { total: totalFiles }) : files;
    }
    catch (e) { if (e === SUPERSEDED) throw e; return e.message || String(e); }
  }
  // The opened folders again, a folder inside another after it; one that is gone or staged drops out.
  async function readFolders(read, files) {
    const folders = {};
    let known = files;
    for (const path of Object.keys(state.folders).sort((a, b) => a.length - b.length)) {
      if (!known.some(f => f.directory && f.path === path)) continue;
      folders[path] = await readFolder(read, path);
      if (Array.isArray(folders[path])) known = [...known, ...folders[path]];
    }
    return folders;
  }
  async function toggleFolder(f) {
    state.rowMenu = null;
    if (f.path in state.folders) {
      for (const path of Object.keys(state.folders)) if (path.startsWith(f.path)) delete state.folders[path];
      if (state.expanded?.path.startsWith(f.path)) state.expanded = null;
      render();
      return;
    }
    state.folders[f.path] = null;
    render();
    try {
      const rows = await readFolder(reader(), f.path);
      if (state.folders[f.path] === null) state.folders[f.path] = rows;
    } catch (e) { if (e !== SUPERSEDED) throw e; return; }
    render();
  }

  async function loadDiff(f) {
    const scope = state.worktree;
    const res = await reader()("/v1/diff", scope ? {} : { paths: [f.path] });
    const data = (res.files || []).find((x) => x.path === f.path) || (res.files || [])[0];
    const text = isAdded(f) && !hasHunks(data) ? await readAdded(f) : undefined;
    if (!visible || scope !== state.worktree) throw SUPERSEDED;
    state.diffs[f.path] = data;
    if (text !== undefined) state.addedText[f.path] = text;
  }

  // Run a write, then refresh; a failure becomes the one error line and never refetches.
  async function write(fn) {
    try {
      await fn();
      state.error = ""; state.confirm = null;
      announce();
      await refresh();
    } catch (e) {
      state.confirm = null; state.error = e.message || String(e);
      render();
    }
  }

  const staging = createStaging(state, {
    scopeBody, repo, render, announce, refresh,
    postStage: (body) => hookPost(computer, "/v1/git/stage", body),
    readStatus: (body) => hookPost(computer, "/v1/git/status", body),
  });
  const doStage = (f) => staging.stage([f]);
  const doUnstage = (f) => write(() => hookPost(computer, "/v1/git/unstage", scopeBody({ paths: [f.path], expectedRepository: repo() })));
  const doStageAll = () => staging.stageAll();

  const doDiscard = () => write(() => hookPost(computer, "/v1/git/discard", scopeBody({ paths: [state.confirm.path], fingerprints: [state.confirm.fingerprint], expectedRepository: repo() })));

  function openCommitSheet(all = false) {
    const status = state.status;
    if (!status?.repository || state.busy) return;
    state.gitMenu = false;
    state.sheet = { kind: "commit", all, status, stamp: statusStamp(status), picks: commitPicks(status),
      message: state.draft || ctx.child?.title || "", error: "", plan: null, steps: all ? planRun(status) : null };
    state.landed = "";
    render();
    el.querySelector(".chg-sheet .chg-msg")?.focus();
  }

  /** Stage exactly what is ticked and commit that index. Anything that changed since the list was shown comes back for another look. */
  async function commitPicked(sheet, post) {
    const again = (status, message) => {
      Object.assign(sheet, { status, stamp: statusStamp(status), plan: null, picks: sheet.picks.filter(path => status.files.some(f => f.path === path)) });
      return { ok: false, again: true, message };
    };
    let status = await post("/v1/git/status", {});
    if (status.repository !== sheet.status.repository || status.branch !== sheet.status.branch) return { ok: false, message: "The checkout moved to another branch. Close this and look again." };
    if (statusStamp(status) !== sheet.stamp) return again(status, "The files changed. Look at them once more before committing.");
    const moves = commitMoves(status, sheet.picks), plan = stagePlan(moves.stage, status);
    if (plan.error) return { ok: false, again: true, message: plan.error };
    if (plan.confirm && JSON.stringify(plan.manifest) !== JSON.stringify(sheet.plan?.manifest)) { sheet.plan = plan; return { ok: false, again: true, message: "" }; }
    const expectedRepository = status.repository;
    if (moves.unstage.length) await post("/v1/git/unstage", { paths: moves.unstage, expectedRepository });
    if (plan.paths.length) await post("/v1/git/stage", { paths: plan.paths, expectedRepository, ...(plan.confirm ? { confirmBulk: true } : {}) });
    if (moves.unstage.length || plan.paths.length) {
      announce();
      status = await post("/v1/git/status", {});
      if (!stagedMatches(status, sheet.picks)) return again(status, "Another file was staged meanwhile. Look at the list once more.");
    }
    const res = await post("/v1/git/commit", { message: sheet.message.trim(), indexTree: status.indexTree, expectedRepository });
    return res?.ok === false ? { ok: false, message: res.output || "The commit was refused." } : { ...res, ok: true };
  }

  /** The draft belongs to the checkout it was written for; a newer edit stays. */
  function spendDraft(key, submitted) {
    if (key === commitKey && state.draft.trim() === submitted) state.draft = "";
    try { if (localStorage.getItem(key)?.trim() === submitted) localStorage.removeItem(key); } catch { /* storage unavailable */ }
  }

  async function doCommit() {
    const sheet = state.sheet;
    if (state.busy || sheet?.kind !== "commit" || !sheet.message.trim() || !sheet.picks.length) return;
    const scope = scopeBody(), key = commitKey, submitted = sheet.message.trim();
    const post = (route, body) => hookPost(computer, route, { ...body, ...scope });
    state.busy = "commit"; sheet.error = ""; render();
    try {
      const res = await commitPicked(sheet, post);
      if (!res.ok) { sheet.error = res.message; return; }
      spendDraft(key, submitted);
      if (sheet.all) {
        state.busy = null;
        // The panel moved on meanwhile: the commit stands, and nothing more happens in another checkout.
        if (state.sheet === sheet && JSON.stringify(scopeBody()) === JSON.stringify(scope)) await startRun(sheet.steps, sheet.status, { made: { ...res, ok: true } });
        return;
      }
      if (state.sheet === sheet) state.sheet = null;
      if (res.output) state.notice = { title: "Commit output", message: res.output };
      state.landed = `Committed ${res.short || ""} ${res.subject || ""}`.trim();
      state.error = "";
      await refresh();
    } catch (e) { sheet.error = e.message || String(e); }
    finally { if (state.busy === "commit") state.busy = null; render(); }
  }

  /** The repository's own written yes to merging by itself, as the Hook reads it from the release rights. */
  async function mayMerge() {
    const body = await hookPost(computer, "/v1/git/pulls", scopeBody({ mergeRule: true })).catch(() => null);
    return body?.mergeAllowed === true;
  }

  /** Where a run's request goes, and whether the project lets it merge; the answer arrives while the list is being read. */
  function planRun(status) {
    const pull = branchPull(status, state.pulls);
    const plan = { branch: status.branch, target: (pull?.state === "OPEN" && pull.base) || status.defaultBranch || status.base?.branch || "the default branch", may: undefined, head: "", error: "" };
    const redraw = () => { if (state.sheet?.steps === plan) render(); };
    void hookPost(computer, "/v1/git/log", scopeBody({ limit: 1, ref: `refs/heads/${status.branch}` }))
      .then(log => { plan.head = log.commits?.[0]?.sha || ""; }, error => { plan.error = error.message || String(error); }).then(redraw);
    void mayMerge().then(may => { plan.may = may; redraw(); });
    return plan;
  }

  /** `made` is a commit the sheet has just finished; `from` a stopped run to go on with. */
  async function startRun(steps, status, { made = null, from = null } = {}) {
    if (state.busy || !status?.repository) return;
    const scope = scopeBody(), worktree = state.worktree, { repository, branch } = status;
    const run = createRun({ commit: !!made, host: state.pulls?.host, done: from?.steps.filter(step => step.state === "done") });
    const sheet = { kind: "run", run, steps, status, worktree };
    state.sheet = sheet; state.gitMenu = false; state.landed = ""; state.busy = "run";
    render();
    const stopped = () => !visible || state.worktree !== worktree;
    await runAll(run, { repository, branch, target: steps.target, head: from?.head || steps.head, commit: made && (async () => made), stopped, changed: render,
      // The list that was agreed to said "stays with you": a later yes does not change that.
      mayMerge: async () => steps.may !== false && mayMerge(),
      post: (route, body) => hookPost(computer, route, { ...body, ...scope }),
      arm: ({ pull, pulls, method }) => armMerge({ computer, scope, expectedAccount: pulls.account?.id, number: pull.number, method, headSha: pull.headSha, repository, remote: pulls.remote,
        ref: hostTerms(pulls.host).ref, title: pull.title || "", project: projectOf(ctx.child), automatic: true, base: steps.target }) });
    state.busy = null;
    pullsRequested = false;
    announce();
    await refresh();
    render();
  }

  function openPlan(status) {
    if (state.busy) return;
    state.sheet = { kind: "plan", status, worktree: state.worktree, steps: planRun(status) };
    render();
    el.querySelector(".chg-sheet .chg-btn.commit")?.focus();
  }

  /** A line about what just happened leaves by itself. */
  let landedShown = "", landedTimer = null;
  function landedLine() {
    if (state.landed !== landedShown) {
      clearTimeout(landedTimer);
      landedShown = state.landed;
      if (landedShown) landedTimer = setTimeout(() => { if (state.landed === landedShown) { state.landed = ""; render(); } }, 6000);
    }
    return state.landed && div("chg-note", state.landed);
  }

  async function doPush(confirmDefault) {
    if (state.busy) return;
    state.busy = "push";
    try {
      const res = await hookPost(computer, "/v1/git/push", scopeBody({ expectedRepository: repo(), expectedBranch: state.status?.branch || undefined, ...(confirmDefault ? { confirmDefault: true, pushReview: state.confirm.pushReview } : {}) }));
      if (res && res.ok === false) { state.notice = { title: "The push was refused", message: res.output || "git push failed." }; }
      else { state.landed = `Pushed to ${res.upstream || "origin"}`; state.confirm = null; }
      state.error = "";
      await refresh();
    } catch (e) {
      if (e.status === 409 && e.body && e.body.defaultBranch) { state.confirm = { kind: "push", branch: e.body.defaultBranch, pushReview: e.body.pushReview }; state.error = ""; }
      else state.notice = { title: "Could not push", message: e.message || String(e) };
    } finally { state.busy = null; render(); }
  }

  async function doPullRequest(draft, fields, repository) {
    const sheet = state.sheet;
    if (state.busy || !repository || (sheet && sheet.expectedAccount !== state.pulls?.account?.id)) return;
    state.busy = "pr"; if (sheet) sheet.error = "";
    render();
    // What was typed stays in the open form when nothing was opened.
    const failed = (message) => { if (sheet && state.sheet === sheet) sheet.error = message; else state.notice = { title: `Could not open a ${terms().long}`, message }; };
    try {
      const { head, ...typed } = fields;
      const body = scopeBody({ draft: !!draft, ...typed, ...(sheet?.expectedAccount ? { expectedAccount: sheet.expectedAccount } : {}), expectedRepository: repository, ...(head ? { expectedBranch: head } : {}) });
      const res = await hookPost(computer, "/v1/git/pr", body);
      if (sheet !== state.sheet) return;
      const t = hostTerms(res && res.host);
      if (!res?.ok || !res.url) { failed(res?.message || res?.output || `The ${t.long} was not created.`); return; }
      state.notice = { title: res.existing ? `This branch already has a ${t.long}` : `${capitalize(t.long)} opened`, message: res.existing && (typed.title || typed.body) ? `${res.url}\nIt was left as it is; what you typed was not used.` : res.url, url: res.url, site: t.name };
      state.sheet = null;
      await refresh();
    } catch (e) { if (!await accountChanged(e)) failed(e.message || String(e)); }
    finally { state.busy = null; render(); }
  }

  // Tell diff tabs the index moved; this pane's own listener skips its echo.
  let announcedAt = 0;
  function announce() { announcedAt = Date.now(); announceGitChange(computer, target); }

  // ---- branch moves: fetch, pull, switch, create ----------------------------
  async function sync(kind) {
    if (state.busy) return;
    state.busy = kind; render();
    try {
      const res = await hookPost(computer, `/v1/git/${kind}`, scopeBody({ expectedRepository: repo() }));
      if (res && res.ok === false) state.notice = { title: kind === "pull" ? "The pull was refused" : "The fetch was refused", message: res.output || `git ${kind} failed.` };
      else state.landed = kind === "pull" ? (res.commits ? `Pulled ${countOf(res.commits, "commit")}` : "Already up to date") : `Fetched ${res.remote || "origin"}`;
      pullsRequested = false;
      announce();
      await loadStatusQuiet();
      await refresh();
    } catch (e) { state.notice = { title: kind === "pull" ? "Could not pull" : "Could not fetch", message: newerHook(e, kind) }; }
    finally { state.busy = null; render(); }
  }

  async function checkout(request) {
    if (state.busy || !request.repository) return;
    state.busy = "checkout"; state.confirm = null; render();
    try {
      const res = await hookPost(computer, "/v1/git/checkout", scopeBody({ branch: request.branch, ...(request.create ? { create: true } : {}),
        ...(request.startPoint ? { startPoint: request.startPoint } : {}), ...(request.carry ? { carryChanges: true } : {}), expectedRepository: request.repository }));
      if (res && res.ok === false) state.notice = { title: "Git refused the switch", message: res.output || "git switch failed." };
      else {
        state.landed = res.created ? `Created and switched to ${res.branch}` : `Switched to ${res.branch}`;
        if (res.carried) state.landed += ` with ${countOf(res.carried, "uncommitted file")}`;
        state.sheet = null; state.log = null; state.commit = null; pullsRequested = false; state.pulls = null; state.merge = null;
      }
      announce();
      await loadStatusQuiet();
      await refresh();
    } catch (e) {
      if (e.status === 409 && e.code === "git-dirty") state.confirm = { kind: "carry", request, message: e.message };
      else if (state.sheet && state.sheet.kind === "branch") state.sheet.error = newerHook(e, "checkout");
      else state.notice = { title: "Could not switch branches", message: newerHook(e, "checkout") };
    } finally { state.busy = null; render(); }
  }

  function newerHook(e, what) {
    if (e && e.code === "route-not-found") {
      return `Update Phren on ${computer} to ${what === "checkout" ? "switch branches" : what} from the desktop.`;
    }
    return (e && e.message) || String(e);
  }

  function openBranchSheet(startPoint, repository) {
    if (!repository) return;
    state.sheet = { kind: "branch", repository, name: startPoint ? localForRemote(startPoint) : "", startPoint: startPoint || null, error: "" };
    render();
    el.querySelector(".chg-sheet input[data-key=name]")?.focus();
  }

  // ---- header ---------------------------------------------------------------
  function renderTop() {
    const top = div("chg-top");
    const segs = div("chg-segs");
    const { request, checks } = hostWords(state.pulls?.host);
    for (const [key, label, title, group] of VIEWS) {
      if (group !== groupOf(state.view)) continue;
      if ((key === "worktrees" || key === "session") && state.worktree) continue;
      if (key === "changes") { segs.appendChild(renderChoice()); continue; }
      const seg = button(key === "pulls" ? request.shortPlural : label, "chg-seg" + (state.view === key ? " sel" : ""), () => selectView(key));
      seg.title = key === "pulls" ? `${capitalize(request.plural)} and ${checks.one === "pipeline" ? checks.plural : "checks"}` : title;
      seg.dataset.view = key;
      segs.appendChild(seg);
    }
    const card = groupOf(state.view) === "result" && state.status;
    if (card) top.appendChild(renderCard(state.status));
    top.appendChild(segs);
    if (state.status && !card && !(state.view === "history" && state.commit)) top.appendChild(renderBranchBar(state.status));
    if (state.choiceMenu) top.appendChild(renderChoiceMenu());
    if (state.view === "changes" && state.choice !== "open") { const line = choiceLine(); if (line) top.appendChild(line); }
    else if (state.view === "changes" && state.status) top.appendChild(div("chg-sub", subline(state.status)));
    else if (state.view === "history" && state.logRef) top.appendChild(div("chg-sub", "History · " + state.logRef));
    else if (state.view === "worktrees" && state.worktrees) top.appendChild(div("chg-sub", worktreeCaption(state.worktrees)));
    if (state.worktree) top.appendChild(renderScope());
    return top;
  }

  // ---- what the diff shows ---------------------------------------------------
  const scopeName = () => choiceScope(state.choice, state.picked);

  function renderChoice() {
    const on = state.view === "changes";
    // From the requests the button leads back to the diff; on the diff it opens the list.
    const pick = button("", "chg-seg chg-choice" + (on ? " sel" : ""), () => {
      if (!on) { selectView("changes"); return; }
      state.choiceMenu = !state.choiceMenu; render();
      el.querySelector(state.choiceMenu ? ".chg-choice-menu [aria-checked=true]" : ".chg-choice")?.focus();
    });
    pick.dataset.view = "changes"; pick.title = "Choose which changes to show";
    pick.setAttribute("aria-haspopup", "menu"); pick.setAttribute("aria-expanded", String(state.choiceMenu));
    const files = state.choice === "open" ? state.status?.totalFiles ?? state.status?.files?.length : choiceDiff(state.choice, state.choiceData)?.total;
    pick.append(span("chg-choice-name", choiceScope(state.choice)), span("chg-choice-chev", "⌄"),
      span("chg-choice-fact", state.picked ? state.picked.short : files == null ? "" : countOf(files, "file")));
    return pick;
  }

  function renderChoiceMenu() {
    const menu = div("chg-card-menu chg-choice-menu");
    menu.dataset.ownEscape = ""; menu.setAttribute("role", "menu"); menu.setAttribute("aria-label", "Changes to show");
    const offered = offeredChoices({ reads: store.can(computer, "gitDiffChoice") === true, worktree: !!state.worktree, base: !state.status || !!state.status.base });
    for (const [key, label] of offered) {
      const item = button("", "chg-card-item", () => key === "commit" ? openCommitPicker() : choose(key));
      item.setAttribute("role", "menuitemradio"); item.setAttribute("aria-checked", String(state.choice === key)); item.dataset.choice = key;
      item.append(span("", label), span("chg-tick", state.choice === key ? "✓" : ""));
      menu.appendChild(item);
    }
    menuKeys(menu, () => { state.choiceMenu = false; render(); el.querySelector(".chg-choice")?.focus(); });
    return menu;
  }

  function choiceLine() {
    const diff = choiceDiff(state.choice, state.choiceData);
    if (!diff?.known) return null;
    const line = div("chg-choice-line");
    // For a commit the button names its hash, so the count stands here.
    line.append(span("chg-choice-title", diff.title), span("", state.choice === "commit" ? countOf(diff.total, "file") : ""));
    return line;
  }

  function renderChoiceBody() {
    const body = div("chg-body"), diff = choiceDiff(state.choice, state.choiceData);
    if (!diff) { body.appendChild(loadingNote()); return body; }
    if (!diff.files.length) {
      const turn = state.choice === "turn";
      const empty = div("chg-empty");
      empty.appendChild(div("", !diff.known ? (turn ? "Phren has not seen your last message to this agent yet" : "There is no base branch to compare with")
        : turn ? "No changes since your last message" : state.choice === "branch" ? `Nothing changed ${diff.title.replace("Since", "since")}` : "This commit changes no files"));
      if (diff.note) empty.appendChild(div("chg-folder", diff.note));
      body.appendChild(empty);
      return body;
    }
    const open = openByDefault(diff.files);
    for (const f of diff.files) body.appendChild(renderFileCard(f, state.folds[f.path] ?? open.has(f.path)));
    if (diff.note) body.appendChild(div("chg-note", diff.note));
    return body;
  }

  function renderFileCard(f, open) {
    const card = div("chg-file"), head = div("chg-file-h");
    card.dataset.path = f.path;
    const name = button("", "chg-file-name", async () => {
      state.folds[f.path] = !open; render();
      if (open || !needsText(f) || state.addedText[f.path] !== undefined) return;
      const asked = state.choiceData, text = await readAdded(f);
      if (state.choiceData === asked) { state.addedText[f.path] = text; render(); }
    });
    name.setAttribute("aria-expanded", String(open)); name.title = open ? "Close this file" : "Open this file's changes";
    name.append(span("chg-file-chev", "›"), span("", f.oldPath && f.oldPath !== f.path ? `${f.oldPath} → ${f.path}` : f.path));
    const stat = div("chg-stat");
    if (f.binary) stat.appendChild(span("", "binary"));
    if (f.additions) stat.appendChild(span("chg-adds", "+" + f.additions));
    if (f.deletions) stat.appendChild(span("chg-dels", "−" + f.deletions));
    head.append(name, stat);
    const commit = state.choiceData;
    if (state.choice === "commit") head.appendChild(icon("⇄", "Open side-by-side diff", () => openHere(f.path, { commit: { sha: commit.sha, short: commit.short, parent: (commit.parents || [])[0] || null, oldPath: f.oldPath || f.path } })));
    else if (f.status !== "D" && !f.directory) head.appendChild(icon("↗", "Open file", () => openHere(f.path)));
    card.appendChild(head);
    if (!open) return card;
    const wrap = div("chg-diff");
    if (f.redacted) wrap.appendChild(div("chg-diff-label", "Patch hidden: this looks like a secrets file."));
    else if (f.directory) wrap.appendChild(div("chg-diff-label", "A new folder. This branch has too many new files to list one by one."));
    else if (f.binary) wrap.appendChild(div("chg-diff-label", "Binary file"));
    else if (needsText(f)) renderAdded(wrap, f.path);
    else for (const sec of f.sections) {
      const box = div("chg-diff-sec");
      if (sec.label) box.appendChild(div("chg-edit-label", sec.label));
      if (sec.patch) renderPatch(box, sec.patch, f.path, sec.key);
      else if (!sec.truncated) box.appendChild(div("chg-diff-label", "No changes to show."));
      if (sec.truncated) box.appendChild(div("chg-diff-label", "Diff truncated."));
      wrap.appendChild(box);
    }
    card.appendChild(wrap);
    return card;
  }

  function renderCommitPicker(s) {
    const sheet = div("chg-sheet"), card = div("chg-sheet-card chg-pick-sheet");
    card.dataset.ownEscape = ""; card.setAttribute("role", "dialog"); card.setAttribute("aria-label", "Choose a commit");
    const close = () => { state.sheet = null; render(); el.querySelector(".chg-choice")?.focus(); };
    sheet.onclick = (e) => { if (e.target === sheet) close(); };
    card.append(div("chg-sheet-h", "Choose a commit"), div("chg-log-meta", [state.status?.branch, computer].filter(Boolean).join(" · ")));
    const list = div("chg-pick-list");
    if (!s.commits) list.appendChild(div(s.error ? "chg-error" : "chg-empty chg-wait", s.error || "Loading…"));
    else if (!s.commits.length) list.appendChild(div("chg-empty", "No commits yet"));
    for (const c of s.commits || []) {
      const short = c.short || c.sha.slice(0, 7), on = state.picked?.sha === c.sha;
      const row = button("", "chg-pick", () => choose("commit", { sha: c.sha, short }));
      row.setAttribute("role", "radio"); row.setAttribute("aria-checked", String(on));
      row.append(span("chg-sha", short), span("chg-pick-subject", c.subject || ""), span("chg-tick", on ? "✓" : ""));
      list.appendChild(row);
    }
    card.appendChild(list);
    menuKeys(card, close, list);
    return sheet.appendChild(card), sheet;
  }

  function renderBranchBar(s) {
    const bar = div("chg-branchbar");
    const name = button("", "chg-bb-name", () => selectView("branches"));
    name.title = "Branches";
    name.appendChild(span("chg-bb-glyph", "⑂"));
    name.appendChild(span("", s.branch || "detached HEAD"));
    const track = trackingText(s);
    if (track) name.appendChild(span("chg-bb-track" + (s.upstream ? "" : " unpushed"), track));
    bar.appendChild(name);
    const pr = state.pulls && state.pulls.current;
    if (pr && pr.head === s.branch) {
      const t = terms();
      const chip = button(`${t.ref}${pr.number}`, "chg-bb-pr " + (pr.checks || "none"), () => selectView("pulls"));
      chip.title = `${capitalize(t.long)} ${t.ref}${pr.number}` + (pr.checks ? ` · checks ${pr.checks}` : "");
      bar.appendChild(chip);
    }
    const act = syncAction(s);
    if (act) {
      const b = button(state.busy === act.kind ? (act.kind === "pull" ? "Pulling…" : "Fetching…") : act.label, "chg-bb-btn" + (act.kind === "pull" ? " pull" : ""), () => sync(act.kind));
      b.disabled = !!state.busy;
      b.dataset.act = act.kind;
      b.title = act.kind === "pull" ? `Fast-forward ${s.branch} to ${s.upstream}` : `Fetch ${s.upstream ? s.upstream.split("/")[0] : "origin"} and update ahead/behind`;
      bar.appendChild(b);
    }
    const nb = button("+ Branch", "chg-bb-btn", () => openBranchSheet(null, s.repository));
    nb.title = "Create a branch here and switch to it";
    nb.disabled = !!state.busy || !s.repository;
    nb.dataset.act = "new-branch";
    bar.appendChild(nb);
    return bar;
  }

  // ---- the Git card: where the work is, how much, and the one next step ----
  function renderCard(s) {
    const card = div("chg-card chg-branchbar");
    const head = div("chg-card-head");
    head.appendChild(span("chg-card-pc", computer));
    const name = button("", "chg-bb-name", () => selectView("branches"));
    name.title = `${s.branch || "detached HEAD"} · Branches`;
    name.appendChild(span("", s.branch || "detached HEAD"));
    const track = trackingText(s);
    if (track) name.appendChild(span("chg-bb-track" + (s.upstream ? "" : " unpushed"), track));
    head.appendChild(name);
    const more = button("⋯", "chg-card-more", () => { state.landed = ""; state.gitMenu = !state.gitMenu; render(); el.querySelector(state.gitMenu ? ".chg-card-menu button" : ".chg-card-more")?.focus(); });
    more.title = "More Git actions"; more.setAttribute("aria-label", "More Git actions");
    more.setAttribute("aria-expanded", String(!!state.gitMenu));
    head.appendChild(more);
    card.appendChild(head);

    const facts = div("chg-card-facts"), counts = cardCounts(s);
    facts.append(span("chg-card-add", `+${counts.additions}`), span("chg-card-del", `−${counts.deletions}`), span("", counts.against));
    const pull = branchPull(s, state.pulls);
    if (state.pulls && !(state.pulls.available === false)) {
      const checks = cardChecks(pull, state.pulls.host);
      const text = pull ? button("", "chg-card-checks chg-bb-pr " + checks.state, () => selectView("pulls")) : span("chg-card-checks", "");
      if (pull) { const t = terms(); text.append(span("chg-card-ref", `${t.ref}${pull.number}`)); text.title = `${capitalize(t.long)} ${t.ref}${pull.number}`; }
      text.append(span("", checks.text));
      if (pull?.state === "OPEN" && watchOf(pull)?.on) text.prepend(eye("chg-card-watch", watchWords(watchOf(pull)).title));
      facts.appendChild(text);
    }
    card.appendChild(facts);
    if (state.gitMenu) card.appendChild(renderGitMenu(s));
    if (state.confirm?.kind === "push") {
      const row = div("chg-confirm");
      row.appendChild(span("", `Push to ${state.confirm.branch}, the default branch?`));
      row.appendChild(button("Push to " + state.confirm.branch, "chg-btn danger", () => doPush(true)));
      row.appendChild(button("Cancel", "chg-btn stage", () => { state.confirm = null; render(); }));
      card.appendChild(row);
    } else renderStep(card, s, pull);
    const landed = landedLine();
    if (landed) card.appendChild(landed);
    return card;
  }

  function renderStep(card, s, pull) {
    const repository = state.pulls?.repository;
    const step = nextStep(s, state.pulls, { armed: !!pull && isArmed(computer, repository, pull.number, state.pulls?.account?.id), signIn: hasAccounts() && state.pulls?.reason === "auth" && needsLogin(state.pulls, computer) });
    if (!step) return;
    if (step.note) card.appendChild(div("chg-card-note" + (step.kind === "done" && pull ? " done" : ""), step.kind === "done" && pull ? `✓ ${step.note}` : step.note));
    if (!step.label) return;
    const busy = { commit: "Committing…", push: "Pushing…", pull: "Pulling…", pr: "Opening…", merge: "Merging…", run: "Running all steps…" }[state.busy];
    const act = button(busy || step.label, step.quiet ? "chg-card-go quiet" : "chg-btn commit chg-card-go", () => {
      state.landed = "";
      if (step.kind === "commit") openCommitSheet();
      else if (step.kind === "push") doPush(false);
      else if (step.kind === "pull") sync("pull");
      else if (step.kind === "open") openPrSheet(s);
      else if (step.kind === "fix") fixIt(pull, (pull.checkRuns || []).filter(run => run.state === "failing"));
      else if (step.kind === "disarm") disarmMerge(computer, repository, pull.number, state.pulls?.account?.id);
      else if (step.kind === "later") armLater(pull, repository, state.pulls.remote);
      // The question with its method and commit stands on the request itself.
      else { selectView("pulls"); state.merge ??= { method: mergeMethods(state.pulls.host)[0][0], confirm: false }; state.merge.confirm = true; render(); }
    });
    act.dataset.step = step.kind;
    act.disabled = !!state.busy || !s.repository;
    card.appendChild(act);
  }

  function renderGitMenu(s) {
    const menu = div("chg-card-menu");
    menu.dataset.ownEscape = "";
    const item = (label, act, run) => {
      const b = button(label, "chg-card-item", () => { state.gitMenu = false; run(); });
      b.dataset.act = act; b.disabled = !!state.busy || !s.repository;
      menu.appendChild(b);
    };
    const files = s.files || [], open = files.filter(f => !f.staged), staged = files.filter(f => f.staged);
    if (store.can(computer, "gitPinnedPublish") && s.branch && !isDefaultBranch(s) && !["done", "merge"].includes(nextStep(s, state.pulls)?.kind)) item("Do all steps in one go", "all", () => files.length ? openCommitSheet(true) : openPlan(s));
    const plan = planPublish(s, branchPull(s, state.pulls)), next = nextStep(s, state.pulls)?.kind;
    if (plan.push && next !== "push") item("Push", "push", () => doPush(false));
    if (plan.pull?.open && next !== "open") item(`Open ${terms().long}…`, "open", () => openPrSheet(s));
    item("Fetch", "fetch", () => sync("fetch"));
    if (s.upstream && s.behind) item(`Pull ${s.behind}`, "pull", () => sync("pull"));
    item("New branch…", "new-branch", () => openBranchSheet(null, s.repository));
    item("Switch branch…", "switch", () => selectView("branches"));
    if (!state.worktree) item("Worktrees…", "worktrees", showWorktrees);
    if (open.length) item(`Stage all ${new Set(open.map(f => f.path)).size}`, "stage-all", () => { choose("open"); doStageAll(); });
    if (staged.length) item("Unstage all", "unstage-all", () => write(() => hookPost(computer, "/v1/git/unstage", scopeBody({ paths: staged.map(f => f.path), expectedRepository: repo() }))));
    // Said here and nowhere else: what an older Hook cannot do is simply not offered.
    if (["gitPinnedPublish", "gitDiffChoice", "pullWatch", "requestReview"].some(name => store.can(computer, name) === false)) menu.appendChild(div("chg-card-hint", `Update Phren on ${computer === "This computer" ? "this computer" : computer} for more`));
    menuKeys(menu, () => { state.gitMenu = false; render(); el.querySelector(".chg-card-more")?.focus(); });
    return menu;
  }

  // Arrows walk a menu's rows; Escape closes it alone.
  function menuKeys(menu, close, list = menu) {
    menu.addEventListener("keydown", e => {
      const buttons = [...list.children].filter(b => b.tagName === "BUTTON" && !b.disabled), at = buttons.indexOf(document.activeElement);
      if (e.key === "Escape") close();
      else if (e.key === "ArrowDown" || e.key === "ArrowUp") buttons[(at + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
      else return;
      e.preventDefault(); e.stopPropagation();
    });
  }

  function renderScope() {
    const bar = div("chg-scope");
    bar.appendChild(button("← All worktrees", "chg-scope-back", closeWorktree));
    bar.appendChild(div("chg-scope-name", state.worktreeTitle || "worktree"));
    return bar;
  }

  function subline(s) {
    // The branch bar above names the branch; this line counts the work.
    const n = s.totalFiles != null ? s.totalFiles : (s.files || []).length;
    if (!n) return "Nothing uncommitted";
    let line = `${countOf(n, "file")} changed`;
    const counts = [];
    if (s.additions) counts.push("+" + s.additions);
    if (s.deletions) counts.push("−" + s.deletions);
    if (counts.length) line += " " + counts.join(" ");
    return line;
  }

  function worktreeCaption(res) {
    const rows = Array.isArray(res) ? res : (res.worktrees || []);
    return countOf(rows.length, "worktree");
  }

  // ---- body ----------------------------------------------------------------
  function renderBody() {
    if (state.view === "history") return state.commit ? renderCommit() : renderHistory();
    if (state.view === "session") return renderSession();
    if (state.view === "branches") return renderBranches();
    if (state.view === "pulls") return renderPulls();
    if (state.view === "worktrees") return renderWorktrees();
    return state.choice === "open" ? renderChanges() : renderChoiceBody();
  }

  // By path and side, not position: status alone is re-read on other tabs and before staging.
  const itemFor = (f) => f && items.find(item => item.path === f.path && item.staged === !!f.staged);

  function renderChanges() {
    const body = div("chg-body");
    if (!state.status) { body.appendChild(loadingNote()); return body; }
    const staged = (state.status.files || []).filter((f) => f.staged);
    const changed = (state.status.files || []).filter((f) => !f.staged);
    if (!staged.length && !changed.length) {
      const empty = div("chg-empty");
      empty.appendChild(div("chg-empty-check", "✓"));
      empty.appendChild(div("", "Nothing uncommitted"));
      body.appendChild(empty);
      return body;
    }
    const reviewBar = div('chg-review-bar');
    reviewBar.appendChild(span('', `${ledger.count(items)} of ${items.length} reviewed`));
    const files = state.status.files || [];
    const index = files.findIndex(f => state.expanded?.path === f.path && !!f.staged === state.expanded.staged);
    const at = items.indexOf(itemFor(files[index]));
    const next = items[at < 0 ? items.findIndex(item => !ledger.reviewed(item)) : ledger.next(at,items)];
    const nextFile = next && files.find(f => f.path === next.path && !!f.staged === next.staged);
    const advance = button('Next unreviewed', 'chg-btn', () => { if (nextFile) toggleDiff(nextFile); });
    advance.disabled = !nextFile; reviewBar.appendChild(advance); body.appendChild(reviewBar);
    if (state.knows.findings.length) body.appendChild(renderKnows());
    if (staged.length) body.appendChild(renderSection("STAGED", staged));
    if (changed.length) body.appendChild(renderSection("CHANGES", changed));
    return body;
  }

  const citedFile = (item) => (item.citation && item.citation.file ? item.citation.file.replace(/^\.\//, "") : "");
  const knowsFor = (path) => state.knows.findings.filter((item) => item.match !== "symbol" && citedFile(item) === path);

  function renderKnows() {
    const k = state.knows;
    const card = div("chg-knows" + (k.open ? " open" : ""));
    const head = button("", "chg-knows-h", () => { k.open = !k.open; if (!k.open) k.file = null; render(); });
    head.setAttribute("aria-expanded", String(k.open));
    const files = new Set(k.findings.map(citedFile).filter(Boolean));
    const count = k.findings.length;
    head.append(span("chg-knows-mark", "◆"), span("", "Phren remembers"),
      span("chg-knows-sub", `${count} ${count === 1 ? "finding" : "findings"} about ${files.size > 1 ? `${files.size} of these files` : "these files"}`),
      span("chg-knows-chev", "›"));
    card.appendChild(head);
    if (!k.open) return card;
    const shown = k.file ? knowsFor(k.file) : k.findings;
    if (k.file) {
      const filter = div("chg-knows-filter");
      filter.append(span("", "In"), span("chg-chip", basename(k.file)));
      filter.appendChild(button("Show all", "chg-knows-cite", () => { k.file = null; render(); }));
      card.appendChild(filter);
    }
    const list = div("chg-knows-list");
    for (const item of shown) list.appendChild(renderKnowsItem(item));
    card.appendChild(list);
    return card;
  }

  function renderKnowsItem(item) {
    const k = state.knows;
    const row = div("chg-knows-item" + (k.full === item.id ? " full" : ""));
    row.title = k.full === item.id ? "" : "Show the whole finding";
    row.onclick = () => { k.full = k.full === item.id ? null : item.id; render(); };
    row.appendChild(div("chg-knows-text", item.text || ""));
    const meta = div("chg-knows-meta");
    if (item.type) meta.appendChild(span("chg-chip", item.type));
    const file = citedFile(item);
    const where = item.citation && item.citation.name ? item.citation.name : file ? basename(file) + (item.citation.line ? `:${item.citation.line}` : "") : "";
    if (where) {
      const cite = button(where, "chg-knows-cite", (e) => {
        e.stopPropagation();
        if (file) openHere(file, item.citation.line ? { line: item.citation.line } : {});
      });
      cite.title = file ? `Open ${file}` : where;
      meta.appendChild(cite);
    }
    const when = age(item.created);
    if (when) meta.appendChild(span("chg-pr-num", when));
    row.appendChild(meta);
    return row;
  }

  function renderSection(title, files) {
    const sec = div("chg-sec");
    const head = div("chg-sec-h");
    head.appendChild(span("", title));
    head.appendChild(span("chg-pill", String(files.length)));
    sec.appendChild(head);
    for (const f of files) addFile(sec, f);
    return sec;
  }

  // `inside`: a row of a new folder. It is read and commented on; the folder's own row stages it all.
  function addFile(sec, f, inside = false) {
    sec.appendChild(renderFileRow(f, inside));
    if (state.confirm && state.confirm.kind === "discard" && state.confirm.path === f.path) sec.appendChild(renderDiscardConfirm(f));
    else if (!f.directory && state.expanded && state.expanded.path === f.path && state.expanded.staged === !!f.staged) sec.appendChild(renderDiff(f));
    if (!f.directory || !(f.path in state.folders)) return;
    const rows = state.folders[f.path], list = div("chg-folder-files");
    if (Array.isArray(rows) && rows.length) {
      for (const row of rows) addFile(list, row, true);
      if (rows.total) list.appendChild(div("chg-note", `Showing ${rows.length} of ${rows.total} entries in this folder.`));
    }
    else list.appendChild(div("chg-note", rows === null ? "Loading…" : typeof rows === "string" ? rows : "No files to show in this folder."));
    sec.appendChild(list);
  }

  function renderFileRow(f, inside = false) {
    const row = div("chg-row");
    row.dataset.reviewRow = `${f.path}\x01${!!f.staged}`;
    // Keep the name opening the centre diff; Preview offers inline review.
    row.onclick = () => {
      if (f.directory) toggleFolder(f);
      else if (f.status === '?' || f.status === 'D') toggleDiff(f);
      else openHere(f.path, { diff: true });
    };
    row.appendChild(div("chg-tile " + tileClass(f.status), f.status === "?" ? "?" : f.status));
    const main = div("chg-main");
    const path = f.path.replace(/\/$/, "");
    main.appendChild(div("chg-name", basename(path) + (f.directory ? "/" : "")));
    const dir = inside ? "" : dirname(path);
    if (dir) main.appendChild(div("chg-folder", dir));
    row.appendChild(main);
    const stat = div("chg-stat");
    if (f.additions) stat.appendChild(span("chg-adds", "+" + f.additions));
    if (f.deletions) stat.appendChild(span("chg-dels", "−" + f.deletions));
    row.appendChild(stat);
    const known = knowsFor(f.path).length;
    if (known) {
      const badge = button("◆ " + known, "chg-knows-badge", (e) => { e.stopPropagation(); state.knows.open = true; state.knows.file = f.path; render(); });
      badge.title = `${known} Phren ${known === 1 ? "finding" : "findings"} about this file`;
      row.appendChild(badge);
    }
    const actions = div("chg-actions");
    const item = itemFor(f);
    const reviewed = ledger.reviewed(item);
    const mark = button(reviewed ? '✓' : '○', 'chg-btn chg-review-mark', e => { e.stopPropagation(); ledger.toggle(item); render(); });
    mark.setAttribute('aria-label',reviewed ? 'Mark file unreviewed' : 'Mark file reviewed');
    mark.setAttribute('aria-pressed', String(reviewed)); mark.disabled = !item?.fingerprint;
    mark.title = item?.fingerprint ? (reviewed ? 'Mark file unreviewed' : 'Mark file reviewed') : 'Cannot mark reviewed without a complete patch';
    if (!inside) row.appendChild(mark);
    if (f.directory) actions.appendChild(icon('≡', f.path in state.folders ? 'Close this folder' : 'Show the files in this folder', () => toggleFolder(f)));
    else {
      actions.appendChild(icon('≡', 'Preview diff and add comments', () => toggleDiff(f)));
      actions.appendChild(icon("↗", "Open file", () => openHere(f.path)));
    }
    if (f.status !== "?" && f.status !== "D") actions.appendChild(icon("⇄", "Open side-by-side diff", () => openHere(f.path, { diff: true })));
    if (inside) { row.appendChild(actions); return row; }
    if (f.staged) actions.appendChild(icon("−", "Unstage", () => doUnstage(f)));
    else {
      actions.appendChild(icon("+", "Stage", () => doStage(f)));
      actions.appendChild(icon("⋯", "More actions", () => { state.rowMenu = state.rowMenu === f.path ? null : f.path; render(); }));
    }
    row.appendChild(actions);
    if (state.rowMenu === f.path) row.appendChild(renderRowMenu(f));
    return row;
  }

  function renderRowMenu(f) {
    const menu = div("chg-row-menu");
    menu.onclick = (e) => e.stopPropagation();
    menu.appendChild(button("Discard", "chg-row-item danger", () => { state.rowMenu = null; state.confirm = { kind: "discard", path: f.path, fingerprint: f.fingerprint }; render(); }));
    return menu;
  }

  function renderDiscardConfirm(f) {
    const row = div("chg-confirm");
    row.appendChild(span("", `Discard changes to ${basename(f.path.replace(/\/$/, ""))}? This cannot be undone.`));
    row.appendChild(button("Discard", "chg-btn danger", doDiscard));
    row.appendChild(button("Cancel", "chg-btn stage", () => { state.confirm = null; render(); }));
    return row;
  }

  // ---- diff ----------------------------------------------------------------
  function renderDiff(f) {
    const data = state.diffs[f.path];
    const sections = ((data && data.sections) || []).filter(s => s.kind === (f.staged ? 'staged' : 'unstaged'));
    const key = JSON.stringify([f.path, !!f.staged, f.status, !!data, sections, state.addedText[f.path], notes.busy, notes.notes, notes.notes.indexOf(state.noteMenu)]);
    if (openDiff?.key === key && shown?.root.contains?.(openDiff.wrap)) {
      for (const kind of ['scroll','lines','buttons','notes']) renderRefs[kind].push(...openDiff.refs[kind]);
      return diffStub = makeDiv('chg-diff');
    }
    const outer = renderRefs;
    renderRefs = newRenderRefs();
    const refs = renderRefs, wrap = drawDiff(f, data, sections);
    renderRefs = outer;
    for (const kind of ['scroll','lines','buttons','notes']) renderRefs[kind].push(...refs[kind]);
    openDiff = { key, wrap, refs };
    return wrap;
  }

  function drawDiff(f, data, sections) {
    const wrap = div("chg-diff");
    // Added or untracked file with no diff hunks: show its content as additions.
    if (isAdded(f) && !hasHunks({ sections })) {
      renderAdded(wrap, f.path);
      return wrap;
    }
    if (!data) { wrap.appendChild(div("chg-diff-label", "Loading diff…")); return wrap; }
    if (!sections.length) { wrap.appendChild(div("chg-diff-label", "No changes to show.")); return wrap; }
    const multi = sections.length > 1;
    for (const sec of sections) {
      const box = div("chg-diff-sec");
      if (multi) box.appendChild(div("chg-diff-label", sec.kind === "staged" ? "Staged" : "Unstaged"));
      if (sec.binary) box.appendChild(div("chg-diff-label", "Binary file"));
      else renderPatch(box, sec.patch || "", f.path);
      if (sec.truncated) box.appendChild(div("chg-diff-label", "Diff truncated."));
      wrap.appendChild(box);
    }
    return wrap;
  }

  function renderAdded(wrap, path) {
    const text = state.addedText[path];
    if (text === null) { wrap.appendChild(div("chg-diff-label", "Could not read this file.")); return; }
    if (text === undefined) { wrap.appendChild(div("chg-diff-label", "Loading file…")); return; }
    const { hunks, truncated } = additionHunks(text);
    const box = div("chg-diff-sec");
    if (!hunks.length) box.appendChild(div("chg-diff-label", "Empty file."));
    // With no patch yet, a comment is tied to the file's own text.
    else renderHunks(box, hunks, path, text);
    if (truncated) box.appendChild(div("chg-diff-label", `Showing the first ${ADDED_FILE_MAX_LINES} lines`));
    wrap.appendChild(box);
  }

  // `part` tells two patches of one file apart (staged or not, one of several edits).
  function renderPatch(box, patch, path, part) {
    const parsed = parsePatch(patch);
    renderHunks(box, Array.isArray(parsed) ? parsed : (parsed && parsed.hunks) || [], path, patch, part);
  }

  function renderHunks(box, hunks, path, patch, part = state.expanded?.staged) {
    for (const hunk of hunks) {
      const header = hunkHeader(hunk);
      if (header) box.appendChild(div("chg-hunk", header));
      const lines = hunk.lines || [];
      annotate(lines);
      for (const line of lines) {
        box.appendChild(renderDiffLine(line, path, patch, part));
        if (state.view !== "changes") continue;
        for (const note of noteAt(notes.notes, { path, line, scope: scopeName() })) {
          if (renderRefs.notes.includes(note)) continue;
          renderRefs.notes.push(note);
          box.appendChild(noteCard(notes, note, { open: state.noteMenu === note, toggle: () => { state.noteMenu = state.noteMenu === note ? null : note; render(); } }));
        }
      }
    }
  }

  function renderDiffLine(line, path, patch, part) {
    const kind = line.kind === "add" ? "add" : line.kind === "del" ? "del" : "";
    const row = div("chg-line" + (kind ? " " + kind : ""));
    row.dataset.diffLine = `${path}\x01${part}\x01${line.oldLine}:${line.newLine}`;
    for (const side of ['old','new']) {
      const number = side === 'old' ? line.oldLine : line.newLine;
      if (number == null || state.view !== "changes") row.appendChild(span('ln',number == null ? '' : String(number)));
      else {
        const gutter = button(String(number), 'ln chg-note-gutter', e => { e.stopPropagation(); notes.add({path,line:number,side,text:line.text || '',checkout:reviewCheckout(),patch,scope:scopeName()}); });
        gutter.disabled = notes.busy;
        gutter.setAttribute('aria-label', `Add comment on ${path}:${number} (${side} side)`); row.appendChild(gutter);
      }
    }
    row.appendChild(span("mark", kind === "add" ? "+" : kind === "del" ? "−" : " "));
    const code = div("code");
    if (line.segments && line.segments.length) {
      const cls = kind === "del" ? "chg-word old-changed" : "chg-word new-changed";
      code.innerHTML = line.segments.map((s) => s.changed ? `<span class="${cls}">${escapeHtml(s.text)}</span>` : escapeHtml(s.text)).join("");
    } else {
      code.textContent = line.text == null ? "" : line.text;
    }
    row.appendChild(code);
    return row;
  }

  // Tag adjacent del→add pairs so wordSegments can tint only the changed words.
  function annotate(lines) {
    let i = 0;
    while (i < lines.length) {
      if (lines[i].kind !== "del") { i++; continue; }
      let d = i; while (d < lines.length && lines[d].kind === "del") d++;
      let a = d; while (a < lines.length && lines[a].kind === "add") a++;
      const dels = lines.slice(i, d), adds = lines.slice(d, a);
      for (let k = 0; k < Math.min(dels.length, adds.length); k++) {
        const seg = wordSegments(dels[k].text || "", adds[k].text || "");
        dels[k].segments = seg.old; adds[k].segments = seg.new;
      }
      i = a;
    }
  }

  async function toggleDiff(f) {
    state.rowMenu = null;
    // Next unreviewed stops at a new folder too, and shows what is in it.
    if (f.directory) { state.expanded = { path: f.path, staged: false }; if (f.path in state.folders) render(); else await toggleFolder(f); return; }
    const same = state.expanded && state.expanded.path === f.path && state.expanded.staged === !!f.staged;
    if (same) { state.expanded = null; render(); return; }
    state.expanded = { path: f.path, staged: !!f.staged };
    render();
    try { await loadDiff(f); state.error = ""; } catch (e) { if (e === SUPERSEDED) return; state.error = e.message || String(e); }
    render();
  }

  // ---- footer (working tree) -----------------------------------------------
  function renderFooter() {
    const foot = div("chg-footer");
    if (state.error) foot.appendChild(div("chg-error", state.error));
    if (state.confirm && state.confirm.kind === "stage") {
      const request = state.confirm;
      const { plan } = request;
      const card = div("chg-confirm chg-stage-confirm");
      card.appendChild(div("", `Stage ${plan.paths.length} ${plan.paths.length === 1 ? "path" : "paths"}?`));
      if (plan.directories.length) card.appendChild(div("", "Folders and their contents: " + plan.directories.join(", ")));
      if (plan.binary.length) card.appendChild(div("", "Untracked binary files without a text diff: " + plan.binary.join(", ")));
      if (plan.unknown.length) card.appendChild(div("", "Untracked files without complete counts: " + plan.unknown.join(", ")));
      if (request.detail) card.appendChild(div("", request.detail));
      const list = div("chg-stage-paths");
      for (const path of plan.paths.slice(0, 10)) list.appendChild(div("", path));
      if (plan.paths.length > 10) list.appendChild(div("", `and ${plan.paths.length - 10} more`));
      card.appendChild(list);
      const actions = div("chg-actions-row");
      const confirm = button("Stage", "chg-btn stage", () => staging.confirm());
      const cancel = button("Cancel", "chg-btn stage", () => { state.confirm = null; render(); });
      confirm.disabled = cancel.disabled = !!state.busy;
      actions.append(confirm, cancel);
      card.appendChild(actions);
      foot.appendChild(card);
    }
    return foot;
  }

  function openPrSheet(s) {
    // Nobody posts under a name that is not shown.
    if (hasAccounts() && (needsLogin(state.pulls, computer) || !identity(state.pulls?.account))) { dismissed = ""; selectView("pulls"); return; }
    state.sheet = { who: identity(state.pulls?.account), expectedAccount: state.pulls?.account?.id, title: "", body: "", repository: s.repository, base: s.defaultBranch || "", head: s.branch || "", error: "" };
    render();
  }

  function autosize(ta) {
    ta.style.height = "auto";
    ta.style.height = Math.min(ta.scrollHeight, 96) + "px";
  }

  // ---- history -------------------------------------------------------------
  function sectionHead(title, count) {
    const head = div("chg-sec-h");
    head.appendChild(span("", title));
    if (count != null) head.appendChild(span("chg-pill", String(count)));
    return head;
  }

  function renderHistory() {
    const body = div("chg-body");
    if (!state.log) { body.appendChild(loadingNote()); return body; }
    const commits = state.log.commits || [];
    const uncommitted = state.log.uncommitted;
    if (uncommitted && uncommitted.files > 0) body.appendChild(renderUncommittedRow(uncommitted));
    if (!commits.length) {
      const empty = div("chg-empty");
      empty.appendChild(div("chg-empty-icon", "⟲"));
      empty.appendChild(div("", "No commits yet"));
      body.appendChild(empty);
      return body;
    }
    for (const c of commits) body.appendChild(renderCommitRow(c));
    return body;
  }

  function renderUncommittedRow(u) {
    const row = div("chg-log-row");
    const mid = div("chg-log-mid");
    mid.appendChild(div("chg-log-subject", "Uncommitted changes"));
    mid.appendChild(div("chg-log-meta", countOf(u.files, "file")));
    row.appendChild(mid);
    const stat = div("chg-stat");
    if (u.additions) stat.appendChild(span("chg-adds", "+" + u.additions));
    if (u.deletions) stat.appendChild(span("chg-dels", "−" + u.deletions));
    row.appendChild(stat);
    return row;
  }

  function renderCommitRow(c) {
    const row = div("chg-log-row");
    row.appendChild(span("chg-sha", c.short || (c.sha || "").slice(0, 7)));
    const mid = div("chg-log-mid");
    mid.appendChild(div("chg-log-subject", c.subject || ""));
    mid.appendChild(div("chg-log-meta", `${c.author || ""} · ${age(c.date)}`));
    const refs = (c.refs || []).filter((r) => r && r.name);
    if (refs.length) {
      const wrap = div("chg-refs");
      for (const r of refs) wrap.appendChild(span("chg-ref " + (r.kind || ""), r.name));
      mid.appendChild(wrap);
    }
    row.appendChild(mid);
    row.title = c.sha || "";
    row.onclick = async () => { const read = loadCommit(c.sha); render(); await read; render(); };
    row.appendChild(icon("⧉", "Copy " + (c.short || ""), () => copy(c.sha, c.short || "")));
    return row;
  }

  // ---- commit detail ---------------------------------------------------------
  function renderCommit() {
    const body = div("chg-body");
    const head = div("chg-commit-head");
    head.appendChild(button("← History", "chg-back", () => { state.commit = null; render(); }));
    const c = state.commit;
    if (!c.data) { head.appendChild(div("chg-empty", c.error || "Loading commit…")); body.appendChild(head); return body; }
    const d = c.data;
    head.appendChild(div("chg-commit-subject", d.subject || ""));
    if (d.body) head.appendChild(div("chg-commit-body", d.body));
    const meta = div("chg-commit-meta");
    meta.appendChild(button(d.short || d.sha.slice(0, 7), "chg-copy", () => copy(d.sha, d.short)));
    meta.appendChild(span("", `${d.author || ""} · ${age(d.date)}`));
    if (d.committer && d.committer !== d.author) meta.appendChild(span("", `committed by ${d.committer}`));
    if ((d.parents || []).length > 1) meta.appendChild(span("chg-chip", `merge of ${d.parents.length}`));
    const stat = div("chg-stat");
    stat.appendChild(span("", countOf(d.totalFiles, "file")));
    if (d.additions) stat.appendChild(span("chg-adds", "+" + d.additions));
    if (d.deletions) stat.appendChild(span("chg-dels", "−" + d.deletions));
    meta.appendChild(stat);
    head.appendChild(meta);
    const refs = (d.refs || []).filter((r) => r && r.name);
    if (refs.length) {
      const wrap = div("chg-refs");
      for (const r of refs) wrap.appendChild(span("chg-ref " + (r.kind || ""), r.name));
      head.appendChild(wrap);
    }
    body.appendChild(head);
    const sec = div("chg-sec");
    sec.appendChild(sectionHead("FILES", (d.files || []).length));
    for (const f of d.files || []) {
      const row = div("chg-row");
      row.dataset.path = f.path;
      row.appendChild(div("chg-tile " + tileClass(f.status), f.status));
      const main = div("chg-main");
      main.appendChild(div("chg-name", basename(f.path)));
      const dir = f.oldPath && f.oldPath !== f.path ? `${f.oldPath} →` : dirname(f.path);
      if (dir) main.appendChild(div("chg-folder", dir));
      row.appendChild(main);
      const st = div("chg-stat");
      if (f.binary) st.appendChild(span("", "binary"));
      else { if (f.additions) st.appendChild(span("chg-adds", "+" + f.additions)); if (f.deletions) st.appendChild(span("chg-dels", "−" + f.deletions)); }
      row.appendChild(st);
      row.onclick = () => openHere(f.path, { commit: { sha: d.sha, short: d.short, parent: (d.parents || [])[0] || null, oldPath: f.oldPath || f.path } });
      sec.appendChild(row);
    }
    if (d.truncated) sec.appendChild(div("chg-note", `Showing ${(d.files || []).length} of ${d.totalFiles} files; some patches were cut short.`));
    body.appendChild(sec);
    return body;
  }

  // ---- this session -----------------------------------------------------------
  function renderSession() {
    const body = div("chg-body");
    const res = state.session;
    if (!res) { body.appendChild(loadingNote()); return body; }
    const files = res.files || [];
    if (!files.length) {
      const empty = div("chg-empty");
      empty.appendChild(div("chg-empty-icon", "◇"));
      empty.appendChild(div("", "This session has not changed any files yet"));
      empty.appendChild(div("chg-folder", "Edits and shell commands the agent runs are recorded here as they happen."));
      body.appendChild(empty);
      return body;
    }
    body.appendChild(div("chg-session-sum", `${countOf(res.calls, "tool call")} changed ${countOf(res.totalFiles, "file")} · +${res.additions} −${res.deletions}` + (res.others ? ` · ${res.others} in other repositories` : "")));
    const sec = div("chg-sec");
    sec.appendChild(sectionHead("CHANGED BY THIS AGENT", files.length));
    const uncommitted = new Set((state.status?.files || []).map((f) => f.path));
    for (const f of files) {
      const row = div("chg-row");
      row.dataset.path = f.path;
      row.appendChild(div("chg-tile " + tileClass(f.status), f.status));
      const main = div("chg-main");
      main.appendChild(div("chg-name", basename(f.path)));
      main.appendChild(div("chg-folder", [dirname(f.path), countOf(f.edits.length, "edit"), uncommitted.has(f.path) ? "uncommitted" : "committed"].filter(Boolean).join(" · ")));
      row.appendChild(main);
      const st = div("chg-stat");
      if (f.added) st.appendChild(span("chg-adds", "+" + f.added));
      if (f.removed) st.appendChild(span("chg-dels", "−" + f.removed));
      row.appendChild(st);
      const actions = div("chg-actions");
      if (uncommitted.has(f.path) && f.status !== "D") actions.appendChild(icon("⇄", "Open the file's uncommitted diff", () => openHere(f.path, { diff: true })));
      actions.appendChild(icon("↗", "Open file", () => openHere(f.path)));
      row.appendChild(actions);
      row.onclick = () => { state.sessionOpen = state.sessionOpen === f.path ? null : f.path; render(); };
      sec.appendChild(row);
      if (state.sessionOpen === f.path) {
        const wrap = div("chg-diff");
        if (f.redacted || f.binary) wrap.appendChild(div("chg-diff-label", f.binary ? "Binary file" : "Patch hidden: this looks like a secrets file."));
        f.edits.forEach((e, i) => {
          const box = div("chg-diff-sec");
          const label = div("chg-edit-label");
          label.appendChild(span("", `Edit ${i + 1} of ${f.edits.length}`));
          const es = div("chg-stat");
          if (e.added) es.appendChild(span("chg-adds", "+" + e.added));
          if (e.removed) es.appendChild(span("chg-dels", "−" + e.removed));
          label.appendChild(es);
          box.appendChild(label);
          if (e.patch) renderPatch(box, e.patch, f.path);
          if (e.truncated) box.appendChild(div("chg-diff-label", "Patch truncated."));
          wrap.appendChild(box);
        });
        sec.appendChild(wrap);
      }
    }
    body.appendChild(sec);
    return body;
  }

  // ---- branches ------------------------------------------------------------
  function renderBranches() {
    const body = div("chg-body");
    const res = state.branches;
    if (!res) { body.appendChild(loadingNote()); return body; }
    const local = res.local || [], remote = res.remote || [];
    if (!local.length && !remote.length) {
      const empty = div("chg-empty");
      empty.appendChild(div("chg-empty-icon", "⑂"));
      empty.appendChild(div("", "No branches yet"));
      body.appendChild(empty);
      return body;
    }
    if (state.confirm && ["switch", "track", "carry"].includes(state.confirm.kind)) body.appendChild(renderBranchConfirm());
    if (local.length) {
      body.appendChild(sectionHead("LOCAL", local.length));
      for (const b of local) body.appendChild(renderBranchRow(b, res.current, false));
    }
    if (remote.length) {
      body.appendChild(sectionHead("REMOTE", remote.length));
      for (const b of remote) body.appendChild(renderBranchRow(b, res.current, true));
    }
    return body;
  }

  function renderBranchRow(b, current, isRemote) {
    const row = div("chg-branch-row");
    row.appendChild(span("chg-branch-check", b.name === current ? "✓" : ""));
    row.appendChild(span("chg-branch-name", b.name));
    if (b.upstream) row.appendChild(span("chg-branch-up", b.upstream));
    const track = div("chg-track");
    if (b.ahead > 0) track.appendChild(span("up", "↑" + b.ahead));
    if (b.behind > 0) track.appendChild(span("down", "↓" + b.behind));
    row.appendChild(track);
    row.dataset.branch = b.name;
    const isCurrent = !isRemote && b.name === current;
    const repository = state.branches?.repository ?? repo();
    if (isCurrent) row.title = `${b.name} is checked out`;
    else if (isRemote) row.title = `Check out ${b.name} as a local branch`;
    else row.title = `Switch to ${b.name}`;
    row.onclick = () => {
      if (isCurrent || !repository) return;
      if (isRemote) {
        const local = localForRemote(b.name);
        const exists = (state.branches?.local || []).some((l) => l.name === local);
        state.confirm = exists ? { kind: "switch", branch: local, repository } : { kind: "track", branch: local, repository, startPoint: b.name };
      } else state.confirm = { kind: "switch", branch: b.name, repository };
      render();
    };
    row.appendChild(icon("⧉", "Copy " + b.name, () => copy(b.name, b.name)));
    row.appendChild(icon("⟲", "History of " + b.name, () => { state.logRef = b.name; state.log = null; state.view = "history"; state.commit = null; render(); refresh(true); }));
    if (!isRemote && repository) row.appendChild(icon("+", "New branch from " + b.name, () => openBranchSheet(b.name, repository)));
    return row;
  }

  function renderBranchConfirm() {
    const c = state.confirm;
    const row = div("chg-confirm");
    if (c.kind === "carry") {
      row.appendChild(span("", c.message));
      row.appendChild(button("Switch with changes", "chg-btn commit", () => checkout({ ...c.request, carry: true })));
    } else if (c.kind === "track") {
      row.appendChild(span("", `Check out ${c.startPoint} as ${c.branch}, tracking it?`));
      row.appendChild(button("Check out", "chg-btn commit", () => checkout({ branch: c.branch, repository: c.repository, create: true, startPoint: c.startPoint })));
    } else {
      row.appendChild(span("", `Switch to ${c.branch}?`));
      row.appendChild(button("Switch", "chg-btn commit", () => checkout({ branch: c.branch, repository: c.repository })));
    }
    row.appendChild(button("Cancel", "chg-btn stage", () => { state.confirm = null; render(); }));
    return row;
  }

  // ---- pull requests -------------------------------------------------------
  function pullColor(p) {
    if (p.draft) return "var(--muted)";
    if (p.state === "MERGED") return "var(--accent)";
    if (p.state === "CLOSED") return "var(--danger)";
    if (p.state === "OPEN") return "var(--done)";
    return "var(--muted)";
  }


  function renderPulls() {
    const body = div("chg-body");
    const res = state.pulls;
    if (!res) { body.appendChild(loadingNote()); return body; }
    if (hasAccounts() && res.available !== false && res.host?.kind && !identity(res.account)) {
      body.appendChild(div("chg-log-meta", "Check your login in Settings › Accounts before posting."));
    }
    if (hasAccounts() && needsLogin(res, computer)) {
      const key = JSON.stringify([state.worktree, res.repository, res.host, res.account?.id]);
      if (key !== dismissed) {
        if (login?.key !== key) {
          const here = () => visible && state.view === "pulls" && login?.key === key;
          const host = { ...res.host, saveToken: (token, press) => hookPost(computer, "/v1/git/host-token",
            scopeBody({ token, press, expectedHost: res.host.apiHost, expectedRepository: res.repository })) };
          login = { key, card: signIn({ computer, host, suggested: res.suggested, project: projectOf(ctx.child), repository: res.repository, here,
            cancel() { dismissed = key; login = null; render(); },
            done() { login = null; state.pulls = null; render(); refresh(true); },
          }) };
        }
        body.appendChild(login.card);
        return body;
      }
      body.appendChild(button("Sign in", "chg-btn stage", () => { dismissed = ""; render(); }));
      return body;
    }
    login = null;
    body.appendChild(renderHostBar(res));
    if (res.available === false) {
      // GitLab and gitboy sign in with a token this computer stores; the rest
      // say why in the host's own terms (a missing CLI, an unplaced remote).
      if (res.reason === "auth" && res.host && (res.host.kind === "gitlab" || res.host.kind === "gitboy")) { body.appendChild(renderConnect(res)); return body; }
      const empty = div("chg-empty");
      const t = hostTerms(res.host);
      empty.appendChild(div("", `${capitalize(hostWords(state.pulls?.host).request.plural)} are not available here`));
      empty.appendChild(div("chg-folder", res.message || `${t.name} did not answer on this computer.`));
      body.appendChild(empty);
      return body;
    }
    const pulls = res.pulls || [];
    if (res.current) body.appendChild(renderCurrentPull(res.current, res.host));
    if (!pulls.length && !res.current) {
      const empty = div("chg-empty");
      empty.appendChild(div("", `No open ${hostWords(state.pulls?.host).request.plural}`));
      body.appendChild(empty);
      return body;
    }
    const others = pulls.filter((p) => !res.current || p.number !== res.current.number);
    if (others.length) body.appendChild(sectionHead(`OPEN ${hostWords(state.pulls?.host).request.plural.toUpperCase()}`, others.length));
    for (const p of others) body.appendChild(renderPullRow(p));
    return body;
  }

  // The remote's host, who this computer reads it as, and a way out to its site.
  function renderHostBar(res) {
    const host = res.host || {};
    const bar = div("chg-host");
    const who = div("chg-host-who");
    who.appendChild(div("chg-host-name", host.kind ? `${host.name}${host.domain && host.domain !== hostWords(host).publicDomain ? ` · ${host.domain}` : ""}` : "No git host"));
    const account = res.account;
    const via = hasAccounts() ? computer : account ? { environment: "from the environment", file: "connected here", cli: `via ${hostWords(host).cli}` }[account.source] || "" : host.kind === "github" ? `via ${hostWords(host).cli}` : "";
    const line = account && account.user ? `@${account.user}${via ? ` · ${via}` : ""}` : via;
    if (line || (account && account.source === "file")) {
      const sub = div("chg-host-sub", line);
      if (!hasAccounts() && account?.source === "file" && res.repository) { const out = button("Disconnect", "chg-host-link", () => doConnect("", { ...host }, res.repository, account.id)); sub.appendChild(out); }
      who.appendChild(sub);
    }
    bar.appendChild(who);
    if (host.webUrl) bar.appendChild(button(`Open on ${host.kind ? host.name : "the host"} ↗`, "chg-host-btn", () => window.open(host.webUrl, "_blank", "noopener")));
    return bar;
  }

  function renderConnect(res) {
    const c = state.connect || (state.connect = { token: "", error: "", host: { ...res.host }, repository: res.repository });
    // A refresh may replace state.pulls before it finishes. Keep a typed token
    // bound to the destination the visible card told the owner about.
    if (!c.token && state.busy !== "connect") c.host = { ...res.host };
    const host = { ...(c.host || res.host) };
    const card = div("chg-connect");
    const head = div("chg-connect-h");
    head.appendChild(hostMark(host.kind, 30));
    const words = div("");
    words.appendChild(div("chg-connect-title", `Connect ${host.name}`));
    words.appendChild(div("chg-connect-sub", `See ${hostWords(host).request.plural}, ${hostWords(host).checks.plural} and reviews for ${host.domain} here, and merge from this pane.`));
    words.appendChild(div("chg-connect-sub", tokenDestinationText(host)));
    head.appendChild(words);
    card.appendChild(head);
    const steps = div("chg-connect-steps");
    const page = tokenPage(host);
    const one = div("chg-connect-step");
    one.appendChild(span("chg-connect-n", "1"));
    const oneBody = div("chg-connect-body");
    oneBody.appendChild(span("", hostWords(host).token.hint));
    if (page) oneBody.appendChild(button("Open token page ↗", "chg-host-btn", () => window.open(page, "_blank", "noopener")));
    one.appendChild(oneBody);
    steps.appendChild(one);
    const two = div("chg-connect-step");
    two.appendChild(span("chg-connect-n", "2"));
    const twoBody = div("chg-connect-body row");
    two.appendChild(twoBody);
    const input = document.createElement("input");
    input.type = "password"; input.className = "chg-connect-input"; input.placeholder = hostWords(host).token.placeholder;
    input.autocomplete = "off"; input.spellcheck = false; input.value = c.token;
    input.oninput = () => { c.token = input.value; c.error = ""; };
    input.onkeydown = (e) => { if (e.key === "Enter") doConnect(c.token, host, c.repository); };
    twoBody.appendChild(input);
    const connect = button(state.busy === "ask" ? "Confirm on your phone…" : state.busy === "connect" ? "Checking…" : "Connect", "chg-btn commit", () => doConnect(c.token, host, c.repository));
    connect.disabled = !c.repository || !!state.busy;
    twoBody.appendChild(connect);
    steps.appendChild(two);
    card.appendChild(steps);
    if (c.error) card.appendChild(div("chg-error", c.error));
    card.appendChild(div("chg-connect-foot", `The token is checked with ${host.name}, then stored only on that computer (mode 600), never in your Phren store. You can also run: phren bridge git-host set ${host.domain} ${host.kind}`));
    return card;
  }

  async function doConnect(token, host, repository, expectedAccount) {
    if (state.busy || !repository) return;
    state.busy = "connect"; render();
    try {
      const res = await withPhone(computer, press => hookPost(computer, "/v1/git/host-token", scopeBody({ press, ...(expectedAccount ? { expectedAccount } : {}), token: String(token || "").trim(), expectedRepository: repository, expectedHost: host.apiHost ?? host.domain })),
        asking => { state.busy = asking ? "ask" : "connect"; render(); });
      if (res && res.ok) {
        state.connect = null;
        toast(res.disconnected ? `Disconnected ${res.domain}` : `Connected${res.user ? ` as @${res.user}` : ""}`);
        acceptPulls(await hookPost(computer, "/v1/git/pulls", scopeBody()));
      } else (state.connect || (state.connect = { token: "" })).error = (res && res.message) || "The host refused that token.";
    } catch (e) { (state.connect || (state.connect = { token: "" })).error = e?.code === "host-changed" ? hostTokenError(e) : newerHook(e, "host-token"); }
    finally { state.busy = null; render(); }
  }

  // ---- Watch: a failed check, a review, a comment or a conflict wakes the agent ----
  const watchOf = (p) => store.can(computer, "pullWatch") && state.pulls?.current?.number === p.number ? state.pulls.watch : null;

  function watchSwitch(p, watch) {
    const b = button("", "chg-watch", () => setWatch(p, !watch.on));
    b.setAttribute("role", "switch"); b.setAttribute("aria-checked", String(watch.on)); b.setAttribute("aria-label", "Watch");
    b.title = watch.on ? "Stop waking the agent" : `Wake the agent when something happens on this ${terms().long}`;
    b.disabled = state.busy === "watch";
    b.append(span("", "Watch"), span("chg-watch-track", ""));
    return b;
  }

  function watchNote(watch) {
    const words = watchWords(watch, { request: terms().long, working: ctx.child?.agentStatus === "working" });
    const note = div("chg-watch-note " + words.state);
    if (words.title) {
      const title = div("chg-watch-title");
      if (words.state === "on") title.appendChild(eye("chg-watch-eye"));
      title.appendChild(span("", words.title));
      note.appendChild(title);
    }
    for (const line of words.lines) note.appendChild(div("", line));
    return note;
  }

  async function setWatch(p, on) {
    const { repository, remote } = state.pulls;
    if (state.busy || !repository || !remote) return;
    state.busy = "watch"; render();
    try {
      const res = await hookPost(computer, "/v1/git/pr/watch", scopeBody({ number: p.number, on, expectedRepository: repository, expectedRemote: remote }));
      // A read that finished meanwhile may hold another branch's request.
      if (state.pulls?.current?.number === p.number && state.pulls.remote === remote) state.pulls = { ...state.pulls, watch: res.watch };
    } catch (e) { toast(e?.message || "Watch could not be changed."); }
    finally { state.busy = null; render(); el.querySelector(".chg-watch")?.focus(); }
  }

  function renderCurrentPull(p, host) {
    const t = terms();
    const card = div("chg-req " + (p.checks || "none"));
    const top = div("chg-req-top");
    top.appendChild(span("chg-req-state " + reqState(p), reqStateLabel(p)));
    top.appendChild(span("chg-req-num", `${t.ref}${p.number}`));
    if (p.updated) top.appendChild(span("chg-req-age", age(p.updated)));
    const watch = p.state === "OPEN" ? watchOf(p) : null;
    if (watch) top.appendChild(watchSwitch(p, watch));
    card.appendChild(top);
    const title = div("chg-req-title", p.title || "");
    title.title = p.url || "";
    title.onclick = () => { if (p.url) window.open(p.url, "_blank", "noopener"); };
    card.appendChild(title);
    const route = div("chg-req-route");
    route.appendChild(span("chg-chip", p.head || ""));
    route.appendChild(span("chg-req-arrow", "→"));
    route.appendChild(span("chg-chip", p.base || ""));
    if (p.author) route.appendChild(span("chg-req-by", `by @${p.author}`));
    if (typeof p.ahead === "number" && p.ahead) route.appendChild(span("chg-req-by", `${p.ahead} ahead`));
    if (typeof p.behind === "number" && p.behind) route.appendChild(span("chg-req-by", `${p.behind} behind`));
    card.appendChild(route);
    if (watch) card.appendChild(watchNote(watch));
    card.appendChild(runsButton({ computer, project: projectOf(ctx.child), branch: p.head, pull: p.number, host, webUrl: p.url }, "chg-btn stage"));

    const chips = div("chg-req-chips");
    const review = { APPROVED: ["Approved", "ok"], CHANGES_REQUESTED: ["Changes requested", "bad"], REVIEW_REQUIRED: ["Review required", "wait"] }[p.reviewDecision];
    if (review) chips.appendChild(span("chg-pill " + review[1], review[0] + (p.approvals ? ` · ${p.approvals.given}${p.approvals.required ? `/${p.approvals.required}` : ""}` : "")));
    else if (p.approvals && p.approvals.given) chips.appendChild(span("chg-pill ok", countOf(p.approvals.given, "approval")));
    if (typeof p.comments === "number" && p.comments) chips.appendChild(span("chg-pill", countOf(p.comments, "comment")));
    if (p.conflicts) chips.appendChild(span("chg-pill bad", "Conflicts"));
    if (chips.childNodes.length) card.appendChild(chips);


    const runs = p.checkRuns || [];
    if (runs.length || p.pipeline) card.appendChild(renderPipeline(p, runs));
    else if (p.checks == null) card.appendChild(div("chg-log-meta", `No checks reported for this ${t.long}.`));

    const merge = mergeAvailability(p);
    if (p.mergeState || (p.blockers && p.blockers.length)) card.appendChild(renderMergeBanner(p));
    if (merge.show && hostWords(host).actions.merge) card.appendChild(renderMergeBar(p, host, merge));
    return card;
  }

  function reqState(p) { return p.state === "MERGED" ? "merged" : p.state === "CLOSED" ? "closed" : p.draft ? "draft" : "open"; }
  function reqStateLabel(p) { return { merged: "Merged", closed: "Closed", draft: "Draft", open: "Open" }[reqState(p)]; }

  function renderPipeline(p, runs) {
    const box = div("chg-pipe");
    const head = div("chg-pipe-h");
    // GitHub reports checks; GitLab and gitboy run a pipeline.
    const what = hostWords(state.pulls?.host).checks.status;
    const word = checksWord(p.checks, what) || what;
    const label = span("chg-pipe-word " + (p.checks || ""), word);
    if (p.pipeline && p.pipeline.url) { label.classList.add("link"); label.onclick = () => window.open(p.pipeline.url, "_blank", "noopener"); label.title = p.pipeline.url; }
    head.appendChild(label);
    if (runs.length) head.appendChild(span("chg-pipe-sum", checksSummary(runs).replace(/(\d) /g, "$1\u00a0")));
    box.appendChild(head);
    const bar = div("chg-pipe-bar");
    for (const seg of pipelineSegments(runs)) {
      const s = div("chg-pipe-seg " + seg.state);
      s.style.flexGrow = String(seg.count);
      s.title = `${seg.count} ${seg.state}`;
      bar.appendChild(s);
    }
    if (runs.length) box.appendChild(bar);
    for (const group of groupRuns(runs)) {
      const list = div("chg-checks-list");
      if (group.name) list.appendChild(div("chg-check-group", group.name));
      for (const r of group.runs) {
        const row = div("chg-check" + (r.url ? " link" : ""));
        row.appendChild(span("chg-check-state " + r.state, { failing: "✕", pending: "", passing: "✓", skipped: "–", neutral: "○" }[r.state] ?? "○"));
        const name = span("chg-check-name", r.name);
        if (r.detail) name.title = r.detail;
        row.appendChild(name);
        if (r.detail && r.state === "failing") row.appendChild(span("chg-check-detail", r.detail));
        const d = durationText(r.seconds);
        if (d) row.appendChild(span("chg-check-wf", d));
        if (r.url) { row.title = r.url; row.onclick = () => window.open(r.url, "_blank", "noopener"); row.appendChild(span("chg-check-go", "↗")); }
        list.appendChild(row);
      }
      box.appendChild(list);
    }
    const failing = runs.filter((r) => r.state === "failing");
    if (failing.length) {
      void loadSeen(p, failing);
      // A watched request wakes its own agent: no second one for the same failure.
      if (ctx.child && p.head && !watchOf(p)?.on) box.appendChild(renderFixIt(p, failing));
      if (state.seen.results.length) box.appendChild(renderSeen(failing));
    }
    return box;
  }


  // gitboy's "Seen this before" on a failed job: the project's findings and
  // truths that match the failing checks' names and messages. Asked once per
  // head and set of failures; best effort.
  async function loadSeen(p, failing) {
    const project = ctx.child ? projectOf(ctx.child) : "";
    const q = failing.map((r) => [r.name, r.detail].filter(Boolean).join(": ")).join("\n").slice(0, 1000);
    const key = `${project}\u0000${p.number}\u0000${p.headSha || ""}\u0000${q}`;
    if (!project || !q.trim() || key === state.seen.key) return;
    state.seen = { key, results: [] };
    let results = [];
    try {
      const body = await hookGet(computer, `/v1/projects/${encodeURIComponent(project)}/memory/search`, { q, limit: "3" });
      results = Array.isArray(body?.results) ? body.results : [];
    } catch { /* an older Hook or a project outside the store: nothing to show */ }
    if (state.seen.key !== key) return;
    state.seen.results = results;
    if (results.length && !typing()) render();
  }

  // A new worker on this branch with the failures and what Phren remembers,
  // through the launch sheet so the harness and computer can still change.
  function fixIt(p, failing) {
    const t = terms();
    openLaunchSheet({
      project: projectOf(ctx.child), computer, title: `Fix ${t.ref}${p.number}`, label: `Fix ${t.ref}${p.number}`,
      prompt: fixItPrompt({ ref: t.ref, number: p.number, title: p.title, head: p.head, url: p.url, failing, remembered: state.seen.results }),
    });
  }
  function renderFixIt(p, failing) {
    const row = div("chg-fixit");
    const go = button("Fix it", "chg-btn stage", () => fixIt(p, failing));
    go.title = "Start a new agent on this branch with the failing checks";
    row.append(go, span("chg-fixit-sub", `Start a new agent on ${p.head} with ${failing.length === 1 ? "the failure" : `the ${failing.length} failures`}${state.seen.results.length ? " and what Phren remembers" : ""}`));
    return row;
  }

  function renderSeen(failing) {
    const box = div("chg-seen");
    const head = div("chg-seen-h");
    head.append(span("chg-knows-mark", "◆"), span("", "Seen this before"), span("chg-knows-sub", "Phren remembers"));
    box.appendChild(head);
    for (const hit of state.seen.results) {
      const row = div("chg-seen-item");
      row.appendChild(div("chg-knows-text", hit.text || ""));
      const meta = div("chg-knows-meta");
      meta.appendChild(span("chg-chip", hit.kind === "truth" ? "truth" : (hit.finding && hit.finding.type) || "finding"));
      const cite = hit.finding && hit.finding.citation;
      if (cite && (cite.name || cite.file)) meta.appendChild(span("chg-pr-num", cite.name || basename(cite.file) + (cite.line ? `:${cite.line}` : "")));
      const ask = button("Ask the agent", "chg-knows-cite", () => ctx.ask(seenPrompt(failing, hit)));
      ask.title = "Put this failure and what Phren remembers in the chat";
      meta.appendChild(ask);
      row.appendChild(meta);
      box.appendChild(row);
    }
    return box;
  }

  const seenPrompt = (failing, hit) => [
    `CI is failing on this branch: ${failing.map((r) => r.detail ? `${r.name} (${r.detail})` : r.name).join(", ")}.`,
    `Phren remembers: ${hit.text}`,
    "Check whether this is the same problem and fix it.",
    "",
  ].join("\n");

  function renderMergeBanner(p) {
    const tone = p.mergeState === "CLEAN" ? "ok" : p.mergeState === "DIRTY" ? "bad" : p.mergeState === "UNKNOWN" ? "" : "wait";
    const banner = div("chg-merge-banner " + tone);
    banner.appendChild(div("chg-merge-word", p.mergeDetail || pullStanding({ mergeState: p.mergeState }) || "Merge state unknown"));
    const extra = (p.blockers || []).filter((b) => b !== p.mergeDetail);
    if (extra.length) { const ul = document.createElement("ul"); for (const b of extra) { const li = document.createElement("li"); li.textContent = b; ul.appendChild(li); } banner.appendChild(ul); }
    return banner;
  }

  function acceptPulls(data) {
    const pull = data.current;
    const previous = state.pulls;
    if (state.sheet && !state.sheet.kind && state.sheet.expectedAccount !== data.account?.id) {
      state.sheet = null;
      const who = identity(data.account);
      state.notice = { title: "The account changed", message: who ? `Now using ${who}. Please review it again.` : "Check your account before trying again." };
    }
    if (!pull || !previous?.current || pull.headSha !== previous.current.headSha || pull.number !== previous.current.number
        || data.account?.id !== previous.account?.id || data.repository !== previous.repository || data.remote !== previous.remote) state.merge = null;
    // An identical redraw keeps its method selector and handlers. Withdraw only the unverified question.
    else if (!pull.headSha && state.merge) state.merge.confirm = false;
    state.pulls = data;
  }

  const armLater = (p, repository, remote, method = mergeMethods(state.pulls?.host)[0][0]) => armMerge({
    computer, scope: scopeBody(), expectedAccount: state.pulls?.account?.id, number: p.number, method, headSha: p.headSha, repository, remote,
    ref: terms().ref, title: p.title || "", project: projectOf(ctx.child),
  });

  function renderMergeBar(p, host, avail) {
    const m = state.merge ??= { method: mergeMethods(host)[0][0], confirm: false };
    const remote = state.pulls?.remote;
    const bar = div("chg-merge");
    const passing = hasAccounts() && hostWords(host).checks.one === "pipeline" ? "the pipeline passes" : "checks pass";
    const account = state.pulls?.account;
    const who = identity(account);
    if (hasAccounts() && !who) return div("chg-log-meta", "Sign in before merging.");
    if (who && !m.confirm) bar.appendChild(div("chg-log-meta", "Merge as " + who));
    const repository = state.pulls?.repository;
    if (!avail.enabled || !repository) { bar.appendChild(div("chg-log-meta", avail.why || "Refresh to identify the checkout.")); return bar; }
    const whenReady = hostWords(host).checks.one === "pipeline" ? "when the pipeline passes" : "when checks pass";
    const methodLabel = (mergeMethods(host).find(([k]) => k === m.method) || [, "Merge"])[1];
    if (m.confirm) {
      const sha = p.headSha ? p.headSha.slice(0, 7) : "";
      bar.appendChild(div("chg-merge-ask", `${methodLabel} ${terms().ref}${p.number}${sha ? ` at ${sha}` : ""} into ${p.base || "its base"}${who ? " as " + who : ""}?`));
      const row = div("chg-merge-row");
      row.appendChild(button("Cancel", "chg-btn stage", () => { m.confirm = false; render(); }));
      row.appendChild(button(state.busy === "merge" ? "Merging…" : "Confirm merge", "chg-btn merge", () => doMerge(p, repository, remote, m, account?.id)));
      bar.appendChild(row);
      return bar;
    }
    if (isArmed(computer, repository, p.number, account?.id)) {
      const row = div("chg-merge-row");
      row.appendChild(div("chg-merge-armed", `${methodLabel} ${whenReady}`));
      row.appendChild(button("Cancel", "chg-btn stage", () => disarmMerge(computer, repository, p.number, account?.id)));
      bar.appendChild(row);
      bar.appendChild(div("chg-log-meta", "While this app is open. New commits or a failing check cancel it."));
      return bar;
    }
    const row = div("chg-merge-row");
    const select = document.createElement("select");
    select.className = "chg-merge-method";
    for (const [key, label] of mergeMethods(host)) { const o = document.createElement("option"); o.value = key; o.textContent = label; if (key === m.method) o.selected = true; select.appendChild(o); }
    select.onchange = () => { m.method = select.value; };
    row.appendChild(select);
    row.appendChild(button(avail.ready ? "Merge" : "Merge…", "chg-btn merge" + (avail.ready ? " ready" : ""), () => { m.confirm = true; render(); }));
    bar.appendChild(row);
    if (p.headSha && !avail.ready && p.checks !== "failing" && state.pulls?.current?.number === p.number) {
      bar.appendChild(button(`Merge ${whenReady}`, "chg-btn stage chg-merge-later", () => armLater(p, repository, remote, m.method)));
    }
    if (!avail.ready) bar.appendChild(div("chg-log-meta", `${host && host.kind ? host.name : "The host"} decides; it will refuse while checks or reviews block it.`));
    return bar;
  }

  async function doMerge(p, repository, remote, m, expectedAccount) {
    if (state.merge !== m || state.pulls?.account?.id !== expectedAccount) return;
    if (state.busy || !repository || !state.merge?.confirm || state.pulls?.current?.headSha !== p.headSha
        || state.pulls.current.number !== p.number || state.pulls.repository !== repository || state.pulls.remote !== remote) return;
    state.busy = "merge"; render();
    try {
      const res = await hookPost(computer, "/v1/git/pr/merge", scopeBody({ ...(expectedAccount ? { expectedAccount } : {}), number: p.number, method: m.method, ...(p.headSha ? { expectedHeadSha: p.headSha } : {}),
        ...(remote ? { expectedRemote: remote } : {}), expectedRepository: repository }));
      if (res && res.ok) { state.merge = null; noteOwnAction({ number: p.number, url: p.url, project: projectOf(ctx.child) }); toast(`Merged ${terms().ref}${p.number}`); }
      else state.notice = { title: res && res.reason === "blocked" ? `${terms().ref}${p.number} can't be merged yet` : "The merge was refused", message: (res && res.message) || "The host refused the merge." };
      m.confirm = false;
      acceptPulls(await reader()("/v1/git/pulls"));
    } catch (e) { if (state.merge === m && !await accountChanged(e)) state.notice = { title: "Could not merge", message: newerHook(e, "pr/merge") }; }
    finally { state.busy = null; render(); }
  }

  function renderPullRow(p) {
    const row = div("chg-pr-row");
    const dot = div("chg-dot");
    dot.style.background = pullColor(p);
    row.appendChild(dot);
    const mid = div("chg-main");
    const title = div("chg-pr-title");
    title.appendChild(span("chg-req-num", `${terms().ref}${p.number}`));
    title.appendChild(document.createTextNode(" " + (p.title || "")));
    mid.appendChild(title);
    const meta = div("chg-pr-meta");
    if (p.draft) meta.appendChild(span("chg-req-state draft", "Draft"));
    if (p.head) meta.appendChild(span("chg-chip", p.head));
    if (p.author) meta.appendChild(span("chg-req-by", `@${p.author}`));
    if (p.updated) meta.appendChild(span("chg-req-by", age(p.updated)));
    mid.appendChild(meta);
    row.appendChild(mid);
    row.appendChild(runsButton({ computer, project: projectOf(ctx.child), branch: p.head, pull: p.number, host: state.pulls?.host, webUrl: p.url }, "chg-btn stage"));
    row.title = p.url || "";
    row.onclick = () => { if (p.url) window.open(p.url, "_blank", "noopener"); };
    return row;
  }

  // ---- worktrees -----------------------------------------------------------
  function worktreeTitle(w) { return (w.worker && w.worker.label) || w.branch || w.path || "worktree"; }

  function worktreeDetail(w) {
    if (w.main) return (w.branch || "detached") + " · main checkout";
    if (w.worker) return w.branch || "detached";
    return w.branch == null ? "detached · " + w.path : w.path;
  }

  function renderWorktrees() {
    const body = div("chg-body");
    const res = state.worktrees;
    if (!res) { body.appendChild(loadingNote()); return body; }
    const rows = (res.worktrees || []).filter(Boolean);
    if (!rows.length) {
      const empty = div("chg-empty");
      empty.appendChild(div("chg-empty-icon", "⑂"));
      empty.appendChild(div("", "No workers of this agent"));
      body.appendChild(empty);
      return body;
    }
    const open = openWorktrees();
    const workers = rows.filter((w) => w.worker);
    const others = rows.filter((w) => !w.worker);
    if (workers.length) { body.appendChild(sectionHead("WORKERS", workers.length)); for (const w of workers) body.appendChild(renderWorktreeRow(w, open.get(w.id))); }
    if (others.length) { body.appendChild(sectionHead(workers.length ? "OTHER WORKTREES" : "WORKTREES", others.length)); for (const w of others) body.appendChild(renderWorktreeRow(w, open.get(w.id))); }
    return body;
  }

  function showWorktrees() {
    state.removing = true;
    openWorktreeWindow({ computer, target, root: () => state.status?.repository, project: ctx.child && projectOf(ctx.child),
      show: openWorktree, start: () => openLaunchSheet({ project: projectOf(ctx.child), computer, worktree: true, title: "New agent in a worktree" }),
      closed: () => { state.removing = false; if (visible) { refresh(); el.querySelector(".chg-card-more")?.focus(); } } });
  }

  const openWorktrees = () => openWorktreeSessions(state.worktrees?.worktrees || [],store.sessions(),computer,state.status?.repository || state.worktrees?.root);

  function renderWorktreeRow(w, open) {
    const row = div("chg-wt-row");
    row.appendChild(div("chg-wt-glyph", w.worker ? (w.worker.provider || "◆").slice(0, 1).toUpperCase() : "⑂"));
    const mid = div("chg-wt-mid");
    mid.appendChild(div("chg-wt-title", worktreeTitle(w)));
    mid.appendChild(div("chg-wt-detail", worktreeDetail(w)));
    row.appendChild(mid);
    const track = div("chg-track");
    if (w.ahead > 0) track.appendChild(span("up", "↑" + w.ahead));
    if (w.behind > 0) track.appendChild(span("down", "↓" + w.behind));
    if (w.changed > 0) track.appendChild(span("chg-dels", w.changed + " changed"));
    row.appendChild(track);
    if (open) {
      const jump = button(`Open session · ${open.child.title || open.child.id}`, 'chg-btn', e => {
        e.stopPropagation(); const { child } = openWorktrees().get(w.id) || open;
        import('./shell/sections.js').then(({sectionHandle}) => sectionHandle('agents').openSession(computer,child));
      }); row.appendChild(jump);
    }
    if (!w.main) {
      const remove = button('Remove checkout','chg-btn danger', e => { e.stopPropagation(); state.removing = true; const sheet = removalSheet(computer,target,w,refresh,() => { state.removing = false; }); el.appendChild(sheet); });
      remove.disabled = store.can(computer,'worktreeRemove') !== true;
      if (remove.disabled) remove.title = `Needs a newer Phren on ${computer}`;
      row.appendChild(remove);
    }
    row.title = w.path || "";
    row.onclick = () => openWorktree(w);
    return row;
  }

  // ---- notices, toast, sheet ----------------------------------------------
  function renderNotice() {
    const n = state.notice;
    const box = div("chg-notice");
    box.appendChild(div("chg-notice-title", n.title || ""));
    if (n.message) box.appendChild(div("", n.message));
    if (n.url) {
      const a = document.createElement("a");
      a.className = "chg-notice-link"; a.href = n.url; a.textContent = `View on ${n.site || "the git host"}`;
      a.target = "_blank"; a.rel = "noopener";
      box.appendChild(a);
    }
    const actions = div("chg-sheet-actions");
    actions.appendChild(button("Dismiss", "chg-btn stage", () => { state.notice = null; render(); }));
    box.appendChild(actions);
    return box;
  }

  function renderToast() {
    const t = div("chg-toast");
    t.appendChild(span("", state.copyToast));
    return t;
  }

  function sheetField(label, key, value, multiline, placeholder) {
    const wrap = div("chg-field");
    const l = document.createElement("label"); l.textContent = label; wrap.appendChild(l);
    const input = document.createElement(multiline ? "textarea" : "input");
    input.dataset.key = key; input.value = value || ""; input.placeholder = placeholder || "";
    if (multiline) input.rows = 3;
    wrap.appendChild(input);
    return wrap;
  }

  function submitPr(card, draft) {
    if (!card.isConnected) return;
    const fields = { title: "", body: "", base: "", head: (state.sheet && state.sheet.head) || "" };
    for (const el of card.querySelectorAll("[data-key]")) fields[el.dataset.key] = el.value;
    doPullRequest(draft, fields, state.sheet?.repository);
  }

  function renderBranchSheet(sheet) {
    const s = state.sheet;
    const card = div("chg-sheet-card");
    card.appendChild(div("chg-sheet-h", s.startPoint ? `New branch from ${s.startPoint}` : "New branch"));
    const field = sheetField("Branch name", "name", s.name, false, "feature/name");
    const input = field.querySelector("input");
    const problem = div("chg-error", s.error || "");
    const create = button(state.busy === "checkout" ? "Creating…" : "Create and switch", "chg-btn commit", () => submit());
    const check = () => {
      s.name = input.value.trim();
      const why = s.name ? branchProblem(s.name) : "";
      problem.textContent = why || s.error || "";
      create.disabled = !s.name || !!why || !!state.busy;
    };
    const submit = () => { check(); if (!create.disabled) { s.error = ""; checkout({ branch: s.name, repository: s.repository, create: true, startPoint: s.startPoint || undefined }); } };
    input.addEventListener("input", () => { s.error = ""; check(); });
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); if (e.key === "Escape") { state.sheet = null; render(); } });
    card.appendChild(field);
    card.appendChild(problem);
    card.appendChild(div("chg-log-meta", s.startPoint ? `Starts at ${s.startPoint}${s.startPoint.includes("/") && !(state.branches?.local || []).some((b) => b.name === s.startPoint) ? " and tracks it" : ""}.`
      : "Starts at the current commit. Uncommitted changes come along."));
    const actions = div("chg-sheet-actions");
    actions.appendChild(button("Cancel", "chg-btn stage", () => { state.sheet = null; render(); }));
    actions.appendChild(create);
    card.appendChild(actions);
    sheet.appendChild(card);
    check();
    return sheet;
  }

  function renderCommitSheet(s) {
    const sheet = div("chg-sheet"), card = div("chg-sheet-card chg-commit-sheet");
    card.dataset.ownEscape = "";
    const close = () => { if (state.busy) return; state.sheet = null; render(); };
    sheet.onclick = (e) => { if (e.target === sheet) close(); };
    card.onkeydown = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
    const rows = commitFiles(s.status), count = () => countOf(s.picks.length, "file");
    card.append(div("chg-sheet-h", s.all ? "Do all steps in one go" : "Commit changes"), div("chg-log-meta", [computer, ctx.child && projectOf(ctx.child), s.status.branch].filter(Boolean).join(" · ")));
    const text = document.createElement("textarea");
    text.className = "chg-msg"; text.rows = 2; text.value = s.message; text.placeholder = "Commit message"; text.setAttribute("aria-label", "Commit message");
    renderRefs.commit = text;
    const go = button("", "chg-btn commit", doCommit);
    const label = () => { go.textContent = state.busy ? "Committing…" : `${s.all ? "Do all steps with" : "Commit"} ${count()}`; go.disabled = !s.message.trim() || !s.picks.length || !!state.busy; };
    text.addEventListener("input", () => { s.message = text.value; setDraft(text.value); autosize(text); label(); });
    text.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); doCommit(); } });
    card.append(text);
    const list = div("chg-commit-files");
    for (const row of rows) {
      const line = document.createElement("label");
      line.className = "chg-commit-file";
      const box = document.createElement("input");
      box.type = "checkbox"; box.checked = s.picks.includes(row.path); box.disabled = !!state.busy;
      box.addEventListener("change", () => { s.picks = rows.map(r => r.path).filter(path => path === row.path ? box.checked : s.picks.includes(path)); s.plan = null; label(); });
      const file = row.staged || row.unstaged;
      line.append(box, span("chg-commit-path", row.path), span("chg-log-meta", row.part ? "chosen part" : ""), span("chg-commit-count", file.directory ? "folder" : file.binary ? "binary" : `+${file.additions || 0} −${file.deletions || 0}`));
      list.append(line);
    }
    card.append(list);
    if (s.steps) card.append(renderPlan(s.steps, true));
    if (s.plan) {
      const { directories, binary, unknown, paths } = s.plan, more = div("chg-commit-review");
      more.append(div("", "Look at this before it is committed:"));
      if (directories.length) more.append(div("", "Folders with everything in them: " + directories.join(", ")));
      if (binary.length) more.append(div("", "New files that can't be shown as text: " + binary.join(", ")));
      if (unknown.length) more.append(div("", "New files too large to count: " + unknown.join(", ")));
      if (paths.length > 100) more.append(div("", `${paths.length} files at once`));
      card.append(more);
    }
    if (s.error) { const error = div("chg-error", s.error); error.setAttribute("role", "alert"); card.append(error); }
    const actions = div("chg-sheet-actions");
    actions.append(button("Cancel", "chg-btn stage", close), go);
    go.title = keyText("cmd+enter");
    label();
    card.append(actions); sheet.append(card);
    return sheet;
  }

  function renderPlan(steps, commit) {
    const list = div("chg-run-plan");
    for (const [label, text] of runPlan({ ...steps, commit, host: state.pulls?.host })) {
      const row = div("chg-run-step");
      row.append(span("", label), span("chg-run-state", text));
      list.append(row);
    }
    return list;
  }

  function renderPlanSheet(s) {
    const sheet = div("chg-sheet"), card = div("chg-sheet-card chg-run");
    card.dataset.ownEscape = "";
    const close = () => { state.sheet = null; render(); };
    sheet.onclick = (e) => { if (e.target === sheet) close(); };
    card.onkeydown = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
    card.append(div("chg-sheet-h", "Do all steps in one go"), div("chg-log-meta", [computer, ctx.child && projectOf(ctx.child)].filter(Boolean).join(" · ")), renderPlan(s.steps, false));
    const actions = div("chg-sheet-actions");
    actions.append(button("Cancel", "chg-btn stage", close), button("Do all steps", "chg-btn commit", () => startRun(s.steps, s.status)));
    actions.lastChild.disabled = !s.steps.head;
    if (s.steps.error) card.append(div("chg-error", s.steps.error));
    card.append(actions); sheet.append(card);
    return sheet;
  }

  function renderRun(s) {
    const { run } = s;
    const sheet = div("chg-sheet"), card = div("chg-sheet-card chg-run");
    const done = run.steps.filter(step => step.state === "done").length;
    const head = div("chg-run-head");
    head.append(span("chg-sheet-h", !run.ended ? "Running all steps" : run.ended === "done" ? "Done" : run.ended === "stopped" ? "Stopped" : "A step failed"), span("chg-log-meta", `${done} of ${run.steps.length} done`));
    card.append(head, div("chg-log-meta", [computer, ctx.child && projectOf(ctx.child), s.status.branch].filter(Boolean).join(" · ")));
    for (const step of run.steps) {
      const row = div("chg-run-step " + (step.state || "idle"));
      row.append(span("", step.label), span("chg-run-state", step.text || "Not started"));
      card.append(row);
    }
    const note = div("chg-log-meta", run.ended ? run.note : run.stop ? "Stopping after this step." : s.steps.may === false ? "It stops before the merge." : "It merges only if this project allows that and its checks pass.");
    note.setAttribute("role", "status");
    card.append(note);
    const actions = div("chg-sheet-actions");
    if (run.ended) {
      const go = run.more && state.worktree === s.worktree;
      actions.append(button("Close", go ? "chg-btn stage" : "chg-btn commit", () => { state.sheet = null; render(); }));
      if (go) actions.append(button("Continue", "chg-btn commit", () => startRun(s.steps, s.status, { from: run })));
      if (go && state.busy) actions.lastChild.disabled = true;
      sheet.onclick = (e) => { if (e.target === sheet) { state.sheet = null; render(); } };
    } else {
      const at = run.steps.find(step => step.key === run.at);
      const stop = button(at ? `Stop after ${{ commit: "the commit", push: "the push", open: "opening", merge: "this step" }[at.key]}` : "Stop", "chg-btn stage", () => { run.stop = true; render(); });
      stop.disabled = run.stop;
      actions.append(stop);
    }
    card.append(actions); sheet.append(card);
    return sheet;
  }

  function renderSheet() {
    const s = state.sheet;
    if (s.kind === "commit") return renderCommitSheet(s);
    if (s.kind === "picker") return renderCommitPicker(s);
    if (s.kind === "run") return renderRun(s);
    if (s.kind === "plan") return renderPlanSheet(s);
    if (s.kind === "branch") {
      const sheet = div("chg-sheet");
      sheet.onclick = (e) => { if (e.target === sheet) { state.sheet = null; render(); } };
      return renderBranchSheet(sheet);
    }
    const sheet = div("chg-sheet");
    sheet.onclick = (e) => { if (e.target === sheet) { state.sheet = null; render(); } };
    const card = div("chg-sheet-card");
    const t = terms();
    card.appendChild(div("chg-sheet-h", `Open a ${t.long}`));
    if (s.who) card.appendChild(div("chg-log-meta", "Posting as " + s.who));
    // An older Hook takes none of these, so it is not asked for them.
    const typed = store.can(computer, "gitRequestFields") === true;
    for (const [label, key, multiline, hint] of !typed ? [] : [["Title", "title", false, "Derived from the commits"], ["Body", "body", true, "Derived from the commits"], ["Base", "base", false, "Default branch"]]) {
      const field = sheetField(label, key, s[key], multiline, hint);
      // Kept in state: a read that was already running redraws the open form.
      field.children[1].addEventListener("input", (e) => { s[key] = e.target.value; });
      card.appendChild(field);
    }
    card.appendChild(div("chg-log-meta", typed ? `Opens on ${t.name}. Without a title or body, the commits give them.` : `Opens on ${t.name}, with title and body from the commits, into the default branch.`));
    const actions = div("chg-sheet-actions");
    actions.appendChild(button("Cancel", "chg-btn stage", () => { state.sheet = null; render(); }));
    if (hostWords(state.pulls?.host).actions.draft) actions.appendChild(button("Open as draft", "chg-btn stage", () => submitPr(card, true)));
    actions.appendChild(button(state.busy === "pr" ? "Opening…" : `Open ${t.long}`, "chg-btn commit", () => submitPr(card, false)));
    for (const b of actions.children) b.disabled = !!state.busy;
    if (s.error) { const error = div("chg-error", s.error); error.setAttribute("role", "alert"); card.appendChild(error); }
    card.appendChild(actions);
    sheet.appendChild(card);
    return sheet;
  }

  // ---- lifecycle -----------------------------------------------------------
  // A re-read skipped while the pane was off screen runs when it comes back.
  let skipped = false;
  let livePending = false;
  function startTimer() { timer = setInterval(() => { if (canPoll()) { livePending = false; refresh(); } else if (!isShown(el)) skipped = true; }, 10000); }
  function stopTimer() { if (timer) clearInterval(timer); timer = null; }
  const stopWatchingShown = watchShown(el, () => { if (skipped && canPoll()) { skipped = false; refresh(); } });

  // A diff tab staged a hunk or a file: re-read this pane when it is the same session.
  const onGitChanged = (e) => {
    if (Date.now() - announcedAt < 1000) return;
    if (e.detail?.computer === computer && e.detail?.session === target?.session && !state.busy) { if (canPoll()) refresh(); else livePending = true; }
  };
  window.addEventListener("phren:git-changed", onGitChanged);
  // Arming re-draws the merge bar; a merge or disarm by the watch re-reads.
  const stopArmedChange = onArmedChange(() => { if (groupOf(state.view) === "result" && !state.busy) { render(); if (state.view === "pulls") refresh(); } });

  const stopLive = watchChanges(computer,target,el,() => state.worktree,() => { livePending = true; if (canPoll()) { livePending = false; refresh(); } });
  const deferredLive = setInterval(() => { if (livePending && canPoll()) { livePending = false; refresh(); } }, 1000);
  store.capabilities(computer).then(() => { if (visible && state.view === 'worktrees') render(); }).catch(() => {});
  startTimer();
  refresh();

  return {
    refresh: () => refresh(),
    showView: selectView,
    showGroup,
    inWorktree: () => Boolean(state.worktree),
    close() { visible = false; stopNotes(); stopLive(); clearInterval(deferredLive); clearTimeout(landedTimer); stopTimer(); stopWatchingShown(); window.removeEventListener("phren:git-changed", onGitChanged); stopArmedChange(); el.innerHTML = ""; },
  };
}

function injectStyle() {
  if (document.getElementById("changes-style")) return;
  const style = document.createElement("style");
  style.id = "changes-style";
  style.textContent = CHANGES_CSS + WATCH_CSS;
  document.head.appendChild(style);
}

// Kept importable from here (projects.js, src/changes.test.ts).
export { hostMark, isDefaultBranch, planPublish, prReason, pushReason } from "./changes/util.js";
