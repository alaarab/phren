// One subagent's or worker's conversation, in the chat pane in place of its own: the same timeline,
// with who it is, how it stands and the way back above it. ../chat.js opens and feeds it.
import { AgentChatHistory, ChatTranscriptPreparation, chatActivityContext } from "/vendor/kit/index.js";
import { el as node } from "../dom.js";
import { hookGet } from "../api.js";
import { createFindBar } from "./find-bar.js";
import { createTimelineView } from "./timeline-view.js";

/** Claude's subagents hand their report back through a tool call. Here it is the reply, so draw it as one,
 * and drop the call's "delivered" receipt. `reports` keeps the calls seen, as the receipt can come in a later frame. */
export function reportsAsReplies(frame, reports) {
  if (!Array.isArray(frame?.entries)) return frame;
  const entries = [];
  for (const entry of frame.entries) {
    const content = entry?.raw?.message?.content;
    if (!Array.isArray(content)) { entries.push(entry); continue; }
    const shown = [];
    for (const block of content) {
      if (block?.type === "tool_use" && block.name === "SubagentHandback" && typeof block.input?.message === "string") {
        reports.add(block.id);
        shown.push({ type: "text", text: block.input.message });
      } else if (!(block?.type === "tool_result" && reports.has(block.tool_use_id))) shown.push(block);
    }
    entries.push({ ...entry, raw: { ...entry.raw, message: { ...entry.raw.message, content: shown } } });
  }
  return { ...frame, entries };
}

/**
 * @param {{computer:string, target:object, childId:string, source:string, parentTitle:string,
 *   connect:(path:()=>string, onFrame:(frame:any)=>void)=>{close:()=>void}, readFrame:(frame:any)=>any,
 *   describe:()=>{title:string, sub:string, state:string, stateClass:string, running:boolean, cwd?:string, elsewhere?:string}|null,
 *   openFile?:Function, openSubagent:(entry:any)=>void, onBack:()=>void}} opts
 */
export function createChildView(opts) {
  const { computer, target, childId, source } = opts;
  const root = node("section", "chat-child");
  root.setAttribute("aria-label", "Subagent conversation");
  const head = node("div", "chat-header chat-child-head");
  const back = node("button", "chat-child-back", "\u2190 Back");
  back.type = "button";
  back.title = `Back to ${opts.parentTitle} (Esc)`;
  back.addEventListener("click", () => opts.onBack());
  const dot = node("span", "chat-child-dot");
  const title = node("div", "chat-title chat-child-title");
  const sub = node("div", "chat-child-sub");
  const state = node("div", "chat-work-state");
  head.append(back, dot, title, sub, state);
  const note = node("div", "chat-work-empty", "Loading\u2026");
  note.setAttribute("role", "status");
  const timelineEl = node("div", "chat-timeline");
  const footer = node("div", "chat-child-foot");
  root.append(head, note, timelineEl, footer);
  root.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    opts.onBack();
  });

  const query = { ...target, child: childId };
  const history = new AgentChatHistory();
  const preparation = new ChatTranscriptPreparation();
  const reports = new Set();
  const readFrame = (frame) => opts.readFrame(reportsAsReplies(frame, reports));
  let preview = null, received = false, closed = false, older = null, socket = null, shownRunning = null;

  const timeline = createTimelineView(timelineEl, {
    computer, target: query, source, openFile: opts.openFile, openSubagent: opts.openSubagent,
    hasOlder: () => history.hasMore, loadOlder: () => loadOlder(),
  });
  timeline.onScrollTop(() => { loadOlder(); });

  const find = createFindBar({ pane: root, root: timelineEl, before: timelineEl, focusComposer: () => back.focus(), partial: () => history.hasMore || !!timeline.isFolded?.() });

  function render() {
    const about = opts.describe();
    const stick = timeline.isAtBottom();
    preparation.update(history.messages, chatActivityContext({ busy: !!about?.running, workingDirectory: about?.cwd ?? null }));
    timeline.render(preparation, preview);
    if (stick) timeline.scrollToBottom();
    if (received) say(history.messages.length ? "" : about?.running ? "Nothing written yet." : "It wrote nothing.");
  }
  function say(text) { note.textContent = text; note.hidden = !text; }

  function receive(frame) {
    const read = readFrame(frame);
    if (closed || !read) return;
    if (read.updatesPreview) preview = read.preview;
    if (read.kind !== "preview") {
      history.receive(read);
      if (read.kind === "backlog") received = true;
    }
    render();
  }

  function loadOlder() {
    if (older || !history.hasMore || history.startLine === null) return older;
    const generation = history.generation;
    older = hookGet(computer, "/v1/transcripts/history", { ...query, beforeLine: String(history.startLine) })
      .then((frame) => { const read = readFrame(frame); if (read && !closed) { history.receive(read, generation); render(); } })
      .catch(() => {}).finally(() => { older = null; });
    return older;
  }

  /** Redraw who it is and how it stands, from the newest agent tree. */
  function update() {
    const about = opts.describe();
    const put = (el, text) => { if (el.textContent !== text) el.textContent = text; };
    put(title, about?.title || "Subagent");
    title.title = title.textContent;
    put(sub, about?.sub || "");
    put(state, about?.state || "");
    state.className = `chat-work-state ${about?.stateClass || "muted"}`;
    dot.className = `chat-child-dot ${about?.stateClass || "muted"}`;
    if (about?.elsewhere && !received) { stop(); say(`It runs on ${about.elsewhere}. Open its conversation from the sidebar.`); }
    if (received && about && shownRunning !== about.running) render(); // the line that says it works comes or goes
    shownRunning = about ? about.running : null;
  }
  const clock = setInterval(update, 1000);
  function stop() { socket?.close(); socket = null; }

  update();
  if (!opts.describe()?.elsewhere) {
    socket = opts.connect(() => `/v1/transcripts?${new URLSearchParams(query)}`, receive);
    // The stream only stays silent when the Hook refuses it; this answer says why.
    hookGet(computer, "/v1/subagents/transcript", query).then((frame) => { if (!received) receive(frame); }).catch((error) => {
      if (closed || received) return;
      if (error?.status === 404) stop();
      say(error?.status === 404 ? "This conversation is no longer on the computer." : "Could not read this conversation. Trying again\u2026");
    });
  }

  return {
    el: root, childId, footer, update,
    focus() { back.focus({ preventScroll: true }); },
    close() { closed = true; clearInterval(clock); stop(); find.destroy(); timeline.destroy(); root.remove(); },
  };
}
