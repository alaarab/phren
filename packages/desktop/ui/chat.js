import { folderName } from "./shell/folders.js";
import { el as node } from "./dom.js";
import { agentLabel } from "./harness.js";
import { openSwitchAccountSheet } from "./shell/switch-account.js";
import { renderHandoffLinks } from "./shell/handoff-view.js";
import { quotaInteractionPending } from "./shell/quota-warn.js";
// The chat pane: the phone's chat on the desktop. Plain browser ES module.
// Reads the transcript through @phren/desktop-kit (every harness), keeps
// history and older pages, draws interaction cards and the phone's composer.
//
//   openChat(el, computerName, child, opts) -> { close(), focus(), insert(text), attach(files) }
//   opts: { onConsole?(), menu?: [label, run][][] }   // the session tile's switch to its console

import { isShown, watchShown } from "./shown.js";
import {
  readTranscriptFrame, AgentChatHistory, ChatTranscriptPreparation, chatActivityContext, ElapsedTime,
} from "/vendor/kit/index.js";
import { hookPost, hookGet } from "./api.js";
import { createTimelineView } from "./chat/timeline-view.js";
import { createChildView } from "./chat/child-view.js";
import { createFindBar } from "./chat/find-bar.js";
import { chatToMarkdown, downloadText, exportFilename, setExportPane, clearExportPane } from "./chat/markdown-export.js";
import { createLinkWatch, createLinkStrip } from "./chat/link-watch.js";
import { createComposer, contextPercent } from "./chat/composer.js";
import { renderInteractions, renderSideAnswer, renderSudoRequests } from "./chat/cards.js";
import { startDictation, createTalkMode, toast } from "./chat/talk.js";
import { installRememberSelection } from "./chat/knows.js";
import { renderMarkdownInto } from "./chat/markdown.js";
import { projectOf } from "./shell/store.js";
import { muted } from "./shell/muted.js";
import { mutedMark } from "./shell/muted-mark.js";
import { takePrefetched, setChatOpen } from "./shell/transcript-prefetch.js";
import { countOf } from "./text.js";

function providerLetter(source) {
  return agentLabel(source).charAt(0).toUpperCase();
}
// Status ring colour: working lavender, blocked/waiting amber, else muted.
function statusColor(status) {
  const s = String(status || "").toLowerCase();
  if (s === "working") return "var(--working)";
  if (s === "blocked" || s === "waiting") return "var(--waiting)";
  return "var(--done)";
}
function firstLine(text) {
  const line = String(text || "").split("\n")[0];
  return line.length > 80 ? `${line.slice(0, 79)}\u2026` : line;
}
/** Copy the agent's own session id and say so; the chat menu and the tab menu share it. */
export async function copySessionIdToClipboard(id) {
  try {
    await navigator.clipboard.writeText(id);
    toast("Copied session id");
  } catch { toast("Could not copy to the clipboard", { tone: "danger" }); }
}

function ensureStyle() {
  if (document.getElementById("chat-style")) return;
  const link = document.createElement("link");
  link.id = "chat-style";
  link.rel = "stylesheet";
  link.href = new URL("./chat/chat.css", import.meta.url).href;
  document.head.appendChild(link);
}

/**
 * Open a chat view for one session.
 * @param {HTMLElement} el container to fill and own
 * @param {string} computerName Hook computer name
 * @param {{title?:string,label?:string,cwd?:string,branch?:string,agentStatus?:string,target?:object}} child overview row
 * @param {{onConsole?:Function, menu?:[string,Function][][]}} opts `menu`: more groups for the chat's menu
 * @returns {{close:()=>void, focus:()=>void, insert:(text:string)=>void, attach:(files:FileList|File[])=>void}}
 */
