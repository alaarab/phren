// A private chat: talking to the owner's own model without a trace. The words
// are in the Hook's small process and in this page's memory, nowhere else: no
// tab, no draft, no localStorage, no link, no notification. That is why it is
// not one of the chats (../chat) but a small window of its own, which goes with
// the chat. Pictures are shown from data: addresses; a large Blob could reach
// the browser's disk.
import { hookPost } from "../api.js";
import { createMarkdownView } from "../chat/markdown.js";
import { el } from "../dom.js";
import { ask } from "./end-session.js";

const RETRY_MS = 2_000;
const MAX_FILES = 8;
const MAX_FILES_BYTES = 8 * 1024 * 1024; // together; one request carries them all
export const PRIVATE_MARK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';

/** What is kept and what nobody can promise, one tap away wherever a private chat is offered or open. */
export function privateDetails() {
  const box = el("details", "pc-details"), list = el("ul");
  box.append(el("summary", null, "What this means"));
  for (const text of [
    "Phren writes nothing of it down, not here and not on the computer that answers. There is no copy to find later, and closing Phren ends it too.",
    "It has no tools, no project and no shared memory, and no other agent sees it.",
    "The model server is a program of its own. Phren doesn’t check whether it keeps a log.",
    "The system can move memory to disk when it runs short or the computer sleeps. An encrypted disk covers that.",
    "Other programs running under your name could read along.",
  ]) list.append(el("li", null, text));
  box.append(list);
  return box;
}

const route = (name) => `/v1/private-chat/${name}`;
/** What a chat on this computer can use, or why there is none. */
export const privateOptions = (computer, post = hookPost) => post(computer, route("options"), {});

/** The chat as this page knows it. `onChange()` after every change; `watch(true)` follows it, `watch(false)` lets the
 * Hook count the time without a screen. An end, here or there, forgets every word. */
export function createPrivateTalk({ computer, started, post = hookPost, onChange = () => {}, retryMs = RETRY_MS }) {
  const call = (name, body = {}, options) => post(computer, route(name), { key: started.key, ...body }, options);
  const talk = { computer, name: started.name, idleMinutes: started.idleMinutes, messages: [], busy: false, ended: false, lost: false, problem: "", unsent: null };
  let revision = 0, following = null, forgetAt = null;

  function over() {
    if (talk.ended) return;
    following?.abort(); following = null; clearTimeout(forgetAt);
    Object.assign(talk, { messages: [], busy: false, ended: true, lost: false, problem: "", unsent: null });
    onChange();
  }
  function take(view) {
    if (talk.ended || !view || view.revision < revision) return;
    revision = view.revision;
    for (const message of view.messages ?? []) {
      const at = talk.messages.findIndex((one) => one.id === message.id && one.role === message.role);
      if (at < 0) talk.messages.push(message); else talk.messages[at] = message;
    }
    Object.assign(talk, { busy: view.busy, lost: false });
    onChange();
  }
  const isOver = (error) => error?.code === "private-chat-ended";
  /** One request the person made; a problem is shown, never a detail of what was sent. */
  async function act(name, body) {
    talk.problem = "";
    try { take(await call(name, body)); return true; }
    catch (error) {
      if (isOver(error)) over();
      else if (!talk.ended) { talk.problem = error?.code?.startsWith("private-chat-") ? error.message : "The computer did not answer. Try again."; onChange(); }
      return false;
    }
  }

  async function follow(mine) {
    while (following === mine && !talk.ended) {
      try { take(await call("read", { after: revision, wait: revision > 0 }, { signal: mine.signal })); }
      catch (error) {
        if (following !== mine) return;
        if (isOver(error)) return over();
        if (!talk.lost) { talk.lost = true; onChange(); }
        await new Promise((done) => setTimeout(done, retryMs));
      }
    }
  }

  return Object.assign(talk, {
    watch(on) {
      if (talk.ended || on === !!following) return;
      if (on) { clearTimeout(forgetAt); following = new AbortController(); void follow(following); return; }
      following.abort(); following = null;
      // The Hook ends it then; the words on this page go at the same time, also when the Hook is out of reach.
      forgetAt = setTimeout(over, talk.idleMinutes * 60_000);
    },
    /** Send once: a repeat after a lost answer carries the same id, so the Hook counts it once. */
    async say(text, files = []) {
      const same = talk.unsent && talk.unsent.text === text && talk.unsent.files === files;
      const message = talk.unsent = same ? talk.unsent : { id: crypto.randomUUID(), text, files };
      const sent = await act("say", { id: message.id, text, files: files.map(({ name, type, data }) => ({ name, type, data })) });
      if (sent && talk.unsent === message) talk.unsent = null;
      return sent;
    },
    stop: () => act("stop"),
    again: () => act("again"),
    /** Forgets here at once and tells the Hook; `leaving` while the page goes. */
    end({ leaving = false } = {}) {
      if (talk.ended) return Promise.resolve();
      over();
      if (leaving) {
        try {
          void fetch(`/hosts/${encodeURIComponent(computer)}${route("end")}`, { method: "POST", keepalive: true,
            headers: { "Content-Type": "application/json", "X-Phren-Desktop": "1" }, body: JSON.stringify({ key: started.key }) }).catch(() => {});
        } catch { /* the Hook ends it after its time without a screen */ }
        return Promise.resolve();
      }
      return call("end").catch(() => {});
    },
  });
}

