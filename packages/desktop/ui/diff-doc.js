import { createLedger, reviewItem } from './changes/review.js';
import { noteDraft, notesTray } from './changes/notes.js';
import { watchChanges } from './changes/live.js';
import { isShown, watchShown } from './shown.js';
import { el as node } from "./dom.js";
// One diff as a centre-tab document: Monaco's diff editor over two whole
// versions of a file (HEAD, the index, the working file, or a commit and its
// parent) read through /v1/git/file. Side by side or inline, syntax and
// word-level highlighting from Monaco, unchanged regions folded, change
// navigation, and staging or unstaging the hunk under the cursor or the whole
// file. Hooks without /v1/git/file fall back to reverse-applying the patch.

import { hookPost, readRepoFile } from "./api.js";
import { reverseApply } from "./patch.js";
import { store } from "./shell/store.js";
import { diffModes, diffSides, hunkAt, hunkPatch, lineChangeTotals, splitHunks, stepChange } from "./git-review.js";

const SIDE_KEY = "phren.desktop.diff.sideBySide";
const FOLD_KEY = "phren.desktop.diff.foldUnchanged";
const WS_KEY = "phren.desktop.diff.ignoreWhitespace";
const MODE_LABEL = { all: "All", unstaged: "Unstaged", staged: "Staged" };

const CSS = `
.dd-bar{flex:none;display:flex;align-items:center;gap:6px;min-height:36px;padding:4px 10px;border-bottom:1px solid var(--border);font:12px system-ui,sans-serif;color:var(--muted);flex-wrap:wrap}
.dd-path{font-family:"JetBrains Mono",ui-monospace,Menlo,monospace;color:var(--text-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;max-width:40%}
.dd-path .dd-old{color:var(--muted)}
.dd-sha{font-family:"JetBrains Mono",ui-monospace,Menlo,monospace;font-size:11px;color:var(--accent);background:var(--raised);border-radius:999px;padding:1px 8px}
.dd-segs{display:inline-flex;gap:2px;background:var(--surface);border-radius:999px;padding:2px}
.dd-seg{border:none;background:none;color:var(--muted);font:11.5px system-ui,sans-serif;padding:3px 10px;border-radius:999px;cursor:pointer}
.dd-seg:hover{color:var(--text-2)}
.dd-seg.sel{background:var(--card);color:var(--accent)}
.dd-spacer{flex:1}
.dd-counts{font-family:"JetBrains Mono",ui-monospace,Menlo,monospace;font-size:11.5px;white-space:nowrap}
.dd-counts .a{color:var(--done)}.dd-counts .d{color:var(--danger)}
.dd-pos{font-family:"JetBrains Mono",ui-monospace,Menlo,monospace;font-size:11.5px;min-width:44px;text-align:center}
.dd-icon{width:26px;height:26px;border:1px solid var(--border);border-radius:7px;background:var(--raised);color:var(--text-2);cursor:pointer;font-size:12px;line-height:1}
.dd-icon:hover:not(:disabled){border-color:var(--border-strong);color:var(--text)}
.dd-icon:disabled{opacity:.35;cursor:default}
.dd-btn{border:1px solid var(--border-strong);background:var(--raised);color:var(--text-2);border-radius:8px;font:600 11.5px system-ui,sans-serif;padding:4px 10px;cursor:pointer;white-space:nowrap}
.dd-btn:hover:not(:disabled){color:var(--text);border-color:var(--accent)}
.dd-btn:disabled{opacity:.35;cursor:default}
.dd-btn.primary{background:var(--accent-solid);border-color:transparent;color: var(--on-accent)}
.dd-toggle{display:inline-flex;align-items:center;cursor:pointer;user-select:none;white-space:nowrap;border:1px solid var(--border);border-radius:999px;padding:3px 9px;font-size:11.5px;color:var(--muted);background:none}
.dd-toggle:hover{color:var(--text-2);border-color:var(--border-strong)}
.dd-toggle.on{color:var(--accent);background:var(--card);border-color:var(--border-strong)}
.dd-toggle input{position:absolute;opacity:0;width:0;height:0}
.dd-host{flex:1;min-height:0;position:relative}
.dd-empty{position:absolute;inset:0;display:flex;flex-direction:column;gap:6px;align-items:center;justify-content:center;color:var(--muted);font:13px system-ui,sans-serif}
`;

