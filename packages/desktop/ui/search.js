// Find in files (phase 1c). A VS Code-like search view in Phren Charcoal.
import { hookPost, readRepoFile } from "./api.js";
import { store } from "./shell/store.js";
import { needsNewer } from "./editor.js";

const STYLE_ID = "search-style";
const PREVIEW_LENGTH = 300; // MAX_TEXT in the Hook's file-search.ts

// Inject the stylesheet once; every colour is a Phren variable from theme.css.
function injectStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `
.search { display:flex; flex-direction:column; height:100%; min-height:0; background:var(--bg); color:var(--text); font-family:system-ui,-apple-system,"Segoe UI",sans-serif; }
.search-head { display:flex; flex-direction:column; gap:10px; padding:12px; border-bottom:1px solid var(--border); }
.search-titlerow { display:flex; align-items:center; gap:8px; min-height:18px; }
.search-title { font-size:11px; font-weight:600; letter-spacing:.08em; text-transform:uppercase; color:var(--muted); }
.search-replace-all { margin-left:auto; background:var(--accent-solid); color: var(--on-accent); border:none; border-radius:8px; padding:4px 10px; font-size:12px; cursor:pointer; }
.search-confirm { display:flex; align-items:center; gap:8px; margin-left:auto; font-size:12px; color:var(--text-2); }
.search-confirm button { background:var(--raised); color:var(--text); border:1px solid var(--border-strong); border-radius:8px; padding:3px 10px; font-size:12px; cursor:pointer; }
.search-fields { display:flex; align-items:flex-start; gap:6px; }
.search-disc { background:transparent; border:none; color:var(--muted); cursor:pointer; font-size:11px; padding:0 2px; margin-top:6px; }
.search-stack { display:flex; flex-direction:column; gap:8px; flex:1; min-width:0; }
.search-field { display:flex; align-items:center; gap:6px; background:var(--sunken); border:1px solid var(--border); border-radius:10px; padding:6px 8px; }
.search-input { flex:1; min-width:0; background:transparent; border:none; outline:none; color:var(--text); font-family:"JetBrains Mono",ui-monospace,Menlo,monospace; font-size:13px; }
.search-input::placeholder { color:var(--dim); }
.search-toggles { display:flex; gap:2px; flex:none; }
.search-toggle { background:transparent; border:none; color:var(--muted); cursor:pointer; border-radius:6px; padding:2px 6px; font-family:"JetBrains Mono",ui-monospace,Menlo,monospace; font-size:12px; }
.search-toggle:hover { color:var(--text-2); }
.search-toggle.on { color:var(--accent); background:var(--raised); }
.search-toggle.word { text-decoration:underline; text-underline-offset:2px; }
.search-replace-row { display:none; }
.search.replace-open .search-replace-row { display:flex; }
.search-summary { padding:8px 12px; font-size:12px; color:var(--muted); font-family:"JetBrains Mono",ui-monospace,Menlo,monospace; }
.search-summary.error { color:var(--danger); }
.search-results { flex:1; min-height:0; overflow:auto; padding-bottom:12px; }
.search-file-head { display:flex; align-items:center; gap:6px; padding:4px 12px; min-height:28px; cursor:pointer; }
.search-file-head:hover { background:var(--surface); }
.search-caret { color:var(--muted); font-size:10px; width:10px; flex:none; }
.search-file-name { font-family:"JetBrains Mono",ui-monospace,Menlo,monospace; font-size:12.5px; color:var(--text); flex:none; }
.search-file-dir { color:var(--muted); font-size:12px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1; }
.search-count { flex:none; background:var(--raised); color:var(--muted); border-radius:999px; padding:0 7px; font-size:11px; line-height:16px; }
.search-replace-file, .search-replace-all { display:none; }
.search.can-replace .search-replace-file { display:inline-flex; }
.search.can-replace .search-replace-all { display:inline-flex; }
.search-replace-file { flex:none; background:transparent; border:none; color:var(--muted); cursor:pointer; font-size:12px; padding:0 4px; }
.search-replace-file:hover { color:var(--accent); }
.search-row { display:flex; gap:8px; height:24px; align-items:center; padding:0 12px 0 28px; cursor:pointer; font-family:"JetBrains Mono",ui-monospace,Menlo,monospace; font-size:12.5px; white-space:nowrap; outline:none; }
.search-row:hover, .search-row:focus { background:var(--surface); }
.search-line { flex:none; min-width:34px; text-align:right; color:var(--dim); }
.search-text { overflow:hidden; text-overflow:ellipsis; color:var(--text-2); }
.search-hit { background:color-mix(in srgb, var(--tint-accent) 28%, transparent); color:var(--text); border-radius:3px; }
.search [hidden] { display:none !important; }
`;
  document.head.append(style);
}

