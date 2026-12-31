import { dispatches } from "../shell/resources.js";
import { el } from "../dom.js";
// Review: the review station. Every finished worker return across the online
// computers becomes a queue item; each opens to its report and its diff, where
// the owner leaves line comments that go back to that worker as one prompt, or
// marks the work reviewed. Reads each computer's Hook through the daemon proxy.
import { hookPost, readRepoFile } from "../api.js";
import { stateChip } from "../shell/returns.js";
import { sessions, store } from "../shell/store.js";
import { sectionHandle, showSection } from "../shell/sections.js";
import { additionHunks, parsePatch } from "../patch.js";
import { renderMarkdown } from "../chat/markdown.js";
import { mountTrains } from "./trains.js";
import { readAhead } from "../shell/read-ahead.js";
import { countOf } from "../text.js";
import { createPaint, stableOrder, createPoll, createReads, patchChildren, setText } from "./refresh.js";

const CSS_ID = "review-css";
const POLL_MS = 15_000;
const MAX_ITEMS = 100;
const PREFETCH = 3;
const RECENT_MS = 3 * 86_400_000;
// A reply that names a pull request ("PR #17", ".../pull/17").
const PR_RE = /\bPR\s*#\d+|\/pull\/\d+/i;
const REVIEWED_KEY = "phren.desktop.review.reviewed";
const VIEWED_KEY = "phren.desktop.review.viewed";
const VIEWED_CAP = 2000;
const TRAY_HINT = "Click a line or + to comment · ⌘-click opens the file · v marks viewed · j/k items · n/p files";