export function openChat(el, computerName, child, opts = {}) {
  ensureStyle();
  opts.onInteractions?.(true);
  const target = (child && child.target) || {};
  const source = String(target.source || "").toLowerCase();
  const provider = agentLabel(source);
  const qs = new URLSearchParams(target).toString();

  el.classList.add("chat-pane");
  el.replaceChildren();

  // ---- header: one calm line, like the Codex app ----
  const ring = node("div", "chat-ring"); // hidden; keeps the status colour wiring
  const dot = node("div", "chat-status-dot");
  const title = node("div", "chat-title", (child && (child.title || child.label)) || provider);
  const where = [folderName(child && child.cwd), child && child.branch, computerName].filter(Boolean).join(" \u00b7 ");
  title.title = `${where ? `${where}\n` : ""}Double-click to rename`;
  title.addEventListener("dblclick", startRename);
  const muteKey = `${computerName}/${child && child.id}`;
  const mutedBell = mutedMark("chat-muted");
  const sub = node("div", "chat-sub");
  sub.append(node("span", "chat-project", folderName(child && child.cwd)));
  sub.append(node("span", "chat-branch", (child && child.branch) || ""));
  sub.append(node("span", "chat-computer", computerName));
  const more = node("button", "chat-more", "⋯");
  more.type = "button";
  more.title = "Chat menu";
  more.setAttribute("aria-haspopup", "menu");
  more.setAttribute("aria-expanded", "false");
  const menu = node("div", "chat-menu");
  menu.setAttribute("role", "menu");
  menu.hidden = true;
  const menuItem = (label, run) => {
    const item = node("button", null, label);
    item.type = "button";
    item.setAttribute("role", "menuitem");
    item.addEventListener("click", () => { closeMenu(); run(); });
    return item;
  };
  // A Claude chat's first item: the same conversation on another Claude account (shell/switch-account.js).
  if (source === "claude") {
    const switchItem = menuItem("Switch account\u2026", () => void openSwitchAccountSheet({ computer: computerName, child, returnFocus: more }));
    switchItem.dataset.action = "switch-account";
    menu.append(switchItem);
  }
  menu.append(
    menuItem("Rename", () => startRename()),
    menuItem("Copy as Markdown", () => copyMarkdown()),
    menuItem("Save as Markdown\u2026", () => saveMarkdown()),
  );
  // The harness's own conversation id (what `claude --resume` takes); the item is absent when the row has none.
  const agentSessionId = String(target.session || "").trim();
  if (agentSessionId) menu.append(menuItem("Copy session id", () => copySessionId()));
  // Mute notifications for this chat (a per-viewer preference, shell/muted.js); the label follows the state.
  const muteItem = menuItem("Mute notifications", () => muted.toggle(muteKey));
  muteItem.dataset.action = "mute";
  const showMuted = () => {
    const on = muted.has(muteKey);
    muteItem.textContent = on ? "Unmute notifications" : "Mute notifications";
    mutedBell.hidden = !on;
  };
  const stopMuted = muted.subscribe(showMuted);
  showMuted();
  menu.append(muteItem);
  for (const group of opts.menu ?? []) {
    const line = node("div", "chat-menu-line");
    line.setAttribute("role", "separator");
    menu.append(line, ...group.map(([label, run]) => menuItem(label, run)));
  }
  const moreWrap = node("div", "chat-more-wrap");
  moreWrap.append(more, menu);
  function closeMenu() {
    menu.hidden = true;
    more.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", onMenuOutside, true);
    document.removeEventListener("keydown", onMenuKey, true);
  }
  function onMenuOutside(ev) { if (!moreWrap.contains(ev.target)) closeMenu(); }
  function onMenuKey(ev) { if (ev.key === "Escape") { ev.stopPropagation(); closeMenu(); more.focus(); } }
  more.addEventListener("click", () => {
    if (!menu.hidden) { closeMenu(); return; }
    menu.hidden = false;
    // Near the right edge (a narrow window) the menu opens leftwards instead of off screen.
    menu.classList.toggle("end", moreWrap.getBoundingClientRect().left + menu.offsetWidth > document.documentElement.clientWidth - 8);
    more.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", onMenuOutside, true);
    document.addEventListener("keydown", onMenuKey, true);
    menu.querySelector("button")?.focus();
  });
  const contextRing = node("div", "chat-context-ring");
  const trailing = node("div", "chat-trailing");
  trailing.append(contextRing);
  const header = node("div", "chat-header");
  header.append(ring, dot, title, mutedBell, sub, moreWrap, trailing);

  const handoffs = node("div", "chat-handoffs");
  const view = document.defaultView;
  let overviewRow = child;
  let seenFrame = 0;
  let sentCompletion;
  const updateOverview = (row) => {
    overviewRow = row;
    renderHandoffLinks(handoffs, computerName, row);
    checkSeen();
  };
  renderHandoffLinks(handoffs, computerName, child);
  const notice = node("div", "chat-notice");

  // ---- interaction cards ----
  const sideArea = node("div", "chat-side");
  const cardsArea = node("div", "chat-cards");
  const sudoArea = node("div", "chat-sudo");
  const interactions = node("div", "chat-interactions");
  interactions.append(sideArea, cardsArea, sudoArea);

  // Draft delivery can consult the transcript cursor as the composer mounts.
  let history = new AgentChatHistory();
  let backlogLoaded = false;

  // ---- composer ----
  const composer = createComposer({
    computer: computerName, target, provider: source, branch: child && child.branch, project: projectOf(child),
    onConsole: typeof opts.onConsole === "function" ? opts.onConsole : undefined,
    onAgents: () => openWork("agents"),
    onWorkers: () => openWork("workers"),
    onDictate: () => toggleDictation(),
    onTalk: () => toggleTalk(),
    submissionCursor: () => backlogLoaded ? Math.max(history.totalLines - 1, ...history.messages.map(message => message.line)) : null,
  });

  // ---- voice: dictation into the composer, and talk mode with spoken replies ----
  let dictation = null;
  function toggleDictation() {
    if (dictation) { dictation.stop(); dictation = null; return; }
    dictation = startDictation({
      computer: computerName,
      onText: (_partial, final) => { if (final) composer.insert(`${final} `); },
      onEnd: () => { dictation = null; },
    });
  }
  let talk = null;
  let talkReplyLine = -1;
  function toggleTalk() {
    if (talk) { talk.stop(); talk = null; return; }
    talkReplyLine = lastAssistantLine();
    talk = createTalkMode({
      computer: computerName, target, provider: source, branch: child && child.branch,
      send: (text) => hookPost(computerName, "/v1/prompt", { target, text, deliveryId: crypto.randomUUID() }),
      onState: (state) => { if (state === "off") talk = null; },
    });
    talk.start();
  }
  function lastAssistantLine() {
    for (let i = history.messages.length - 1; i >= 0; i--) if (history.messages[i].role === "assistant") return history.messages[i].line;
    return -1;
  }
  /** When a turn ends in talk mode, speak the reply the agent wrote since the last one. */
  function feedTalkReply() {
    if (!talk) return;
    const replies = history.messages.filter((m) => m.role === "assistant" && !m.isNarration && m.line > talkReplyLine);
    if (!replies.length) return;
    talkReplyLine = replies[replies.length - 1].line;
    talk.feedReply(replies.map((m) => m.text).join("\n\n"));
  }
  const quotaHost = node("div", "chat-quota-host");
  const linkStripHost = node("div", "chat-link-host");
  const composerHost = node("div", "chat-composer");
  composerHost.append(composer.el);

  // ---- timeline ----
  const timelineEl = node("div", "chat-timeline");
  const timeline = createTimelineView(timelineEl, {
    computer: computerName, target, source,
    openFile: typeof opts.openFile === "function" ? opts.openFile : undefined,
    openSubagent: (entry) => openSubagentCard(entry),
    insert: (text) => composer.insert(text),
    queued: composer.queued,
    hasOlder: () => !!history.hasMore && backlogLoaded,
    loadOlder: () => loadOlder(),
    hasNewer: () => history.hasNewer,
    loadLatest() {
      if (!history.hasNewer || !backlogLoaded) return;
      // Replace the socket without a resume cursor. Messages that arrived
      // during historical browsing were outside the retained window.
      backlogLoaded = false;
      olderLoad = null;
      transcriptSocket.retry();
    },
  });

  // ---- "Remember this" on a selection ----
  const knowsProject = projectOf(child);
  const rememberSelection = installRememberSelection(timelineEl, {
    computer: computerName, project: knowsProject,
  });

  const error = node("div", "chat-error");
  el.append(header, handoffs, notice, timelineEl, interactions, linkStripHost, quotaHost, composerHost, error);

  // ⌘F / Ctrl+F inside this pane searches its conversation (chat/find-bar.js).
  const find = createFindBar({
    pane: el, root: timelineEl, before: timelineEl,
    focusComposer: () => composer.focus(),
    partial: () => !!history.hasMore || !!timeline.isFolded?.(),
  });

  // ---- state ----
  const preparation = new ChatTranscriptPreparation();
  let preview = null;
  let agentStatus = {};
  let harnessVerb = null;
  let agentsTree = [];
  let cardsHandle = null;
  let cardsSignature = null;
  let sideHandle = null;
  let sudoHandle = null;
  let sudoSignature = null;
  let workPopover = null; // the list a button in the chat's box opens: { el, kind, drawn, times }
  const drafts = new Map(); // helper id -> the message typed for it and not sent: its box comes and goes with the lists
  let workPane = null; // the same lists on the agent's Helpers tab, both kinds under each other
  const workViews = () => [workPopover, workPane].filter(Boolean);
  let childView = null;
  let childTrail = []; // the children opened before this one: a subagent can open its own
  let workNeedsNewer = false;
  let workMessagesTimer = null;
  let workMessagesLoad = null;
  let olderLoad = null;
  let lastSubagentsAt = 0;
  // The Hook has no subagent push: poll every 3 s while the tree changes,
  // doubling to 30 s while it stays the same, and back to 3 s when the
  // agent starts or stops working or the work popover is open.
  let subagentsInterval = 3000;
  let lastSubagentsJson = "";
  // A fetch skipped while the chat was off screen runs when it comes back.
  let subagentsSkipped = false;
  let lastSudoAt = 0;
  let sudoRead = 0;
  let subagentsRead = 0;
  let closed = false;

  composer.onDelivery(render);

  // ---- colour from the overview row until a status frame arrives ----
  applyStatusColor((child && child.agentStatus) || "");

  // ---- rendering ----
  function activityContext() {
    const status = String(agentStatus.status || "").toLowerCase();
    const waiting = status === "blocked" || status === "waiting" || !!agentStatus.pendingApproval
      || (Array.isArray(agentStatus.pendingQuestions) && agentStatus.pendingQuestions.length > 0)
      || !!agentStatus.passwordPrompt || !!agentStatus.terminalPrompt;
    return chatActivityContext({
      busy: status === "working",
      waiting,
      harnessVerb,
      workingDirectory: (child && child.cwd) || null,
      pendingEchoes: composer.pendingEchoes(),
    });
  }

  function composerJobs() {
    // Only what runs now: a finished one has its result on its own card in the chat.
    return preparation.jobs.filter((job) => job.state?.kind === "running").map((job) => ({
      id: job.id, label: job.title, startedAt: job.startedAt,
      detail: job.worker ? `via ${job.worker}` : firstLine(job.command),
    }));
  }

  function render() {
    if (closed) return;
    const stick = timeline.isAtBottom();
    preparation.update(history.messages, activityContext());
    timeline.render(preparation, preview);
    composer.setBackground(composerJobs());
    if (stick) timeline.scrollToBottom();
    if (history.messages.length > 0) markRendered();
    checkSeen();
  }

  function checkSeen() {
    if (closed || !view || seenFrame || !overviewRow?.completion?.entry) return;
    seenFrame = view.requestAnimationFrame(() => {
      seenFrame = 0;
      const { completion, seenCompletion, target: live } = overviewRow ?? {};
      if (closed || !completion?.entry || completion.id === sentCompletion
        || !document.hasFocus() || document.hidden || !isShown(el) || history.hasNewer
        || !target.session || live?.session !== target.session || live?.pane !== target.pane
        || live?.source !== target.source || live?.server !== target.server || !timeline.showsMessage(completion.entry)) return;
      sentCompletion = completion.id;
      if (completion.id === seenCompletion) return;
      void hookPost(computerName, "/v1/sessions/seen", {
        server: target.server, pane: target.pane, completion: completion.id,
      }).catch(() => { /* The sidebar still offers Mark seen. */ });
    });
  }

  // click -> first transcript paint, as a performance measure (read it with
  // performance.getEntriesByName("phren:click-to-transcript")).
  let measured = false;
  function markRendered() {
    if (measured) return;
    measured = true;
    try {
      performance.measure("phren:click-to-transcript", { start: performance.getEntriesByName("phren:chat-click").pop()?.startTime });
    } catch { /* no click mark (opened another way) */ }
  }

  function setNotice(text) {
    notice.textContent = text || "";
  }

  // ---- transcript frames ----
  // The Hook's own frames always name their source and line; the test fake and
  // older Hooks may omit them, so fill them in before the kit reads the frame.
  function normalizeFrame(frame) {
    if (!frame || typeof frame !== "object") return frame;
    const out = { ...frame };
    if (out.source === undefined) out.source = source;
    if (Array.isArray(out.entries)) {
      let missing = false;
      for (const entry of out.entries) if (entry && typeof entry === "object" && entry.line === undefined) { missing = true; break; }
      if (missing) out.entries = out.entries.map((entry, index) =>
        entry && typeof entry === "object" && entry.line === undefined ? { ...entry, line: index } : entry);
    }
    return out;
  }

  function readFrame(frame) {
    try { return readTranscriptFrame(normalizeFrame(frame), String((frame && frame.source) || source)); }
    catch { return null; }
  }

  function onTranscript(frame) {
    const type = frame && frame.type;
    if (type === "side-answer") { renderSide(frame); return; }
    if (type === "delivery") { composer.applyDelivery(frame); return; }
    const read = readFrame(frame);
    if (!read) return;
    if (read.activityVerb) harnessVerb = read.activityVerb;
    if (read.updatesPreview) preview = read.preview;
    if (read.kind === "preview") { render(); return; }
    if (read.kind === "backlog" && !backlogLoaded && history.hasNewer) history = new AgentChatHistory();
    // receive() can replace the retained window in place, even at the same cursor.
    const before = history.startLine;
    history.receive(read);
    if (read.replacesConversation || history.startLine !== before) olderLoad = null;
    if (read.kind === "backlog") backlogLoaded = true;
    composer.reconcileTranscript(history.messages, (id) => history.acknowledgementID(id));
    render();
  }

  // ---- status ----
  function onStatus(frame) {
    const next = frame && frame.agentStatus ? frame.agentStatus
      : frame && frame.type === "agentStatus" ? frame : null;
    if (!next) return;
    // Most frames repeat the last one: only the polls they pace still run. Compared with the object
    // the composer holds, so a mode it set ahead of the Hook is still put right by the next frame.
    if (JSON.stringify(next) === JSON.stringify(agentStatus)) {
      maybeFetchSudo();
      maybeFetchSubagents();
      checkSeen();
      return;
    }
    const finished = agentStatus.status === "working" && next.status !== "working";
    if (next.status !== agentStatus.status) subagentsInterval = 3000;
    agentStatus = next;
    if (finished) feedTalkReply();
    applyStatusColor(next.status);
    composer.setStatus(agentStatus);
    updateContextRing();
    renderCards();
    opts.onInteractions?.(quotaInteractionPending(agentStatus));
    maybeFetchSudo();
    maybeFetchSubagents();
    render();
  }

  function applyStatusColor(status) {
    const color = statusColor(status);
    ring.style.borderColor = color;
    ring.style.color = color;
    dot.style.background = color;
  }

  let ringPercent;
  function updateContextRing() {
    const percent = contextPercent(agentStatus);
    if (percent === ringPercent) return;
    ringPercent = percent;
    contextRing.replaceChildren();
    contextRing.hidden = percent === null;
    if (percent === null) return;
    contextRing.title = `${Math.round(percent)}% of context used`;
    contextRing.append(buildRing(percent));
  }

  function buildRing(percent) {
    const NS = "http://www.w3.org/2000/svg";
    const radius = 9, circ = 2 * Math.PI * radius;
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("width", "20"); svg.setAttribute("height", "20"); svg.setAttribute("viewBox", "0 0 24 24");
    for (const [stroke, dash] of [["var(--border-strong)", null], ["var(--accent)", circ * (1 - percent / 100)]]) {
      const circle = document.createElementNS(NS, "circle");
      circle.setAttribute("cx", "12"); circle.setAttribute("cy", "12"); circle.setAttribute("r", String(radius));
      circle.setAttribute("fill", "none"); circle.setAttribute("stroke", stroke); circle.setAttribute("stroke-width", "2");
      if (dash !== null) {
        circle.setAttribute("stroke-dasharray", String(circ));
        circle.setAttribute("stroke-dashoffset", String(dash));
        circle.setAttribute("transform", "rotate(-90 12 12)");
      }
      svg.append(circle);
    }
    return svg;
  }

  // ---- interaction cards ----
  function updateInteractionsFrame() {
    const has = cardsArea.childElementCount > 0 || sideArea.childElementCount > 0 || sudoArea.childElementCount > 0;
    interactions.classList.toggle("has-cards", has);
  }

  // The status fields renderInteractions reads to build its cards. A status
  // frame arrives about every 1.5 s, so rebuilding identical cards would wipe
  // an answer the owner is typing into a question or password card.
  function cardsSignatureOf(status) {
    const s = status || {};
    const approval = s.pendingApproval;
    return JSON.stringify({
      computer: computerName,
      target,
      approval: approval ? {
        actionId: approval.actionId, toolName: approval.toolName, message: approval.message,
        title: approval.title, choice: approval.choice, request: approval.request,
        details: approval.details, options: approval.options,
      } : null,
      questions: (Array.isArray(s.pendingQuestions) ? s.pendingQuestions : []).map((prompt) => ({
        id: prompt && (prompt.toolUseId ?? prompt.id),
        questions: prompt && prompt.questions,
      })),
      terminalQuestions: s.terminalPrompt?.questions,
      password: !!s.passwordPrompt,
    });
  }

  function renderCards() {
    const signature = cardsSignatureOf(agentStatus);
    if (signature === cardsSignature) return;
    cardsSignature = signature;
    cardsHandle?.destroy?.();
    cardsHandle = renderInteractions(cardsArea, agentStatus, {
      computer: computerName, target, onAnswered: () => maybeFetchSudo(true),
    });
    updateInteractionsFrame();
  }

  function renderSide(frame) {
    sideHandle?.destroy?.();
    sideHandle = renderSideAnswer(sideArea, frame, { computer: computerName, target });
    updateInteractionsFrame();
  }

  // The sudo poll runs every 3 s; only its content decides the cards, so an
  // unchanged set must not rebuild a card the owner is typing into.
  function sudoSignatureOf(requests) {
    return JSON.stringify((Array.isArray(requests) ? requests : []).map((request) => request && {
      id: request.id, computer: request.computer, command: request.command, user: request.user,
      cwd: request.cwd, session: request.session, expiresAt: request.expiresAt,
    }));
  }

  function renderSudo(requests) {
    const signature = sudoSignatureOf(requests);
    if (signature === sudoSignature) return;
    sudoSignature = signature;
    sudoHandle?.destroy?.();
    sudoHandle = renderSudoRequests(sudoArea, requests, { computer: computerName, onAnswered: () => maybeFetchSudo(true) });
    updateInteractionsFrame();
  }

  function maybeFetchSudo(force = false) {
    const status = String(agentStatus.status || "").toLowerCase();
    const pending = !!agentStatus.pendingApproval || !!agentStatus.passwordPrompt
      || status === "waiting" || status === "blocked";
    // A card on screen keeps being checked: a request answered elsewhere ends with the agent working again.
    if (!force && ((!pending && !sudoArea.childElementCount) || Date.now() - lastSudoAt < 3000)) return;
    lastSudoAt = Date.now();
    const read = ++sudoRead;
    hookGet(computerName, "/v1/sudo").then((res) => {
      if (closed || read !== sudoRead) return; // the chat closed, or a later read is the current one
      renderSudo(Array.isArray(res && res.requests) ? res.requests : []);
    }).catch(() => {});
  }

  // ---- subagents and workers ----
  function flattenWork(nodes, depth = 0, out = []) {
    for (const agent of Array.isArray(nodes) ? nodes : []) {
      if (!agent || typeof agent !== "object") continue;
      out.push({ agent, depth });
      if (Array.isArray(agent.children) && agent.children.length) flattenWork(agent.children, depth + 1, out);
    }
    return out;
  }
  function isWorker(agent) {
    return !!agent.fanout || !!agent.computer || String(agent.callId || "").startsWith("fanout:");
  }
  function workMembers(nodes, worker) {
    return flattenWork(nodes).filter(({ agent }) => isWorker(agent) === worker);
  }
  function countWork(nodes) {
    let agents = 0, workers = 0;
    for (const { agent } of flattenWork(nodes)) { if (isWorker(agent)) workers++; else agents++; }
    return { agents, workers };
  }
  function workTitle(agent) {
    const raw = agent.worktreeName || agent.path || agent.model || "Agent";
    // A Codex agent is named by a path, a Claude one by a sentence that may hold a slash.
    return /^\S*[\\/]\S*$/.test(String(raw)) ? folderName(raw) : String(raw);
  }
  function workStateClass(agent) {
    if (agent.failed) return "failed";
    const state = String(agent.state || "").toLowerCase();
    return state === "running" || state === "completed" ? state : "muted";
  }
  function workStateText(agent) {
    return agent.failed ? "failed" : String(agent.state || "unavailable");
  }
  function workElapsed(agent) {
    const start = agent.startedAt ? Date.parse(agent.startedAt) : NaN;
    if (Number.isNaN(start)) return "";
    const end = agent.finishedAt ? Date.parse(agent.finishedAt) : Date.now();
    if (Number.isNaN(end)) return "";
    return ` \u00b7 ${ElapsedTime.text((end - start) / 1000)}`;
  }

  // ---- message controls: send into a resumable worker ----------------------
  function newerReason() { return `Needs a newer Phren on ${computerName}`; }
  // A 404 from resume / messages / archive-finished means the Hook predates
  // them; disable the controls with a reason rather than fail again.
  function flagNewer() {
    if (workNeedsNewer) return;
    workNeedsNewer = true;
    for (const view of workViews()) drawWork(view);
    drawChildFoot();
  }
  function canMessage(agent) {
    return !!agent && agent.fanout?.resumable === true && !workNeedsNewer;
  }
  function messageReason(agent) {
    if (workNeedsNewer) return newerReason();
    if (!agent) return "This agent can't be messaged.";
    if (agent.computer) return "This worker runs on another computer.";
    if (!(agent.fanout && agent.fanout.resumable)) return "This agent isn't a resumable worker.";
    return "";
  }
  // Local fan-out workers whose turn finished: the ones archive-finished moves.
  function isFinishedWorker(agent) {
    return isWorker(agent) && !agent.computer && !agent.failed && String(agent.state || "").toLowerCase() === "completed";
  }
  function finishedWorkerIds() {
    return flattenWork(agentsTree).filter(({ agent }) => isFinishedWorker(agent)).map(({ agent }) => agent.id).sort();
  }
  function workAgent(id) {
    const member = flattenWork(agentsTree).find(({ agent }) => agent.id === id);
    return member && member.agent;
  }
  function deliveryLabel(status) {
    if (status === "queued") return "Queued for this worker";
    if (status === "completed") return "Worker finished";
    if (status === "failed") return "Worker continuation failed";
    return "Sent to this worker";
  }
  function messageStatusText(status) {
    if (status === "queued") return "Queued until this worker finishes";
    if (status === "running") return "Continuing this worker";
    if (status === "completed") return "Worker finished";
    if (status === "failed") return "Worker continuation failed";
    return "";
  }
  function messageStatusClass(status) {
    return ["queued", "running", "completed", "failed"].includes(status) ? status : "muted";
  }

  // A helper can have a box in the list and another in its conversation.
  const sending = new Set();
  function syncBoxes(id) {
    const roots = [...workViews().map((view) => view.el), childView?.footer];
    for (const root of roots) for (const box of root?.querySelectorAll(".chat-work-send") ?? []) {
      if (box.dataset.helper === id) box.sync();
    }
  }

  function sendBox(agent, onSend) {
    const box = node("div", "chat-work-send");
    const row = node("div", "chat-work-send-row");
    const input = node("input", "chat-work-input");
    input.type = "text";
    input.placeholder = `Send to ${agent ? workTitle(agent) : "agent"}`;
    input.maxLength = 32768;
    box.dataset.helper = agent.id;
    input.addEventListener("input", () => {
      if (input.value) drafts.set(agent.id, input.value);
      else drafts.delete(agent.id);
      syncBoxes(agent.id);
    });
    const button = node("button", "chat-work-send-btn", "Send");
    button.type = "button";
    const note = node("div", "chat-work-note");
    input.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); submit(); } });
    // Typing must not open the transcript behind the box.
    box.addEventListener("click", (event) => event.stopPropagation());
    box.sync = () => {
      const value = drafts.get(agent.id) ?? "";
      if (input.value !== value) input.value = value;
      const off = !canMessage(agent);
      input.disabled = off; button.disabled = off || sending.has(agent.id);
      if (off) { const reason = messageReason(agent); input.title = reason; button.title = reason; if (!note.textContent) note.textContent = reason; }
    };
    const submit = () => {
      const draft = input.value;
      const text = draft.trim();
      if (!text || button.disabled || sending.has(agent.id)) return;
      sending.add(agent.id);
      syncBoxes(agent.id);
      note.className = "chat-work-note"; note.textContent = "Sending\u2026";
      onSend(text, (state, message) => {
        note.className = state === "failed" ? "chat-work-note danger" : "chat-work-note";
        note.textContent = message;
        sending.delete(agent.id);
        if (state === "sent" && drafts.get(agent.id) === draft) drafts.delete(agent.id);
        syncBoxes(agent.id);
      });
    };
    button.addEventListener("click", submit);
    row.append(input, button);
    box.append(row, note);
    box.sync();
    return box;
  }

  function sendToChild(agent, text, done) {
    hookPost(computerName, "/v1/subagents/resume", { target, child: agent.id, text }).then((res) => {
      const status = String((res && res.message && res.message.status) || "running").toLowerCase();
      done("sent", deliveryLabel(status));
      if (workMessagesLoad) workMessagesLoad();
    }).catch((err) => {
      if (err && err.status === 404) { done("failed", newerReason()); flagNewer(); return; }
      const reason = (err && err.body && err.body.error) || (err && err.message) || "the Hook refused it.";
      done("failed", `Failed: ${reason}`);
    });
  }

  function startMessagesPoll(childId, list) {
    const load = () => isShown(el) && hookGet(computerName, "/v1/subagents/messages", { ...target, child: childId }).then((res) => {
      renderMessages(list, Array.isArray(res && res.messages) ? res.messages : []);
    }).catch((err) => {
      if (err && err.status === 404) flagNewer();
      // Keep the last thread through a transient read failure.
    });
    workMessagesLoad = load;
    load();
    workMessagesTimer = setInterval(load, 5000);
  }
  function stopMessagesPoll() {
    if (workMessagesTimer) { clearInterval(workMessagesTimer); workMessagesTimer = null; }
    workMessagesLoad = null;
  }
  function renderMessages(list, messages) {
    // Read every 5 s: an unchanged thread keeps its rows, and any text selected in them.
    const shown = JSON.stringify(messages.map((message) => [message.text, message.status]));
    if (list._shown === shown) return;
    list._shown = shown;
    list.replaceChildren();
    for (const message of messages) {
      const row = node("div", "chat-work-message");
      const text = node("div", "chat-work-message-text");
      renderMarkdownInto(text, String(message.text || ""));
      row.append(text, node("div", `chat-work-message-state ${messageStatusClass(message.status)}`, messageStatusText(message.status)));
      list.append(row);
    }
  }

  function maybeFetchSubagents(force = false) {
    if (!isShown(el)) { subagentsSkipped = true; return; }
    const interval = workPopover || (workPane && isShown(workPane.el)) || childView ? 3000 : subagentsInterval;
    if (!force && Date.now() - lastSubagentsAt < interval) return;
    lastSubagentsAt = Date.now();
    const read = ++subagentsRead;
    hookGet(computerName, "/v1/subagents", target).then((res) => {
      if (closed || read !== subagentsRead) return;
      agentsTree = Array.isArray(res && res.agents) ? res.agents : [];
      const json = JSON.stringify(agentsTree);
      if (json === lastSubagentsJson) subagentsInterval = Math.min(30000, subagentsInterval * 2);
      else { subagentsInterval = 3000; lastSubagentsJson = json; }
      composer.setCounts(countWork(agentsTree));
      tellHelpers();
      // Keep a redraw from wiping a message being typed or a "Clear N finished?" waiting for its answer.
      const typing = (view) => !!view.el.querySelector(".chat-work-input:focus, .chat-work-confirm")
        || [...view.el.querySelectorAll(".chat-work-input")].some((field) => field.value);
      updateChild();
      for (const view of workViews()) {
        // The same tree only moves the running times.
        if (view.drawn === json) paintWorkTimes(view);
        else if (!typing(view)) drawWork(view);
        else {
          // A draft can keep the list mounted. Refresh just the destructive action.
          const head = view.el.querySelector(".chat-pop-head");
          const finished = finishedWorkerIds();
          if (head && head.dataset.finished !== JSON.stringify(finished)) {
            syncClear(head, finished);
            view.drawn = null;
          }
        }
      }
    }).catch(() => {});
  }

  function openWork(kind) {
    closeWork();
    const pop = node("div", "chat-popover");
    pop.style.position = "fixed";
    document.body.append(pop);
    workPopover = { el: pop, kind };
    drawWork(workPopover);
    positionPopover(pop, composer.el);
    maybeFetchSubagents(true);
    setTimeout(() => { if (workPopover?.el === pop) document.addEventListener("pointerdown", onWorkOutside, true); }, 0);
    // Leaving the section or pressing Escape closes it too: it floats on the body.
    window.addEventListener("hashchange", closeWork);
    document.addEventListener("keydown", onWorkKey, true);
  }
  function onWorkKey(event) { if (event.key === "Escape" && workPopover) { event.stopPropagation(); closeWork(); } }

  function positionPopover(pop, anchor) {
    const rect = anchor.getBoundingClientRect();
    const width = pop.offsetWidth || 280;
    pop.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
    pop.style.top = `${Math.max(8, rect.top - pop.offsetHeight - 6)}px`;
  }

  function closeWork() {
    if (!workPopover) return;
    workPopover.el.remove();
    workPopover = null;
    document.removeEventListener("pointerdown", onWorkOutside, true);
    window.removeEventListener("hashchange", closeWork);
    document.removeEventListener("keydown", onWorkKey, true);
  }
  function onWorkOutside(event) {
    if (workPopover && !workPopover.el.contains(event.target)) closeWork();
  }

  function drawWork(view) {
    view.drawn = lastSubagentsJson; view.times = [];
    view.el.replaceChildren();
    if (view.kind) { drawWorkKind(view, view.kind, true); return; }
    // The Helpers tab: a kind with nobody in it takes no room.
    const kinds = ["workers", "agents"].filter((kind) => workMembers(agentsTree, kind === "workers").length);
    for (const [index, kind] of kinds.entries()) drawWorkKind(view, kind, index === 0);
    if (!kinds.length) view.el.append(node("div", "chat-work-empty", "This agent has no helpers."));
  }

  function drawWorkKind(view, kind, clear) {
    const members = workMembers(agentsTree, kind === "workers");
    const head = node("div", "chat-pop-head");
    const title = node("div", "chat-pop-title");
    title.append(node("span", null, kind === "workers" ? "Workers" : "Subagents"), node("span", "chat-pop-count", String(members.length)));
    head.append(title);
    if (clear) syncClear(head, finishedWorkerIds());
    const list = node("div", "chat-pop-list");
    if (members.length === 0) {
      list.append(node("div", "chat-work-empty", kind === "workers" ? "No workers running" : "No subagents running"));
    } else {
      for (const member of members) list.append(workRow(member, view));
    }
    view.el.append(head, list);
  }

  function paintWorkTimes(view) { for (const paint of view.times ?? []) paint(); }

  /** Whether this agent has helpers at all: its panel shows their tab only then. */
  let toldHelpers = false;
  function tellHelpers() {
    const has = workMembers(agentsTree, true).length + workMembers(agentsTree, false).length > 0;
    if (has === toldHelpers) return;
    toldHelpers = has;
    opts.onHelpers?.(has);
  }

  /** The lists on the agent's Helpers tab, kept up to date while it is open. */
  function mountHelpers(into) {
    into.classList.add("chat-helpers");
    const view = { el: into };
    workPane = view;
    drawWork(view);
    maybeFetchSubagents(true);
    return { refresh() { maybeFetchSubagents(true); }, close() { if (workPane === view) workPane = null; into.classList.remove("chat-helpers"); into.replaceChildren(); } };
  }

  function syncClear(head, finished) {
    head.dataset.finished = JSON.stringify(finished);
    head.querySelector(".chat-pop-clear")?.remove();
    if (finished.length) head.append(clearControl(finished.length));
  }

  // "Clear finished" behind an inline confirm; archive-finished then re-reads
  // the tree, which drops the archived rows.
  function clearControl(count) {
    const slot = node("div", "chat-pop-clear");
    const action = (label, cls, onClick) => {
      const button = node("button", cls, label);
      button.type = "button";
      button.addEventListener("click", onClick);
      return button;
    };
    const showConfirm = () => {
      const row = node("div", "chat-work-confirm");
      row.append(node("span", null, `Clear ${count} finished?`), action("Clear", "chat-work-clear", run), action("Cancel", "chat-work-cancel", showIdle));
      slot.replaceChildren(row);
      row.querySelector("button").focus();
    };
    const showIdle = () => {
      const idle = action("Clear finished", "chat-work-clear", showConfirm);
      if (workNeedsNewer) { idle.disabled = true; idle.title = newerReason(); }
      slot.replaceChildren(idle);
    };
    const run = () => {
      if (!slot.isConnected) return;
      slot.tabIndex = -1;
      slot.replaceChildren(node("span", "chat-work-note", "Clearing\u2026"));
      slot.focus();
      hookPost(computerName, "/v1/subagents/archive-finished", { target }).then(() => {
        for (const view of workViews()) view.drawn = null; // redraw even when nothing was left to archive
        maybeFetchSubagents(true);
      }).catch((err) => {
        if (err && err.status === 404) { flagNewer(); return; }
        const reason = (err && err.body && err.body.error) || (err && err.message) || "the Hook refused it.";
        slot.replaceChildren(node("span", "chat-work-note danger", `Clear failed: ${reason}`), action("Clear finished", "chat-work-clear", showConfirm));
      });
    };
    showIdle();
    return slot;
  }

  // ---- one child's conversation, in place of this one (chat/child-view.js) ----
  function describeChild(id) {
    const agent = workAgent(id);
    if (!agent) return null;
    const running = String(agent.state || "").toLowerCase() === "running" && !agent.failed;
    return {
      title: workTitle(agent), running, cwd: child && child.cwd,
      sub: [isWorker(agent) ? "Worker" : "Subagent", agentLabel(agent.provider), agent.model, agent.branch].filter(Boolean).join(" \u00b7 "),
      state: `${agent.queued ? "waiting for a slot" : agent.failed && agent.reason ? `failed: ${agent.reason}` : workStateText(agent)}${workElapsed(agent)}`,
      stateClass: workStateClass(agent), elsewhere: agent.computer && agent.computer.name,
    };
  }
  function openChild(id, trail = []) {
    closeWork();
    opts.onOpenHelper?.(); // it opens in this chat: whatever covers the chat makes room
    find.close?.();
    closeChildView();
    childTrail = trail;
    childView = createChildView({
      computer: computerName, target, childId: id, source: String(workAgent(id)?.provider || source).toLowerCase(),
      parentTitle: trail.length ? describeChild(trail.at(-1))?.title || "the agent" : title.textContent,
      connect: connectSocket, readFrame, describe: () => describeChild(id), openFile: typeof opts.openFile === "function" ? opts.openFile : undefined,
      openSubagent: (entry) => openSubagentCard(entry, [...trail, id]),
      onBack: () => (trail.length ? openChild(trail.at(-1), trail.slice(0, -1)) : leaveChild()),
    });
    el.classList.add("has-child");
    timelineEl.after(childView.el);
    drawChildFoot();
    childView.focus();
    maybeFetchSubagents(true);
    clearInterval(childTimer);
    childTimer = setInterval(() => maybeFetchSubagents(), 3000); // the Hook has no push for the agent tree
  }
  let childTimer = null;
  function closeChildView() {
    clearInterval(childTimer);
    stopMessagesPoll();
    childView?.close();
    childView = null;
  }
  function leaveChild() {
    closeChildView();
    el.classList.remove("has-child");
    composer.focus();
  }
  function updateChild() {
    if (!childView) return;
    childView.update();
    const agent = workAgent(childView.childId);
    if (agent && childView.footer._for !== footKey(agent)) drawChildFoot();
  }
  const footKey = (agent) => `${canMessage(agent)}/${isWorker(agent)}`;
  /** Only a worker can be written to; what was sent and how it went stands above the box. */
  function drawChildFoot() {
    if (!childView) return;
    stopMessagesPoll();
    const agent = workAgent(childView.childId);
    const foot = childView.footer;
    foot._for = agent && footKey(agent);
    foot.replaceChildren();
    if (!agent || !isWorker(agent)) return;
    if (canMessage(agent)) {
      const list = node("div", "chat-work-message-list");
      foot.append(list);
      startMessagesPoll(childView.childId, list);
    }
    foot.append(sendBox(agent, (text, done) => sendToChild(agent, text, done)));
  }

  function workRow({ agent, depth }, view) {
    const row = node("div", "chat-work-row");
    row.style.paddingLeft = `${12 + depth * 14}px`;
    const top = node("div", "chat-work-top");
    const main = node("div", "chat-work-main");
    main.append(node("div", "chat-work-title", workTitle(agent)));
    const meta = [agentLabel(agent.provider), agent.branch, agent.computer && agent.computer.name].filter(Boolean).join(" \u00b7 ");
    if (meta) main.append(node("div", "chat-work-sub", meta));
    top.append(node("div", "chat-work-glyph", providerLetter(agent.provider)), main);
    const stateText = () => `${workStateText(agent)}${workElapsed(agent)}`;
    const state = node("div", `chat-work-state ${workStateClass(agent)}`, stateText());
    view.times.push(() => { const text = stateText(); if (state.textContent !== text) state.textContent = text; });
    top.append(state);
    top.tabIndex = 0;
    top.setAttribute("role", "button");
    top.addEventListener("click", () => openChild(agent.id));
    top.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openChild(agent.id); } });
    row.append(top, sendBox(agent, (text, done) => sendToChild(agent, text, done)));
    return row;
  }

  /** Open on an agent's card: its tool call is what the Hook lists the child under. */
  async function openSubagentCard(entry, trail) {
    const callId = entry?.messages?.[0]?.toolCallID;
    const listed = () => flattenWork(agentsTree).find(({ agent }) => callId && agent.callId === callId)?.agent;
    if (!listed()) {
      try { agentsTree = (await hookGet(computerName, "/v1/subagents", target))?.agents || []; } catch { /* the message below */ }
      if (closed) return;
    }
    const agent = listed();
    if (agent) openChild(agent.id, trail);
    else toast("This agent's conversation is not listed any more.");
  }

  // ---- copy or save as Markdown ----
  // An export owns its pages. Reading it never scrolls or evicts live rows.
  const paneAbort = new AbortController();
  let exportRun = null;
  const plural = (n) => countOf(n, "message");
  async function loadAllHistory(signal, progress) {
    const snapshot = (backlogLoaded ? history : new AgentChatHistory()).forExport();
    const fresh = history.hasNewer || !backlogLoaded;
    // The history route clamps a large cursor to the newest page, as in prefetch.
    let before = fresh ? Number.MAX_SAFE_INTEGER : snapshot.startLine;
    for (let more = fresh || snapshot.hasMore; more && !signal.aborted; more = snapshot.hasMore) {
      progress(snapshot.messages.length);
      let read = null;
      try {
        read = readFrame(await hookGet(computerName, "/v1/transcripts/history", { ...target, beforeLine: String(before) }, { signal }));
      } catch { /* preserve the existing partial-export handling for failed reads */ }
      if (!read || (read.hasMore && (!Number.isSafeInteger(read.startLine) || read.startLine < 0 || read.startLine >= before))) {
        if (fresh && before === Number.MAX_SAFE_INTEGER) throw new Error("Missing latest page");
        return { rows: snapshot.messages, failed: true };
      }
      snapshot.receive(read);
      before = read.startLine;
    }
    return { rows: snapshot.messages, failed: false };
  }
  async function exportMarkdown() {
    if (exportRun) { toast("Already exporting\u2026"); return null; }
    const run = new AbortController();
    const stopRun = () => run.abort();
    paneAbort.signal.addEventListener("abort", stopRun);
    exportRun = run;
    let progress = null;
    try {
      const wait = history.hasMore || history.hasNewer || !backlogLoaded;
      if (wait) {
        progress = toast("Loading earlier messages\u2026", { ms: 10 * 60_000 });
        const cancel = node("button", "pt-toast-action", "Cancel");
        cancel.type = "button";
        cancel.addEventListener("click", stopRun);
        progress.el.append(cancel);
      }
      const { rows, failed } = await loadAllHistory(run.signal, (n) => progress?.update(`Loading earlier messages\u2026 ${n}`));
      if (run.signal.aborted || closed) return null;
      const earlierMissing = failed;
      const out = chatToMarkdown(rows, {
        title: title.textContent, project: projectOf(child) || folderName(child && child.cwd),
        computer: computerName, harness: provider, agent: provider, earlierMissing,
      });
      return { ...out, name: exportFilename(out.title), failed, earlierMissing };
    } catch {
      if (!run.signal.aborted && !closed) toast("Could not read the chat history", { tone: "danger" });
      return null;
    } finally {
      paneAbort.signal.removeEventListener("abort", stopRun);
      progress?.();
      exportRun = null;
    }
  }
  const failNote = (out) => out.failed ? `Couldn't load earlier messages; exported ${out.messages}` : null;
  async function copyMarkdown() {
    const out = await exportMarkdown();
    if (!out || closed) return;
    try {
      await navigator.clipboard.writeText(out.markdown);
      toast(failNote(out) || `Copied ${plural(out.messages)}`, out.failed ? { tone: "danger" } : {});
    } catch { toast("Could not copy to the clipboard", { tone: "danger" }); }
  }
  const copySessionId = () => copySessionIdToClipboard(agentSessionId);
  async function saveMarkdown() {
    const out = await exportMarkdown();
    if (!out || closed) return;
    downloadText(out.name, out.markdown);
    toast(failNote(out) || `Saved ${plural(out.messages)} as ${out.name}`, out.failed ? { tone: "danger" } : {});
  }
  const exportHandle = { isUsable: () => el.isConnected && el.getClientRects().length > 0, copy: copyMarkdown, save: saveMarkdown };
  el.addEventListener("focusin", () => setExportPane(exportHandle));
  el.addEventListener("pointerdown", () => setExportPane(exportHandle), true);

  // ---- older pages ----
  /** Load the page before the oldest one; resolves once it is drawn (or at once when there is nothing to load). */
  function loadOlder() {
    // The snapshot's cursor is not usable until the live backlog replaces it.
    if (olderLoad) return olderLoad;
    if (!backlogLoaded || !history.hasMore || history.startLine === null) return Promise.resolve();
    const before = history.startLine, generation = history.generation;
    const request = hookGet(computerName, "/v1/transcripts/history", { ...target, beforeLine: String(before) }, { signal: paneAbort.signal })
      .then((frame) => {
        const read = readFrame(frame);
        if (read && backlogLoaded && olderLoad === request) { history.receive(read, generation); render(); }
      })
      .catch(() => {})
      .finally(() => { if (olderLoad === request) olderLoad = null; });
    olderLoad = request;
    return request;
  }
  timeline.onScrollTop?.(() => { loadOlder(); });

  // ---- rename ----
  function startRename() {
    if (title.dataset.editing) return;
    title.dataset.editing = "1";
    const input = node("input", "chat-rename");
    input.type = "text";
    input.value = title.textContent;
    title.replaceWith(input);
    input.focus();
    input.select();
    const finish = async (save) => {
      input.removeEventListener("keydown", onKey);
      input.removeEventListener("blur", onBlur);
      delete title.dataset.editing;
      const value = input.value.trim();
      input.replaceWith(title);
      if (!save || !value || value === title.textContent) return;
      const previous = title.textContent;
      title.textContent = value;
      try {
        await hookPost(computerName, "/v1/sessions/rename", {
          workspaceId: target.workspace, tabId: target.tab,
          ...(target.pane !== undefined ? { paneId: target.pane } : {}),
          label: value,
        });
        setNotice("");
      } catch (err) {
        title.textContent = previous;
        setNotice(`Rename failed: ${(err && err.message) || "the Hook refused it."}`);
      }
    };
    const onKey = (event) => {
      if (event.key === "Enter") { event.preventDefault(); finish(true); }
      else if (event.key === "Escape") { event.preventDefault(); finish(false); }
    };
    const onBlur = () => finish(true);
    input.addEventListener("keydown", onKey);
    input.addEventListener("blur", onBlur);
  }

  // ---- sockets, reconnecting with backoff ----
  // `link` ({ up, down }) reports whether the socket is really live: the daemon accepts the browser's
  // socket before it reaches the Hook, so "open" alone is not proof. Up = first frame, or open for 5 s.
  function connectSocket(path, onFrame, onOpen, link) {
    const SETTLE_MS = 5000;
    let backoff = 500, timer = null, ws = null, stopped = false, settle = null, live = false;
    const clearSettle = () => { if (settle) { clearTimeout(settle); settle = null; } };
    const url = () => `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/hosts/${encodeURIComponent(computerName)}${path()}`;
    // Drop a socket: its handlers go first, so a late event from it cannot touch the current one.
    const detach = (sock) => {
      if (!sock) return;
      sock.onopen = sock.onmessage = sock.onclose = sock.onerror = null;
      try { sock.close(); } catch { /* already closing */ }
    };
    // Live = a first frame, or still open after the settle window (the status socket may be silent).
    // Only then does the backoff reset and the link count as up: the daemon accepts the browser's
    // socket before it reaches the Hook and closes it ~2 s later when the Hook is unreachable.
    const markLive = (sock) => {
      if (sock !== ws) return;
      clearSettle();
      if (live) return;
      live = true;
      backoff = 500;
      if (link) link.up();
    };
    const open = () => {
      if (stopped) return;
      if (timer) { clearTimeout(timer); timer = null; }
      clearSettle();
      detach(ws);
      live = false;
      const sock = new WebSocket(url());
      ws = sock;
      sock.onopen = () => {
        if (sock !== ws) return;
        if (onOpen) onOpen();
        clearSettle();
        settle = setTimeout(() => { settle = null; markLive(sock); }, SETTLE_MS);
      };
      sock.onmessage = (event) => {
        if (sock !== ws) return;
        markLive(sock);
        let frame; try { frame = JSON.parse(event.data); } catch { return; } onFrame(frame);
      };
      sock.onclose = () => {
        if (sock !== ws) return;
        clearSettle();
        if (stopped) return;
        live = false;
        if (link) link.down();
        if (timer) clearTimeout(timer);
        timer = setTimeout(open, backoff);
        backoff = Math.min(backoff * 2, 5000);
      };
      sock.onerror = () => { if (sock === ws) { try { sock.close(); } catch { /* already closing */ } } };
    };
    open();
    return {
      /** Replace the socket now with the backoff reset (the strip's Retry): exactly one socket stays. */
      retry() {
        if (stopped) return;
        backoff = 500;
        open();
      },
      close() { stopped = true; clearSettle(); if (timer) clearTimeout(timer); timer = null; const sock = ws; ws = null; detach(sock); },
    };
  }

  // A reconnect asks only for what came after the last line held, as the phone does. Without the cursor the
  // Hook starts over with its opening page, and every older page (with the reader's place in it) is gone.
  const resumeCursor = () => {
    if (!backlogLoaded || !history.totalLines) return "";
    const revision = history.revision ? "&revision=" + encodeURIComponent(history.revision) : "";
    return "&afterLine=" + (history.totalLines - 1) + revision;
  };
  const linkStrip = createLinkStrip({ computer: computerName, onRetry: () => { transcriptSocket.retry(); statusSocket.retry(); } });
  linkStripHost.append(linkStrip.el);
  const linkWatch = createLinkWatch({ onView: (view) => linkStrip.update(view) });
  const transcriptSocket = connectSocket(() => `/v1/transcripts?${qs}&sideAnswers=1&deliveries=1${resumeCursor()}`, onTranscript, () => {
    preview = null;
    maybeFetchSubagents(true);
  }, { up: () => linkWatch.up("transcript"), down: () => linkWatch.down("transcript") });
  const statusSocket = connectSocket(() => `/v1/status?${qs}`, onStatus, () => {
    maybeFetchSubagents(true);
    maybeFetchSudo(true);
  }, { up: () => linkWatch.up("status"), down: () => linkWatch.down("status") });

  composer.setCounts({ agents: 0, workers: 0 });
  // A snapshot read ahead while the pointer rested on the row: draw it now;
  // the stream's backlog below replaces it, as it would a fresh load's first page.
  const snapshot = takePrefetched(computerName, child);
  setChatOpen(computerName, child, true);
  const prefetched = snapshot && readFrame(snapshot);
  if (prefetched) history.receive(prefetched);
  render();

  el.addEventListener("scroll", checkSeen, true);
  view?.addEventListener("focus", checkSeen);
  document.addEventListener("visibilitychange", checkSeen);
  const stopWatchingShown = watchShown(el, () => {
    checkSeen();
    if (!subagentsSkipped) return;
    subagentsSkipped = false;
    maybeFetchSubagents(true);
  });

  return {
    /** Append review text (a diff line, a selection) to the draft and focus it, without sending. */
    quotaHost,
    updateOverview,
    insert(text) { composer.insert(text); },
    helpers: mountHelpers,
    hasHelpers: () => toldHelpers,
    /** Add dropped Files to the composer's pending attachments. */
    attach(files) { composer.attach(files); },
    focus() { composer.focus(); },
    close() {
      closed = true;
      if (seenFrame) view?.cancelAnimationFrame(seenFrame);
      el.removeEventListener("scroll", checkSeen, true);
      view?.removeEventListener("focus", checkSeen);
      document.removeEventListener("visibilitychange", checkSeen);
      paneAbort.abort();
      find.destroy();
      closeMenu();
      stopMuted();
      clearExportPane(exportHandle);
      setChatOpen(computerName, child, false);
      stopWatchingShown();
      dictation?.stop(); talk?.stop();
      transcriptSocket.close();
      statusSocket.close();
      linkWatch.destroy();
      closeWork();
      closeChildView();
      rememberSelection.destroy?.();
      cardsHandle?.destroy?.();
      sideHandle?.destroy?.();
      sudoHandle?.destroy?.();
      timeline.destroy?.();
      composer.destroy?.();
      el.replaceChildren();
      el.classList.remove("chat-pane");
    },
  };
}
