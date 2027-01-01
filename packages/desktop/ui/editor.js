// The editor, split in two: the right panel's file tree (openFileTree) and one
// centre-tab document per file or diff (openEditorDoc). Both share one Monaco /
// VS Code editor host (a page-wide singleton) and one workspace per session.
// Talks to a session's Hook through ./api.js; reverse-applies patches through
// ./patch.js.

import { hookPost, readRepoFile } from "./api.js";
import { reverseApply } from "./patch.js";
import { resolveProject, makeIndex } from "./codeindex.js";
import { store } from "./shell/store.js";
import { sameBinding } from "./shell/session-binding.js";
import { openDiffDoc } from "./diff-doc.js";
import { createPathMatcher } from "./quick-paths.js";
import { keyText } from "./shell/key-text.js";

const MONO = '"JetBrains Mono", ui-monospace, Menlo, monospace';
const LINE_HEIGHT = 19;
const THEMES = { dark: "phren", light: "phren-daylight" };
const themeNow = () => THEMES[document.documentElement.dataset.scheme] ?? THEMES.dark;

let monacoPromise = null;

// Provider setup is process-wide. Each model's open views identify the
// workspace (and its index) that owns the model it was invoked on.
let providersRegistered = false;
const models = new Map(); // URI -> shared buffer, its open views and any placeholder owners
let activeOpenFile = null; // the doc handling editor-opened files right now
let activeDoc = null; // the shown doc, for the save command and key handler

let usingHost = false;

function injectStyle() {
  if (document.getElementById("editor-style")) return;
  const style = document.createElement("style");
  style.id = "editor-style";
  style.textContent = `
.ed-tree-root{position:relative;display:flex;flex-direction:column;height:100%;min-height:0;background:var(--bg);color:var(--text-2);font-family:system-ui;}
.ed-tree-root *{box-sizing:border-box;}
.ed-files-header{display:flex;align-items:center;justify-content:space-between;padding:10px 12px 6px;font-size:10.5px;letter-spacing:.09em;text-transform:uppercase;color:var(--dim);}
.ed-qp{border:1px solid var(--border);background:var(--surface);color:var(--muted);border-radius:6px;font-family:${MONO};font-size:11px;padding:1px 6px;cursor:pointer;}
.ed-qp:hover{color:var(--text);border-color:var(--border-strong);}
.ed-tree{flex:1;min-height:0;overflow:auto;padding-bottom:8px;}
.ed-children{margin-left:14px;}
.ed-node{display:flex;align-items:center;gap:4px;height:24px;padding:0 10px;font-family:${MONO};font-size:12.5px;color:var(--muted);white-space:nowrap;cursor:pointer;}
.ed-note{display:flex;align-items:center;gap:10px;padding:6px 12px;color:var(--muted);font-size:12.5px;}
.ed-note button{flex:none;border:0;border-radius:8px;padding:4px 10px;background:var(--raised);color:var(--text-2);font:12px system-ui;cursor:pointer;}
.ed-node:hover{background:var(--surface);}
.ed-node:focus-visible{outline:2px solid var(--accent);outline-offset:-2px;}
.ed-disc{width:12px;flex:none;color:var(--dim);}
.ed-name{overflow:hidden;text-overflow:ellipsis;}
.ed-count{margin-left:auto;color:var(--dim);font-size:11px;}
.ed-quick{position:absolute;inset:0;z-index:30;display:none;align-items:flex-start;justify-content:center;background:var(--shade-35);}
.ed-quick.open{display:flex;}
.ed-quick-box{margin-top:72px;width:min(620px,80%);background:var(--raised);border:1px solid var(--border-strong);border-radius:12px;overflow:hidden;box-shadow:0 12px 40px var(--shade-40);}
.ed-quick-input{width:100%;border:0;border-bottom:1px solid var(--border);background:var(--sunken);color:var(--text);font-family:${MONO};font-size:13px;padding:10px 12px;outline:none;}
.ed-quick-list{max-height:320px;overflow:auto;}
.ed-quick-item{padding:7px 12px;font-family:${MONO};font-size:12.5px;color:var(--muted);cursor:pointer;}
.ed-quick-item.sel{background:var(--card);color:var(--text);}
.ed-doc{position:relative;display:flex;flex-direction:column;height:100%;min-height:0;background:var(--bg);color:var(--text-2);font-family:system-ui;}
.ed-doc *{box-sizing:border-box;}
.ed-crumbs{flex:none;display:flex;align-items:center;gap:2px;height:28px;padding:0 12px;font-family:${MONO};font-size:12px;color:var(--muted);border-bottom:1px solid var(--border);overflow:hidden;white-space:nowrap;}
.ed-crumbs .sep{color:var(--dim);}
.ed-crumb-note{margin-left:auto;color:var(--dim);}
.ed-banner{flex:none;display:none;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 12px;font-size:12.5px;}
.ed-banner.waiting{background:color-mix(in srgb, var(--waiting) 14%, transparent);color:var(--waiting);}
.ed-banner.muted{background:var(--sunken);color:var(--muted);}
.ed-banner.danger{background:color-mix(in srgb, var(--danger) 14%, transparent);color:var(--danger);}
.ed-btn{border:1px solid var(--border-strong);background:var(--raised);color:var(--text-2);border-radius:999px;font-size:11px;padding:2px 9px;cursor:pointer;}
.ed-btn:hover{color:var(--text);border-color:var(--accent);}
.ed-editors{position:relative;flex:1;min-height:0;}
.ed-editors>div{position:absolute;inset:0;}
.ed-preview{overflow:auto;padding-top:8px;white-space:pre;tab-size:4;font:13px/${LINE_HEIGHT}px ${MONO};user-select:text;}
.ed-preview-gutter{position:sticky;left:0;float:left;text-align:right;color:var(--muted);background:var(--bg);padding-right:26px;user-select:none;pointer-events:none;}
.ed-close-ask{position:absolute;inset:0;z-index:40;display:none;align-items:center;justify-content:center;background:var(--shade-40);}
.ed-close-ask.open{display:flex;}
dialog.ed-close-ask{width:100%;height:100%;max-width:none;max-height:none;padding:0;border:0;}
dialog.ed-close-ask::backdrop{background:transparent;}
.ed-close-card{background:var(--raised);border:1px solid var(--border-strong);border-radius:12px;padding:16px 18px;min-width:280px;max-width:380px;box-shadow:0 16px 40px var(--shade-50);}
.ed-close-msg{color:var(--text);font-size:13px;margin-bottom:14px;}
.ed-close-actions{display:flex;gap:8px;justify-content:flex-end;}
.ed-close-actions .ed-save{border-color:var(--accent-solid);background:var(--accent-solid);color: var(--on-accent);}
`;
  document.head.appendChild(style);
}

/** The editor: VS Code's own (monaco-vscode-api, ui/editor-host/) with its
 * themes, grammars and extensions when that bundle is built, else Monaco's
 * standalone AMD build with the Phren theme defined here. */