/** Add this section's stylesheet once (index.html does not load it). */
function ensureCss() {
  if (document.getElementById(CSS_ID)) return;
  const link = document.createElement("link");
  link.id = CSS_ID;
  link.rel = "stylesheet";
  link.href = "./sections/review.css";
  document.head.append(link);
  // The Queue | Trains switch and the Trains view share trains.css.
  if (!document.getElementById("trains-css")) {
    const trains = document.createElement("link");
    trains.id = "trains-css";
    trains.rel = "stylesheet";
    trains.href = "./sections/trains.css";
    document.head.append(trains);
  }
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


function loadReviewed() {
  try {
    const raw = JSON.parse(localStorage.getItem(REVIEWED_KEY) ?? "[]");
    return new Set(Array.isArray(raw) ? raw : []);
  } catch { return new Set(); }
}

function saveReviewed(set) {
  try { localStorage.setItem(REVIEWED_KEY, JSON.stringify([...set].slice(-500))); } catch { /* storage is best effort */ }
}

/** A short stable string hash (djb2) of a file's diff text. */
function hashText(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/** The diff text a file's hash covers: its patches plus its added lines. */
function fileHash(file) {
  const patches = (file.sections ?? []).map((s) => s.patch ?? "").join("\n");
  return hashText(`${patches}\n${(file.addedHunks ?? []).length}`);
}

/** A viewed file's stable key: item, path and the hash of its current diff. */
function viewedKeyOf(item, file) {
  return `${item.key}|${file.path}|${fileHash(file)}`;
}

function loadViewed() {
  try {
    const raw = JSON.parse(localStorage.getItem(VIEWED_KEY) ?? "[]");
    return new Set(Array.isArray(raw) ? raw.filter((v) => typeof v === "string") : []);
  } catch { return new Set(); }
}

function saveViewed(set) {
  try { localStorage.setItem(VIEWED_KEY, JSON.stringify([...set].slice(-VIEWED_CAP))); } catch { /* storage is best effort */ }
}

function stamp(receipt) {
  const at = receipt?.returned?.at ?? receipt?.updatedAt ?? receipt?.createdAt ?? "";
  const value = Date.parse(at);
  return Number.isFinite(value) ? value : 0;
}

/** One return's stable key: its receipt and the moment it returned. */
function keyOf(receipt) {
  return `${receipt.id}@${receipt.returned?.at ?? ""}`;
}

/** The report text a return carries, in the order the phone shows it. */
function reportText(receipt) {
  const r = receipt.returned ?? {};
  return String(r.reply ?? r.question ?? r.error ?? "").trim();
}

export function mountReview(root) {
  ensureCss();
  root.innerHTML = `
    <div class="review">
      <aside class="review-queue">
        <div class="review-queue-head">
          <span class="review-title">Review</span>
          <span class="review-sub" data-sub></span>
        </div>
        <div class="segments review-switch" data-mode role="tablist">
          <button class="segment selected" role="tab" aria-selected="true" data-mode="queue">Queue</button>
          <button class="segment" role="tab" aria-selected="false" data-mode="trains">Trains</button>
        </div>
        <div class="review-queue-list" data-queue></div>
      </aside>
      <section class="review-detail" data-detail>
        <div class="review-detail-head" data-head></div>
        <div class="review-detail-body" data-body></div>
        <div class="review-tray" data-tray></div>
      </section>
      <section class="review-trains" data-trains hidden></section>
    </div>`;

  const reviewEl = root.querySelector(".review");
  const modeEl = root.querySelector("[data-mode]");
  const trainsEl = root.querySelector("[data-trains]");
  const subEl = root.querySelector("[data-sub]");
  const queueEl = root.querySelector("[data-queue]");
  const headEl = root.querySelector("[data-head]");
  const bodyEl = root.querySelector("[data-body]");
  const trayEl = root.querySelector("[data-tray]");

  const state = {
    receipts: new Map(),   // computer -> [{ receipt, computer }], once it has answered
    items: [],             // [{ receipt, computer, key, group }]
    selected: null,        // item key
    comments: new Map(),   // item key -> [{ path, line, side, text, comment }]
    reviewed: loadReviewed(),
    viewed: loadViewed(),  // Set of `${item.key}|${path}|${hash}` marked viewed
    folded: new Map(),     // `${item.key}|${path}` -> body collapsed
    hint: null,            // transient tray hint, over the default
    hintTimer: null,
    diffs: new Map(),      // key -> { loading, files, error }
    pulls: new Map(),      // key -> { loading, pulls, available, error }
    cursor: { file: 0, line: 0 },
    diffView: null,        // { files: [{ path, el, lines: [{ el, path, line, side, text }] }] }
    editor: null,
    send: null,            // { key, status, note }
    visible: false,
    detailSig: null,       // the return the detail pane was drawn for; null before the first draw
    headSig: "",           // what the detail head was drawn from
    error: "",
    mode: "queue",         // "queue" | "trains"
    trains: null,          // the Trains view's handle once mounted
  };

  const onlineComputers = () => (store.merged?.computers ?? []).filter((c) => c.state === "online");

  // ---- queue ----------------------------------------------------------

  // Only returns worth a look count: a worker waiting on you, or recent work
  // that left uncommitted changes or a pull request. A plain "done" with
  // nothing to look at goes straight to Done. Older returns are Done too: a
  // pane's working tree has moved on by then, so its diff says nothing.
  function groupOf(item) {
    if (state.reviewed.has(item.key)) return "done";
    const returned = item.receipt.returned ?? {};
    const s = String(returned.state ?? "");
    if (s === "failed" || s === "gone") return "failed";
    if (s !== "done" || returned.question) return "review";
    if (!isRecent(item)) return "done";
    if (PR_RE.test(String(returned.reply ?? ""))) return "review";
    const diff = state.diffs.get(item.key);
    return diff && !diff.loading && diff.files.some(isRealChange) ? "review" : "done";
  }

  const isRecent = (item) => Date.now() - stamp(item.receipt) < RECENT_MS;
  /** A changed file, not an untracked folder such as .worktrees/. */
  const isRealChange = (file) => !String(file.path ?? "").endsWith("/");

  function regroup() {
    for (const item of state.items) item.group = groupOf(item);
  }

  const order = stableOrder();
  function buildItems() {
    const items = [];
    const seen = new Set();
    for (const list of state.receipts.values()) {
      for (const entry of list) {
        const r = entry.receipt;
        if (!r?.returned || !r.id || seen.has(keyOf(r))) continue;
        seen.add(keyOf(r));
        const item = { receipt: r, computer: entry.computer, key: keyOf(r) };
        item.group = groupOf(item);
        items.push(item);
      }
    }
    items.sort((a, b) => stamp(b.receipt) - stamp(a.receipt));
    return items;
  }

  const selectedItem = () => state.items.find((i) => i.key === state.selected) ?? null;

  /** The overview child whose target matches a return's, so a row opens its chat. */
  function overviewChild(target) {
    if (!target) return null;
    for (const row of sessions()) {
      const t = row.child.target;
      if (t && t.server === target.server && t.workspace === target.workspace && t.tab === target.tab
        && t.pane === target.pane && t.session === target.session) return row;
    }
    return null;
  }

  function filesLabel(item) {
    const diff = state.diffs.get(item.key);
    if (!diff || diff.error || diff.loading) return "";
    const n = diff.files.length;
    return n ? countOf(n, "file") : "no changes";
  }

  function queueRow(item) {
    const r = item.receipt;
    const chip = stateChip(r.returned?.state);
    const row = el("button", "review-row");
    row.dataset.key = item.key;
    const main = el("div", "review-row-main");
    main.append(el("div", "review-row-title", r.label || r.project || r.id || "Worker"));
    const meta = el("div", "review-row-meta");
    meta.append(el("span", `review-chip ${chip.cls}`, chip.label));
    if (r.project) meta.append(el("span", "review-project mono", r.project));
    meta.append(el("span", "review-host", item.computer));
    const stampText = age(r.returned?.at);
    if (stampText) meta.append(el("span", "review-age", stampText));
    const files = filesLabel(item);
    if (files) meta.append(el("span", "review-files", files));
    main.append(meta);
    row.append(main);
    row.addEventListener("click", () => select(item.key));
    return row;
  }

  function renderQueue() {
    const groups = [["review", "Needs review"], ["done", "Done"], ["failed", "Failed"]];
    const nodes = [];
    const shown = order(state.items.slice(0, MAX_ITEMS), (item) => item.key);
    for (const [id, label] of groups) {
      const rows = shown.filter((i) => i.group === id);
      if (!rows.length) continue;
      const total = state.items.filter((i) => i.group === id).length;
      const head = el("div", "review-group");
      head.append(el("span", "review-group-label", label), el("span", "review-group-count", String(total)));
      nodes.push({ key: `group:${id}`, node: head }, ...rows.map((item) => ({ key: item.key, node: queueRow(item) })));
      if (total > rows.length) nodes.push({ key: `more:${id}`, node: el("div", "review-more", `${total - rows.length} older not shown`) });
    }
    if (!nodes.length) {
      const text = waiting() ? "Loading\u2026" : onlineComputers().length ? "Nothing to review." : "No computer online.";
      nodes.push({ key: "empty", node: el("div", "review-empty", text) });
    }
    patchChildren(queueEl, nodes);
    markSelected();
  }

  function markSelected() {
    for (const row of queueEl.querySelectorAll(".review-row")) row.classList.toggle("selected", row.dataset.key === state.selected);
  }

  function select(key) {
    if (state.selected === key) return;
    state.selected = key;
    state.cursor = { file: 0, line: 0 };
    state.hint = null;
    closeComment();
    markSelected();
    const item = selectedItem();
    // A diff that could not be read (its computer was busy, say) is asked for again when it is opened again.
    if (item && state.diffs.get(item.key)?.error) state.diffs.delete(item.key);
    if (item) void loadDiff(item);
    renderDetail();
  }

  function updateSub() {
    const online = onlineComputers().length;
    const count = state.items.filter((i) => i.group === "review").length;
    setText(subEl, online ? `${count} to review · ${online} online` : "No computer online");
  }

  // ---- data -----------------------------------------------------------

  /** Some online computer has not answered yet, so an empty queue is not known to be empty. */
  const waiting = () => !store.merged || onlineComputers().some((c) => !state.receipts.has(c.computer));

  // Each computer's returns land as it answers; a failed read keeps the last ones, so the queue does not blink out.
  const paint = createPaint(() => {
    render();
    prefetch();
  });
  const read = createReads(async (computer) => {
    try {
      const body = await dispatches.read(computer);
      const list = Array.isArray(body?.dispatches) ? body.dispatches : [];
      state.receipts.set(computer, list.map((receipt) => ({ receipt, computer: receipt.computer || computer })));
    } catch (err) {
      if (err?.status === 404 || !state.receipts.has(computer)) state.receipts.set(computer, []);
    }
    if (!onlineComputers().some((c) => c.computer === computer)) state.receipts.delete(computer);
    paint.schedule();
  });

  async function poll() {
    if (state.mode !== "queue") return;
    const online = onlineComputers().map((c) => c.computer);
    for (const computer of [...state.receipts.keys()]) if (!online.includes(computer)) state.receipts.delete(computer);
    if (!online.length || !state.items.length) render();
    await read(online);
    paint.flush();
  }

  const diffPaint = createPaint(() => {
    regroup();
    renderQueue();
    updateSub();
  });

  async function loadDiff(item) {
    if (state.diffs.has(item.key)) return state.diffs.get(item.key);
    const entry = { loading: true, files: [], error: "" };
    state.diffs.set(item.key, entry);
    const target = item.receipt.target;
    if (!target) { entry.loading = false; entry.error = "This return has no worker target."; }
    else {
      try {
        const body = await hookPost(item.computer, "/v1/diff", { target });
        entry.files = Array.isArray(body.files) ? body.files : [];
        await Promise.all(entry.files.map(async (file) => {
          if (!String(file.status ?? "").includes("?") || (file.sections ?? []).length) return;
          try {
            const read = await readRepoFile(item.computer, target, file.path);
            if (!read.binary && read.text) file.addedHunks = additionHunks(read.text).hunks;
          } catch { /* leave the untracked file without a body */ }
        }));
      } catch (err) { entry.error = err?.message || String(err); }
      entry.loading = false;
    }
    diffPaint.schedule();
    if (![...state.diffs.values()].some((diff) => diff.loading)) diffPaint.flush();
    if (state.selected === item.key) renderDetail();
    return entry;
  }

  // A fixed preview window, not a pool that keeps draining the whole queue.
  const previews = new Set();
  function prefetch() {
    for (const item of state.items) {
      if (previews.size >= PREFETCH) break;
      if (item.group !== "review" || previews.has(item.key)) continue;
      previews.add(item.key);
      if (!state.diffs.has(item.key)) void loadDiff(item);
    }
  }

  async function loadPulls(item) {
    if (state.pulls.has(item.key)) return state.pulls.get(item.key);
    const entry = { loading: true, pulls: [], available: false };
    state.pulls.set(item.key, entry);
    const target = item.receipt.target;
    if (target) {
      try {
        const body = await hookPost(item.computer, "/v1/git/pulls", { target });
        entry.available = body?.available === true;
        entry.pulls = Array.isArray(body?.pulls) ? body.pulls : [];
      } catch { /* no gh or no repository: nothing to show */ }
    }
    entry.loading = false;
    if (state.selected === item.key) renderHead(selectedItem());
    return entry;
  }

  // ---- render ---------------------------------------------------------

  function render() {
    const open = selectedItem();
    state.items = buildItems();
    // A computer dropping out for a moment does not take away the return being commented on.
    if (open && state.editor && !state.items.some((i) => i.key === open.key)) state.items.push(open);
    if (state.selected && !state.items.some((i) => i.key === state.selected)) state.selected = null;
    const first = state.items.find((i) => i.group === "review");
    if (!state.selected && first) {
      state.selected = first.key;
      state.cursor = { file: 0, line: 0 };
      void loadDiff(first);
    }
    renderQueue();
    updateSub();
    if (!state.items.length && waiting()) return;
    const item = selectedItem();
    // The detail is redrawn for another return only: a poll never takes an open comment or the scroll with it.
    if (detailSigOf(item) !== state.detailSig) renderDetail();
    else if (item && headSigOf(item) !== state.headSig) renderHead(item);
  }

  const detailSigOf = (item) => (item ? item.key : `none:${state.items.length > 0}`);
  const headSigOf = (item) => JSON.stringify([item.key, age(item.receipt.returned?.at), state.reviewed.has(item.key),
    Boolean(overviewChild(item.receipt.target))]);

  function renderDetail() {
    const item = selectedItem();
    state.detailSig = detailSigOf(item);
    closeComment();
    // With nothing selected the header and the comment tray have nothing to say, so they are not drawn as empty bars.
    headEl.hidden = !item;
    trayEl.hidden = !item;
    if (!item) {
      headEl.replaceChildren();
      bodyEl.replaceChildren(el("div", "review-empty", state.items.length ? "Select a return to review." : "Work that dispatched agents hand back appears here to review."));
      renderTray();
      return;
    }
    renderHead(item);
    renderBody(item);
    renderTray();
  }

  function renderHead(item) {
    state.headSig = headSigOf(item);
    headEl.replaceChildren();
    const r = item.receipt;
    const chip = stateChip(r.returned?.state);
    const wrap = el("div", "review-head");
    const top = el("div", "review-head-top");
    top.append(el("div", "review-head-title", r.label || r.project || r.id || "Worker"));
    const actions = el("div", "review-head-actions");
    const good = el("button", "review-btn accent", "Looks good");
    good.disabled = state.reviewed.has(item.key);
    good.addEventListener("click", () => looksGood(item));
    actions.append(good);
    const match = overviewChild(r.target);
    if (match) {
      const open = el("button", "review-btn ghost", "Open session");
      open.addEventListener("click", () => { const now = overviewChild(r.target) ?? match; showSection("agents"); sectionHandle("agents")?.openSession(now.computer, now.child); });
      actions.append(open);
    }
    top.append(actions);
    wrap.append(top);
    const meta = el("div", "review-head-meta");
    meta.append(el("span", `review-chip ${chip.cls}`, chip.label));
    if (r.project) meta.append(el("span", "review-project mono", r.project));
    meta.append(el("span", "review-host", item.computer));
    if (r.harness) meta.append(el("span", "review-harness", r.harness));
    const stampText = age(r.returned?.at);
    if (stampText) meta.append(el("span", "review-age", stampText));
    wrap.append(meta);
    const prs = el("div", "review-prs");
    prs.dataset.prs = "";
    wrap.append(prs);
    headEl.append(wrap);
    updatePrs(item);
  }

  function updatePrs(item) {
    const host = headEl.querySelector("[data-prs]");
    if (!host) return;
    const returned = Array.isArray(item.receipt.returned?.prs) ? item.receipt.returned.prs : [];
    const entry = state.pulls.get(item.key);
    const nodes = [];
    const seen = new Set();
    const push = (pr) => {
      if (!pr || pr.number === undefined || seen.has(pr.number)) return;
      seen.add(pr.number);
      const a = el("a", "review-pr mono");
      a.href = pr.url || "#";
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = `#${pr.number}${pr.title ? ` ${pr.title}` : ""}`;
      if (pr.draft) a.classList.add("draft");
      if (pr.checks) a.classList.add(`checks-${pr.checks}`);
      a.addEventListener("click", (event) => { if (!pr.url) event.preventDefault(); });
      nodes.push(a);
    };
    for (const pr of returned) push(pr);
    if (entry?.available) for (const pr of entry.pulls) push(pr);
    if (nodes.length) { host.hidden = false; host.replaceChildren(...nodes); }
    else host.hidden = true;
    if (!state.pulls.has(item.key)) void loadPulls(item);
  }

  function fileStatus(code) {
    const c = String(code ?? "").trim() || "?";
    if (c.includes("?")) return { letter: "?", cls: "untracked" };
    if (c.includes("A")) return { letter: "A", cls: "add" };
    if (c.includes("D")) return { letter: "D", cls: "del" };
    if (c.includes("R")) return { letter: "R", cls: "ren" };
    return { letter: "M", cls: "mod" };
  }

  function renderBody(item) {
    bodyEl.replaceChildren();
    state.diffView = null;

    const reportBox = el("section", "review-report");
    reportBox.append(el("h3", "review-section-label", "Report"));
    const text = el("div", "review-report-text");
    const report = reportText(item.receipt);
    if (report) text.append(renderMarkdown(report));
    else text.append(el("div", "review-note", "No report text."));
    reportBox.append(text);
    bodyEl.append(reportBox);

    const diff = state.diffs.get(item.key);
    const diffBox = el("section", "review-diff");
    const diffHead = el("h3", "review-section-label");
    diffHead.append(document.createTextNode("Changes"));
    if (diff && !diff.loading && !diff.error && diff.files.length) {
      diffHead.append(el("span", "review-section-count", String(diff.files.length)));
      const viewedSpan = el("span", "review-section-viewed");
      viewedSpan.dataset.viewedCount = "";
      diffHead.append(viewedSpan);
    }
    diffBox.append(diffHead);

    if (!diff || diff.loading) diffBox.append(el("div", "review-note", "Loading diff…"));
    else if (diff.error) diffBox.append(el("div", "review-note", /conversation changed/i.test(diff.error)
      ? "The worker's pane has moved on to another conversation, so this return's diff is no longer available."
      : `Could not read the diff: ${diff.error}`));
    else if (!diff.files.length) diffBox.append(el("div", "review-note", "No uncommitted changes."));
    else {
      const fileList = el("div", "review-files-list");
      diff.files.forEach((file, index) => {
        const row = el("button", "review-files-row");
        if (isViewed(item, file)) row.classList.add("viewed");
        const s = fileStatus(file.status);
        row.append(el("span", `review-status ${s.cls}`, s.letter), el("span", "review-file-name mono", file.path));
        row.append(el("span", "review-files-check", "\u2713"));
        row.addEventListener("click", () => focusFile(index));
        fileList.append(row);
      });
      diffBox.append(fileList);
      const view = { files: [] };
      diff.files.forEach((file, index) => {
        const rendered = renderFileDiff(file, item);
        // A file or folder with nothing to show stays in the list only.
        if (rendered.empty) fileList.children[index]?.classList.add("empty");
        else diffBox.append(rendered.wrap);
        view.files.push({ path: file.path, file, el: rendered.wrap, row: fileList.children[index], lines: rendered.lines });
      });
      state.diffView = view;
      updateViewedCount(item);
      applyFocus(false);
      markCommentedLines();
    }
    bodyEl.append(diffBox);
  }

  function renderFileDiff(file, item) {
    const wrap = el("div", "review-file");
    wrap.dataset.path = file.path;
    const viewed = isViewed(item, file);
    const folded = isFolded(item, file);
    if (viewed) wrap.classList.add("viewed");
    if (folded) wrap.classList.add("folded");
    const head = el("div", "review-file-head");
    const s = fileStatus(file.status);
    head.append(el("span", `review-status ${s.cls}`, s.letter), el("span", "review-file-path mono", file.path));
    head.append(viewedButton(item, file, viewed));
    // The head background folds the body; the buttons stop propagation.
    head.addEventListener("click", () => toggleFold(item, file));
    wrap.append(head);
    const body = el("div", "review-file-body");
    body.hidden = folded;
    const lines = [];
    const hunks = [];
    if (Array.isArray(file.addedHunks)) hunks.push(...file.addedHunks);
    const sections = Array.isArray(file.sections) ? file.sections : [];
    let binary = false;
    for (const section of sections) {
      if (section.binary) { binary = true; continue; }
      if (section.patch) hunks.push(...parsePatch(section.patch));
    }
    if (binary && !hunks.length) body.append(el("div", "review-note", "Binary file."));
    else if (!hunks.length) body.append(el("div", "review-note", "No diff for this file."));
    const empty = !binary && !hunks.length;
    for (const hunk of hunks) {
      if (hunk.oldStart !== undefined) body.append(el("div", "review-hunk", `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@${hunk.header ?? ""}`));
      for (const line of hunk.lines) {
        const lineEl = el("div", `review-line ${line.kind}`);
        const oldN = line.kind === "add" ? "" : String(line.oldLine ?? "");
        const newN = line.kind === "del" ? "" : String(line.newLine ?? "");
        lineEl.append(el("span", "review-old", oldN), el("span", "review-new", newN));
        lineEl.append(el("span", "review-code mono", line.text === "" ? " " : line.text));
        const lineNo = line.newLine ?? line.oldLine ?? 0;
        const side = line.kind === "del" ? "old" : "new";
        lineEl.dataset.path = file.path;
        lineEl.dataset.line = String(lineNo);
        lineEl.dataset.side = side;
        lineEl.dataset.text = line.text;
        const add = el("button", "review-add", "+");
        add.type = "button";
        add.title = "Comment on this line";
        add.setAttribute("aria-label", "Comment on this line");
        add.addEventListener("click", (event) => { event.stopPropagation(); openComment(lineEl); });
        lineEl.append(add);
        lineEl.addEventListener("click", (event) => {
          // ⌘-click (Ctrl-click on Linux) opens the file, not a comment.
          if (event.metaKey || event.ctrlKey) { event.preventDefault(); openFileAtLine(item, file, lineNo); return; }
          openComment(lineEl);
        });
        body.append(lineEl);
        lines.push({ el: lineEl, path: file.path, line: lineNo, side, text: line.text });
      }
    }
    wrap.append(body);
    return { wrap, lines, empty };
  }

  function focusFile(index) {
    state.cursor = { file: index, line: 0 };
    applyFocus();
  }

  function applyFocus(scroll = true) {
    const view = state.diffView;
    if (!view?.files.length) return;
    const fi = Math.max(0, Math.min(view.files.length - 1, state.cursor.file));
    state.cursor.file = fi;
    const file = view.files[fi];
    const li = Math.max(0, Math.min(Math.max(0, file.lines.length - 1), state.cursor.line));
    state.cursor.line = li;
    for (const node of bodyEl.querySelectorAll(".review-line.focused")) node.classList.remove("focused");
    const lineEl = file.lines[li]?.el;
    if (lineEl) {
      lineEl.classList.add("focused");
      if (scroll) lineEl.scrollIntoView({ block: "center" });
    }
  }

  // ---- viewed and folding ---------------------------------------------

  const isViewed = (item, file) => Boolean(item) && state.viewed.has(viewedKeyOf(item, file));
  const foldKeyOf = (item, file) => `${item.key}|${file.path}`;
  // A viewed file starts folded; an explicit fold is kept until changed.
  const isFolded = (item, file) => state.folded.has(foldKeyOf(item, file))
    ? state.folded.get(foldKeyOf(item, file)) : isViewed(item, file);

  /** Replace the tray's hint with a transient note for four seconds. */
  function setHint(text) {
    state.hint = text;
    clearTimeout(state.hintTimer);
    renderTray();
    state.hintTimer = setTimeout(() => { state.hint = null; renderTray(); }, 4000);
  }

  function viewedButton(item, file, viewed) {
    const button = el("button", `review-viewed${viewed ? " on" : ""}`);
    button.type = "button";
    button.title = viewed ? "Mark unviewed" : "Mark viewed";
    button.setAttribute("aria-pressed", String(viewed));
    button.append(el("span", "review-viewed-box"), el("span", "review-viewed-label", "Viewed"));
    button.addEventListener("click", (event) => { event.stopPropagation(); toggleViewed(item, file); });
    return button;
  }

  function toggleViewed(item, file) {
    if (!item) return;
    const key = viewedKeyOf(item, file);
    const viewed = !state.viewed.has(key);
    if (viewed) state.viewed.add(key); else state.viewed.delete(key);
    saveViewed(state.viewed);
    // Marking viewed collapses the body (and unmarking opens it).
    state.folded.set(foldKeyOf(item, file), viewed);
    syncViewed(item, file);
  }

  function toggleFold(item, file) {
    if (!item) return;
    const key = foldKeyOf(item, file);
    state.folded.set(key, !isFolded(item, file));
    const entry = state.diffView?.files.find((f) => f.path === file.path);
    if (entry?.el) {
      entry.el.classList.toggle("folded", state.folded.get(key));
      const body = entry.el.querySelector(".review-file-body");
      if (body) body.hidden = state.folded.get(key);
    }
  }

  /** Refresh one file's in-place marks after a viewed toggle. */
  function syncViewed(item, file) {
    const viewed = isViewed(item, file);
    const folded = isFolded(item, file);
    const entry = state.diffView?.files.find((f) => f.path === file.path);
    if (entry?.el) {
      entry.el.classList.toggle("viewed", viewed);
      entry.el.classList.toggle("folded", folded);
      const body = entry.el.querySelector(".review-file-body");
      if (body) body.hidden = folded;
      const button = entry.el.querySelector(".review-viewed");
      if (button) {
        button.classList.toggle("on", viewed);
        button.title = viewed ? "Mark unviewed" : "Mark viewed";
        button.setAttribute("aria-pressed", String(viewed));
      }
    }
    if (entry?.row) entry.row.classList.toggle("viewed", viewed);
    updateViewedCount(item);
  }

  function updateViewedCount(item) {
    const host = bodyEl.querySelector("[data-viewed-count]");
    if (!host) return;
    const files = state.diffView?.files ?? [];
    const n = files.filter((f) => isViewed(item, f.file)).length;
    host.textContent = n ? `· ${n} of ${files.length} viewed` : "";
    host.hidden = !n;
  }

  /** ⌘-click opens the focused worker's file in the editor at that line. */
  function openFileAtLine(item, file, line) {
    const match = overviewChild(item?.receipt?.target);
    if (match) sectionHandle("agents")?.openFileFor(match.computer, match.child, file.path, { line });
    else setHint("That worker's session has closed, so its files can't be opened.");
  }

  // ---- line comments --------------------------------------------------

  const cssEscape = (value) => (window.CSS?.escape ? window.CSS.escape(value) : String(value).replace(/["\\]/g, "\\$&"));

  function commentsFor(item) {
    return (item && state.comments.get(item.key)) || [];
  }

  function setComments(item, list) {
    if (!item) return;
    if (list.length) state.comments.set(item.key, list);
    else state.comments.delete(item.key);
  }

  function closeComment() {
    if (state.editor) { state.editor.remove(); state.editor = null; }
  }

  function openComment(lineEl) {
    closeComment();
    const path = lineEl.dataset.path;
    const line = Number(lineEl.dataset.line) || 0;
    const side = lineEl.dataset.side || "new";
    const text = lineEl.dataset.text ?? "";
    const editor = el("div", "review-editor");
    const ta = el("textarea", "review-editor-input");
    ta.placeholder = "Comment on this line";
    ta.rows = 2;
    const actions = el("div", "review-editor-actions");
    const save = el("button", "review-btn accent small", "Comment");
    const cancel = el("button", "review-btn ghost small", "Cancel");
    const commit = () => {
      const value = ta.value.trim();
      if (value) addComment({ path, line, side, text, comment: value });
      closeComment();
    };
    save.addEventListener("click", commit);
    cancel.addEventListener("click", () => closeComment());
    ta.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); commit(); }
      else if (event.key === "Escape") { event.preventDefault(); closeComment(); }
    });
    actions.append(save, cancel);
    editor.append(ta, actions);
    lineEl.after(editor);
    state.editor = editor;
    ta.focus();
  }

  function addComment(comment) {
    const item = selectedItem();
    if (!item) return;
    const list = [...commentsFor(item)];
    const existing = list.findIndex((c) => c.path === comment.path && c.line === comment.line && c.side === comment.side);
    if (existing >= 0) list[existing] = comment;
    else list.push(comment);
    setComments(item, list);
    renderTray();
    markCommentedLines();
  }

  function removeComment(index) {
    const item = selectedItem();
    if (!item) return;
    const list = [...commentsFor(item)];
    list.splice(index, 1);
    setComments(item, list);
    renderTray();
    markCommentedLines();
  }

  function markCommentedLines() {
    for (const node of bodyEl.querySelectorAll(".review-line.commented")) node.classList.remove("commented");
    for (const c of commentsFor(selectedItem())) {
      const node = bodyEl.querySelector(`.review-line[data-path="${cssEscape(c.path)}"][data-line="${c.line}"][data-side="${c.side}"]`);
      node?.classList.add("commented");
    }
  }

  function canSend(item) {
    const target = item?.receipt?.target;
    return Boolean(item?.computer && target && target.session);
  }

  function composePrompt(label, comments) {
    const lines = [`Review comments on your changes${label ? ` (${label})` : ""}:`, ""];
    comments.forEach((c, index) => {
      lines.push(`${index + 1}. ${c.path}:${c.line}`);
      if (c.text) lines.push(`   ${c.text}`);
      lines.push(`   ${c.comment}`);
      lines.push("");
    });
    lines.push("Please address these and report back.");
    return lines.join("\n");
  }

  function sendNote(status) {
    if (status === "delivered") return "Delivered to the worker.";
    if (status === "queued") return "Queued; the worker takes it when idle.";
    if (status === "uncertain") return "Delivery uncertain; check the worker.";
    if (status === "failed") return "Delivery failed.";
    return "Sent.";
  }

  function renderTray() {
    trayEl.replaceChildren();
    const item = selectedItem();
    const comments = commentsFor(item);
    if (!comments.length) {
      trayEl.append(el("div", "review-tray-hint", state.hint || TRAY_HINT));
      return;
    }
    const list = el("div", "review-tray-list");
    comments.forEach((c, index) => {
      const row = el("div", "review-tray-row");
      const head = el("div", "review-tray-head");
      head.append(el("span", "review-tray-path mono", `${c.path}:${c.line}`));
      const remove = el("button", "review-tray-remove", "\u00d7");
      remove.title = "Remove";
      remove.addEventListener("click", () => removeComment(index));
      head.append(remove);
      row.append(head);
      if (c.text) row.append(el("div", "review-tray-quote mono", c.text));
      row.append(el("div", "review-tray-comment", c.comment));
      list.append(row);
    });
    trayEl.append(list);
    const foot = el("div", "review-tray-foot");
    const worker = item?.receipt?.label || item?.receipt?.project || "the worker";
    const send = el("button", "review-btn accent", `Send ${countOf(comments.length, "comment")} to ${worker}`);
    send.disabled = !item || !canSend(item) || state.send?.status === "sending";
    send.addEventListener("click", () => { if (item) void sendComments(item); });
    foot.append(send);
    if (item && state.send?.key === item.key && state.send.note) foot.append(el("span", `review-tray-state ${state.send.status}`, state.send.note));
    if (item && !canSend(item)) foot.append(el("span", "review-tray-state failed", "This worker has no live session."));
    trayEl.append(foot);
  }

  async function sendComments(item) {
    const comments = commentsFor(item);
    if (!comments.length) return;
    const target = item.receipt.target;
    const deliveryId = crypto.randomUUID().replaceAll("-", "");
    const text = composePrompt(item.receipt.label || item.receipt.project, comments);
    state.send = { key: item.key, status: "sending", note: "Sending…", deliveryId };
    renderTray();
    try {
      const body = await hookPost(item.computer, "/v1/hand-off", { target, text, deliveryId });
      const status = body?.delivered ? "delivered" : body?.queued ? "queued" : body?.deliveryUncertain ? "uncertain" : (body?.state ?? "sent");
      state.send = { key: item.key, status, note: sendNote(status), deliveryId };
      if (status === "delivered") { setComments(item, []); markCommentedLines(); }
      renderTray();
      if (status === "queued" || status === "uncertain") void pollDelivery(item, deliveryId, target);
    } catch (err) {
      state.send = { key: item.key, status: "failed", note: err?.message || "Could not send.", deliveryId };
      renderTray();
    }
  }

  async function pollDelivery(item, deliveryId, target) {
    for (let attempt = 0; attempt < 12; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 2500));
      try {
        const body = await hookPost(item.computer, "/v1/hand-off/status", { deliveryId, target });
        const status = body?.delivered ? "delivered" : body?.queued ? "queued" : body?.deliveryUncertain ? "uncertain" : (body?.state ?? "queued");
        state.send = { key: item.key, status, note: sendNote(status), deliveryId };
        if (status === "delivered") { setComments(item, []); markCommentedLines(); }
        if (state.selected === item.key) renderTray();
        if (status === "delivered" || status === "failed") return;
      } catch { /* keep waiting */ }
    }
  }

  function looksGood(item) {
    state.reviewed.add(item.key);
    saveReviewed(state.reviewed);
    state.items = buildItems();
    renderQueue();
    renderHead(item);
    updateSub();
  }

  // ---- keyboard -------------------------------------------------------

  function onKeydown(event) {
    if (!state.visible) return;
    if (state.mode !== "queue") return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const tag = (document.activeElement?.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
    const key = event.key;
    if (key === "j" || key === "k") {
      if (!state.items.length) return;
      const at = state.items.findIndex((i) => i.key === state.selected);
      const step = key === "j" ? 1 : -1;
      const next = Math.max(0, Math.min(state.items.length - 1, (at < 0 ? 0 : at) + step));
      select(state.items[next].key);
      queueEl.querySelector(".review-row.selected")?.scrollIntoView({ block: "nearest" });
      event.preventDefault();
    } else if (key === "n" || key === "p") {
      if (!state.diffView?.files.length) return;
      const count = state.diffView.files.length;
      const step = key === "n" ? 1 : -1;
      state.cursor = { file: (state.cursor.file + step + count) % count, line: 0 };
      applyFocus();
      event.preventDefault();
    } else if (key === "c") {
      const lineEl = state.diffView?.files[state.cursor.file]?.lines[state.cursor.line]?.el;
      if (lineEl) { lineEl.scrollIntoView({ block: "center" }); openComment(lineEl); }
      event.preventDefault();
    } else if (key === "v") {
      const entry = state.diffView?.files[state.cursor.file];
      const item = selectedItem();
      if (entry?.file && item) toggleViewed(item, entry.file);
      event.preventDefault();
    } else if (key === "Enter") {
      const item = selectedItem();
      if (item && commentsFor(item).length && canSend(item) && state.send?.status !== "sending") { void sendComments(item); event.preventDefault(); }
    }
  }

  // ---- mode switch ----------------------------------------------------

  function setMode(mode) {
    if (state.mode === mode) return;
    state.mode = mode;
    reviewEl.classList.toggle("trains-mode", mode === "trains");
    for (const button of modeEl.querySelectorAll(".segment")) {
      const active = button.dataset.mode === mode;
      button.classList.toggle("selected", active);
      button.setAttribute("aria-selected", String(active));
    }
    trainsEl.hidden = mode !== "trains";
    if (mode === "trains") {
      if (!state.trains) state.trains = mountTrains(trainsEl);
      state.trains?.show?.();
    } else {
      state.trains?.hide?.();
      void poll();
    }
  }

  for (const button of modeEl.querySelectorAll(".segment")) {
    button.addEventListener("click", () => setMode(button.dataset.mode));
  }

  // ---- wiring ---------------------------------------------------------

  const timer = createPoll(poll, POLL_MS);
  const ahead = readAhead(poll);

  let onlineSig = "";
  const unsubscribe = store.subscribe(() => {
    const sig = onlineComputers().map((c) => c.computer).join(",");
    updateSub();
    if (sig !== onlineSig) { onlineSig = sig; if (state.visible) void poll(); }
  });

  document.addEventListener("keydown", onKeydown);

  return {
    prefetch() { if (state.mode !== "trains") ahead.prefetch(); },
    show() {
      state.visible = true;
      timer.start();
      if (state.mode === "trains") state.trains?.show?.();
      else ahead.show();
    },
    hide() { state.visible = false; timer.stop(); closeComment(); state.trains?.hide?.(); },
    focus() { if (state.mode === "trains") state.trains?.focus?.(); else queueEl.querySelector(".review-row.selected")?.focus(); },
    destroy() { diffPaint.cancel(); paint.cancel(); timer.stop(); unsubscribe(); document.removeEventListener("keydown", onKeydown); closeComment(); clearTimeout(state.hintTimer); state.trains?.destroy?.(); },
  };
}
