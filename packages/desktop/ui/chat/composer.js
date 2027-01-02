import { AgentQueuedMessages, ElapsedTime } from "/vendor/kit/index.js";
import { el as node } from "../dom.js";
import { agentLabel } from "../harness.js";
// Phren desktop chat composer. Plain browser ES module, no framework.
// Ports the phone's ChatComposerBar behaviour: a collapsible Background strip,
// a multiline editor above one row of inline-SVG icon buttons, send with
// delivery state, a Hook-held queue while the agent works, image attachments, the
// slash-command menu, and worded footer selectors (Permission, Model, Effort,
// plus a context/Fast ring button), each opening its own small popover.
//
// createComposer({ computer, target, provider, branch, project, onConsole, onAgents,
//   onWorkers, onDictate, onTalk }) -> {
//   el, focus(), insert(text), attach(files), setStatus(agentStatus), setBackground(jobs),
//   setCounts({ agents, workers }), onDelivery(fn), applyDelivery(receipt),
//   reconcileTranscript(messages, acknowledgementID), pendingEchoes(), destroy()
// }
// A left-footer button whose callback is missing is hidden. jobs are
// [{ id, label, startedAt, detail? }], the running ones only; the collapsed Background strip is
// remembered per target.
// The pure helpers below carry no DOM so they import and test in Node.

import { hookPost, hookGet } from "../api.js";
import { pasteBecomesAttachment, PASTE_ATTACHMENT_NAME } from "./send-behavior.js";
import { createPendingQueue } from "./pending-queue.js";
import { openTabMenu } from "../shell/tab-menu.js";
import { offerPictureMenu } from "./copy-picture.js";
import { createRecall } from "./recall.js";
import { createPromptHistory, historyKey } from "./prompt-history.js";

/** Provider display name. */
export function providerLabel(provider) {
  return agentLabel(provider);
}

/** The phone's suggestion catalogue (AgentSlashCommand.swift). */
export const SLASH_CATALOG = {
  codex: ["/model", "/permissions", "/diff", "/review", "/status", "/skills", "/compact", "/resume", "/new", "/mcp"],
  claude: ["/help", "/btw", "/model", "/permissions", "/context", "/usage", "/skills", "/compact", "/resume", "/clear", "/mcp"],
  copilot: ["/help", "/model", "/agent", "/context", "/usage", "/skills", "/compact", "/resume", "/clear", "/mcp"],
  phren: ["/help", "/model", "/provider", "/plan", "/context", "/cost", "/diff", "/review", "/compact", "/resume", "/permissions", "/clear"],
  opencode: ["/help", "/models", "/agents", "/new", "/sessions", "/status", "/diff", "/skills", "/mcps", "/editor", "/themes", "/exit"],
};

const SLASH_DETAILS = {
  "/model": "Choose the model",
  "/permissions": "Manage agent permissions",
  "/diff": "Show the working diff",
  "/review": "Review your changes",
  "/status": "See session status and usage",
  "/skills": "Browse available skills",
  "/compact": "Compact conversation context",
  "/resume": "Continue a previous session",
  "/new": "Start a fresh conversation",
  "/clear": "Start a fresh conversation",
  "/mcp": "Manage connected tools",
  "/help": "Browse agent commands",
  "/provider": "Switch the model provider",
  "/plan": "Plan before acting",
  "/cost": "See this session's cost",
  "/agent": "Choose an agent",
  "/context": "Inspect conversation context",
  "/usage": "See account usage",
  "/btw": "Ask a side question while it works",
  "/models": "Choose the model",
  "/sessions": "Continue a previous session",
  "/mcps": "Manage connected tools",
  "/editor": "Open the editor",
  "/themes": "Choose a theme",
  "/exit": "Exit the agent",
};

/** True when the draft is a slash command (the phone's isCommand). */
export function isSlashCommand(text) {
  return typeof text === "string" && text.startsWith("/");
}

/** /clear and /new replace the conversation and draw no menu. */
export function startsFreshConversation(text) {
  return ["/clear", "/new"].includes(String(text || "").trim().toLowerCase());
}

/** The harness's suggestion list, empty for an unknown provider. */
export function slashCatalog(provider) {
  return SLASH_CATALOG[String(provider || "").toLowerCase()] || [];
}

/** Commands matching a draft typed so far (the phone's suggestions). */
export function slashSuggestions(provider, draft) {
  if (!isSlashCommand(draft) || /\s/.test(draft)) return [];
  const lower = draft.toLowerCase();
  return slashCatalog(provider).filter((name) => name.startsWith(lower));
}

/** The menu rows: {name, detail} for each matching command. */
export function slashMenu(provider, draft) {
  return slashSuggestions(provider, draft).map((name) => ({ name, detail: SLASH_DETAILS[name] || "Open in the agent" }));
}

/** How long a refused slash command waits: 2, 4, 8, 16, then 30 seconds. */
export function busyRetryDelay(refusals) {
  if (!(refusals > 0)) return 0;
  return Math.min(30, 2 * Math.pow(2, Math.min(refusals, 6) - 1));
}

/** The Hook refuses a slash command while its agent works (409 + reason). */
export function isBusyRefusal(status, reason) {
  return status === 409 && typeof reason === "string" && reason.startsWith("This agent is working.");
}

/** No definite answer from the Hook: the daemon's proxy lost it (502, 504) or
 * the request never completed. The Hook may already have typed the prompt. */
export function isUncertainFailure(status) {
  return status === undefined || status === 502 || status === 504;
}

/** How many times an uncertain send is retried under its own id. */
export const UNCERTAIN_RETRIES = 3;

/** A safe upload name for the Hook's zod schema (^[A-Za-z0-9_][A-Za-z0-9_ .()-]{0,199}$, no ".."). */
export function uploadName(name) {
  const cleaned = String(name || "")
    .replace(/[^A-Za-z0-9_ .()-]/g, "_")
    .replace(/\.\./g, "_")
    .slice(0, 200);
  return /^[A-Za-z0-9_]/.test(cleaned) ? cleaned : `image_${cleaned}`.slice(0, 200);
}

/** The phone's footer above uploaded file paths, as the Hook's reader expects. */
export function attachmentText(paths) {
  const list = (Array.isArray(paths) ? paths : []).filter((p) => typeof p === "string" && p);
  return list.length ? `Attached files on this computer:\n${list.join("\n")}` : "";
}

/** The prompt text with the uploaded paths appended the way the phone sends it. */
export function withAttachments(text, paths) {
  const footer = attachmentText(paths);
  return footer ? `${text}\n\n${footer}` : text;
}

/** POST /v1/prompt body. */
export function promptBody(target, text, deliveryId) {
  return { target, text, deliveryId };
}

/** POST /v1/upload body: base64 bytes under the Hook's name rules. */
export function uploadBody(target, name, data) {
  return { target, name: uploadName(name), data };
}

/** POST /v1/model body (effort only where the harness takes one). */
export function modelBody(target, argument, effort) {
  return { target, model: argument, ...(effort ? { effort } : {}) };
}

/** POST /v1/settings body. */
export function settingsBody(target, patch) {
  return { target, ...patch };
}

/** POST /v1/agents/permission-mode body. */
export function permissionBody(target, mode) {
  return { target, mode };
}

/** Whether a delivery state ends the status poll. */
export function deliveryIsFinal(state) {
  return state === "delivered" || state === "failed";
}

/** The effort levels the catalogue says a model takes. */
export function effortLevels(model) {
  return Array.isArray(model && model.efforts) ? model.efforts : [];
}

/** A readable model name, the catalogue's own or the id. */
export function modelTitle(model, provider) {
  if (!model) return providerLabel(provider);
  return model.name || model.id;
}

/** Normalize a GET /v1/models reply into rows. */
export function modelRows(provider, payload) {
  const raw = payload && Array.isArray(payload.models) ? payload.models : [];
  return raw
    .filter((m) => m && typeof m.id === "string" && m.id)
    .slice(0, 64)
    .map((m) => ({
      id: m.id,
      name: typeof m.name === "string" && m.name ? m.name : m.id,
      description: typeof m.description === "string" ? m.description : "",
      isDefault: m.isDefault === true,
      efforts: Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts.slice(0, 8) : [],
      defaultEffort: typeof m.defaultReasoningEffort === "string" ? m.defaultReasoningEffort : null,
    }));
}