export function warmEditor() {
  loadMonaco().catch(() => {}); // A real open retries a failed preload.
}

function loadMonaco() {
  if (monacoPromise) return monacoPromise;
  monacoPromise = import("/editor-host/editor-host.js")
    .then(async () => {
      const host = window.PhrenEditorHost;
      await host.ready;
      usingHost = true;
      return host.monaco;
    })
    .catch((error) => {
      console.warn("VS Code editor host unavailable; using standalone Monaco.", error);
      return loadStandaloneMonaco();
    });
  monacoPromise.catch(() => { monacoPromise = null; }); // the next tab tries again
  return monacoPromise;
}

function loadStandaloneMonaco() {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "/vendor/monaco/vs/loader.js";
    script.onload = () => {
      window.require.config({ paths: { vs: "/vendor/monaco/vs" } });
      window.require(["vs/editor/editor.main"], () => resolve(window.monaco), reject);
    };
    script.onerror = () => reject(new Error("Could not load Monaco."));
    document.head.appendChild(script);
  }).then((monaco) => {
    // The editor sees one file at a time, never the project's modules, so the
    // TypeScript checker would underline every import. Keep syntax errors only.
    for (const defaults of [monaco.languages.typescript?.typescriptDefaults, monaco.languages.typescript?.javascriptDefaults]) {
      defaults?.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: false });
      // Phren's code index answers definitions, references and outlines for the
      // whole project; the one-file worker would add a second, local answer and
      // turn every F12 into a peek list. Keep its completions and hovers.
      defaults?.setModeConfiguration?.({
        completionItems: true, hovers: true, signatureHelp: true, documentHighlights: true,
        definitions: false, references: false, documentSymbols: false, rename: false,
        diagnostics: true, documentRangeFormattingEdits: true, onTypeFormattingEdits: true,
        codeActions: false, inlayHints: false,
      });
    }
    monaco.editor.defineTheme(THEMES.dark, {
      base: "vs-dark",
      inherit: true,
      rules: [
        { token: "keyword", foreground: "F28B82" },
        { token: "string", foreground: "7FB6F0" },
        { token: "number", foreground: "7FB6F0" },
        { token: "comment", foreground: "8B9098", fontStyle: "italic" },
        { token: "type", foreground: "F0A06E" },
        { token: "function", foreground: "C2AAFF" },
      ],
      colors: {
        "editor.background": "#141618",
        "editor.foreground": "#ECEDEE",
        "editorLineNumber.foreground": "#5C6168",
        "editorLineNumber.activeForeground": "#B994F4",
        "editor.selectionBackground": "#B994F44D",
        "editor.lineHighlightBackground": "#1E1E1E",
        "editorCursor.foreground": "#B994F4",
        "diffEditor.insertedTextBackground": "#8AC8AC33",
        "diffEditor.removedTextBackground": "#EF989833",
        "diffEditor.insertedLineBackground": "#8AC8AC1F",
        "diffEditor.removedLineBackground": "#EF98981F",
      },
    });
    monaco.editor.defineTheme(THEMES.light, {
      base: "vs",
      inherit: true,
      rules: [
        { token: "keyword", foreground: "B03434" },
        { token: "string", foreground: "1C62A8" },
        { token: "number", foreground: "1C62A8" },
        { token: "comment", foreground: "69637A", fontStyle: "italic" },
        { token: "type", foreground: "A4501C" },
        { token: "function", foreground: "6B43AE" },
      ],
      colors: {
        "editor.background": "#F7F5FA",
        "editor.foreground": "#34303D",
        "editorLineNumber.foreground": "#69637A",
        "editorLineNumber.activeForeground": "#6B43AE",
        "editor.selectionBackground": "#6B43AE33",
        "editor.lineHighlightBackground": "#EFECF4",
        "editorCursor.foreground": "#6B43AE",
        "diffEditor.insertedTextBackground": "#1E7A5533",
        "diffEditor.removedTextBackground": "#B63A3A2E",
        "diffEditor.insertedLineBackground": "#1E7A551C",
        "diffEditor.removedLineBackground": "#B63A3A1A",
      },
    });
    document.addEventListener("phren:theme", () => monaco.editor.setTheme(themeNow()));
    return monaco;
  });
}

const baseName = (path) => path.slice(path.lastIndexOf("/") + 1);

function mkButton(label, onClick) {
  const b = document.createElement("button");
  b.className = "ed-btn";
  b.textContent = label;
  b.addEventListener("click", onClick);
  return b;
}

function languageFor(monaco, path) {
  const name = baseName(path);
  const dot = name.lastIndexOf(".");
  if (dot < 0) return "plaintext";
  const ext = name.slice(dot).toLowerCase();
  for (const lang of monaco.languages.getLanguages()) {
    if (lang.extensions && lang.extensions.some((e) => e.toLowerCase() === ext)) return lang.id;
  }
  // The VS Code host can infer a language from the URI even when Monaco's
  // standalone language registry lacks the extension.
  return usingHost ? undefined : "plaintext";
}

// The host parses the registered name as a URI, then passes that same name
// back to the reader. Escape it once here and unescape it once in the reader.
function registerFile(uri) {
  if (uri.scheme === "phren") window.PhrenEditorHost?.registerPhrenFile?.(uri.toString().slice("phren:/".length));
}

function ownerOf(model) {
  return models.get(model.uri.toString())?.views.values().next().value;
}

// A definition or peek result needs a model even before the user opens it.
// Share it until it becomes a real buffer or its last referring tab closes.
function referenceUri(monaco, owner, file) {
  const uri = owner.ws.uriFor(file);
  const key = uri.toString();
  let entry = models.get(key);
  if (!entry && !monaco.editor.getModel(uri)) {
    entry = { model: monaco.editor.createModel("", languageFor(monaco, file), uri), views: new Set(), referrers: new Set() };
    models.set(key, entry);
  }
  if (entry && !entry.file) {
    entry.referrers.add(owner);
    owner.placeholders.add(entry);
  }
  return uri;
}

function findingText(f) {
  if (typeof f === "string") return f;
  return (f && (f.text || f.finding || f.summary)) || "";
}

const KIND_WORDS = {
  function: "Function", method: "Method", class: "Class", interface: "Interface",
  type: "Struct", enum: "Enum", variable: "Variable", struct: "Struct",
};

function toSymbol(monaco, entry) {
  const line = entry.line || 1;
  const end = entry.endLine || line;
  return {
    name: entry.name,
    detail: entry.signature || "",
    kind: monaco.languages.SymbolKind[KIND_WORDS[String(entry.kind || "").toLowerCase()] || "Object"],
    range: new monaco.Range(line, 1, end, 1),
    selectionRange: new monaco.Range(line, 1, line, 1),
    children: (entry.children || []).map((child) => toSymbol(monaco, child)),
  };
}

