import { Terminal } from "/vendor/xterm/xterm.mjs";
import { FitAddon } from "/vendor/addon-fit/addon-fit.mjs";

let WebglAddon = null;
try {
  ({ WebglAddon } = await import("/vendor/addon-webgl/addon-webgl.mjs"));
} catch {
  // webgl unavailable; the terminal falls back to its DOM renderer
}

const RESIZE_MS = 100;
// Output drawn before the daemon is told, in characters; it pauses the program while too much is undrawn.
const ACK_CHARS = 32 * 1024;
// How long to wait before each new try after the connection was lost; the last one repeats.
const RETRY_MS = [500, 2_000, 5_000, 10_000, 20_000];

// Renders the xterm host inside `el` (the caller owns the header and the
// bottom panel chrome) and streams it to the session's server over /pty.
/** A whole Herdr/tmux server, or with `options.pane` one agent pane's own terminal (the console view). */
export function openTerminal(el, computerName, server, options = {}) {
  el.innerHTML = "";

  const host = document.createElement("div");
  host.className = "term-host";
  el.append(host);

  const term = new Terminal({
    fontFamily: "JetBrains Mono, ui-monospace, Menlo, monospace",
    fontSize: 13,
    cursorBlink: true,
    theme: {
      background: "#121416",
      foreground: "#ECEDEE",
      cursor: "#B994F4",
      selectionBackground: "rgba(185,148,244,0.3)",
    },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(host);
  if (WebglAddon) {
    try {
      const webgl = new WebglAddon();
      // The browser drops the oldest context past its limit of about sixteen, which
      // left a blank terminal; without the addon xterm draws with the DOM.
      webgl.onContextLoss(() => webgl.dispose());
      term.loadAddon(webgl);
    } catch {
      // keep the DOM renderer
    }
  }
  fit.fit();

  const proto = location.protocol === "https:" ? "wss" : "ws";
  const url = () =>
    `${proto}://${location.host}/pty` +
    `?computer=${encodeURIComponent(computerName)}` +
    `&server=${encodeURIComponent(server)}` +
    (options.pane ? `&pane=${encodeURIComponent(options.pane)}` : "") +
    (options.folder ? `&folder=${encodeURIComponent(options.folder)}` : "") +
    `&ack=1&cols=${term.cols}&rows=${term.rows}`;
  let ws;
  // The size the server has.
  let sentCols = 0, sentRows = 0;
  // "live"; "lost": trying again by itself; "ended": it finished there, and Enter opens it again.
  let state = "live", tries = 0, retryTimer = 0, reopened = false, liveSince = 0, noted = false;
  const notice = document.createElement("div");
  notice.className = "term-notice";
  notice.setAttribute("role", "status");
  notice.hidden = true;
  const noticeText = document.createElement("span"), again = document.createElement("button");
  again.type = "button";
  again.addEventListener("click", () => { connect(); term.focus(); });
  notice.append(noticeText, again);
  el.append(notice);
  function say(text, action) { noticeText.textContent = text; again.textContent = action; notice.hidden = false; }

  // Set before the socket is closed so close() below can dispose the terminal
  // without a late message or close event writing to it.
  let closed = false;
  const encoder = new TextEncoder();
  let typed = false;
  term.onData((data) => {
    if (state !== "live") { if (data === "\r") connect(); return; }
    typed = true;
    if (ws.readyState === WebSocket.OPEN) ws.send(encoder.encode(data));
  });
  let drawn = 0;
  let answerBusy = null;
  function connect() {
    clearTimeout(retryTimer);
    if (closed || ws?.readyState === WebSocket.CONNECTING || (ws?.readyState === WebSocket.OPEN && state === "live")) return;
    ws?.close();
    drawn = 0;
    sentCols = term.cols; sentRows = term.rows;
    const own = ws = new WebSocket(url());
    own.binaryType = "arraybuffer";
    own.addEventListener("message", (ev) => { if (ws === own) receive(ev); });
    own.addEventListener("open", () => { if (ws === own) sendSize(); }); // resized while connecting
    own.addEventListener("close", (ev) => { if (ws === own && !closed) lost(ev.code === 1000); });
  }
  function lost(ended) {
    reopened = true;
    // A view of a pane or server that was up for a while and then ends was cut off, or its program is gone: one look tells.
    // Output alone does not say a connection holds: ssh prints why it failed here too, and the waits must still grow.
    const held = liveSince && Date.now() - liveSince > 10_000;
    const cutOff = !options.folder && state === "live" && held;
    if (held) { tries = 0; noted = false; }
    liveSince = 0;
    if (ended && !cutOff) { state = "ended"; say("This terminal has ended.", "Open it again"); return; }
    state = "lost";
    say("Connection lost. Connecting again\u2026", "Try now");
    retryTimer = setTimeout(connect, RETRY_MS[Math.min(tries, RETRY_MS.length - 1)]);
    tries += 1;
  }
  /** The first output after a break: the other side is back. */
  function back() {
    state = "live"; notice.hidden = true;
    if (!reopened) return;
    reopened = false; typed = false;
    // A view of a pane or a server is drawn anew by that side. A shell is a new one: what was on screen stays above it.
    if (!options.folder) term.reset();
    else if (!noted) { noted = true; term.write("\x1b[?1049l\x1b[!p\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?2004l\r\n\x1b[2m[a new shell in the same folder]\x1b[0m\r\n"); }
  }
  const online = () => { if (state === "lost") connect(); };
  window.addEventListener("online", online);

  function receive(ev) {
    if (closed) return;
    // Terminal output is text; the daemon's own answers are binary JSON.
    if (typeof ev.data !== "string") { answerBusy?.(JSON.parse(new TextDecoder().decode(ev.data)).busy); return; }
    if (state !== "live" || reopened) back();
    liveSince ||= Date.now();
    const chars = ev.data.length;
    term.write(ev.data, () => {
      drawn += chars;
      if (drawn < ACK_CHARS || ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({ type: "ack", chars: drawn }));
      drawn = 0;
    });
  }

  // Refit and tell the server the new size whenever the container resizes.
  // A drag resizes every frame, and each new size makes the program redraw its
  // whole screen: fit at once, then at most every RESIZE_MS until it settles.
  let resizeTimer = 0, resizeAgain = false;
  function resize() {
    if (resizeTimer) { resizeAgain = true; return; }
    fitNow();
    resizeTimer = setTimeout(() => {
      resizeTimer = 0;
      if (resizeAgain) { resizeAgain = false; resize(); }
    }, RESIZE_MS);
  }
  function fitNow() {
    if (!el.clientWidth || !el.clientHeight) return; // hidden: fit would be wrong
    fit.fit();
    sendSize();
  }
  function sendSize() {
    if (ws.readyState !== WebSocket.OPEN || (term.cols === sentCols && term.rows === sentRows)) return;
    sentCols = term.cols; sentRows = term.rows;
    ws.send(JSON.stringify({ type: "resize", cols: sentCols, rows: sentRows }));
  }
  connect();

  const observer = new ResizeObserver(resize);
  observer.observe(el);
  window.addEventListener("resize", resize);

  function close() {
    closed = true;
    clearTimeout(resizeTimer);
    observer.disconnect();
    window.removeEventListener("resize", resize);
    window.removeEventListener("online", online);
    clearTimeout(retryTimer);
    ws.close();
    term.dispose();
    el.innerHTML = "";
  }

  /** Whether a command runs in the shell: true, false, or null when nobody can tell. */
  async function busy() {
    if (ws.readyState !== WebSocket.OPEN) return false; // it has ended, or never started
    const answer = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), 2000);
      answerBusy = (value) => { clearTimeout(timer); resolve(value); };
      ws.send(JSON.stringify({ type: "busy" }));
    });
    answerBusy = null;
    return answer ?? (typed ? null : false); // nothing was ever typed, so nothing was started
  }

  return { close, busy };
}