function injectStyle() {
  if (document.getElementById("diff-doc-style")) return;
  const style = document.createElement("style");
  style.id = "diff-doc-style";
  style.textContent = CSS;
  document.head.appendChild(style);
}

function button(cls, label, title, onClick) {
  const b = node("button", cls, label);
  b.type = "button";
  if (title) { b.title = title; b.setAttribute("aria-label", title); }
  b.addEventListener("click", onClick);
  return b;
}

function readFlag(key, fallback) {
  try { const v = localStorage.getItem(key); return v == null ? fallback : v === "1"; } catch { return fallback; }
}
function writeFlag(key, value) { try { localStorage.setItem(key, value ? "1" : "0"); } catch { /* private mode */ } }

/** Tell the Changes pane (and any other diff of the session) that the index moved. */
export function announceGitChange(computer, target) {
  window.dispatchEvent(new CustomEvent("phren:git-changed", { detail: { computer, session: target?.session } }));
}

/**
 * Mount a diff document. `env` carries the editor's shared pieces (the
 * workspace loader, language lookup, editor options, the banner helpers).
 * `opts.commit` ({sha, parent, oldPath, short}) shows a commit's change to
 * this file; otherwise the working tree's.
 */
export function openDiffDoc(el, opts, env) {
  injectStyle();
  const computer = opts.computer;
  const target = opts.child && opts.child.target;
  const commit = opts.commit || null;
  const scope = (extra = {}) => ({ target, ...(opts.worktree ? { worktree: opts.worktree } : {}), ...extra });

  let monaco = null;
  let diffEditor = null;
  let originalModel = null;
  let modifiedModel = null;
  let sections = [];
  let fileStatus = "";
  let mode = "unstaged";
  let displayedMode = null;
  let switching = false;
  let modes = [];
  let changes = [];
  let current = -1;
  let initialNavigation = true;
  let busy = false;
  let repository;
  let sideBySide = readFlag(SIDE_KEY, true);
  let fold = readFlag(FOLD_KEY, true);
  let ignoreWhitespace = readFlag(WS_KEY, false);
  let disposed = false;
  // Whether this Hook serves /v1/git/file and /v1/git/apply; read before the first load.
  let review = store.can(computer, "gitReview") === true;
  let pendingLine = opts.line != null ? opts.line : null;
  const subs = [];
  const ledger = createLedger();
  let notes = noteDraft(computer,target,opts.worktree);
  let item = null, diffTruncated = false, loading = false, reload = false, readFailed = false, stale = false;
  const checkout = () => (store.merged?.computers?.find(c => c.computer === computer)?.overview?.phren?.computer?.id || computer) + '\x01' + (repository || opts.worktree || JSON.stringify(target));

  const root = node("div", "ed-doc dd-doc");
  const bar = node("div", "dd-bar");
  const banner = node("div", "ed-banner");
  const host = node("div", "dd-host");
  const editorHost = node("div");
  editorHost.style.cssText = "position:absolute;inset:0";
  host.appendChild(editorHost);
  root.append(bar, banner, host);
  el.appendChild(root);
  const tray = node('div'); root.appendChild(tray);
  const drawNotes = () => tray.replaceChildren(notesTray(notes));
  let stopNotes = notes.subscribe(drawNotes); drawNotes();

  function showBanner(kind, text) {
    banner.className = "ed-banner " + kind;
    banner.textContent = text;
    banner.style.display = "flex";
  }
  function clearBanner() { banner.style.display = "none"; banner.textContent = ""; }

  const canStage = () => !commit && !opts.readOnly && review && (mode === "unstaged" || mode === "staged");
  const stageDisabled = () => busy || switching || disposed || mode !== displayedMode || !canStage();
  const patchFor = (kind) => (sections.find((s) => s.kind === kind) || {}).patch || "";

  // ---------------------------------------------------------------- toolbar
  // Everything the toolbar shows or its buttons use. A re-read that changed none
  // of it leaves the bar alone, with the focus and hover on it.
  let barDrawn = "";
  function renderBar() {
    const now = JSON.stringify([mode, displayedMode, switching, modes, item, ledger.reviewed(item), lineChangeTotals(changes), changes.length, current, canStage(), busy,
      canStage() && splitHunks(patchFor(mode)).hunks.length > 0, sideBySide, fold, ignoreWhitespace]);
    if (now === barDrawn) return;
    barDrawn = now;
    const held = bar.contains(document.activeElement) ? document.activeElement : null;
    const heldName = held && (held.dataset.act || held.getAttribute("aria-label"));
    drawBar();
    if (held) [...bar.querySelectorAll("button,input")].find((n) => (n.dataset.act || n.getAttribute("aria-label")) === heldName)?.focus({ preventScroll: true });
  }
  function drawBar() {
    bar.replaceChildren();
    const pathEl = node("span", "dd-path");
    if (commit && commit.oldPath && commit.oldPath !== opts.path) {
      pathEl.append(node("span", "dd-old", commit.oldPath + " → "), document.createTextNode(opts.path));
    } else pathEl.textContent = opts.path;
    pathEl.title = opts.path;
    bar.appendChild(pathEl);
    if (commit) bar.appendChild(node("span", "dd-sha", commit.short || commit.sha.slice(0, 7)));
    if (modes.length > 1) {
      const segs = node("span", "dd-segs");
      segs.setAttribute("role", "tablist");
      for (const m of modes) {
        const b = button("dd-seg" + (m === mode ? " sel" : ""), MODE_LABEL[m], `Show ${MODE_LABEL[m].toLowerCase()} changes`, () => {
          if (m === mode) return;
          mode = m;
          switching = true;
          renderBar();
          load();
        });
        b.dataset.mode = m;
        segs.appendChild(b);
      }
      bar.appendChild(segs);
    } else if (!commit && modes.length === 1) {
      bar.appendChild(node("span", "dd-sha", MODE_LABEL[modes[0]]));
    }
    if (!commit && mode !== 'all') {
      const marked = ledger.reviewed(item);
      const mark = button('dd-btn', marked ? 'Reviewed' : 'Mark reviewed', marked ? 'Mark file unreviewed' : 'Mark file reviewed', () => { ledger.toggle(item); renderBar(); });
      mark.disabled = !item?.fingerprint; mark.setAttribute('aria-pressed',String(marked)); bar.appendChild(mark);
    }
    const totals = lineChangeTotals(changes);
    const counts = node("span", "dd-counts");
    counts.append(node("span", "a", "+" + totals.added), document.createTextNode(" "), node("span", "d", "−" + totals.removed));
    bar.appendChild(counts);

    const prev = button("dd-icon", "↑", "Previous change (Alt+F5)", () => go(-1));
    const pos = node("span", "dd-pos", changes.length ? `${current < 0 ? "–" : current + 1}/${changes.length}` : "0/0");
    const next = button("dd-icon", "↓", "Next change (F7)", () => go(1));
    prev.disabled = next.disabled = !changes.length;
    prev.dataset.act = "prev"; next.dataset.act = "next";
    bar.append(prev, pos, next);

    if (canStage()) {
      const side = displayedMode;
      const staged = side === "staged";
      const hunks = splitHunks(patchFor(mode)).hunks;
      const hunkBtn = button("dd-btn", staged ? "Unstage hunk" : "Stage hunk",
        staged ? "Unstage the change under the cursor" : "Stage the change under the cursor", () => stageHunk(side));
      hunkBtn.disabled = stageDisabled() || !hunks.length;
      hunkBtn.dataset.act = "hunk";
      const fileBtn = button("dd-btn primary", staged ? "Unstage file" : "Stage file", null, () => stageFile(side));
      fileBtn.disabled = stageDisabled();
      fileBtn.dataset.act = "file";
      bar.append(hunkBtn, fileBtn);
    }
    // View toggles last, so on a narrow tab they wrap and the actions stay put.
    bar.appendChild(node("span", "dd-spacer"));
    bar.appendChild(toggle("Split", "Side by side (off: inline)", sideBySide, (v) => { sideBySide = v; writeFlag(SIDE_KEY, v); diffEditor?.updateOptions({ renderSideBySide: v }); }));
    bar.appendChild(toggle("Fold", "Fold unchanged regions", fold, (v) => { fold = v; writeFlag(FOLD_KEY, v); diffEditor?.updateOptions({ hideUnchangedRegions: { enabled: v } }); }));
    bar.appendChild(toggle("Whitespace", "Ignore whitespace-only changes", ignoreWhitespace, (v) => { ignoreWhitespace = v; writeFlag(WS_KEY, v); diffEditor?.updateOptions({ ignoreTrimWhitespace: v }); }));
  }

  /** A pill that is a checkbox: `on` while set, the full meaning in its title. */
  function toggle(label, title, value, onChange) {
    const wrap = node("label", "dd-toggle" + (value ? " on" : ""));
    wrap.title = title;
    wrap.style.position = "relative";
    const box = document.createElement("input");
    box.type = "checkbox"; box.checked = value;
    box.setAttribute("aria-label", title);
    box.addEventListener("change", () => { wrap.classList.toggle("on", box.checked); onChange(box.checked); });
    wrap.append(box, document.createTextNode(label));
    return wrap;
  }

  // ---------------------------------------------------------------- navigation
  function modifiedEditor() { return diffEditor ? diffEditor.getModifiedEditor() : null; }

  function go(delta) {
    const ed = modifiedEditor();
    if (!ed || !changes.length) return;
    const line = ed.getPosition()?.lineNumber ?? 0;
    const from = current >= 0 && changes[current] ? Math.max(1, changes[current].modifiedStartLineNumber || 1) : line;
    current = stepChange(changes, delta > 0 ? Math.max(line, from) : Math.min(line || from, from), delta);
    reveal(changes[current]);
    renderBar();
  }

  function reveal(change) {
    if (!change) return;
    const ed = modifiedEditor();
    const lineNumber = Math.max(1, change.modifiedStartLineNumber || change.modifiedEndLineNumber || 1);
    ed.revealLineInCenter(lineNumber);
    ed.setPosition({ lineNumber, column: 1 });
  }

  // ---------------------------------------------------------------- staging
  async function stageHunk(side = displayedMode) {
    if (stageDisabled() || side !== displayedMode) return;
    const ed = modifiedEditor();
    const { header, hunks } = splitHunks(patchFor(side));
    if (!ed || !hunks.length) return;
    const line = ed.getPosition()?.lineNumber ?? 1;
    const i = hunkAt(hunks, line, "new");
    await write(() => hookPost(computer, "/v1/git/apply", scope({ patch: hunkPatch(header, hunks[i]), reverse: side === "staged", ...(repository ? { expectedRepository: repository } : {}) })));
  }

  async function stageFile(side) {
    if (stageDisabled() || side !== displayedMode) return;
    const route = side === "staged" ? "/v1/git/unstage" : "/v1/git/stage";
    await write(() => hookPost(computer, route, scope({ paths: [opts.path], ...(repository ? { expectedRepository: repository } : {}) })));
  }

  async function write(call) {
    if (busy) return;
    busy = true; renderBar();
    try {
      const res = await call();
      if (res && res.ok === false) showBanner("danger", res.output || "Git refused this change.");
      else clearBanner();
      announceGitChange(computer, target);
      await load(true);
    } catch (err) {
      showBanner("danger", err.message || String(err));
    } finally { busy = false; renderBar(); }
  }

  // ---------------------------------------------------------------- load
  // What the first look needs, asked side by side and before the editor has loaded; each is used once.
  const early = new Map();
  const readOnce = (key, read) => { const kept = early.get(key); early.delete(key); return kept ?? read(); };
  const askEarly = (key, read) => { const answer = read(); answer.catch(() => { /* reported by the load that uses it */ }); early.set(key, answer); };
  function readEarly() {
    const plan = diffSides(mode, commit), sides = review || commit ? [[plan.original, plan.originalPath || opts.path], [plan.modified, opts.path]] : [[null, opts.path]];
    if (!commit) askEarly("patch", readPatch);
    for (const [ref, path] of sides) if (ref !== undefined && !(commit && !ref)) askEarly(`${ref}:${path}`, () => readVersion(ref, path));
  }
  const readPatch = () => hookPost(computer, "/v1/diff", scope(opts.worktree ? {} : { paths: [opts.path] }));
  const version = (ref, path) => ref === null && fileStatus === "D" ? { text: "", missing: true } : readOnce(`${ref}:${path}`, () => readVersion(ref, path));

  async function readVersion(ref, path) {
    if (ref === null) {
      try {
        const file = await readRepoFile(computer, opts.worktree ? { ...target, worktree: opts.worktree } : target, path);
        return file.binary ? { text: "", binary: true } : { text: file.text };
      } catch (err) {
        if (err.status === 404) return { text: "", missing: true };
        if (err.code === "file-too-large") return { text: "", tooLarge: true };
        throw err;
      }
    }
    return hookPost(computer, "/v1/git/file", scope({ ref, path }));
  }

  async function readSections() {
    if (commit) return;
    const res = await readOnce("patch", readPatch);
    const file = (res.files || []).find((f) => f.path === opts.path);
    diffTruncated = res.truncated === true;
    if (disposed) return;
    const nextSections = file?.sections || [];
    const nextRepository = res.repository || res.root || repository;
    // A refresh can replace the patch before Monaco has both file versions.
    // Keep an unchanged poll from rebuilding the toolbar or moving focus.
    const nextPatch = nextSections.find(s => s.kind === mode)?.patch || "";
    if (displayedMode && (nextPatch !== patchFor(mode) || nextRepository !== repository)) {
      switching = true;
      renderBar();
    }
    sections = nextSections;
    fileStatus = file?.status || "";
    repository = nextRepository;
    const next = noteDraft(computer, target, opts.worktree, repository);
    if (next !== notes) {
      stopNotes();
      notes = next;
      stopNotes = notes.subscribe(drawNotes);
      drawNotes();
    }
  }

  async function sides() {
    if (review && !commit) {
      try { return await newSides(); }
      catch (err) {
        // A Hook that predates /v1/git/file answers 404 for the route itself.
        if (err.code !== "route-not-found") throw err;
        review = false;
      }
    }
    if (!review && !commit) {
      // An older Hook: rebuild HEAD by reverse-applying the patch to the working file.
      const working = await version(null, opts.path);
      const patch = sections.filter((s) => s.patch && !s.binary).sort((a) => (a.kind === "unstaged" ? -1 : 1)).map((s) => s.patch).join("\n");
      let original = working.text;
      if (fileStatus === "?") original = "";
      else if (patch) { try { original = reverseApply(working.text, patch); } catch { showBanner("muted", "Diff unavailable for this file."); } }
      return { original: { text: original }, modified: working, readOnly: true };
    }
    return newSides();
  }

  async function newSides() {
    const plan = diffSides(mode, commit);
    if (commit && !plan.original) return { original: { text: "", missing: true }, modified: await version(plan.modified, opts.path) };
    const [original, modified] = await Promise.all([
      version(plan.original, plan.originalPath || opts.path),
      version(plan.modified, opts.path),
    ]);
    return { original, modified };
  }

  async function load(keepPosition = false) {
    if (disposed) return;
    // Something changed before the editor was there: what was read ahead is old.
    if (!monaco) { early.clear(); return; }
    if (loading) { reload = true; return; }
    loading = true;
    try { await loadOnce(keepPosition); }
    finally { loading = false; if (reload) { reload = false; load(true); } }
  }
  async function loadOnce(keepPosition = false) {
    if (disposed) return;
    try {
      await readSections();
      if (!commit) {
        const plan = diffModes(sections);
        modes = plan.modes;
        if (!modes.includes(mode)) { mode = plan.initial; renderBar(); }
        if (fileStatus === "?" && !modes.length) modes = ["unstaged"];
      }
      const readingMode = mode;
      const pair = await sides();
      if (readingMode !== mode) { reload = true; return; }
      const nextItem = await reviewItem(checkout(),{path:opts.path,staged:mode === 'staged'},sections.find(s => s.kind === mode),diffTruncated);
      if (disposed) return;
      if (readingMode !== mode) { reload = true; return; }
      item = nextItem;
      const unreadable = [pair.original, pair.modified].find((v) => v.binary || v.tooLarge);
      if (unreadable) showBanner("muted", unreadable.binary ? "Binary file: there is no text to compare." : "This file is over 2 MB, too large to compare here.");
      // An error from a poll goes once a read works again; a refused write's stays.
      else if (!keepPosition || readFailed) clearBanner();
      readFailed = false;
      const viewState = keepPosition ? diffEditor?.saveViewState() : null;
      const position = keepPosition ? modifiedEditor()?.getPosition() : null;
      const language = env.languageFor(monaco, opts.path);
      if (!originalModel) {
        originalModel = monaco.editor.createModel(pair.original.text || "", language);
        modifiedModel = monaco.editor.createModel(pair.modified.text || "", language);
        diffEditor = monaco.editor.createDiffEditor(editorHost, {
          ...env.options(),
          renderSideBySide: sideBySide,
          useInlineViewWhenSpaceIsLimited: false,
          originalEditable: false,
          glyphMargin: true,
          readOnly: true,
          renderMarginRevertIcon: false,
          ignoreTrimWhitespace: ignoreWhitespace,
          hideUnchangedRegions: { enabled: fold, contextLineCount: 3, minimumLineCount: 4, revealLineCount: 20 },
          maxComputationTime: 5000,
          maxFileSize: 50,
          diffWordWrap: "inherit",
        });
        diffEditor.setModel({ original: originalModel, modified: modifiedModel });
        const modified = diffEditor.getModifiedEditor();
        // Monaco registers an editor's actions page-wide, so each is released with the tab.
        const addAction = (editor, action) => subs.push(editor.addAction(action));
        if (env.askAction) addAction(modified, env.askAction(modified));
        if (!commit) for (const [editor,side] of [[diffEditor.getOriginalEditor(),'old'],[modified,'new']]) {
          const add = line => {
            if (!line || notes.busy) return;
            const patch = sections.find(s => s.kind === mode)?.patch;
            if (typeof patch !== 'string') return;
            notes.add({path:opts.path,line,side,text:editor.getModel().getLineContent(line),checkout:checkout(),patch,scope:'Not committed'});
          };
          subs.push(editor.onMouseDown(e => {
            if ([monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN,monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS].includes(e.target.type)) add(e.target.position?.lineNumber);
          }));
          addAction(editor, {id:`phren.diff.note.${side}`,label:'Add comment on this diff line',contextMenuGroupId:'1_modification',run:() => add(editor.getPosition()?.lineNumber)});
        }
        addAction(modified, { id: "phren.diff.next", label: "Next change", keybindings: [monaco.KeyCode.F7], run: () => go(1) });
        addAction(modified, { id: "phren.diff.prev", label: "Previous change", keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.F5], run: () => go(-1) });
        if (canStage()) {
          addAction(modified, { id: "phren.diff.stageHunk", label: "Stage or unstage this hunk", contextMenuGroupId: "1_modification",
            keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.KeyS], run: () => stageHunk() });
        }
        subs.push(diffEditor.onDidUpdateDiff(() => {
          changes = diffEditor.getLineChanges() || [];
          if (current >= changes.length) current = changes.length - 1;
          renderBar();
          if (pendingLine != null) {
            modified.revealLineInCenter(pendingLine); modified.setPosition({ lineNumber: pendingLine, column: 1 }); pendingLine = null;
          } else if (initialNavigation && !keepPosition && current < 0 && changes.length) { initialNavigation = false; current = 0; reveal(changes[0]); renderBar(); }
        }));
      } else {
        monaco.editor.setModelLanguage(originalModel, language);
        monaco.editor.setModelLanguage(modifiedModel, language);
        if (originalModel.getValue() !== (pair.original.text || '')) originalModel.setValue(pair.original.text || '');
        if (modifiedModel.getValue() !== (pair.modified.text || '')) modifiedModel.setValue(pair.modified.text || '');
        if (!keepPosition) current = -1;
        if (viewState) diffEditor.restoreViewState(viewState);
        else if (position) modifiedEditor().setPosition(position);
      }
      displayedMode = readingMode;
      switching = false;
      renderBar();
      if (!changes.length && !commit && !sections.length && fileStatus !== "?") host.dataset.empty = "1";
    } catch (err) {
      readFailed = true;
      showBanner("danger", err.message || "Could not read this diff.");
      renderBar();
    }
  }

  // Another surface staged or committed: re-read this diff when it is the same session.
  function onGitChanged(e) {
    if (disposed || commit || busy) return;
    if (e.detail?.computer === computer && e.detail?.session === target?.session) { if (isShown(el)) load(true); else stale = true; }
  }
  // A tab in the background re-reads when it comes back, not on every change.
  const stopShown = watchShown(el, () => { if (stale) { stale = false; load(true); } });
  window.addEventListener("phren:git-changed", onGitChanged);

  const stopLive = commit ? () => {} : watchChanges(computer,target,el,() => opts.worktree,() => load(true));
  // Old Hooks retain the manual refresh plus the existing ten-second fallback.
  const poll = commit ? null : setInterval(() => { if (isShown(el) && document.visibilityState === 'visible') load(true); },10000);
  renderBar();
  Promise.all([env.loadMonaco(), store.capabilities(computer).then((caps) => { review = caps.gitReview === true; if (!disposed) readEarly(); })])
    .then(([m]) => { monaco = m; return load(); }).finally(() => early.clear()).catch(() => showBanner("danger", "Could not open the diff editor."));

  return {
    save() {},
    isDirty: () => false,
    tryClose: () => opts.onCloseRequest?.(),
    reveal(line) {
      if (line == null) return;
      const ed = modifiedEditor();
      if (!ed) { pendingLine = line; return; }
      ed.revealLineInCenter(line); ed.setPosition({ lineNumber: line, column: 1 });
    },
    focus() { modifiedEditor()?.focus(); },
    show() { diffEditor?.layout(); },
    hide() {},
    refresh: () => load(true),
    close() {
      disposed = true; stopNotes(); stopLive(); stopShown(); clearInterval(poll);
      window.removeEventListener("phren:git-changed", onGitChanged);
      for (const s of subs) s.dispose?.();
      // Without its models first: a Monaco 0.57 diff editor disposed with them stays on page-wide listeners, DOM and all.
      diffEditor?.setModel(null);
      diffEditor?.dispose(); diffEditor = null;
      originalModel?.dispose(); modifiedModel?.dispose();
      el.replaceChildren();
    },
  };
}