function span(cls, text) {
  const el = document.createElement("span");
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}

function splitPath(path) {
  const i = path.lastIndexOf("/");
  return i < 0 ? { name: path, dir: "" } : { name: path.slice(i + 1), dir: path.slice(0, i) };
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function openSearch(el, ctx) {
  injectStyle();
  const target = ctx.child.target;
  const toggles = { case: false, word: false, regex: false };
  let seq = 0;         // responses older than the newest request are ignored
  let timer = 0;       // the 250 ms debounce
  let running = null;  // aborts the request on its way: its query was replaced
  let replaceOpen = false;
  let closed = false;
  let lastResults = null;
  let searched = null; // the query and toggles lastResults answer; replace works from these
  let pendingSummary = "";

  const root = document.createElement("div");
  root.className = "search";
  root.innerHTML = `
    <div class="search-head">
      <div class="search-titlerow">
        <div class="search-title">Search</div>
        <button type="button" class="search-replace-all">Replace all</button>
        <div class="search-confirm-host search-confirm"></div>
      </div>
      <div class="search-fields">
        <button type="button" class="search-disc" title="Toggle replace">▸</button>
        <div class="search-stack">
          <div class="search-field search-query">
            <input class="search-input search-query-input" placeholder="Search" spellcheck="false" autocomplete="off">
            <div class="search-toggles">
              <button type="button" class="search-toggle case" title="Match case">Aa</button>
              <button type="button" class="search-toggle word" title="Match whole word">ab</button>
              <button type="button" class="search-toggle regex" title="Use regular expression">.*</button>
            </div>
          </div>
          <div class="search-field search-replace-row">
            <input class="search-input search-replace-input" placeholder="Replace" spellcheck="false" autocomplete="off">
          </div>
          <div class="search-field">
            <input class="search-input search-include-input" placeholder="e.g. *.ts, src/**" spellcheck="false" autocomplete="off">
          </div>
        </div>
      </div>
    </div>
    <div class="search-summary"></div>
    <div class="search-results"></div>`;

  const queryInput = root.querySelector(".search-query-input");
  const replaceInput = root.querySelector(".search-replace-input");
  const includeInput = root.querySelector(".search-include-input");
  const disc = root.querySelector(".search-disc");
  const replaceAllBtn = root.querySelector(".search-replace-all");
  const confirmHost = root.querySelector(".search-confirm-host");
  const summary = root.querySelector(".search-summary");
  const results = root.querySelector(".search-results");

  const parseInclude = () =>
    includeInput.value.split(",").map((s) => s.trim()).filter(Boolean);

  function closeConfirmation() {
    confirmHost.replaceChildren();
    replaceAllBtn.hidden = false;
  }

  function canReplace(snapshot) {
    return !!snapshot && snapshot === lastResults && !snapshot.truncated && !!searched?.expression
      && replaceOpen && replaceInput.value.trim() !== "";
  }

  function updateReplaceControls() {
    closeConfirmation();
    root.classList.toggle("can-replace", canReplace(lastResults));
  }

  /** Give up the search on its way; its answer, if one still comes, is ignored. */
  function supersede() {
    if (lastResults) {
      for (const button of results.querySelectorAll(".search-replace-file")) button.disabled = true;
    }
    lastResults = null;
    updateReplaceControls();
    running?.abort();
    running = null;
    return ++seq;
  }

  function clearResults() {
    clearTimeout(timer);
    supersede(); // an answer still on its way is for the cleared query
    lastResults = null;
    pendingSummary = "";
    results.replaceChildren();
    summary.classList.remove("error");
    summary.textContent = "";
  }

  function errorText(error) {
    if (error.status === 400) return "That regular expression is not valid.";
    if (error.status === 413) return "Too many matches. Narrow the search.";
    return error.message || "Search failed.";
  }

  function showError(error) {
    lastResults = null;
    searched = null;
    results.replaceChildren();
    summary.classList.add("error");
    summary.textContent = errorText(error);
  }

  // The match length inside `text`: literal = query length, regex = re-run it here.
  function matchAt(text, at) {
    const { query } = searched;
    if (!searched.regex) return query.length;
    try {
      const m = new RegExp(query, searched.caseSensitive ? "" : "i").exec(text.slice(at));
      return m ? m[0].length : query.length;
    } catch {
      return query.length;
    }
  }

  function lineRow(file, entry) {
    const row = document.createElement("div");
    row.className = "search-row";
    row.tabIndex = -1;
    const text = entry.text || "";
    const at = Math.max(0, (entry.column || 1) - 1 - (entry.offset || 0));
    const len = matchAt(text, at);
    const textEl = document.createElement("span");
    textEl.className = "search-text";
    textEl.append(text.slice(0, at));
    const hit = document.createElement("mark");
    hit.className = "search-hit";
    hit.textContent = text.slice(at, at + len);
    textEl.append(hit, text.slice(at + len));
    row.append(span("search-line", String(entry.line)), textEl);
    row.addEventListener("click", () => ctx.openFile(file, { line: entry.line }));
    return row;
  }

  function replaceButton(group, snapshot) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "search-replace-file";
    btn.title = "Replace in file";
    btn.textContent = "⇄";
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!btn.disabled && canReplace(snapshot)) replaceFile(group, btn, snapshot);
    });
    return btn;
  }

  function renderResults(res) {
    lastResults = res;
    results.replaceChildren();
    for (const group of res.matches || []) {
      const g = document.createElement("div");
      g.className = "search-file";
      const head = document.createElement("div");
      head.className = "search-file-head";
      const caret = span("search-caret", "▾");
      const { name, dir } = splitPath(group.file);
      head.append(caret, span("search-file-name", name), span("search-file-dir", dir));
      head.append(replaceButton(group, res), span("search-count", String((group.lines || []).length)));
      const body = document.createElement("div");
      body.className = "search-file-body";
      for (const entry of group.lines || []) body.append(lineRow(group.file, entry));
      head.addEventListener("click", () => {
        body.hidden = !body.hidden;
        caret.textContent = body.hidden ? "▸" : "▾";
      });
      g.append(head, body);
      results.append(g);
    }
    updateReplaceControls();
    renderSummary(res);
  }

  function countLines(res) {
    return (res.matches || []).reduce((n, g) => n + (g.lines || []).length, 0);
  }

  function renderSummary(res) {
    summary.classList.remove("error");
    if (pendingSummary) {
      summary.textContent = pendingSummary;
      pendingSummary = "";
      return;
    }
    const total = res.total ?? countLines(res);
    if (!total) {
      summary.textContent = "No results";
      return;
    }
    const files = res.files ?? (res.matches || []).length;
    if (res.truncated) summary.textContent = `Showing ${total} results. Narrow the search to replace matches.`;
    else if (!searched.expression) summary.textContent = `${total} results. Replace is unavailable for this expression.`;
    else summary.textContent = `${total} results in ${files} files`;
  }

  async function runSearch() {
    if (closed) return;
    clearTimeout(timer);
    const query = queryInput.value;
    if (!query.trim()) {
      clearResults();
      return;
    }
    const mine = supersede();
    const { signal } = running = new AbortController();
    const body = {
      target,
      query,
      versions: true,
      regex: toggles.regex,
      caseSensitive: toggles.case,
      wholeWord: toggles.word,
      limit: 500,
    };
    const include = parseInclude();
    if (include.length) body.include = include;
    try {
      const res = await hookPost(ctx.computer, "/v1/files/search", body, { signal });
      if (mine !== seq) return; // a newer query already answered
      searched = { ...body, expression: replacementExpression(body) };
      renderResults(res);
    } catch (error) {
      if (mine !== seq) return;
      showError(error);
    }
  }

  function schedule() {
    supersede();
    clearTimeout(timer);
    timer = setTimeout(runSearch, 250);
  }

  function replacementExpression(search) {
    // Git's POSIX classes, collating elements, equivalence classes and word
    // anchors can match different characters even on the same line in JS.
    if (search.regex && (/\[(?::\w+:|\.[^\]]+\.|=[^\]]+=)\]/.test(search.query) || /\\[<>]/.test(search.query))) return null;
    const pattern = search.regex ? search.query : escapeRegExp(search.query);
    const flags = search.caseSensitive ? "g" : "gi";
    try {
      if (!search.wholeWord) return new RegExp(pattern, flags);
      const word = String.raw`[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control}]`;
      return new RegExp("(?<!" + word + ")(?:" + pattern + ")(?!" + word + ")", flags + "u");
    } catch {
      return null;
    }
  }

  // Check every matching line, including those an older Hook may have omitted.
  // Use the same expression for verification and replacement.
  function applyReplacements(text, bom, listed, replacement, search) {
    const lines = text.split("\n");
    const re = search.expression;
    const substitute = search.regex ? replacement : () => replacement;
    let next = 0, count = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (i === lines.length - 1 && !line) break; // No extra line after the final newline.
      if (line.search(re) < 0) continue;
      const entry = listed[next++];
      if (entry?.line !== i + 1) return null;
      const at = entry.offset || 0;
      const mark = bom && i === 0 && (at || entry.text.startsWith("\uFEFF")) ? "\uFEFF" : "";
      if ((mark + line).slice(at, at + PREVIEW_LENGTH) !== entry.text) return null;
      for (const hit of line.matchAll(re)) {
        const start = mark.length + hit.index - at;
        if (start < 0 || start + hit[0].length > entry.text.length) return null;
        count++;
      }
      lines[i] = line.replace(re, substitute);
    }
    if (next !== listed.length) return null;
    return { content: lines.join("\n"), count };
  }

  async function replaceMatches(group, replacement, snapshot) {
    const { text, version, binary, bom } = await readRepoFile(ctx.computer, target, group.file);
    if (lastResults !== snapshot) return;
    if (binary) throw new Error("Cannot replace in a binary file.");
    // Older Hooks send no version. A null version means the Hook could not verify the file.
    const changed = group.version === null || (group.version !== undefined && group.version !== version);
    const applied = changed ? null : applyReplacements(text, bom, group.lines, replacement, searched);
    if (!applied) throw Object.assign(new Error(group.file + " changed."), { status: 409 });
    if (applied.count) await hookPost(ctx.computer, "/v1/files/write", {
      target, path: group.file, content: (bom ? "\uFEFF" : "") + applied.content, version,
    });
    return applied.count;
  }

  async function replaceFile(group, btn, snapshot) {
    btn.disabled = true;
    try {
      const count = await replaceMatches(group, replaceInput.value, snapshot);
      if (lastResults !== snapshot) return;
      if (!count) return runSearch();
      pendingSummary = `Replaced ${count} matches in 1 file.`;
    } catch (error) {
      if (lastResults !== snapshot) return;
      btn.disabled = false;
      summary.classList.add("error");
      summary.textContent = error.status === 409
        ? `${group.file} changed. Search again.`
        : errorText(error);
      return;
    }
    runSearch();
  }

  function askReplaceAll() {
    if (!lastResults?.total || !canReplace(lastResults)) return;
    const snapshot = lastResults, replacement = replaceInput.value;
    const files = snapshot.files ?? (snapshot.matches || []).length;
    replaceAllBtn.hidden = true;
    const yes = document.createElement("button");
    yes.type = "button";
    yes.textContent = "Replace";
    const no = document.createElement("button");
    no.type = "button";
    no.textContent = "Cancel";
    yes.addEventListener("click", () => {
      if (!confirmHost.contains(yes) || !canReplace(snapshot)) return;
      closeConfirmation();
      doReplaceAll(snapshot, replacement);
    });
    no.addEventListener("click", closeConfirmation);
    confirmHost.append(
      span("", `Replace all matches in ${snapshot.total} ${snapshot.total === 1 ? "line" : "lines"} in ${files} ${files === 1 ? "file" : "files"}?`),
      yes,
      no,
    );
  }

  async function doReplaceAll(snapshot, replacement) {
    let replaced = 0;
    let files = 0;
    const skipped = [];
    for (const group of snapshot.matches || []) {
      try {
        const count = await replaceMatches(group, replacement, snapshot);
        if (count) {
          replaced += count;
          files++;
        }
      } catch {
        skipped.push(group.file);
      }
      if (lastResults !== snapshot) return;
    }
    pendingSummary = skipped.length
      ? `Skipped ${skipped.join(", ")}. Search again.`
      : `Replaced ${replaced} matches in ${files} files.`;
    runSearch();
  }

  function focusRow(index) {
    const rows = results.querySelectorAll(".search-row");
    if (rows.length) rows[Math.min(index, rows.length - 1)].focus();
  }

  // --- wiring ---
  queryInput.addEventListener("input", () => {
    pendingSummary = "";
    schedule();
  });
  includeInput.addEventListener("input", schedule);
  replaceInput.addEventListener("input", updateReplaceControls);
  queryInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      runSearch();
    } else if (e.key === "Escape") {
      e.preventDefault();
      queryInput.value = "";
      clearResults();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      focusRow(0);
    }
  });
  results.addEventListener("keydown", (e) => {
    const rows = [...results.querySelectorAll(".search-row")];
    const i = rows.indexOf(document.activeElement);
    if (e.key === "ArrowDown" && i >= 0 && i < rows.length - 1) {
      e.preventDefault();
      rows[i + 1].focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      (i <= 0 ? queryInput : rows[i - 1]).focus();
    } else if (e.key === "Escape") {
      e.preventDefault();
      queryInput.focus();
    }
  });

  function wireToggle(sel, key) {
    const btn = root.querySelector(sel);
    btn.addEventListener("click", () => {
      toggles[key] = !toggles[key];
      btn.classList.toggle("on", toggles[key]);
      schedule();
    });
  }
  wireToggle(".case", "case");
  wireToggle(".word", "word");
  wireToggle(".regex", "regex");

  disc.addEventListener("click", () => {
    replaceOpen = !replaceOpen;
    root.classList.toggle("replace-open", replaceOpen);
    disc.textContent = replaceOpen ? "▾" : "▸";
    if (replaceOpen) replaceInput.focus();
    updateReplaceControls();
  });
  replaceAllBtn.addEventListener("click", askReplaceAll);

  el.replaceChildren(root);

  // Find in files needs a Hook that declares fileSearch; without it the panel
  // is only the reason, with no input.
  store.capabilities(ctx.computer).then(() => {
    if (!store.can(ctx.computer, "fileSearch")) needsNewer(el, ctx.computer, "fileSearch");
  });

  return {
    focus() {
      queryInput.focus();
    },
    close() {
      closed = true;
      clearTimeout(timer);
      supersede();
      el.replaceChildren();
    },
  };
}