/** A context percentage from any status shape that carries one, else null. */
export function contextPercent(agentStatus) {
  if (!agentStatus) return null;
  const candidates = [agentStatus.contextPercent, agentStatus.context && agentStatus.context.percent,
    agentStatus.settingsState && agentStatus.settingsState.contextPercent];
  for (const value of candidates) {
    if (typeof value === "number" && isFinite(value)) return Math.max(0, Math.min(100, value));
  }
  return null;
}

/** The localStorage key for one target's draft. */
export function draftKey(target, computer) {
  const t = target || {};
  return `phren.composer.draft.${computer === undefined ? "" : `${encodeURIComponent(computer)}:`}${[t.source, t.server, t.pane, t.session].filter(Boolean).join(":")}`;
}

/** Permission mode display labels (AgentPermissionMode.swift). */
const MODE_LABELS = { default: "Default", acceptEdits: "Accept edits", plan: "Plan", auto: "Auto", bypassPermissions: "Bypass permissions" };
export function permissionModeLabel(mode) {
  return MODE_LABELS[mode] || String(mode || "Mode");
}

// Large pastes can exceed localStorage's quota. Keep those drafts across tab
// closes in this window too, and show the normal save error for persistence.
const unsavedPastes = new Map();
const unsavedText = new Map();
const enqueueAttempts = new Map();

function saveValue(key, value, fallback) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    fallback.delete(key);
    return true;
  } catch {
    fallback.set(key, value);
    return false;
  }
}

function savedValue(key, fallback) {
  if (fallback.has(key)) return fallback.get(key);
  try { return localStorage.getItem(key); } catch { return null; }
}

// The request belongs to the conversation. A remounted composer observes
// the same upload, prompt and delivery id, never a second submission.
const submissions = new Map();
const submissionListeners = new Set();
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

function ensureStyles() {
  if (typeof document === "undefined") return;
  if (document.getElementById("pc-style")) return;
  const link = document.createElement("link");
  link.id = "pc-style";
  link.rel = "stylesheet";
  link.href = new URL("./composer.css", import.meta.url).href;
  document.head.appendChild(link);
}

const SVG_NS = "http://www.w3.org/2000/svg";

/** An inline SVG line icon (1.6 px stroke, currentColor unless coloured). */
function svgIcon(parts, { size = 20, color = "currentColor", fill = "none", width = 1.6 } = {}) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", fill);
  svg.setAttribute("stroke", color);
  svg.setAttribute("stroke-width", String(width));
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  for (const [tag, attrs] of parts) {
    const shape = document.createElementNS(SVG_NS, tag);
    for (const key in attrs) shape.setAttribute(key, String(attrs[key]));
    svg.append(shape);
  }
  return svg;
}
const P = (d) => ["path", { d }];
const L = (x1, y1, x2, y2) => ["line", { x1, y1, x2, y2 }];
const C = (cx, cy, r) => ["circle", { cx, cy, r }];

const ICON = {
  plus: () => svgIcon([P("M12 5v14"), P("M5 12h14")]),
  console: () => svgIcon([P("M5 7l4.5 5L5 17"), L(12, 17, 19, 17)]),
  agents: () => svgIcon([C(9, 8, 3), P("M3.5 20a5.5 5.5 0 0 1 11 0"), P("M16 5.5a3 3 0 0 1 0 5"), P("M17 20a6.5 6.5 0 0 0-3-5.4")]),
  workers: () => svgIcon([C(12, 5, 2), C(5, 19, 2), C(19, 19, 2), P("M12 7v4"), P("M12 11H5v6"), P("M12 11h7v6")]),
  mic: () => svgIcon([P("M12 3a3 3 0 0 1 3 3v5a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3z"), P("M5 11a7 7 0 0 0 14 0"), L(12, 18, 12, 21)]),
  waveform: (size = 24) => svgIcon([L(4, 10, 4, 14), L(8, 7, 8, 17), L(12, 4, 12, 20), L(16, 8, 16, 16), L(20, 11, 20, 13)], { size, width: 1.8 }),
  chevron: () => svgIcon([P("M6 9l6 6 6-6")]),
  sliders: () => svgIcon([L(4, 7, 20, 7), L(4, 12, 20, 12), L(4, 17, 20, 17)], { size: 16 }),
  history: () => svgIcon([P("M3 12a9 9 0 1 0 3-6.7L3 8"), P("M3 4v4h4"), P("M12 8v4l3 2")]),
  stop: () => svgIcon([["rect", { x: 7, y: 7, width: 10, height: 10, rx: 2 }]], { fill: "currentColor", width: 0 }),
  up: () => svgIcon([P("M12 20V5"), P("M5 12l7-7 7 7")], { width: 2 }),
};

/**
 * Build the chat composer card.
 * @param {{computer:string, target:object, provider:string, branch?:string, submissionCursor?:Function,
 *   onConsole?:Function, onAgents?:Function, onWorkers?:Function,
 *   onDictate?:Function, onTalk?:Function}} options
 * @returns {{el:HTMLElement, focus:Function, insert:Function, attach:Function, setStatus:Function, setBackground:Function, setCounts:Function, onDelivery:Function, applyDelivery:Function, reconcileTranscript:Function, pendingEchoes:Function, destroy:Function}}
 */
