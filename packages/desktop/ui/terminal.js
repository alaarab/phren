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
  const url =
    `${proto}://${location.host}/pty` +
    `?computer=${encodeURIComponent(computerName)}` +
    `&server=${encodeURIComponent(server)}` +
    (options.pane ? `&pane=${encodeURIComponent(options.pane)}` : "") +
    (options.folder ? `&folder=${encodeURIComponent(options.folder)}` : "") +
    `&ack=1&cols=${term.cols}&rows=${term.rows}`;
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  // The size the server has.
  let sentCols = term.cols, sentRows = term.rows;

  // Set before the socket is closed so close() below can dispose the terminal
  // without a late message or close event writing to it.
  let closed = false;
  const encoder = new TextEncoder();
  let typed = false;
  term.onData((data) => {
    typed = true;
    if (ws.readyState === WebSocket.OPEN) ws.send(encoder.encode(data));
  });
  let drawn = 0;
  let answerBusy = null;
  ws.addEventListener("message", (ev) => {
    if (closed) return;
    // Terminal output is text; the daemon's own answers are binary JSON.
    if (typeof ev.data !== "string") { answerBusy?.(JSON.parse(new TextDecoder().decode(ev.data)).busy); return; }
    const chars = ev.data.length;
    term.write(ev.data, () => {
      drawn += chars;
      if (drawn < ACK_CHARS || ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({ type: "ack", chars: drawn }));
      drawn = 0;
    });
  });
  ws.addEventListener("close", () => { if (!closed) term.write("\r\n[disconnected]\r\n"); });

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
  ws.addEventListener("open", sendSize); // resized while connecting

  const observer = new ResizeObserver(resize);
  observer.observe(el);
  window.addEventListener("resize", resize);

  function close() {
    closed = true;
    clearTimeout(resizeTimer);
    observer.disconnect();
    window.removeEventListener("resize", resize);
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