/** Register the phren: / vscode-remote language providers once; they resolve
 * the owning workspace through the model's open views, so they keep working across docs. */
function ensureProviders(monaco) {
  if (providersRegistered) return;
  providersRegistered = true;

  const PHREN_SELECTOR = [{ scheme: "phren" }, { scheme: "vscode-remote" }];

  monaco.editor.registerEditorOpener({
    openCodeEditor(source, resource, selectionOrPosition) {
      const pane = activeOpenFile;
      if (!pane) return false;
      const path = pane.pathFromUri(resource);
      if (path == null) return false;
      const line = selectionOrPosition && (selectionOrPosition.startLineNumber || selectionOrPosition.lineNumber);
      pane.openFile(path, { line });
      return true;
    },
  });

  monaco.languages.registerDefinitionProvider(PHREN_SELECTOR, {
    async provideDefinition(model, position) {
      const owner = ownerOf(model);
      const word = model.getWordAtPosition(position);
      if (!owner || !word) return null;
      try {
        const refs = await owner.index.fileReferences(owner.path);
        const row = (refs.references || []).find((r) => r.line === position.lineNumber && r.name === word.word);
        let target = row ? { file: row.file, line: row.targetLine } : null;
        if (!target) {
          const def = await owner.index.definition(word.word);
          const sym = def.definition && def.definition.symbol;
          if (sym) target = { file: sym.file, line: sym.line };
        }
        if (!target?.file || ownerOf(model) !== owner) return null;
        const uri = referenceUri(monaco, owner, target.file);
        registerFile(uri);
        return { uri, range: new monaco.Range(target.line, 1, target.line, 1) };
      } catch { return null; }
    },
  });

  monaco.languages.registerReferenceProvider(PHREN_SELECTOR, {
    async provideReferences(model, position) {
      const owner = ownerOf(model);
      const word = model.getWordAtPosition(position);
      if (!owner || !word) return null;
      try {
        const refs = await owner.index.fileReferences(owner.path);
        const row = (refs.references || []).find((r) => r.line === position.lineNumber && r.name === word.word);
        const data = await owner.index.references(row && row.symbol ? row.symbol : word.word);
        if (ownerOf(model) !== owner) return null;
        const locations = [];
        for (const group of (data.references && data.references.groups) || []) {
          const uri = referenceUri(monaco, owner, group.file);
          for (const ref of group.references || []) {
            locations.push({ uri, range: new monaco.Range(ref.line, 1, ref.line, 1) });
          }
        }
        return locations;
      } catch { return null; }
    },
  });

  monaco.languages.registerHoverProvider(PHREN_SELECTOR, {
    async provideHover(model, position) {
      const owner = ownerOf(model);
      const word = model.getWordAtPosition(position);
      if (!owner || !word) return null;
      try {
        const refs = await owner.index.fileReferences(owner.path);
        const row = (refs.references || []).find((r) => r.line === position.lineNumber && r.name === word.word);
        const def = await owner.index.definition(row && row.symbol ? row.symbol : word.word);
        const symbol = def.definition && def.definition.symbol;
        if (!symbol) return null;
        const md = [];
        if (symbol.signature) md.push("```" + languageFor(monaco, symbol.file || owner.path) + "\n" + symbol.signature + "\n```");
        if (symbol.doc) md.push(symbol.doc);
        md.push(`**${symbol.kind}** · used in ${symbol.uses || 0} places`);
        const findings = (def.definition && def.definition.findings) || [];
        if (findings.length) {
          md.push("**What Phren knows**");
          for (const f of findings.slice(0, 3)) md.push("- " + findingText(f).slice(0, 200));
        }
        return {
          contents: [{ value: md.join("\n\n") }],
          range: new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn),
        };
      } catch { return null; }
    },
  });

  monaco.languages.registerDocumentSymbolProvider(PHREN_SELECTOR, {
    async provideDocumentSymbols(model) {
      const owner = ownerOf(model);
      if (!owner) return [];
      try {
        const data = await owner.index.outline(owner.path);
        return (data.entries || []).map((entry) => toSymbol(monaco, entry));
      } catch { return []; }
    },
  });
}

// ------------------------------------------------------------- workspaces
// One workspace per session checkout, resolved once and shared by every file/diff doc
// and the tree. It owns the URI mapping, the code index and the capabilities.

const workspaces = new Map(); // session key -> shared workspace load and tab count
// Keep only remote workspace metadata. Closed tabs release models and reader routes.
const idleWorkspaces = new Map();
const IDLE_MS = 3 * 60_000;
const MAX_IDLE = 8;
function forgetIdle(key) {
  clearTimeout(idleWorkspaces.get(key)?.timer);
  idleWorkspaces.delete(key);
}

let wsSeq = 0;
let treeGroupId = 0;
let saveOverrideInstalled = false;

/** The session's target, reading another of its repository's worktrees when one is named. */
const checkoutOf = (target, worktree) => (worktree ? { ...target, worktree } : target);

function workspaceFor(computer, child, worktree) {
  const key = JSON.stringify([computer, child?.id, worktree, child?.target]);
  let slot = workspaces.get(key) ?? idleWorkspaces.get(key);
  if (!slot) {
    const root = `w${++wsSeq}`;
    slot = { root, refs: 0, ready: createWorkspace(computer, child, root, worktree) };
    slot.ready.catch(() => {
      if (workspaces.get(key) === slot) workspaces.delete(key);
      if (idleWorkspaces.get(key) === slot) forgetIdle(key);
    });
  } else {
    forgetIdle(key);
    slot.ready.then((w) => { if (!w.index) w.findIndex(); }, () => {});
  }
  workspaces.set(key, slot);
  phrenRoots.set(slot.root, { computer, target: checkoutOf(child?.target, worktree) });
  slot.refs++;
  return {
    ready: slot.ready,
    release() {
      if (--slot.refs) return;
      phrenRoots.delete(slot.root);
      if (workspaces.get(key) !== slot) return;
      workspaces.delete(key);
      if (computer === "This computer") return;
      slot.ready.then((w) => w.forgetWritable(), () => {}); // the next tab asks again
      slot.timer = setTimeout(() => forgetIdle(key), IDLE_MS);
      idleWorkspaces.set(key, slot);
      if (idleWorkspaces.size > MAX_IDLE) forgetIdle(idleWorkspaces.keys().next().value);
    },
  };
}

// The Hook's phren: reader is process-wide; route each virtual path back to the
// session that owns it, so several sessions' files stay distinct.
const phrenRoots = new Map(); // root token -> { computer, target }
let phrenReaderInstalled = false;
function installPhrenReader() {
  if (phrenReaderInstalled) return;
  phrenReaderInstalled = true;
  window.PhrenEditorHost?.setPhrenReader?.((virtualPath) => {
    const cut = virtualPath.indexOf("/");
    const root = cut < 0 ? virtualPath : virtualPath.slice(0, cut);
    const path = cut < 0 ? "" : decodeURIComponent(virtualPath.slice(cut + 1));
    const owner = phrenRoots.get(root);
    if (!owner) throw new Error("No session is open for this file.");
    return readRepoFile(owner.computer, owner.target, path).then((file) => file.text);
  });
}