/** Start a chat and show it. Throws what the person should read. */
export async function startPrivateChat({ computer, model }) {
  if (current && !current.talk.ended) { current.show(); return; }
  if (window.phrenDesktop?.privateChat && !await window.phrenDesktop.privateChat().catch(() => false)) {
    throw new Error("This app cannot promise that a crash writes nothing of the chat to disk, so there are no private chats in it.");
  }
  const started = await hookPost(computer, route("start"), { model });
  current?.close();
  current = openWindow(computer, started);
}
/** The one private chat of this window while it goes on. */
export const openPrivateChat = () => (current && !current.talk.ended ? current : null);
let current = null;

function ensureStyle() {
  // The answers look like a chat's (timeline.css), whether or not one has been open.
  for (const [id, file] of [["ct-timeline-style", "../chat/timeline.css"], ["private-chat-style", "./private-chat.css"]]) {
    if (document.getElementById(id)) continue;
    const link = document.createElement("link");
    link.id = id; link.rel = "stylesheet"; link.href = new URL(file, import.meta.url).href;
    document.head.append(link);
  }
}
function button(className, label, run) {
  const node = el("button", className, label);
  node.type = "button";
  node.addEventListener("click", run);
  return node;
}
function mark(className) {
  const node = el("span", className);
  node.innerHTML = PRIVATE_MARK;
  return node;
}
const readAsData = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.onerror = () => reject(new Error("unreadable"));
  reader.readAsDataURL(file);
});