export function createComposer({ computer, target, provider, branch, project, onConsole, onAgents, onWorkers, onDictate, onTalk, submissionCursor = () => -1 }) {
  ensureStyles();
  const source = String(provider || (target && target.source) || "").toLowerCase();
  const name = providerLabel(source);
  const supportsPicker = ["claude", "codex", "opencode"].includes(source);
  const takesEffort = ["claude", "codex"].includes(source);

  const card = node("div", "pc-card");
  card.style.position = "relative";
  const attachmentsEl = node("div", "pc-attachments"); attachmentsEl.hidden = true;
  const slashEl = node("div", "pc-slash"); slashEl.hidden = true;
  const pendingEl = node("div", "pc-pending"); pendingEl.hidden = true;
  const ghostEl = node("div", "pc-ghost"); ghostEl.hidden = true;
  const input = node("textarea", "pc-input");
  input.rows = 1;
  input.placeholder = `Message ${name}\u2026`;
  input.setAttribute("aria-label", `Message ${name}`);
  const draftError = node("div", "pc-draft-error");
  const notice = node("div", "pc-notice");
  const footer = node("div", "pc-footer");
  // Findings about what is being typed, from the session's project.
  const recall = createRecall({ computer, project, draft: () => input.value, attach: (text) => { input.value = text; onInput(); input.focus(); } });

  // Background strip above the card: folded by default, remembered per target.
  const wrap = node("div", "pc-wrap");
  const backgroundEl = node("div", "pc-background"); backgroundEl.hidden = true;
  const bgCount = node("span", "pc-bg-count");
  const bgChevron = node("span", "pc-bg-chevron");
  bgChevron.append(ICON.chevron());
  const bgHead = node("button", "pc-bg-head");
  bgHead.append(ICON.history(), node("span", "pc-bg-title", "Background"), bgCount, bgChevron);
  const bgList = node("div", "pc-bg-list"); bgList.hidden = true;
  backgroundEl.append(bgHead, bgList);
  wrap.append(backgroundEl, card);

  // Where-it-runs line under the card: the computer on the left, its branch
  // (when the caller knows one) on the right.
  const where = node("div", "pc-where");
  const whereComputer = node("span", "pc-where-computer");
  whereComputer.append(node("span", "pc-where-icon", "\u2302"), node("span", "pc-where-name", computer || ""));
  const whereBranch = node("span", "pc-where-branch");
  if (branch) whereBranch.append(node("span", "pc-where-icon", "\u2387"), node("span", "pc-where-branch-name", branch));
  where.append(whereComputer, whereBranch);
  wrap.append(where);

  const fileInput = node("input"); fileInput.type = "file"; fileInput.accept = "image/*"; fileInput.multiple = true; fileInput.hidden = true;

  // ---- state ----
  let status = {};
  let working = false;
  const conversation = draftKey(target, computer);
  const pasteKey = `phren.composer.pastes.${conversation}`;
  let enqueueAttempt = enqueueAttempts.get(conversation);
  let submitting = !!enqueueAttempt?.pending;
  let attachments = [];
  let backgroundJobs = [];
  let counts = { agents: 0, workers: 0 };
  const bgKey = `phren.composer.background.${[target && target.source, target && target.server, target && target.pane, target && target.session].filter(Boolean).join(":")}`;
  let backgroundOpen = false;
  try { backgroundOpen = localStorage.getItem(bgKey) === "open"; } catch { /* storage unavailable */ }
  const pendings = new Map();
  const settledRows = new Set();
  let deliveryHandlers = [];
  let modelCache = null;
  let currentModel = "";
  let currentEffort = "";
  let popover = null;
  let popoverBuild = null;
  let slashRows = [];
  let slashIndex = -1;
  let destroyed = false;

  function trackSubmission(id, job) {
    if (job.key !== conversation || pendings.has(id)) return;
    setPending(id, job.text || "[image]", "pending");
    pendings.get(id).job = job;
    renderPending();
    void deliver(id, job);
  }

  function startSubmission(id, text, sending, fromQueue = false, paths = null) {
    const job = { key: conversation, text, sending, paths, refusals: 1, uncertain: 0 };
    job.request = postSubmission(id, job);
    if (fromQueue || sending.some(a => a.pastedText) || pasteBecomesAttachment(text)) {
      submissions.set(id, job);
      for (const listen of submissionListeners) listen(id, job);
    } else trackSubmission(id, job);
    return job.request.catch(() => {}); // recovery runs in the current or next composer
  }

  async function postSubmission(id, job) {
    if (!job.paths) job.paths = await uploadAll(job.sending);
    const body = withAttachments(job.text, job.paths) + (job.paths.length ? "\n" : "");
    const reply = await hookPost(computer, "/v1/prompt", promptBody(target, body, id));
    if (reply?.delivered || reply?.state === "delivered") submissions.delete(id);
    return reply;
  }

  const heldQueue = createPendingQueue({ computer, target,
    sendNow: (text) => {
      followSent();
      return startSubmission(crypto.randomUUID(), text, [], true);
    },
    onItems: (items) => {
      const attempt = enqueueAttempt;
      if (attempt && items.some(item => item.id === attempt.id && item.state !== "cancelled")) consumeQueuedDraft(attempt);
    },
    attachmentsOf: (message) => {
      const names = heldEntries([message]).flatMap(entry => attachmentNames(entry));
      return names.length ? names : null;
    },
    onAgentAction: (action, messages) => {
      for (const entry of heldEntries(messages)) {
        if (action === "send-now") entry.released = true; // shown as a sent bubble until its own row lands
        else { entry.hidden = true; submissions.delete(entry.id); } // taken back: its receipt must not restore a second draft
      }
      renderPending(); updateGhost(); emitAll();
      for (const message of messages) emit(message.id, message.text, "withdrawn"); // one sent elsewhere has no entry here, and its bubble still goes
    },
    editDraft: (text, messages = []) => {
      const entries = heldEntries(messages).filter(entry => entry.job?.sending.length);
      if (entries.length) {
        // The agent's text names the uploaded copies; bring back the words and the originals instead.
        text = messages.map(message => heldEntries([message])[0]?.job?.text ?? AgentQueuedMessages.shownText(message.text)).filter(part => part.trim()).join("\n\n");
        attachments.push(...entries.flatMap(entry => entry.job.sending).filter(att => !attachments.includes(att)));
        savePastes(); renderAttachments();
      }
      input.value = [text, input.value].filter(part => part.trim()).join("\n\n"); onInput(); input.focus();
    },
  });
  const heldEntries = (messages) => [...pendings.values()].filter(entry => entry.heldBy && messages.some(message => message.id === entry.heldBy));
  const attachmentNames = (entry) => (entry.job?.sending ?? []).map(att => att.name || "picture");
  function emitAll() { for (const [id, entry] of pendings) emit(id, entry.text, entry.state, entry.reason); }
  card.append(attachmentsEl, slashEl, heldQueue.el, pendingEl, ghostEl, recall.el, input, draftError, notice, footer);
  function followSent() {
    globalThis.window?.dispatchEvent(new CustomEvent("phren:chat-send", { detail: { computer, target } }));
  }

  // ---- draft persistence ----
  // Keep the original plain-text draft readable by older versions.
  function savePastes() {
    const texts = attachments.filter(a => a.pastedText).map(a => a.text);
    if (!saveValue(pasteKey, texts.length ? JSON.stringify(texts) : null, unsavedPastes)) {
      draftError.textContent = "Couldn't save this draft on this computer.";
    }
  }
  const saved = savedValue(conversation, unsavedText);
  if (saved !== null) input.value = saved;
  else {
    const legacy = draftKey(target);
    try {
      const text = localStorage.getItem(legacy);
      if (text !== null) {
        input.value = text;
        if (saveValue(conversation, text, unsavedText)) localStorage.removeItem(legacy);
      }
    } catch { /* storage unavailable */ }
  }

  // ---- prompt history (ArrowUp in an empty draft) ----
  const historyStore = historyKey(draftKey(target, computer));
  let sent = [];
  try { const raw = JSON.parse(localStorage.getItem(historyStore) ?? "[]"); if (Array.isArray(raw)) sent = raw.filter((t) => typeof t === "string"); } catch { /* storage unavailable */ }
  const promptHistory = createPromptHistory(sent);

  function storeText(value) {
    const saved = saveValue(conversation, value, unsavedText);
    globalThis.window?.dispatchEvent?.(new CustomEvent("phren:draft", { detail: { key: conversation, value } }));
    return saved;
  }

  function saveDraft() {
    draftError.textContent = storeText(input.value) && !unsavedPastes.has(pasteKey)
      ? "" : "Couldn't save this draft on this computer.";
  }

  // ---- delivery ----
  function emit(id, text, state, reason) {
    for (const fn of deliveryHandlers) {
      try { fn({ deliveryId: id, text, state, ...(reason ? { reason } : {}) }); } catch { /* a listener must not break the composer */ }
    }
  }

  function renderPending() {
    pendingEl.replaceChildren();
    let shown = 0;
    for (const [id, entry] of pendings) {
      // A bubble in the chat shows one that is on its way or waits; only what went wrong needs a line here.
      if (entry.hidden || entry.heldBy || entry.released || !["failed", "unknown"].includes(entry.state)) continue;
      shown++;
      const row = node("div", "pc-pending-row");
      row.append(node("span", "pc-pending-msg", entry.text || "[image]"));
      const files = attachmentNames(entry);
      if (files.length) row.append(node("span", "pc-pending-files", `Attached: ${files.join(", ")}`));
      row.append(node("span", `pc-pending-state ${entry.state}`, pendingLabel(entry)));
      if (entry.retry) {
        const again = node("button", "pc-pending-retry", "Retry");
        again.title = "Send again under the same id; the Hook types it at most once";
        again.addEventListener("click", () => entry.retry && entry.retry());
        row.append(again);
      }
      const remove = node("button", "pc-pending-x", "\u00d7");
      remove.title = entry.state === "unknown" ? "Hide. It may still have been sent." : "Remove";
      remove.addEventListener("click", () => { cancelPending(id); });
      row.append(remove);
      pendingEl.append(row);
    }
    pendingEl.hidden = shown === 0;
  }

  function pendingLabel(entry) {
    if (entry.state === "failed") return entry.reason ? `Failed: ${entry.reason}` : "Failed";
    return entry.reason ? `Unknown: ${entry.reason}` : "Unknown";
  }

  function setPending(id, text, state, reason) {
    const entry = pendings.get(id) || {
      id, text, submittedAt: new Date().toISOString(), submittedAfterLine: submissionCursor(),
    };
    entry.text = text;
    entry.state = state;
    entry.reason = reason;
    if (deliveryIsFinal(state)) entry.heldBy = null; // its outcome shows, whatever the agent still lists
    pendings.set(id, entry);
    renderPending();
    updateGhost();
    emit(id, entry.text, state, reason);
  }

  function cancelPending(id) {
    const entry = pendings.get(id);
    if (!entry) return;
    // Removing the UI does not cancel delivery. Keep its FIFO reservation
    // and receipt polling so its row cannot settle a later identical send.
    submissions.delete(id);
    entry.hidden = true;
    renderPending();
    updateGhost();
    emit(id, entry.text, "failed", "Removed");
  }

  // ---- attachments ----
  function readBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
      reader.onerror = () => reject(new Error("Couldn't read that image."));
      reader.readAsDataURL(file);
    });
  }

  async function addFiles(files) {
    for (const file of Array.from(files || [])) {
      if (!file) continue;
      // Dropped on a session row or the composer, a non-image would otherwise vanish without a word.
      if (!String(file.type || "").startsWith("image/")) { draftError.textContent = "Only images can be attached."; continue; }
      if (file.size > MAX_IMAGE_BYTES) { draftError.textContent = "Choose an image under 8 MB."; continue; }
      try {
        const base64 = await readBase64(file);
        attachments.push({ id: crypto.randomUUID(), name: file.name || "Image", base64, url: `data:${file.type};base64,${base64}` });
      } catch (error) { draftError.textContent = error.message; }
    }
    renderAttachments();
    updateFooter();
  }

  function renderAttachments() {
    attachmentsEl.replaceChildren();
    attachmentsEl.hidden = attachments.length === 0;
    for (const att of attachments) {
      const chip = node("div", `pc-attach${att.pastedText ? " pc-attach-document" : ""}`);
      if (att.pastedText) chip.append(node("span", "pc-attach-text", att.name));
      else {
        const img = node("img"); img.src = att.url; img.alt = att.name; chip.append(img);
        offerPictureMenu(img, () => ({ img, name: att.name, blob: new Blob([Uint8Array.from(atob(att.base64), (c) => c.charCodeAt(0))]) }));
      }
      if (att.pastedText) {
        const inline = node("button", "pc-queue-action", "Keep inline"); inline.type = "button";
        inline.setAttribute("aria-label", `Keep ${att.name} inline`);
        inline.addEventListener("click", () => {
          input.value = [input.value, att.text].filter(Boolean).join("\n\n");
          attachments = attachments.filter(a => a !== att); savePastes(); renderAttachments(); onInput(); input.focus();
        }); chip.append(inline);
      }
      const x = node("button", "pc-attach-x", "\u00d7");
      x.title = `Remove ${att.name}`;
      x.setAttribute("aria-label", x.title);
      x.addEventListener("click", () => {
        attachments = attachments.filter((a) => a.id !== att.id);
        if (att.pastedText) savePastes();
        renderAttachments();
        updateFooter();
      });
      chip.append(x);
      attachmentsEl.append(chip);
    }
  }

  // ---- editor ----
  // Where the stylesheet's `field-sizing` cannot size the editor, measure it.
  const sizesItself = !!globalThis.CSS?.supports?.("field-sizing", "content");
  function grow() {
    if (sizesItself) return;
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 180) + "px";
  }

  function hasDraft() {
    return input.value.trim().length > 0 || attachments.length > 0;
  }

  function onInput() {
    saveDraft();
    grow();
    updateSlash();
    updateGhost();
    updateFooter();
    recall.update();
  }

  input.addEventListener("input", onInput);
  function addPaste(text) {
    const token = { id: crypto.randomUUID(), name: PASTE_ATTACHMENT_NAME, pastedText: true, text, base64: null };
    attachments.push(token);
    // FileReader preserves the exact UTF-8 bytes, including non-ASCII text.
    readBase64(new File([text], PASTE_ATTACHMENT_NAME, { type: "text/plain" }))
      .then(base64 => { if (!destroyed) { token.base64 = base64; updateFooter(); } })
      .catch(error => { if (!destroyed && attachments.includes(token)) draftError.textContent = error.message; });
  }

  input.addEventListener("paste", (event) => {
    const pasted = event.clipboardData?.getData?.("text/plain") || "";
    if (pasteBecomesAttachment(pasted)) {
      event.preventDefault();
      if (new TextEncoder().encode(pasted).length > MAX_IMAGE_BYTES) {
        draftError.textContent = "Choose a file under 8 MB."; return;
      }
      addPaste(pasted);
      savePastes(); renderAttachments(); updateFooter();
      return;
    }
    const items = event.clipboardData ? event.clipboardData.items : null;
    if (!items) return;
    const files = [];
    for (const item of items) if (item.kind === "file" && String(item.type).startsWith("image/")) files.push(item.getAsFile());
    if (files.length) { event.preventDefault(); addFiles(files); }
  });
  input.addEventListener("keydown", onKeydown);
  card.addEventListener("dragover", (event) => { event.preventDefault(); card.classList.add("pc-drag"); });
  card.addEventListener("dragleave", () => card.classList.remove("pc-drag"));
  card.addEventListener("drop", (event) => {
    event.preventDefault();
    card.classList.remove("pc-drag");
    if (event.dataTransfer && event.dataTransfer.files) addFiles(event.dataTransfer.files);
  });

  // ---- slash menu ----
  function updateSlash() {
    const rows = isSlashCommand(input.value) ? slashMenu(source, input.value) : [];
    slashRows = rows;
    slashIndex = rows.length ? Math.min(Math.max(slashIndex, 0), rows.length - 1) : -1;
    slashEl.replaceChildren();
    slashEl.hidden = rows.length === 0;
    rows.forEach((row, index) => {
      const el = node("div", `pc-slash-row${index === slashIndex ? " selected" : ""}`);
      el.append(node("span", "pc-slash-name", row.name));
      el.append(node("span", "pc-slash-detail", row.detail));
      el.addEventListener("mousedown", (event) => { event.preventDefault(); chooseCommand(row.name); });
      slashEl.append(el);
    });
  }

  function chooseCommand(commandName) {
    input.value = `${commandName} `;
    input.focus();
    onInput();
  }

  function onKeydown(event) {
    if (event.key === "Escape") {
      if (popover) { closePopover(); event.preventDefault(); return; }
      if (!slashEl.hidden) { slashEl.hidden = true; event.preventDefault(); }
      return; // never sends Stop by key alone
    }
    if (!slashEl.hidden && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      if (!slashRows.length) return;
      slashIndex = (slashIndex + (event.key === "ArrowDown" ? 1 : -1) + slashRows.length) % slashRows.length;
      updateSlash();
      return;
    }
    if ((event.key === "ArrowUp" || event.key === "ArrowDown") && slashEl.hidden && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey && !event.isComposing) {
      const recalled = event.key === "ArrowUp" ? promptHistory.older(input.value, input.selectionStart) : promptHistory.newer(input.value, input.selectionStart);
      if (recalled !== null) {
        event.preventDefault();
        input.value = recalled;
        onInput();
        input.setSelectionRange(recalled.length, recalled.length);
      }
      return;
    }
    if (event.key !== "Enter") return;
    if (event.shiftKey) return; // newline
    const sendShortcut = event.metaKey || event.ctrlKey;
    if (sendShortcut) { event.preventDefault(); send(); return; }
    if (!slashEl.hidden) {
      event.preventDefault();
      if (slashIndex >= 0 && slashRows[slashIndex]) chooseCommand(slashRows[slashIndex].name);
      else send();
      return;
    }
    event.preventDefault();
    send();
  }

  // ---- sending ----
  async function uploadAll(list) {
    const paths = [];
    for (const att of list) {
      // A retry after a partial failure sends only what is still missing.
      att.uploaded ??= (await hookPost(computer, "/v1/upload", uploadBody(target, att.name, att.base64)))?.path;
      if (typeof att.uploaded !== "string") { att.uploaded = undefined; throw new Error(`${att.name || "The attachment"} was not uploaded.`); }
      paths.push(att.uploaded);
    }
    return paths;
  }

  async function send(afterTurn = false) {
    if (!hasDraft() || submitting || attachments.some(att => !att.base64)) return;
    // The next message is usually typed straight away, whatever sent this one.
    input.focus();
    await submitDraft(afterTurn);
  }

  /** Sending never asks. Holding a message back until the turn ends is the right-click on Send, as the
   *  phone has it under a long press. */
  function offerAfterTurn(event) {
    if (!working || !hasDraft() || !heldQueue.capable() || isSlashCommand(input.value)) return;
    event.preventDefault();
    const at = primaryBtn.getBoundingClientRect();
    openTabMenu({ items: [
      { id: "send-now", label: "Send now", run: () => void send() },
      { id: "send-after-turn", label: "After this turn", run: () => { input.focus(); void send(true); } },
    ], x: event.clientX || at.left, y: event.clientY || at.top, label: "How to send", returnTo: input });
  }

  async function submitDraft(afterTurn) {
    if (!hasDraft() || submitting || attachments.some(att => !att.base64)) return;
    if (afterTurn) { await enqueueDraft(); return; }
    const earlier = await settleEnqueue();
    if (earlier === false) return;
    followSent();
    if (popover) closePopover();
    const text = input.value;
    const sending = attachments.slice();
    const id = earlier?.id ?? crypto.randomUUID();
    promptHistory.record(text);
    try { localStorage.setItem(historyStore, JSON.stringify(promptHistory.list)); } catch { /* storage unavailable */ }
    input.value = "";
    attachments = [];
    if (sending.some(a => a.pastedText)) savePastes();
    slashEl.hidden = true;
    renderAttachments();
    grow(); saveDraft(); updateSlash(); updateFooter(); updateGhost(); recall.update();
    await startSubmission(id, text, sending, false, earlier?.paths ?? null);
  }

  /** This draft was queued before and no answer came: the Hook may hold it. Take that one back first, and
   * keep its id, so the Hook refuses a late arrival. Null: nothing to settle; false: do not send now. */
  async function settleEnqueue() {
    const attempt = enqueueAttempt;
    if (!attempt || attempt.text !== input.value || attempt.files !== attachments.map(a => a.id).join(",")) return null;
    const forget = () => { if (enqueueAttempts.get(conversation) === attempt) enqueueAttempts.delete(conversation); enqueueAttempt = null; };
    submitting = true; updateFooter();
    try {
      await heldQueue.release(attempt.id, "");
    } catch (error) {
      if (error.status !== 404) { // 404: it never arrived
        if (error.text !== undefined) forget(); // let go; the person has been told, so sending again is their choice
        notice.textContent = error.message;
        return false;
      }
    } finally { submitting = false; updateFooter(); }
    forget(); notice.textContent = "";
    return attempt;
  }

  function consumeQueuedDraft(attempt) {
    if (enqueueAttempts.get(conversation) !== attempt) return;
    enqueueAttempts.delete(conversation);
    if (attempt.view) {
      attempt.view(true);
      return;
    }
    // No tab is open. Clear only the content still belonging to this attempt.
    if (savedValue(conversation, unsavedText) === attempt.text) storeText("");
    const saved = attempt.onClose || [];
    if (saved.length && savedValue(pasteKey, unsavedPastes) === JSON.stringify(saved.map(a => a.text))) {
      const rest = saved.filter(a => !attempt.sending.includes(a)).map(a => a.text);
      saveValue(pasteKey, rest.length ? JSON.stringify(rest) : null, unsavedPastes);
    }
  }

  function finishEnqueue(accepted, error) {
    submitting = false;
    if (accepted) {
      if (input.value === enqueueAttempt.text) input.value = "";
      attachments = attachments.filter(a => !enqueueAttempt.sending.includes(a));
      if (enqueueAttempt.sending.some(a => a.pastedText)) savePastes();
      enqueueAttempt = null;
      notice.textContent = "";
      followSent(); renderAttachments(); onInput();
    } else {
      notice.textContent = error.message;
      updateFooter();
    }
  }

  async function enqueueDraft() {
    if (!heldQueue.capable()) return;
    submitting = true; updateFooter(); closePopover();
    const text = input.value, sending = attachments.slice();
    const files = sending.map(a => a.id).join(",");
    // A lost response retains both the id and uploaded paths for a safe retry.
    if (!enqueueAttempt || enqueueAttempt.text !== text || enqueueAttempt.files !== files) {
      enqueueAttempt = { id: crypto.randomUUID(), text, sending, files, paths: null };
      enqueueAttempts.set(conversation, enqueueAttempt);
    }
    const attempt = enqueueAttempt;
    attempt.pending = true;
    attempt.view = finishEnqueue;
    try {
      if (!attempt.paths) attempt.paths = await uploadAll(sending);
      await heldQueue.enqueue(attempt.id, withAttachments(text, attempt.paths) + (attempt.paths.length ? "\n" : ""));
      consumeQueuedDraft(attempt);
    } catch (error) {
      attempt.pending = false;
      if (enqueueAttempts.get(conversation) === attempt) attempt.view?.(false, error);
    }
  }

  // Attachments upload once; every retry sends the same paths under the same
  // id, so the Hook (which types one id once) can recognize it.
  async function deliver(id, job) {
    if (destroyed || !pendings.has(id)) return;
    const { text, sending, refusals, uncertain } = job;
    function retryNow(nextRefusals, nextUncertain) {
      if (destroyed || !pendings.has(id)) return;
      job.refusals = nextRefusals;
      job.uncertain = nextUncertain;
      job.request = postSubmission(id, job);
      void deliver(id, job);
    }
    try {
      applyPromptReply(id, await job.request);
    } catch (error) {
      if (!pendings.has(id) || deliveryIsFinal(pendings.get(id).state)) return;
      const reason = error?.body?.error || error?.message;
      const status = error?.status;
      const retry = (seconds, nextUncertain) => {
        setPending(id, text || "[image]", "queued");
        const entry = pendings.get(id);
        if (entry) entry.timer = setTimeout(() => { entry.timer = null; retryNow(refusals + 1, nextUncertain); }, seconds * 1000);
      };
      if (job.paths && isBusyRefusal(status, reason)) { retry(busyRetryDelay(refusals), uncertain); return; }
      // Not a refusal: the Hook may have taken it. Ask again under the same id
      // rather than restoring the draft for a resend that would type it twice.
      if (job.paths && isUncertainFailure(status) && uncertain < UNCERTAIN_RETRIES) { retry(busyRetryDelay(uncertain + 1), uncertain + 1); return; }
      if (job.paths && isUncertainFailure(status)) {
        // Still no answer: it may have landed. Keep asking the Hook about this
        // id, never hand it back as a draft (a resend would get a new id and
        // could type it twice); Retry sends it again under the same id.
        const entry = pendings.get(id);
        if (entry) {
          entry.retry = () => {
            entry.retry = null;
            // A status poll already on its way belongs to the attempt before.
            entry.generation = (entry.generation || 0) + 1;
            if (entry.timer) clearTimeout(entry.timer);
            entry.timer = null;
            setPending(id, text || "[image]", "pending");
            retryNow(1, 0);
          };
        }
        setPending(id, text || "[image]", "unknown", reason || "The Hook did not answer");
        pollStatus(id);
        return;
      }
      if (submissions.has(id)) {
        applyDelivery({ deliveryId: id, state: "failed", reason: reason || "Send failed" });
        return;
      }
      setPending(id, text || "[image]", "failed", reason || "Send failed");
      if (sending.length) { attachments.push(...sending.filter(att => !attachments.includes(att))); savePastes(); renderAttachments(); updateFooter(); }
      if (!input.value && text) { input.value = text; onInput(); }
    }
  }

  function applyPromptReply(id, res) {
    if (!pendings.has(id)) return;
    applyDelivery({ deliveryId: id, state: res && res.delivered === true ? "delivered" : (res && res.state) || "queued", reason: res && res.reason });
    pollStatus(id);
  }

  // Pushed and polled receipts share this state. A late delivered receipt
  // can recover a failure, but stale replies cannot undo final states.
  function applyDelivery({ deliveryId, state = "unknown", reason } = {}) {
    const entry = pendings.get(deliveryId);
    if (!entry || entry.state === "delivered" || (entry.state === "failed" && state !== "delivered")) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    setPending(deliveryId, entry.text, state, reason);
    if (state === "failed" && submissions.has(deliveryId)) {
      const job = submissions.get(deliveryId);
      if (hasDraft()) {
        // Never attach a failed paste to an unrelated draft. Keep the failure
        // for a later empty composer without replaying a rejected request.
        job.request = Promise.resolve({ state, reason });
      } else {
        input.value = job.text;
        attachments.push(...job.sending);
        if (job.sending.length) { savePastes(); renderAttachments(); }
        onInput();
        submissions.delete(deliveryId);
      }
    }
    if (state === "delivered") {
      submissions.delete(deliveryId);
      entry.timer = setTimeout(() => removePending(deliveryId), 1200);
    } else if (!deliveryIsFinal(state)) pollStatus(deliveryId);
  }

  function pollStatus(id) {
    const entry = pendings.get(id);
    if (!entry || entry.timer || deliveryIsFinal(entry.state)) return;
    entry.timer = setTimeout(async () => {
      entry.timer = null;
      if (destroyed || pendings.get(id) !== entry || deliveryIsFinal(entry.state)) return;
      const generation = entry.generation;
      try {
        const res = await hookPost(computer, "/v1/prompt/status", { target, deliveryId: id });
        // A Retry started a new attempt meanwhile: this answer is stale.
        if (entry.generation !== generation) return;
        applyDelivery({ ...res, deliveryId: id });
      } catch { /* keep the last state, ask again */ }
      if (entry.generation !== generation) return;
      pollStatus(id);
    }, 2000);
  }

  function removePending(id, matched = false) {
    const entry = pendings.get(id);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    // Keep a delivered receipt as a reservation until its user row lands,
    // so that row cannot settle another identical submission.
    if (matched) { submissions.delete(id); pendings.delete(id); }
    else entry.hidden = true;
    renderPending();
    updateGhost();
    if (!matched || entry.state !== "delivered") emit(id, entry.text, "delivered");
  }

  /** What a row and a submission are compared by: the words, without picture labels and the attachment footer. */
  const words = (text) => AgentQueuedMessages.normalizedText(text === "[image]" ? "" : text);
  const sameWords = (entry, message) => words(message.text) === words(entry.text) && (words(entry.text) !== "" || entry.text === "[image]");

  /** Pair the agent's queued rows with this composer's submissions, one to one: by id, else by words in order. */
  function pairHeld(messages) {
    const free = new Set(messages.filter(message => message.role === "user" && message.isQueued));
    const open = new Set([...pendings.values()].filter(entry => !deliveryIsFinal(entry.state) && entry.submittedAfterLine !== null));
    for (const entry of pendings.values()) entry.heldBy = null;
    const pair = (match) => {
      for (const entry of open) for (const message of free) if (match(entry, message)) {
        entry.heldBy = message.id;
        open.delete(entry); free.delete(message);
        break;
      }
    };
    pair((entry, message) => message.deliveryId === entry.id);
    pair((entry, message) => message.deliveryId === null && message.line > entry.submittedAfterLine && sameWords(entry, message));
    renderPending();
  }

  function reconcileTranscript(messages, acknowledgementID = (id) => id) {
    // Sends before the initial backlog wait for its end, never its old user rows.
    for (const entry of pendings.values()) {
      if (entry.submittedAfterLine === null) entry.submittedAfterLine = submissionCursor();
    }
    for (const message of messages) {
      // A consumed queue row and the real row replacing it acknowledge one submission.
      const rowID = acknowledgementID(message.id);
      if (message.role !== "user" || message.isQueued || message.localCommand !== null) continue;
      // Remember both identities even when the replacement arrives after settlement:
      // a reconnect can drop the history's queue-to-real acknowledgement mapping.
      if (settledRows.has(rowID) || settledRows.has(message.id)) {
        settledRows.add(rowID);
        settledRows.add(message.id);
        continue;
      }
      // A row that names its submission settles that one only, never another with the same words.
      const own = message.deliveryId !== null;
      for (const [id, entry] of pendings) {
        if (own ? id !== message.deliveryId : entry.state === "failed" || entry.submittedAfterLine === null) continue;
        if (own || (message.line > entry.submittedAfterLine && sameWords(entry, message))) {
          settledRows.add(rowID);
          settledRows.add(message.id);
          removePending(id, true);
          break;
        }
      }
    }
    pairHeld(messages);
    heldQueue.reconcile(messages);
  }

  async function stop() {
    try { await hookPost(computer, "/v1/keys", { target, keys: ["Escape"] }); notice.textContent = ""; }
    catch (error) { notice.textContent = (error && error.message) || "Stop failed"; }
  }

  // ---- footer: icon buttons, worded selectors, mic, talk, primary ----
  function iconButton(title, icon) {
    const button = node("button", "pc-icon");
    button.title = title;
    button.append(icon);
    return button;
  }
  // A small worded selector: a label with a chevron, opening its own popover.
  function selectButton(title) {
    const button = node("button", "pc-select");
    button.title = title;
    const label = node("span", "pc-select-label");
    const chevron = node("span", "pc-select-chevron");
    chevron.append(ICON.chevron());
    button.append(label, chevron);
    return { button, label };
  }
  const attachBtn = iconButton("Add attachment", ICON.plus());
  const consoleBtn = onConsole ? iconButton("Console", ICON.console()) : null;
  const agentsBtn = onAgents ? iconButton("Agents", ICON.agents()) : null;
  const workersBtn = onWorkers ? iconButton("Workers", ICON.workers()) : null;
  for (const low of [consoleBtn, agentsBtn, workersBtn]) low?.classList.add("pc-low"); // fold away first in a very narrow pane
  const workerBadge = node("span", "pc-badge"); workerBadge.hidden = true;
  if (workersBtn) workersBtn.append(workerBadge);
  const permissionSelect = selectButton("Permission mode");
  const modelSelect = selectButton("Model");
  const modelPlain = node("span", "pc-select-plain", name);
  const effortSelect = selectButton("Effort");
  effortSelect.button.hidden = true;
  const extrasBtn = node("button", "pc-ring-btn");
  extrasBtn.title = "Context and settings";
  extrasBtn.hidden = true;
  const spacer = node("div", "pc-spacer");
  const micBtn = onDictate ? iconButton("Dictate message", ICON.mic()) : null;
  const talkBtn = onTalk ? node("button", "pc-talk") : null;
  if (talkBtn) { talkBtn.title = "Talk"; talkBtn.append(ICON.waveform(22)); }
  const primaryBtn = node("button", "pc-primary");
  footer.append(attachBtn);
  if (consoleBtn) footer.append(consoleBtn);
  if (agentsBtn) footer.append(agentsBtn);
  if (workersBtn) footer.append(workersBtn);
  footer.append(spacer, permissionSelect.button);
  footer.append(supportsPicker ? modelSelect.button : modelPlain);
  footer.append(effortSelect.button, extrasBtn);
  if (micBtn) footer.append(micBtn);
  if (talkBtn) footer.append(talkBtn);
  footer.append(primaryBtn, fileInput);

  attachBtn.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => { addFiles(fileInput.files); fileInput.value = ""; });
  if (consoleBtn) consoleBtn.addEventListener("click", () => onConsole());
  if (agentsBtn) agentsBtn.addEventListener("click", () => onAgents());
  if (workersBtn) workersBtn.addEventListener("click", () => onWorkers());
  if (micBtn) micBtn.addEventListener("click", () => onDictate());
  if (talkBtn) talkBtn.addEventListener("click", () => onTalk());
  permissionSelect.button.addEventListener("click", (event) => { event.stopPropagation(); openPopover(permissionSelect.button, drawModes); });
  modelSelect.button.addEventListener("click", (event) => { event.stopPropagation(); openModelsMenu(modelSelect.button); });
  effortSelect.button.addEventListener("click", (event) => { event.stopPropagation(); openPopover(effortSelect.button, drawEfforts); });
  extrasBtn.addEventListener("click", (event) => { event.stopPropagation(); openPopover(extrasBtn, drawExtras); });
  // Sending empties the box and turns this button into Stop: the second click of a double click is not meant for it.
  primaryBtn.addEventListener("click", (event) => { if (!working || hasDraft()) send(); else if (event.detail < 2) stop(); });
  primaryBtn.addEventListener("contextmenu", offerAfterTurn);

  function buildRing(percent) {
    if (percent === null) return null;
    const radius = 9, circ = 2 * Math.PI * radius;
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "pc-ring");
    svg.setAttribute("width", "22"); svg.setAttribute("height", "22"); svg.setAttribute("viewBox", "0 0 24 24");
    for (const [cls, dash] of [["pc-ring-bg", null], ["pc-ring-fg", circ * (1 - percent / 100)]]) {
      const circle = document.createElementNS(SVG_NS, "circle");
      circle.setAttribute("class", cls);
      circle.setAttribute("cx", "12"); circle.setAttribute("cy", "12"); circle.setAttribute("r", String(radius));
      if (dash !== null) { circle.setAttribute("stroke-dasharray", String(circ)); circle.setAttribute("stroke-dashoffset", String(dash)); circle.setAttribute("transform", "rotate(-90 12 12)"); }
      svg.append(circle);
    }
    return svg;
  }

  /** The chosen model row from the loaded catalogue, when there is one. */
  function chosenModel() {
    return (modelCache && modelCache.find((m) => m.id === currentModel)) || null;
  }

  /** Whether this harness lets the popover toggle Fast. */
  function fastAvailable() {
    const settings = status.capabilities && status.capabilities.settings;
    return source === "claude" && !!(settings && settings.fast);
  }

  /** The chosen model's effort: the last pick, its default, or "" for none. */
  function currentEffortLevel() {
    const chosen = chosenModel();
    const levels = chosen && takesEffort ? effortLevels(chosen) : [];
    if (!levels.length) return "";
    if (currentEffort && levels.includes(currentEffort)) return currentEffort;
    return chosen.defaultEffort || levels[0];
  }

  /** Worded footer labels, refreshed with status and after each switch. */
  function updateSelectors() {
    const modes = Array.isArray(status.permissionModes) ? status.permissionModes : [];
    permissionSelect.button.hidden = modes.length === 0;
    permissionSelect.label.textContent = permissionModeLabel(status.permissionMode);
    permissionSelect.label.classList.toggle("warn", status.permissionMode === "bypassPermissions" || status.permissionMode === "auto");
    if (supportsPicker) modelSelect.label.textContent = modelTitle(chosenModel() || (currentModel ? { id: currentModel } : null), source);
    const chosen = chosenModel();
    const levels = chosen && takesEffort ? effortLevels(chosen) : [];
    effortSelect.button.hidden = levels.length === 0;
    effortSelect.label.textContent = currentEffortLevel();
  }

  /** The tiny ring button: the context ring, else the Fast settings glyph. Redrawn only when it changes. */
  let extrasShown = "";
  function renderExtras() {
    const percent = contextPercent(status);
    const show = percent !== null || fastAvailable();
    extrasBtn.hidden = !show;
    if (!show || extrasShown === String(percent)) return;
    extrasShown = String(percent);
    extrasBtn.replaceChildren(percent !== null ? buildRing(percent) : ICON.sliders());
    extrasBtn.title = percent !== null ? `${Math.round(percent)}% of context used` : "Fast mode";
  }

  let primaryShown = "";
  function updatePrimary() {
    const draft = hasDraft();
    const stops = working && !draft;
    primaryBtn.disabled = !stops && (!draft || submitting || attachments.some(att => !att.base64));
    const shown = stops ? "Stop" : "Send";
    if (shown === primaryShown) return; // every key and status frame asks; the icon changes only with the action
    primaryShown = shown;
    primaryBtn.classList.toggle("stop", stops);
    primaryBtn.title = shown;
    primaryBtn.replaceChildren(stops ? ICON.stop() : ICON.up());
  }

  function updateFooter() {
    updatePrimary();
    updateSelectors();
    renderExtras();
    if (workerBadge) {
      const running = counts.workers || 0;
      workerBadge.textContent = String(running);
      workerBadge.hidden = running === 0;
    }
  }

  // ---- background strip ----
  function saveBgOpen() {
    try { localStorage.setItem(bgKey, backgroundOpen ? "open" : "closed"); } catch { /* storage unavailable */ }
  }

  let backgroundShown = "";
  function renderBackground() {
    const next = JSON.stringify([backgroundOpen, backgroundJobs]);
    if (next === backgroundShown) return;
    backgroundShown = next;
    const running = backgroundJobs.length;
    backgroundEl.hidden = running === 0;
    bgCount.textContent = running ? `${running} running` : "";
    bgList.hidden = !(running > 0 && backgroundOpen);
    bgChevron.classList.toggle("open", running > 0 && backgroundOpen);
    bgList.replaceChildren();
    for (const job of backgroundJobs) {
      const row = node("div", "pc-bg-row");
      row.append(node("span", "pc-bg-dot working"));
      const main = node("div", "pc-bg-main");
      main.append(node("div", "pc-bg-label", job.label || "Job"));
      if (job.detail) main.append(node("div", "pc-bg-detail", job.detail));
      row.append(main, node("span", "pc-bg-state", runningFor(job)));
      bgList.append(row);
    }
  }
  const runningFor = (job) => ElapsedTime.text(Math.max(0, Math.trunc((Date.now() - Date.parse(job.startedAt)) / 1000)) || 0);
  // Only the times move between most updates; they are written in place, so an open list keeps its rows.
  const bgTick = setInterval(() => {
    if (backgroundEl.hidden || bgList.hidden) return;
    const times = bgList.querySelectorAll(".pc-bg-state");
    backgroundJobs.forEach((job, index) => {
      const text = runningFor(job);
      if (times[index] && times[index].textContent !== text) times[index].textContent = text;
    });
  }, 1000);
  bgHead.addEventListener("click", () => {
    if (!backgroundJobs.length) return;
    backgroundOpen = !backgroundOpen;
    saveBgOpen();
    renderBackground();
  });

  function updateGhost() {
    const suggestion = typeof status.suggestion === "string" ? status.suggestion : "";
    const show = source === "claude" && !!suggestion && input.value === "" && attachments.length === 0 && !working && ![...pendings.values()].some(entry => !entry.hidden);
    ghostEl.hidden = !show;
    const text = show ? suggestion : "";
    if (ghostEl.dataset.text === text) return;
    ghostEl.dataset.text = text;
    ghostEl.replaceChildren();
    if (show) {
      ghostEl.append(node("span", null, suggestion), node("span", "pc-ghost-hint", "  \u21b5"));
      ghostEl.title = "Use suggestion";
    }
  }
  ghostEl.addEventListener("click", () => {
    if (!ghostEl.dataset.text) return;
    input.value = ghostEl.dataset.text;
    input.focus();
    onInput();
  });

  // ---- popovers ----
  function onOutside(event) { if (popover && !popover.contains(event.target)) closePopover(); }
  function onPopoverKey(event) { if (event.key === "Escape" && popover) { event.stopPropagation(); closePopover(); } }
  let popoverAnchor = null;
  function closePopover() {
    if (!popover) return;
    popover.remove();
    popover = null;
    popoverBuild = null;
    popoverAnchor = null;
    document.removeEventListener("pointerdown", onOutside, true);
    document.removeEventListener("keydown", onPopoverKey, true);
  }
  /** Above the anchor, inside the window. Again after a redraw: the model
   * list arrives after the popover opens and makes it taller. */
  function placePopover() {
    if (!popover || !popoverAnchor) return;
    const rect = popoverAnchor.getBoundingClientRect();
    popover.style.maxHeight = `${Math.max(120, Math.min(360, rect.top - 14))}px`;
    popover.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - popover.offsetWidth - 8))}px`;
    popover.style.top = `${Math.max(8, rect.top - popover.offsetHeight - 6)}px`;
  }
  function openPopover(anchor, build) {
    closePopover();
    const pop = node("div", "pc-popover");
    pop.style.position = "fixed";
    document.body.append(pop);
    popover = pop;
    popoverBuild = build;
    popoverAnchor = anchor;
    build(pop);
    placePopover();
    setTimeout(() => { if (popover === pop) document.addEventListener("pointerdown", onOutside, true); }, 0);
    document.addEventListener("keydown", onPopoverKey, true);
  }

  /** The model list, the current pick marked, or a load state. */
  function drawModels(pop) {
    pop.replaceChildren();
    pop.append(node("div", "pc-pop-head", "Model"));
    if (!modelCache) { pop.append(node("div", "pc-pop-sub", "Loading\u2026")); return; }
    if (!modelCache.length) { pop.append(node("div", "pc-pop-sub", "This computer lists no models.")); return; }
    for (const model of modelCache) {
      const row = node("div", `pc-pop-row${model.id === currentModel ? " selected" : ""}`);
      row.append(node("span", null, modelTitle(model, source)));
      if (model.description) row.append(node("span", "pc-pop-sub", model.description));
      row.addEventListener("click", () => { switchModel(model.id, model.defaultEffort); closePopover(); });
      pop.append(row);
    }
  }

  /** The effort levels the chosen model takes, the current one marked. */
  function drawEfforts(pop) {
    pop.replaceChildren();
    pop.append(node("div", "pc-pop-head", "Effort"));
    const chosen = chosenModel();
    const levels = chosen && takesEffort ? effortLevels(chosen) : [];
    if (!levels.length) { pop.append(node("div", "pc-pop-sub", "This model takes no effort levels.")); return; }
    const active = currentEffortLevel();
    const pills = node("div", "pc-pop-effort");
    for (const level of levels) {
      const pill = node("button", `pc-effort${level === active ? " on" : ""}`, level);
      pill.addEventListener("click", () => { switchModel(chosen.id, level); closePopover(); });
      pills.append(pill);
    }
    pop.append(pills);
  }

  /** The permission modes this session offers. */
  function drawModes(pop) {
    pop.replaceChildren();
    pop.append(node("div", "pc-pop-head", "Permission mode"));
    const modes = Array.isArray(status.permissionModes) ? status.permissionModes : [];
    for (const mode of modes) {
      const row = node("div", `pc-pop-row${mode === status.permissionMode ? " selected" : ""}`);
      row.append(node("span", null, permissionModeLabel(mode)));
      if (mode === "bypassPermissions") row.append(node("span", "pc-pop-sub", "Skips every prompt"));
      row.addEventListener("click", () => { setPermissionMode(mode); closePopover(); });
      pop.append(row);
    }
  }

  /** The context ring and the Fast toggle, under the tiny ring button. */
  function drawExtras(pop) {
    pop.replaceChildren();
    const percent = contextPercent(status);
    if (percent !== null) {
      const row = node("div", "pc-pop-row");
      row.append(buildRing(percent), node("span", "pc-pop-sub", `${Math.round(percent)}% of context used`));
      pop.append(row);
    }
    if (fastAvailable()) {
      const on = !!(status.settingsState && status.settingsState.fast === true);
      const row = node("div", `pc-pop-row${on ? " selected" : ""}`);
      row.append(node("span", null, "Fast mode"), node("span", "pc-pop-sub", on ? "On" : "Off"));
      row.addEventListener("click", () => { toggleFast(); closePopover(); });
      pop.append(row);
    }
  }

  async function openModelsMenu(anchor) {
    openPopover(anchor, drawModels);
    if (supportsPicker && !modelCache) {
      try { modelCache = modelRows(source, await hookGet(computer, "/v1/models", { source })); }
      catch { modelCache = []; }
      if (popover && popoverBuild) { popoverBuild(popover); placePopover(); }
    }
  }

  async function switchModel(argument, effort) {
    notice.textContent = "";
    try {
      await hookPost(computer, "/v1/model", modelBody(target, argument, effort));
      currentModel = argument;
      currentEffort = effort || "";
      updateFooter();
    } catch (error) {
      notice.textContent = (error && error.body && error.body.error) || (error && error.message) || "Model switch failed";
    }
  }

  async function setPermissionMode(mode) {
    notice.textContent = "";
    try {
      await hookPost(computer, "/v1/agents/permission-mode", permissionBody(target, mode));
      status.permissionMode = mode;
      updateFooter();
    } catch (error) {
      notice.textContent = (error && error.body && error.body.error) || (error && error.message) || "Permission mode failed";
    }
  }

  async function toggleFast() {
    const on = !(status.settingsState && status.settingsState.fast === true);
    notice.textContent = "";
    try {
      await hookPost(computer, "/v1/settings", settingsBody(target, { fast: on }));
      status.settingsState = { ...(status.settingsState || {}), fast: on };
      updateFooter();
    } catch (error) {
      notice.textContent = (error && error.body && error.body.error) || (error && error.message) || "Fast mode failed";
    }
  }

  // ---- public API ----
  try {
    const texts = JSON.parse(savedValue(pasteKey, unsavedPastes) ?? "[]");
    if (Array.isArray(texts)) texts.forEach((text, index) => {
      if (typeof text !== "string" || !text) return;
      const previous = enqueueAttempt?.onClose?.[index];
      if (previous?.text === text && previous.base64) attachments.push(previous);
      else addPaste(text);
    });
    if (attachments.length) renderAttachments();
    if (unsavedPastes.has(pasteKey)) savePastes();
  } catch { /* storage unavailable */ }
  if (enqueueAttempt) enqueueAttempt.view = finishEnqueue;
  onInput();
  renderBackground();
  submissionListeners.add(trackSubmission);
  for (const [id, job] of submissions) trackSubmission(id, job);

  return {
    el: wrap,
    focus() { input.focus(); },
    insert(text) {
      const start = input.selectionStart == null ? input.value.length : input.selectionStart;
      const end = input.selectionEnd == null ? start : input.selectionEnd;
      input.value = input.value.slice(0, start) + text + input.value.slice(end);
      const pos = start + String(text).length;
      input.setSelectionRange(pos, pos);
      onInput();
      input.focus();
    },
    /** Add Files as pending attachments, as if picked or dropped on the composer. */
    attach(files) { addFiles(files); input.focus(); },
    setStatus(agentStatus) {
      status = agentStatus || {};
      working = String(status.status || "").toLowerCase() === "working";
      updateFooter();
      updateGhost();
    },
    setBackground(jobs) {
      backgroundJobs = Array.isArray(jobs) ? jobs.filter((job) => job && job.id) : [];
      renderBackground();
    },
    setCounts(next) {
      counts = { agents: 0, workers: 0, ...(next || {}) };
      updateFooter();
    },
    applyDelivery,
    reconcileTranscript,
    pendingEchoes() {
      return [...pendings].filter(([, entry]) => !entry.hidden).map(([id, entry]) => ({
        id, text: entry.text, images: [], submittedAt: entry.submittedAt, deliveryState: entry.state,
        files: attachmentNames(entry).join(", "),
        waits: !entry.released && !!entry.heldBy, // the agent's own row shows it
      }));
    },
    /** For the bubbles of messages the agent still holds. */
    queued: { actions: heldQueue.agentActions, shown: heldQueue.shown, withdrawn: heldQueue.withdrawn },
    onDelivery(fn) {
      deliveryHandlers.push(fn);
      return () => { deliveryHandlers = deliveryHandlers.filter((f) => f !== fn); };
    },
    destroy() {
      destroyed = true;
      clearInterval(bgTick);
      submissionListeners.delete(trackSubmission);
      if (enqueueAttempt?.view === finishEnqueue) {
        enqueueAttempt.view = null;
        enqueueAttempt.onClose = attachments.filter(a => a.pastedText);
      }
      recall.destroy();
      heldQueue.destroy();
      for (const entry of pendings.values()) if (entry.timer) clearTimeout(entry.timer);
      pendings.clear();
      closePopover();
      wrap.remove();
    },
  };
}