async function createWorkspace(computer, child, root, worktree) {
  const target = child && child.target;
  const monaco = await loadMonaco();
  installPhrenReader();

  // One save path: with the VS Code host up, its own save command would write
  // vscode-remote files through the REH filesystem, bypassing the Hook's
  // compare-and-swap. Override it once to call the active doc's save.
  if (usingHost && !saveOverrideInstalled) {
    saveOverrideInstalled = true;
    try { window.PhrenEditorHost?.vscode?.commands?.registerCommand?.("workbench.action.files.save", () => activeDoc?.save?.()); }
    catch { /* the document key handler still saves */ }
  }

  // Only the local extension host needs a repository before it can name a file.
  const local = computer === "This computer";
  let repoRoot = null;
  let writable = false;
  const repository = hookPost(computer, "/v1/git/status", { target, ...(worktree ? { worktree } : {}) })
    .then((status) => { repoRoot = status.repository || null; }, () => {});
  if (local) await repository;
  const useRemote = local && !!window.PhrenEditorHost?.remote && !!repoRoot;

  function uriFor(path) {
    if (useRemote && repoRoot.startsWith("/")) {
      return monaco.Uri.from({ scheme: "vscode-remote", authority: window.PhrenEditorHost.remote.authority, path: repoRoot + "/" + path });
    }
    return monaco.Uri.from({ scheme: "phren", path: `/${root}/${path}` });
  }

  function pathFromUri(uri) {
    if (uri.scheme === "phren") {
      const prefix = root + "/";
      const path = uri.path.replace(/^\//, "");
      return path.startsWith(prefix) ? path.slice(prefix.length) : null;
    }
    if (uri.scheme === "vscode-remote" && repoRoot && uri.path.startsWith(repoRoot + "/")) {
      return uri.path.slice(repoRoot.length + 1);
    }
    return null;
  }

  const ws = {
    computer, child, target, monaco, get repoRoot() { return repoRoot; }, useRemote,
    // Once a computer said yes, one failed health read must not lock an open file.
    get canWrite() { return writable ||= store.can(computer, "fileWrite") === true; },
    forgetWritable() { writable = false; },
    uriFor, pathFromUri, index: null, project: null, indexAvailable: false,
  };
  // Files open without waiting for the project lookup (a slow Hook can take a
  // minute); go-to-definition and references join once it answers.
  let looking = false;
  ws.findIndex = () => {
    if (looking) return;
    looking = true;
    ws.indexReady = repository.then(async () => {
      // Don't let resolveProject fall back to the default checkout on a failed status.
      if (!repoRoot) return;
      const resolved = await resolveProject(computer, target, repoRoot);
      ws.project = resolved.project;
      ws.indexAvailable = resolved.available;
      ws.index = resolved.available && resolved.project ? makeIndex(computer, resolved.project) : null;
      if (ws.index) ensureProviders(monaco);
    }).finally(() => { looking = false; });
  };
  ws.findIndex();
  return ws;
}

// Two local sessions can name the same vscode-remote URI. The saved text,
// byte order mark and compare-and-swap version belong to that model together.
function setBaseline(entry, file) {
  entry.file = file;
  if (entry.model.getValue() !== file.text) entry.model.setValue(file.text);
  // Monaco normalizes line endings when it creates or replaces a model.
  entry.file.text = entry.model.getValue();
  for (const view of entry.views) view.refresh();
}

function acquireModel(ws, uri, path, file, previous) {
  registerFile(uri);
  const key = uri.toString();
  let entry = models.get(key);
  if (!entry) {
    const language = languageFor(ws.monaco, path);
    let model = ws.monaco.editor.getModel(uri);
    if (!model) model = ws.monaco.editor.createModel(file.text, language, uri);
    else if (language) ws.monaco.editor.setModelLanguage(model, language);
    entry = { model, views: new Set(), referrers: new Set() };
    models.set(key, entry);
  }
  if (!entry.file) {
    for (const owner of entry.referrers) owner.placeholders.delete(entry);
    entry.referrers.clear();
    setBaseline(entry, file);
  } else if (entry.file === previous && !entry.saving && entry.model.getValue() === entry.file.text) {
    setBaseline(entry, file);
  }
  return entry;
}

function disposeUnused(entry) {
  if (entry.views.size || entry.referrers.size) return;
  models.delete(entry.model.uri.toString());
  entry.model.dispose();
}

// ------------------------------------------------------------- file tree
/** The right panel's Files segment: a lazy tree and ⌘P quick open. Choosing a
 * path opens it as a centre-tab document through ctx.openFile. */
export function openFileTree(el, ctx) {
  injectStyle();

  const computer = ctx.computer;
  const child = ctx.child;
  const target = child && child.target;
  const knownPaths = new Set();
  let canList = true;
  store.capabilities(computer).then((caps) => { canList = caps.fileSearch === true; }).catch(() => {});

  const root = document.createElement("div");
  root.className = "ed-tree-root";
  const header = document.createElement("div");
  header.className = "ed-files-header";
  const title = document.createElement("span");
  title.textContent = "Files";
  const quickButton = document.createElement("button");
  quickButton.className = "ed-qp";
  quickButton.textContent = keyText("cmd+p");
  quickButton.addEventListener("click", () => openQuick());
  header.append(title, quickButton);
  const tree = document.createElement("div");
  tree.className = "ed-tree";
  tree.setAttribute("role", "tree");
  tree.setAttribute("aria-label", "Repository files");
  let current = null;
  function selectNode(node) {
    if (!node) return;
    if (current) current.tabIndex = -1;
    current = node;
    node.tabIndex = 0;
  }
  function treeItem(node, name) {
    node.setAttribute("role", "treeitem");
    node.setAttribute("aria-label", name);
    node.tabIndex = -1;
    if (!current) selectNode(node);
    node.addEventListener("focus", () => selectNode(node));
    node.addEventListener("click", () => node.focus());
  }
  tree.addEventListener("keydown", event => {
    const node = event.target.closest(".ed-node");
    if (!node || event.altKey || event.ctrlKey || event.metaKey) return;
    const visible = [...tree.querySelectorAll(".ed-node")].filter(el => el.getClientRects().length);
    const index = visible.indexOf(node);
    const expanded = node.getAttribute("aria-expanded");
    switch (event.key) {
      case "ArrowDown": visible[index + 1]?.focus(); break;
      case "ArrowUp": visible[index - 1]?.focus(); break;
      case "Home": visible[0]?.focus(); break;
      case "End": visible.at(-1)?.focus(); break;
      case "ArrowRight":
        if (expanded === "false") node.click();
        else if (expanded === "true") node.nextElementSibling?.querySelector(".ed-node")?.focus();
        break;
      case "ArrowLeft":
        if (expanded === "true") node.click();
        else node.closest(".ed-children")?.previousElementSibling?.focus();
        break;
      case "Enter": case " ": node.click(); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  });
  root.append(header, tree);

  const quick = document.createElement("div");
  quick.className = "ed-quick";
  const quickBox = document.createElement("div");
  quickBox.className = "ed-quick-box";
  const quickInput = document.createElement("input");
  quickInput.className = "ed-quick-input";
  quickInput.placeholder = "Search files by name";
  const quickList = document.createElement("div");
  quickList.className = "ed-quick-list";
  quickBox.append(quickInput, quickList);
  quick.appendChild(quickBox);
  quick.addEventListener("mousedown", (e) => { if (e.target === quick) closeQuick(); });
  root.appendChild(quick);
  el.appendChild(root);

  const openFile = (path, options) => ctx.openFile(path, options);

  /** A folder that is empty or could not load says so, in its own place. */
  function treeNote(container, text, again) {
    const note = document.createElement("div");
    note.className = "ed-note";
    note.textContent = text;
    if (again) {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = "Try again";
      retry.addEventListener("click", () => void again());
      note.append(retry);
    }
    container.querySelector(":scope > .ed-note")?.remove();
    container.append(note);
  }

  async function loadDir(dirPath, container) {
    let entries;
    try { ({ entries } = await hookPost(computer, "/v1/git/tree", { target, path: dirPath })); }
    catch (error) { treeNote(container, error.message, () => loadDir(dirPath, container)); return false; }
    container.querySelector(":scope > .ed-note")?.remove();
    if (!entries.length) { treeNote(container, dirPath ? "Empty folder" : "No files here yet"); return true; }
    entries.sort((a, b) => a.kind === b.kind ? a.name.localeCompare(b.name) : (a.kind === "dir" ? -1 : 1));
    for (const entry of entries) {
      if (entry.kind === "dir") addDir(container, entry);
      else { knownPaths.add(entry.path); addFile(container, entry); }
    }
    return true;
  }

  function addDir(container, entry) {
    const node = document.createElement("div");
    node.className = "ed-node";
    const disc = document.createElement("span");
    disc.className = "ed-disc";
    disc.textContent = "▸";
    const name = document.createElement("span");
    name.className = "ed-name";
    name.textContent = entry.name;
    const count = document.createElement("span");
    count.className = "ed-count";
    if (entry.fileCount != null) count.textContent = String(entry.fileCount);
    node.append(disc, name, count);
    treeItem(node, entry.name);
    node.setAttribute("aria-expanded", "false");
    const children = document.createElement("div");
    children.className = "ed-children";
    children.setAttribute("role", "group");
    children.id = "ed-group-" + (++treeGroupId);
    node.setAttribute("aria-owns", children.id);
    children.style.display = "none";
    const wrap = document.createElement("div");
    wrap.setAttribute("role", "none");
    wrap.append(node, children);
    container.appendChild(wrap);
    let loaded = false;
    node.addEventListener("click", async () => {
      const open = children.style.display === "none";
      node.setAttribute("aria-expanded", String(open));
      disc.textContent = open ? "▾" : "▸";
      children.style.display = open ? "block" : "none";
      if (open && !loaded) { loaded = true; loaded = await loadDir(entry.path, children); }
    });
  }

  function addFile(container, entry) {
    const node = document.createElement("div");
    node.className = "ed-node";
    treeItem(node, entry.name);
    node.dataset.path = entry.path;
    const disc = document.createElement("span");
    disc.className = "ed-disc";
    const name = document.createElement("span");
    name.className = "ed-name";
    name.textContent = entry.name;
    node.append(disc, name);
    node.addEventListener("click", () => openFile(entry.path));
    container.appendChild(node);
  }

  // ------------------------------------------------------------- quick open
  let listed = null; // { at, files } from /v1/files/list, reused for 30 s
  let quickRun = 0; // an answer for an earlier opening is dropped
  async function quickPaths() {
    const paths = new Set(knownPaths);
    // /v1/files/list needs fileSearch like any search; without it the tree and
    // changed paths already loaded are all we can offer.
    if (canList) try {
      if (!listed || Date.now() - listed.at > 30_000) {
        const reply = await hookPost(computer, "/v1/files/list", { target });
        listed = { at: Date.now(), files: reply.files || [] };
      }
      for (const f of listed.files) paths.add(f);
    } catch { /* a failed list still leaves the tree and changed paths */ }
    try {
      const status = await hookPost(computer, "/v1/git/status", { target });
      for (const f of status.files || []) paths.add(f.path);
    } catch { /* the tree paths are still useful */ }
    return [...paths];
  }

  let returnFocus = null;
  function openQuick() {
    returnFocus = document.activeElement;
    quick.classList.add("open");
    quickInput.value = "";
    quickList.innerHTML = "";
    let items = [];
    let match = createPathMatcher([]);
    let sel = 0;

    const activate = (path) => { closeQuick(); openFile(path); };

    const render = () => {
      quickList.replaceChildren(...items.map((path) => {
        const row = document.createElement("div");
        row.className = "ed-quick-item";
        row.textContent = path;
        row.addEventListener("mousedown", (e) => { e.preventDefault(); activate(path); });
        return row;
      }));
      select(sel);
    };
    const select = (next) => {
      quickList.children[sel]?.classList.remove("sel");
      sel = next;
      const row = quickList.children[sel];
      row?.classList.add("sel");
      row?.scrollIntoView({ block: "nearest" });
    };

    const filterFiles = () => {
      items = match(quickInput.value.trim(), 200);
      if (sel >= items.length) sel = 0;
      render();
    };

    quickInput.oninput = filterFiles;
    quickInput.onkeydown = (e) => {
      if (e.key === "Escape") closeQuick();
      else if (e.key === "Enter") { if (items[sel]) activate(items[sel]); }
      else if (e.key === "ArrowDown") { e.preventDefault(); if (items.length) select(Math.min(sel + 1, items.length - 1)); }
      else if (e.key === "ArrowUp") { e.preventDefault(); select(Math.max(sel - 1, 0)); }
    };
    quickInput.focus();
    const mine = ++quickRun;
    quickPaths().then((paths) => { if (mine === quickRun) { match = createPathMatcher(paths); filterFiles(); } });
  }

  function closeQuick() {
    quick.classList.remove("open");
    if (quick.contains(document.activeElement)) returnFocus?.focus();
    returnFocus = null;
  }

  loadDir("", tree);

  return { close() { el.replaceChildren(); } };
}

/** What a diff document borrows from the editor: the shared Monaco, language
 * lookup, the same editor options and the Ask action. */
function diffEnv(opts) {
  let monaco = null;
  return {
    loadMonaco: () => loadMonaco().then((m) => { monaco = m; return m; }),
    languageFor,
    options: () => ({
      ...(usingHost ? {} : { theme: themeNow() }),
      fontFamily: MONO, fontSize: 13, minimap: { enabled: false }, automaticLayout: true,
      scrollBeyondLastLine: false, renderLineHighlight: "line", padding: { top: 8 },
    }),
    askAction: (ed) => ({
      id: "phren.ask",
      label: "Ask the agent about this",
      contextMenuGroupId: "9_cutcopypaste",
      contextMenuOrder: 1,
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyA],
      run: () => {
        const m = ed.getModel(), sel = ed.getSelection();
        if (!m || !sel) return;
        const at = opts.commit ? `${opts.path}@${opts.commit.short || opts.commit.sha.slice(0, 7)}` : opts.path;
        opts.ask?.(`${at}:${sel.startLineNumber}-${sel.endLineNumber}\n\`\`\`\n${m.getValueInRange(sel)}\n\`\`\`\n`);
      },
    }),
  };
}

// Tab close and app quit use the same question. A quit may concern hidden
// tabs in other tiles or sections, so its single question covers the window.
function closeQuestion(parent, modal, failure = false) {
  const ask = document.createElement(modal ? "dialog" : "div");
  ask.className = "ed-close-ask";
  const card = document.createElement("div");
  card.className = "ed-close-card";
  const message = document.createElement("div");
  message.className = "ed-close-msg";
  const actions = document.createElement("div");
  actions.className = "ed-close-actions";
  let answer, timer;
  function hide() {
    clearTimeout(timer);
    ask.classList.remove("open");
    if (modal) { ask.close(); ask.remove(); }
  }
  function choose(choice) {
    hide();
    answer?.(choice);
    answer = null;
  }
  const save = mkButton("Save", () => choose("save"));
  save.classList.add("ed-save");
  if (!failure) actions.append(save, mkButton("Don't save", () => choose("discard")));
  actions.append(mkButton("Cancel", () => choose("cancel")));
  ask.addEventListener("cancel", () => choose("cancel"));
  card.append(message, actions);
  ask.appendChild(card);
  parent.appendChild(ask);
  return {
    hide,
    show(text, callback) {
      message.textContent = text;
      answer = callback;
      ask.classList.add("open");
      if (modal) {
        ask.setAttribute("aria-label", text);
        ask.showModal();
        // An unanswered question cancels the quit before the shell's watchdog.
        timer = setTimeout(() => choose("cancel"), 120_000);
      }
    },
  };
}

function dirtyBuffers() {
  return [...models.values()].filter(entry => entry.file && (entry.saving || entry.model.getValue() !== entry.file.text));
}

function saveView(entry) {
  const views = [...entry.views];
  const live = views.filter(view => {
    const { computer, child } = view.ws;
    const current = store.find(computer, child?.id)?.child;
    return current && sameBinding(child, current);
  });
  // The overview may still be loading. A missing row alone cannot rule out a save.
  const candidates = live.length ? live : views;
  return candidates.find(view => view.active) ?? candidates[0];
}

let quitDecision = null;
let quitError = null;
export function confirmEditorQuit() {
  if (quitDecision) return quitDecision;
  quitError?.hide();
  quitError = null;
  const dirty = dirtyBuffers();
  if (!dirty.length) return true;
  quitDecision = askToQuit(dirty).finally(() => { quitDecision = null; });
  return quitDecision;
}

async function askToQuit(dirty) {
  // An undo can match the old baseline until the outstanding write commits.
  const writes = dirty.map(entry => entry.saving).filter(Boolean);
  if (writes.length) {
    await Promise.all(writes);
    dirty = dirtyBuffers();
    if (!dirty.length) return true;
    if (dirty.some(entry => entry.saving)) return false;
  }
  for (const entry of dirty) for (const view of entry.views) view.closeAsk.hide();
  const message = dirty.length === 1
    ? `Save changes to ${baseName(ownerOf(dirty[0].model).path)}?`
    : `Save changes to ${dirty.length} files?`;
  const choice = await new Promise(resolve => closeQuestion(document.body, true).show(message, resolve));
  if (choice === "cancel") return false;
  if (choice === "discard") return true;
  const views = dirty.map(saveView).filter(Boolean);
  const saved = await Promise.all(views.map(view => view.save()));
  const failed = views.find((_, i) => !saved[i]);
  if (failed) {
    quitError = closeQuestion(document.body, true, true);
    quitError.show(`Could not save ${failed.path}. ${failed.error}`, () => { quitError = null; });
    return false;
  }
  return dirtyBuffers().length === 0;
}

// ------------------------------------------------------------- editor document
/** One centre-tab document: a Monaco / VS Code editor for one file or diff.
 * Returns { close, focus, show, hide, reveal(line), isDirty, tryClose, save }. */
export function openEditorDoc(el, opts) {
  injectStyle();
  if (opts.diff) return openDiffDoc(el, opts, diffEnv(opts));

  const computer = opts.computer;
  const child = opts.child;
  const target = child && child.target;
  const worktree = opts.worktree;
  const source = checkoutOf(target, worktree);
  const isDiff = !!opts.diff;

  let ws = null;
  let monaco = null;
  let editor = null;
  let diffEditor = null;
  let originalModel = null;
  let model = null;
  let changeSub = null;
  const actions = []; // registered page-wide by Monaco, so released with the tab
  let buffer = null;
  let dirty = false;
  let ready = false;
  let closed = false;
  let sideBySide = true;
  let pendingLine = opts.line != null ? opts.line : null;

  // ------------------------------------------------------------- DOM
  const root = document.createElement("div");
  root.className = "ed-doc";
  const crumbs = document.createElement("div");
  crumbs.className = "ed-crumbs";
  const banner = document.createElement("div");
  banner.className = "ed-banner";
  const editors = document.createElement("div");
  editors.className = "ed-editors";
  const editorHost = document.createElement("div");
  const diffHost = document.createElement("div");
  diffHost.style.display = "none";
  editors.append(editorHost, diffHost);
  root.append(crumbs, banner, editors);

  const closeAsk = closeQuestion(root, false);
  el.appendChild(root);

  // ------------------------------------------------------------- helpers
  const options = () => ({
    ...(usingHost ? {} : { theme: themeNow() }),
    fontFamily: MONO,
    fontSize: 13,
    lineHeight: LINE_HEIGHT,
    glyphMargin: false,
    lineNumbersMinChars: 5,
    lineDecorationsWidth: 10,
    readOnly: true,
    minimap: { enabled: false },
    automaticLayout: true,
    scrollBeyondLastLine: false,
    renderLineHighlight: "line",
    breadcrumbs: { enabled: true },
    padding: { top: 8 },
  });

  function askAction(ed) {
    return {
      id: "phren.ask",
      label: "Ask the agent about this",
      contextMenuGroupId: "9_cutcopypaste",
      contextMenuOrder: 1,
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyA],
      run: () => {
        const m = ed.getModel();
        const sel = ed.getSelection();
        if (!m || !sel) return;
        const text = m.getValueInRange(sel);
        opts.ask?.(`${opts.path}:${sel.startLineNumber}-${sel.endLineNumber}\n\`\`\`\n${text}\n\`\`\`\n`);
      },
    };
  }

  function showBanner(kind, text, actions) {
    banner.className = "ed-banner " + kind;
    banner.innerHTML = "";
    const msg = document.createElement("span");
    msg.textContent = text;
    banner.appendChild(msg);
    for (const [label, onClick] of actions || []) banner.appendChild(mkButton(label, onClick));
    banner.style.display = "flex";
  }
  function clearBanner() {
    banner.style.display = "none";
    banner.innerHTML = "";
  }
  function showGate() {
    if (!needsNewer(banner, computer, "fileWrite")) return;
    banner.className = "ed-banner waiting";
    banner.style.display = "flex";
  }

  function renderCrumb() {
    crumbs.innerHTML = "";
    const parts = opts.path.split("/");
    parts.forEach((part, i) => {
      if (i) {
        const sep = document.createElement("span");
        sep.className = "sep";
        sep.textContent = " › ";
        crumbs.appendChild(sep);
      }
      const seg = document.createElement("span");
      seg.textContent = part;
      crumbs.appendChild(seg);
    });
    if (isDiff) {
      const spacer = document.createElement("span");
      spacer.style.marginLeft = "auto";
      crumbs.appendChild(spacer);
      crumbs.append(mkButton("Side by side", () => {
        if (!diffEditor) return;
        sideBySide = !sideBySide;
        diffEditor.updateOptions({ renderSideBySide: sideBySide });
      }));
    }
    if (ws && !ws.indexAvailable && ws.project) {
      const note = document.createElement("span");
      note.className = "ed-crumb-note";
      note.textContent = `No code index for ${ws.project}`;
      crumbs.appendChild(note);
    }
  }

  function applyPendingLine() {
    if (pendingLine == null) return;
    const ed = isDiff && diffEditor ? diffEditor.getModifiedEditor() : editor;
    if (!ed) return;
    ed.revealLineInCenter(pendingLine);
    ed.setPosition({ lineNumber: pendingLine, column: 1 });
    pendingLine = null;
  }

  // ------------------------------------------------------------- load
  function onModelChange() {
    if (!model) return;
    const nowDirty = !!buffer.saving || model.getValue() !== buffer.file.text;
    if (nowDirty !== dirty) { dirty = nowDirty; opts.onDirty?.(dirty); }
  }

  let preview = null;
  function showPreview(file) {
    if (closed || ready || ws || file.binary) return;
    const pane = document.createElement("div");
    preview = pane;
    pane.className = "ed-preview";
    const gutter = document.createElement("div");
    gutter.className = "ed-preview-gutter";
    gutter.setAttribute("aria-hidden", "true");
    let lines = 1;
    const newline = /\r\n?|\n/g;
    while (newline.test(file.text)) lines++;
    gutter.style.width = `calc(${Math.max(5, String(lines).length)}ch + 26px)`;
    gutter.style.height = `${lines * LINE_HEIGHT}px`;
    // Keep one text node even for large files. Only number the visible lines.
    function numberLines() {
      const first = Math.floor(pane.scrollTop / LINE_HEIGHT);
      const count = Math.min(lines - first, Math.ceil(pane.clientHeight / LINE_HEIGHT) + 1);
      gutter.style.paddingTop = `${first * LINE_HEIGHT}px`;
      gutter.textContent = Array.from({ length: count }, (_, i) => first + i + 1).join("\n");
    }
    pane.append(gutter, document.createTextNode(file.text));
    editors.append(pane);
    numberLines();
    pane.addEventListener("scroll", numberLines);
  }

  async function load(file) {
    if (closed) return;
    monaco = ws.monaco;
    const uri = ws.uriFor(opts.path);
    const previous = models.get(uri.toString())?.file;
    buffer = acquireModel(ws, uri, opts.path, file, baselines.has(previous) ? previous : undefined);
    model = buffer.model;
    buffer.views.add(view);
    if (isDiff) await setUpDiff();
    else setUpEditor();
    if (preview) {
      editor.setScrollPosition({ scrollTop: preview.scrollTop, scrollLeft: preview.scrollLeft });
      preview.remove();
      preview = null;
    }
    if (dirty && file.version !== buffer.file.version) showChanged(file.version);
    ready = true;
    renderCrumb();
    applyPendingLine();
    // "No code index" waits for the lookup.
    ws.indexReady.then(() => { if (model) renderCrumb(); }, () => {});
  }

  function setUpEditor() {
    editorHost.style.display = "block";
    diffHost.style.display = "none";
    editor = monaco.editor.create(editorHost, options());
    actions.push(editor.addAction(askAction(editor)));
    editor.setModel(model);
    changeSub = model.onDidChangeContent(onModelChange);
    refresh();
  }

  function refresh() {
    const { binary, tooLarge } = buffer.file;
    editor?.updateOptions({ readOnly: binary || !!tooLarge || !ws.canWrite });
    onModelChange();
    clearBanner();
    if (binary) showBanner("waiting", "This file is not UTF-8 text, so it opens read-only.");
    else if (tooLarge) showBanner("waiting", "This file is over 4 MB, too large to edit here. This is its first part, read-only.");
    else if (!ws.canWrite) showGate();
  }

  async function setUpDiff() {
    editorHost.style.display = "none";
    diffHost.style.display = "block";
    let file;
    try {
      const res = await hookPost(computer, "/v1/diff", { target, ...(worktree ? { worktree } : {}), paths: [opts.path] });
      file = (res.files || []).find((f) => f.path === opts.path);
    } catch (err) { showBanner("danger", err.message || "Diff failed."); return; }
    const sections = ((file && file.sections) || []).filter((s) => s.patch && !s.binary);
    sections.sort((a, b) => (a.kind === "unstaged" ? 0 : 1) - (b.kind === "unstaged" ? 0 : 1));
    const patch = sections.map((s) => s.patch).join("\n");
    let originalText;
    if (file && file.status === "?") originalText = "";
    else if (patch) {
      try { originalText = reverseApply(model.getValue(), patch); }
      catch { originalText = model.getValue(); showBanner("muted", "Diff unavailable for this file."); }
    } else originalText = model.getValue();
    originalModel = monaco.editor.createModel(originalText, model.getLanguageId());
    diffEditor = monaco.editor.createDiffEditor(diffHost, { ...options(), renderSideBySide: sideBySide, originalEditable: false });
    diffEditor.setModel({ original: originalModel, modified: model });
    // Review only: the modified side stays read-only so a diff never owns edits.
    const modified = diffEditor.getModifiedEditor();
    modified.updateOptions({ readOnly: true });
    actions.push(modified.addAction(askAction(modified)));
  }

  // The URI may be unknown until after the read. Only refresh a shared model
  // whose baseline is still the one we saw when the read began.
  const baselines = new WeakSet();
  for (const entry of models.values()) if (entry.file) baselines.add(entry.file);
  const read = readRepoFile(computer, source, opts.path, { preview: true });
  const workspace = workspaceFor(computer, child, worktree);
  const capabilities = store.capabilities(computer);
  const view = {
    path: opts.path, get index() { return ws.index; }, get ws() { return ws; },
    get active() { return activeDoc === handle; },
    get error() { return banner.firstElementChild?.textContent || ""; },
    placeholders: new Set(), refresh, save, closeAsk, onModelChange,
  };
  let readError;
  const initialized = Promise.all([workspace.ready, capabilities]).then(([w]) => { ws = w; });
  const fileReady = read.then((file) => {
    showPreview(file);
    return file;
  }, (err) => { readError = err; throw err; });
  Promise.all([initialized, fileReady])
    .then(([, file]) => load(file))
    .catch((err) => {
      if (closed) return;
      ready = true;
      showBanner("danger", err === readError ? err.message || "Could not open the file." : "Could not open the editor.");
    });

  // ------------------------------------------------------------- save
  async function save(overwriteVersion) {
    if (!model || buffer.file.binary || buffer.file.tooLarge) return false;
    if (buffer.saving) return buffer.saving;
    if (!ws?.canWrite) { showGate(); return false; }
    const path = opts.path;
    const submitted = model.getValue();
    const content = (buffer.file.bom ? "\uFEFF" : "") + submitted;
    const version = overwriteVersion ?? buffer.file.version;
    buffer.saving = hookPost(computer, "/v1/files/write", { target, ...(worktree ? { worktree } : {}), path, content, version })
      .then((res) => {
        // Edits typed during this write stay dirty in every view.
        buffer.file = { ...buffer.file, text: submitted, version: res.version };
        for (const tab of buffer.views) {
          tab.index?.invalidate(tab.path);
          tab.refresh();
        }
        return true;
      })
      .catch(async (err) => {
        if (closed) return false;
        if (err.status === 409) {
          // Bind Overwrite to the conflict the user is about to see. A later
          // replacement must fail the Hook's compare-and-swap again.
          try {
            const file = await readRepoFile(computer, source, path, { preview: true });
            if (!closed) showChanged(file.version, overwriteVersion != null);
          } catch (readError) {
            if (!closed) showBanner("danger", readError.message || "Could not read the file.");
          }
        } else showBanner("danger", err.message || "Save failed.");
        return false;
      })
      .finally(() => {
        buffer.saving = null;
        for (const tab of buffer.views) tab.onModelChange();
      });
    for (const tab of buffer.views) tab.onModelChange();
    return buffer.saving;
  }

  function showChanged(conflictVersion, again = false) {
    const previous = buffer.file;
    showBanner("waiting", `${baseName(opts.path)} changed${again ? " again" : ""} on ${computer} since you opened it.`, [
      ["Reload", async () => {
        const edit = model.getVersionId();
        let file;
        try { file = await readRepoFile(computer, source, opts.path); }
        catch (err) { showBanner("danger", err.message || "Could not read the file."); return; }
        if (closed || model.getVersionId() !== edit || buffer.file !== previous || buffer.saving) return;
        setBaseline(buffer, file);
      }],
      ["Overwrite", async () => {
        if (!closed && buffer.file === previous) await save(conflictVersion);
      }],
      ["Open diff", () => opts.openFile?.(opts.path, { diff: true })],
    ]);
  }

  // ------------------------------------------------------------- close prompt
  async function tryClose(o) {
    if (buffer?.saving) await buffer.saving;
    if (closed || buffer?.saving) return;
    if (!dirty) { opts.onCloseRequest?.(); return; }
    closeAsk.show(`Save changes to ${baseName(opts.path)}?`, async (choice) => {
      if (choice === "cancel") { o?.onCancel?.(); return; }
      if (choice === "save") await save();
      if (!closed && (choice === "discard" || !dirty)) opts.onCloseRequest?.();
    });
  }

  // Capture phase so the VS Code host never writes a vscode-remote file to disk
  // behind the Hook's compare-and-swap.
  function onKey(e) {
    if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
    if (e.key.toLowerCase() !== "s") return;
    e.preventDefault();
    e.stopPropagation();
    save();
  }
  el.addEventListener("keydown", onKey, true);

  // ------------------------------------------------------------- handle
  const pane = {
    openFile: (path, o) => opts.openFile?.(path, o),
    pathFromUri: (uri) => (ws ? ws.pathFromUri(uri) : null),
  };

  const handle = {
    save: () => save(),
    isDirty: () => dirty,
    tryClose,
    reveal(line) {
      if (line != null) pendingLine = line;
      if (ready) applyPendingLine();
    },
    focus() {
      const active = isDiff && diffEditor ? diffEditor.getModifiedEditor() : editor;
      active?.focus();
    },
    show() {
      activeDoc = handle;
      activeOpenFile = pane;
      if (editor) editor.layout();
      if (diffEditor) diffEditor.layout();
    },
    hide() { closeAsk.hide(); },
    close() {
      if (closed) return;
      closed = true;
      el.removeEventListener("keydown", onKey, true);
      if (changeSub) { changeSub.dispose(); changeSub = null; }
      for (const action of actions.splice(0)) action?.dispose?.();
      if (editor) { editor.dispose(); editor = null; }
      if (diffEditor) { diffEditor.setModel(null); diffEditor.dispose(); diffEditor = null; }
      if (originalModel) { originalModel.dispose(); originalModel = null; }
      if (buffer) { buffer.views.delete(view); disposeUnused(buffer); model = null; }
      for (const entry of view.placeholders) {
        entry.referrers.delete(view);
        disposeUnused(entry);
      }
      view.placeholders.clear();
      workspace.release();
      if (activeDoc === handle) activeDoc = null;
      if (activeOpenFile === pane) activeOpenFile = null;
      el.replaceChildren();
    },
  };
  return handle;
}

// ------------------------------------------------------------- capability gate
const GATE_LABEL = { fileWrite: "Saving", fileSearch: "Find in files", code: "The code index" };

/** The reason a control needs a newer Hook. The version clause is dropped when
 * the computer has not reported one. */
export function newerMessage(computer, feature) {
  const version = store.version(computer);
  return `${GATE_LABEL[feature] || "This feature"} needs a newer Phren on ${computer}${version ? ` (it runs ${version})` : ""}.`;
}

/**
 * Whether `computer`'s Hook is missing `feature`. When missing, renders the
 * shared reason into `el` and returns true; false when the Hook declares it
 * (and before the first capabilities read, so a control gates only once the
 * Hook has answered).
 */
export function needsNewer(el, computer, feature) {
  if (store.can(computer, feature)) return false;
  const note = document.createElement("div");
  note.className = "gate-note";
  note.textContent = newerMessage(computer, feature);
  el.replaceChildren(note);
  return true;
}