function openWindow(computer, started) {
  ensureStyle();
  const layer = el("div", "pc-layer"), panel = el("section", "pc-panel");
  panel.setAttribute("role", "dialog"); panel.setAttribute("aria-modal", "true"); panel.setAttribute("aria-label", "Private chat");

  const head = el("header", "pc-head"), names = el("div", "pc-names");
  names.append(el("h2", "pc-title", "Private chat"), el("div", "pc-sub", `${started.name} on ${computer}`));
  const end = button("pc-btn", "End now", finish), shut = button("pc-close", "×", () => void leave());
  shut.setAttribute("aria-label", "Close");
  head.append(mark("pc-mark"), names, end, shut);
  const promise = el("div", "pc-promise");
  promise.append(el("span", null, "Not saved. Gone when you end it."), privateDetails());

  const scroll = el("div", "pc-scroll"), list = el("div", "pc-list");
  const empty = el("div", "pc-empty", "Write something. Only your own model reads it.");
  scroll.append(empty, list);
  const status = el("div", "pc-status"); status.setAttribute("role", "status");

  const form = el("form", "pc-form"), tray = el("div", "pc-tray"), line = el("div", "pc-line");
  const input = document.createElement("textarea");
  input.className = "pc-input"; input.rows = 1; input.placeholder = "Message"; input.autocomplete = "off"; input.spellcheck = false;
  input.setAttribute("aria-label", "Private message");
  const picker = document.createElement("input");
  picker.type = "file"; picker.multiple = true; picker.hidden = true;
  const attach = button("pc-btn pc-attach", "Add file", () => picker.click());
  const send = el("button", "pc-send", "Send"); send.type = "submit";
  line.append(attach, input, send); form.append(tray, line, picker);
  panel.append(head, promise, scroll, status, form); layer.append(panel);

  const chip = button("pc-chip", "", () => setShown(true));
  chip.append(mark("pc-mark"), el("span", null, "Private chat"));
  chip.title = `Open. It ends after ${started.idleMinutes} minutes without a screen.`;

  let files = [], shown = false, sending = false, note = "";
  const rows = new Map(); // message -> { node, view, seen }
  const talk = createPrivateTalk({ computer, started, onChange: render });

  function renderMessage(message) {
    const key = `${message.role}:${message.id}`;
    let row = rows.get(key);
    if (!row) {
      const node = el("div", `pc-message ${message.role}`), text = el("div", message.role === "assistant" ? "pc-text ct-md" : "pc-text");
      row = { node, text, foot: el("div", "pc-foot"), view: message.role === "assistant" ? createMarkdownView(text) : null };
      for (const file of message.files ?? []) node.append(el("span", "pc-file", file.name ?? file));
      node.append(text, row.foot);
      rows.set(key, row); list.append(node);
    }
    if (row.seen === message) return;
    row.seen = message;
    if (row.view) row.view.set(message.text); else row.text.textContent = message.text;
    row.text.hidden = !message.text;
    row.foot.replaceChildren();
    if (message.state === "answering" && !message.text) row.foot.append(el("span", "pc-thinking", "Thinking…"));
    if (message.state === "stopped") row.foot.append("Stopped.");
    if (message.note) row.foot.append(message.note);
    if (["failed", "stopped"].includes(message.state)) row.foot.append(button("pc-btn", "Try again", () => void talk.again()));
  }

  function render() {
    const low = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 60;
    if (talk.ended) { rows.clear(); list.replaceChildren(); files = []; input.value = ""; }
    else for (const message of talk.messages) renderMessage(message);
    // "Try again" belongs to the last answer only.
    [...list.children].forEach((node, index) => node.classList.toggle("last", index === list.children.length - 1));
    empty.hidden = !talk.ended && talk.messages.length > 0;
    if (talk.ended) empty.textContent = "This private chat has ended. Nothing of it was kept.";
    panel.classList.toggle("ended", talk.ended);
    form.hidden = promise.hidden = end.hidden = talk.ended;
    status.textContent = talk.lost ? `No connection to ${computer}. Trying again…` : talk.problem || note;
    send.textContent = talk.busy ? "Stop" : "Send";
    send.disabled = sending || (!talk.busy && !input.value.trim() && !files.length);
    tray.replaceChildren(...files.map((file) => {
      const item = el("span", "pc-file");
      if (file.type.startsWith("image/")) { const picture = el("img"); picture.alt = ""; picture.src = `data:${file.type};base64,${file.data}`; item.append(picture); }
      item.append(el("span", null, file.name));
      const remove = button("pc-remove", "×", () => { files = files.filter((one) => one !== file); render(); });
      remove.setAttribute("aria-label", `Remove ${file.name}`);
      item.append(remove);
      return item;
    }));
    tray.hidden = !files.length;
    if (talk.ended && !shown) chip.remove();
    if (low) scroll.scrollTop = scroll.scrollHeight;
  }

  async function take(chosen) {
    note = "";
    for (const file of chosen) {
      if (files.length >= MAX_FILES) { note = `A message takes ${MAX_FILES} files at most.`; break; }
      if (files.reduce((sum, one) => sum + one.size, file.size) > MAX_FILES_BYTES) { note = "The files of one message can be 8 MB together."; continue; }
      try {
        const data = await readAsData(file);
        files = [...files, { name: file.name || "Picture", type: file.type || "text/plain", size: file.size, data: data.slice(data.indexOf(",") + 1) }];
      } catch { note = `${file.name} can't be read.`; }
    }
    if (!talk.ended) render();
  }

  async function submit() {
    if (talk.busy) { void talk.stop(); return; }
    const text = input.value.trim();
    if (sending || (!text && !files.length)) return;
    sending = true; note = ""; render();
    const sent = await talk.say(text, files);
    sending = false;
    // What was typed meanwhile stays.
    if (sent) { if (input.value.trim() === text) input.value = ""; files = []; grow(); }
    render();
    if (shown) input.focus();
  }
  function grow() { input.style.height = "auto"; input.style.height = `${Math.min(input.scrollHeight, 200)}px`; }

  const onKey = (event) => { if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); void leave(); } };
  const onScreen = () => talk.watch(shown && document.visibilityState !== "hidden");
  const onLeave = () => { void talk.end({ leaving: true }); };
  function setShown(on) {
    if (!on && talk.ended) return close();
    shown = on;
    if (on) { chip.remove(); document.body.append(layer); render(); input.focus(); scroll.scrollTop = scroll.scrollHeight; }
    else { layer.remove(); document.body.append(chip); }
    onScreen();
  }
  function finish() { void talk.end(); close(); }
  /** × and Esc ask once: an end cannot be taken back. */
  let asking = false;
  async function leave() {
    if (talk.ended || !talk.messages.length && !input.value.trim() && !files.length) return finish();
    if (asking) return;
    asking = true;
    const choice = await ask({ title: "End this private chat?", text: `Nothing of it is saved, so it can’t be opened again. You can also hide it: it stays for ${talk.idleMinutes} minutes.`,
      choices: [{ id: "end", label: "End now", danger: true }, { id: "hide", label: "Hide" }] });
    asking = false;
    if (choice === "end") finish(); else if (choice === "hide" || talk.ended) setShown(false); else input.focus();
  }
  function close() {
    layer.remove(); chip.remove();
    document.removeEventListener("visibilitychange", onScreen); window.removeEventListener("pagehide", onLeave);
    if (current?.talk === talk) current = null;
  }

  input.addEventListener("input", () => { grow(); render(); });
  input.addEventListener("keydown", (event) => { if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); if (!talk.busy) void submit(); } });
  input.addEventListener("paste", (event) => { const pasted = [...(event.clipboardData?.files ?? [])]; if (pasted.length) { event.preventDefault(); void take(pasted); } });
  picker.addEventListener("change", () => { void take([...picker.files]); picker.value = ""; });
  form.addEventListener("submit", (event) => { event.preventDefault(); void submit(); });
  layer.addEventListener("keydown", onKey);
  layer.addEventListener("mousedown", (event) => { if (event.target === layer) void leave(); });
  // A file dropped beside the field must not open in the app's own window.
  layer.addEventListener("dragover", (event) => event.preventDefault());
  layer.addEventListener("drop", (event) => { event.preventDefault(); if (!talk.ended) void take([...(event.dataTransfer?.files ?? [])]); });
  document.addEventListener("visibilitychange", onScreen);
  window.addEventListener("pagehide", onLeave);
  setShown(true);
  return { talk, show: () => setShown(true), close };
}
