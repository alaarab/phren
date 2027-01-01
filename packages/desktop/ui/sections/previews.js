import { el } from "../dom.js";
// Previews: each computer's running web servers (Vite, Next, anything on a
// loopback port) opened in an embedded iframe, and its booted iOS simulators
// with a live screen and Home / Screenshot / Open app. Ports the phone's
// WebServersView, WebPreviewTunnel and SimulatorsView; the daemon's
// /api/previews opens a local listener on its own loopback port; the iframe loads that
// port directly, so preview code never runs on the daemon's origin.
import { hookGet, hookPost } from "../api.js";
import { store } from "../shell/store.js";
import { countOf } from "../text.js";
import { createPoll, createReads, patchChildren, setText } from "./refresh.js";

const CSS_HREF = "./sections/previews.css";
const SERVERS_POLL_MS = 15_000;
const SCREENSHOT_MS = 2_000;

/** Same-origin daemon call (the preview routes live on the daemon, not a Hook). */
async function daemon(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), "X-Phren-Desktop": "1" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed;
  try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { error: text.slice(0, 300) }; }
  if (!res.ok) {
    const error = new Error(parsed.error || `The daemon answered ${res.status}.`);
    error.status = res.status;
    throw error;
  }
  return parsed;
}

function ensureCss() {
  if (document.querySelector("link[data-pv-css]")) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS_HREF;
  link.dataset.pvCss = "1";
  document.head.append(link);
}

function screenshotUrl(computer, udid) {
  return `/hosts/${encodeURIComponent(computer)}/v1/simulators/screenshot?udid=${encodeURIComponent(udid)}&t=${Date.now()}`;
}

const status = (computer) => store.merged?.computers?.find((c) => c.computer === computer)?.state ?? "offline";

/** `scoped`: the pages and simulators of one computer, inside another page; `open({ computer })` says which. */
export function mountPreviews(root, { scoped = false } = {}) {
  ensureCss();
  root.innerHTML = `
    <div class="pv">
      <div class="pv-head">
        <h1 class="pv-title">Previews</h1>
        <span class="pv-note" data-status></span>
        <span class="pv-spacer"></span>
        <button class="pv-btn" data-refresh>Refresh</button>
      </div>
      <div class="pv-error" data-error hidden></div>
      <div class="pv-body">
        <div class="pv-rail">
          <section class="pv-panel">
            <h2 class="section-label">Web servers <span class="pv-count" data-servers-count></span></h2>
            <div data-servers></div>
          </section>
          <section class="pv-panel">
            <h2 class="section-label">Simulators <span class="pv-count" data-sims-count></span></h2>
            <div data-simulators></div>
          </section>
        </div>
        <div class="pv-stage">
          <div class="pv-bar">
            <button class="pv-icon" data-pv-back title="Back" aria-label="Back" disabled>‹</button>
            <button class="pv-icon" data-pv-forward title="Forward" aria-label="Forward" disabled>›</button>
            <span class="pv-url" data-pv-url>No preview open</span>
            <span class="pv-spacer"></span>
            <span class="pv-widths" role="group" aria-label="Width of the page" data-pv-widths></span>
            <button class="pv-btn small" data-pv-reload title="Reload" disabled>Reload</button>
            <button class="pv-btn small" data-pv-open title="Open in your browser" disabled>Open</button>
            <button class="pv-btn small" data-pv-close title="Close preview" disabled>Close</button>
          </div>
          <div class="pv-frame-wrap">
            <iframe class="pv-frame" data-pv-frame hidden title="Web preview" referrerpolicy="no-referrer" sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock"></iframe>
            <div class="pv-empty" data-pv-empty>Open a web server to preview it here.</div>
          </div>
        </div>
      </div>
    </div>`;

  const statusEl = root.querySelector("[data-status]");
  const errorEl = root.querySelector("[data-error]");
  const serversEl = root.querySelector("[data-servers]");
  const serversCount = root.querySelector("[data-servers-count]");
  const simsEl = root.querySelector("[data-simulators]");
  const simsCount = root.querySelector("[data-sims-count]");
  const frame = root.querySelector("[data-pv-frame]");
  const emptyEl = root.querySelector("[data-pv-empty]");
  const urlEl = root.querySelector("[data-pv-url]");
  const closeBtn = root.querySelector("[data-pv-close]");
  const reloadBtn = root.querySelector("[data-pv-reload]");
  const openBtn = root.querySelector("[data-pv-open]");
  const backBtn = root.querySelector("[data-pv-back]");
  const forwardBtn = root.querySelector("[data-pv-forward]");

  root.querySelector(".pv").classList.toggle("scoped", scoped);
  let only = null; // the one computer of a scoped view
  const onlineNames = () => (store.merged?.computers ?? []).filter((c) => c.state === "online" && (!scoped || c.computer === only)).map((c) => c.computer);

  // The page as a phone or tablet sees it. Wider than the stage it is drawn smaller, never cut.
  const wrap = root.querySelector(".pv-frame-wrap");
  const widthsEl = root.querySelector("[data-pv-widths]");
  let pageWidth = 0; // 0: as wide as the stage
  for (const width of [360, 390, 768, 0]) {
    const button = el("button", "pv-width", width ? String(width) : "Full");
    button.type = "button";
    button.title = width ? `${width} pixels wide` : "As wide as the panel";
    button.setAttribute("aria-pressed", String(width === pageWidth));
    button.addEventListener("click", () => {
      pageWidth = width;
      for (const other of widthsEl.children) other.setAttribute("aria-pressed", String(other === button));
      fitFrame();
    });
    widthsEl.append(button);
  }
  function fitFrame() {
    const { clientWidth: w, clientHeight: h } = wrap;
    const scale = pageWidth && w ? Math.min(1, w / pageWidth) : 1;
    Object.assign(frame.style, pageWidth
      ? { width: `${pageWidth}px`, height: `${h / scale}px`, left: `${Math.max(0, (w - pageWidth * scale) / 2)}px`, transform: `scale(${scale})` }
      : { width: "", height: "", left: "", transform: "" });
  }
  const sized = new ResizeObserver(() => { if (pageWidth) fitFrame(); });
  sized.observe(wrap);

  const state = {
    visible: false,
    computers: [],
    servers: new Map(),    // computer -> { servers:[], error }
    simulators: new Map(), // computer -> { simulators:[], error }
    preview: null,         // the open preview { id, computer, port, url, ... }
  };

  function setError(text) {
    errorEl.hidden = !text;
    errorEl.textContent = text ?? "";
  }

  // ---- data ------------------------------------------------------------

  // Each list lands as its computer answers; one read at a time per computer.
  const loadServers = createReads(async (computer) => {
    try {
      const body = await hookGet(computer, "/v1/web-servers");
      state.servers.set(computer, { servers: Array.isArray(body.servers) ? body.servers : [], error: null });
    } catch (err) {
      state.servers.set(computer, { servers: state.servers.get(computer)?.servers ?? [], error: err });
    }
    renderServers();
  });

  const loadSimulators = createReads(async (computer) => {
    try {
      const body = await hookGet(computer, "/v1/simulators");
      state.simulators.set(computer, { simulators: Array.isArray(body.simulators) ? body.simulators : [], error: null });
    } catch (err) {
      state.simulators.set(computer, { simulators: state.simulators.get(computer)?.simulators ?? [], error: err });
    }
    renderSimulators();
  });

  async function refreshLists() {
    const online = onlineNames();
    state.computers = online;
    setText(statusEl, online.length ? `${countOf(online.length, "computer")} online` : "No computers online");
    for (const computer of [...state.servers.keys()]) if (!online.includes(computer)) state.servers.delete(computer);
    for (const computer of [...state.simulators.keys()]) if (!online.includes(computer)) state.simulators.delete(computer);
    render();
    await Promise.all([loadServers(online), loadSimulators(online)]);
  }

  // ---- preview ---------------------------------------------------------

  let opening = 0; // counts presses: a preview that comes back after another press, a close or the page's end is not wanted
  const drop = (preview) => daemon("DELETE", `/api/previews/${encodeURIComponent(preview.id)}`).catch(() => undefined);

  async function openPreview(computer, port) {
    const mine = ++opening;
    setError("");
    try {
      const preview = await daemon("POST", "/api/previews", { computer, port });
      if (mine !== opening) { void drop(preview); return; }
      if (state.preview) void drop(state.preview);
      state.preview = preview;
      showPreview(preview.url);
      render();
    } catch (err) {
      if (mine === opening) setError(err?.message ?? String(err));
    }
  }

  // Nothing open: nothing to go back in, reload or close.
  const stageBar = root.querySelector(".pv-bar");
  stageBar.hidden = scoped;
  function showPreview(url) {
    stageBar.hidden = false;
    frame.hidden = false;
    emptyEl.hidden = true;
    frame.src = url;
    urlEl.textContent = url;
    closeBtn.disabled = false;
    openBtn.disabled = false;
    reloadBtn.disabled = false;
    backBtn.disabled = false;
    forwardBtn.disabled = false;
  }

  async function closePreview() {
    opening++;
    const preview = state.preview;
    state.preview = null;
    frame.src = "about:blank";
    frame.hidden = true;
    emptyEl.hidden = false;
    urlEl.textContent = "No preview open";
    stageBar.hidden = scoped;
    closeBtn.disabled = true;
    openBtn.disabled = true;
    reloadBtn.disabled = true;
    backBtn.disabled = true;
    forwardBtn.disabled = true;
    render();
    if (preview) await drop(preview);
  }

  // ---- mount lifecycle -------------------------------------------------

  const listTimer = createPoll(refreshLists, SERVERS_POLL_MS);
  const screenTimer = createPoll(refreshScreenshots, SCREENSHOT_MS);

  /** Ask each simulator for a new screen, unless the last one is still coming: setting `src` again would drop it. */
  function refreshScreenshots() {
    for (const img of simsEl.querySelectorAll("img[data-udid]")) {
      if (img.complete) img.src = screenshotUrl(img.dataset.computer, img.dataset.udid);
    }
  }

  root.querySelector("[data-refresh]").addEventListener("click", () => { void refreshLists(); });
  closeBtn.addEventListener("click", () => { void closePreview(); });
  reloadBtn.addEventListener("click", () => { if (frame.src) frame.src = frame.src; });
  openBtn.addEventListener("click", () => { if (state.preview) window.open(state.preview.url, "_blank", "noopener"); });
  backBtn.addEventListener("click", () => { try { frame.contentWindow.history.back(); } catch { /* cross-origin */ } });
  forwardBtn.addEventListener("click", () => { try { frame.contentWindow.history.forward(); } catch { /* cross-origin */ } });

  // Overview frames arrive on every agent change; only a computer coming or going
  // needs the lists again (the 15 s poll covers servers and simulators changing).
  let onlineKey = "";
  const unsubscribe = store.subscribe(() => {
    const key = onlineNames().sort().join("\n");
    if (key === onlineKey) return;
    onlineKey = key;
    if (state.visible) void refreshLists();
  });

  // ---- render ----------------------------------------------------------

  function render() {
    renderServers();
    renderSimulators();
  }

  function renderServers() {
    const nodes = [];
    let total = 0;
    if (!state.computers.length) nodes.push({ key: "none", node: el("div", "pv-empty-row", "No computers online") });
    for (const computer of state.computers) {
      const entry = state.servers.get(computer);
      const servers = entry?.servers ?? [];
      total += servers.length;
      nodes.push({ key: `head:${computer}`, node: el("div", "pv-computer", computer) });
      const note = (cls, text) => nodes.push({ key: `note:${computer}`, node: el("div", cls, text) });
      if (!entry) note("pv-empty-row", "Loading\u2026");
      else if (entry.error && !servers.length) note("pv-warn", entry.error?.message ?? String(entry.error));
      else if (!servers.length) note("pv-empty-row", "No web servers running");
      const sorted = [...servers].sort((a, b) => Number(!serverName(a)) - Number(!serverName(b)) || a.port - b.port);
      for (const server of sorted) nodes.push({ key: `server:${computer}:${server.port}`, node: serverRow(computer, server) });
    }
    patchChildren(serversEl, nodes);
    setText(serversCount, total ? String(total) : "");
  }

  /** The page's own title, or "" when the Hook only knows a placeholder or an error page. */
  function serverName(server) {
    const name = String(server.name ?? "").trim();
    if (!name || /^Web server on port \d+$/i.test(name) || /^(Error response|404 Not Found|Not Found)$/i.test(name)) return "";
    return name;
  }

  function serverRow(computer, server) {
    const row = el("button", "pv-row");
    row.type = "button";
    const main = el("div", "pv-row-main");
    const name = serverName(server);
    main.append(el("div", "pv-row-title", name || server.process || `Port ${server.port}`));
    const detail = [name ? server.process : "", `:${server.port}`].filter(Boolean).join(" · ");
    main.append(el("div", "pv-row-sub", detail));
    row.append(main, el("span", "pv-row-open", "Open"));
    row.addEventListener("click", () => { void openPreview(computer, server.port); });
    return row;
  }

  function renderSimulators() {
    const nodes = [];
    let total = 0;
    if (!state.computers.length) nodes.push({ key: "none", node: el("div", "pv-empty-row", "No computers online") });
    for (const computer of state.computers) {
      const entry = state.simulators.get(computer);
      const simulators = entry?.simulators ?? [];
      total += simulators.length;
      nodes.push({ key: `head:${computer}`, node: el("div", "pv-computer", computer) });
      const note = (cls, text) => nodes.push({ key: `note:${computer}`, node: el("div", cls, text) });
      if (!entry) note("pv-empty-row", "Loading\u2026");
      else if (entry.error && !simulators.length) note("pv-warn", entry.error?.message ?? String(entry.error));
      else if (!simulators.length) note("pv-empty-row", "No simulator is booted");
      // A row stays while its simulator does, with the last screen and an open Apps menu.
      for (const simulator of simulators) nodes.push({ key: `sim:${computer}:${simulator.udid}`, node: simulatorRow(computer, simulator) });
    }
    patchChildren(simsEl, nodes);
    for (const img of simsEl.querySelectorAll("img[data-udid]:not([src])")) img.src = screenshotUrl(img.dataset.computer, img.dataset.udid);
    setText(simsCount, total ? String(total) : "");
  }

  function simulatorRow(computer, simulator) {
    const row = el("div", "pv-sim");
    const screen = el("div", "pv-sim-screen");
    const img = document.createElement("img");
    img.alt = simulator.name;
    img.dataset.computer = computer;
    img.dataset.udid = simulator.udid;
    screen.append(img);
    row.append(screen);
    const main = el("div", "pv-row-main");
    main.append(el("div", "pv-row-title", simulator.name));
    main.append(el("div", "pv-row-sub", simulator.runtime ?? ""));
    row.append(main);
    const actions = el("div", "pv-sim-actions");
    actions.append(simButton("Home", () => simulatorAct(computer, simulator.udid, { action: "home" })));
    actions.append(simButton("Capture", () => { img.src = screenshotUrl(computer, simulator.udid); }));
    actions.append(simButton("Apps", () => toggleApps(row, computer, simulator.udid)));
    row.append(actions);
    return row;
  }

  function simButton(label, onClick) {
    const button = el("button", "pv-btn small", label);
    button.addEventListener("click", onClick);
    return button;
  }

  async function simulatorAct(computer, udid, action) {
    setError("");
    try {
      await hookPost(computer, "/v1/simulators/action", { udid, ...action });
    } catch (err) {
      setError(err?.status === 403 ? "Touches need Accessibility for Phren's simulator helper on the Mac." : (err?.message ?? String(err)));
    }
  }

  async function toggleApps(row, computer, udid) {
    const existing = row.querySelector(".pv-apps");
    if (existing) { existing.remove(); return; }
    const menu = el("div", "pv-apps");
    menu.append(el("span", "pv-apps-note", "Loading apps…"));
    row.append(menu);
    try {
      const body = await hookGet(computer, "/v1/simulators/apps", { udid });
      const apps = Array.isArray(body.apps) ? body.apps : [];
      if (!apps.length) { menu.replaceChildren(el("span", "pv-apps-note", "No apps installed")); return; }
      menu.replaceChildren(...apps.map((app) => {
        const button = el("button", "pv-app", app.name);
        button.title = app.bundleId;
        button.addEventListener("click", () => {
          menu.remove();
          void simulatorAct(computer, udid, { action: "launch", bundleId: app.bundleId });
        });
        return button;
      }));
    } catch (err) {
      menu.replaceChildren(el("span", "pv-apps-note", err?.message ?? String(err)));
    }
  }

  return {
    open({ computer }) {
      if (only === computer) return;
      only = computer;
      void closePreview(); // also one still opening
      if (state.visible) void refreshLists();
    },
    show() {
      state.visible = true;
      void refreshLists();
      refreshScreenshots();
      listTimer.start();
      screenTimer.start();
    },
    hide() {
      state.visible = false;
      listTimer.stop();
      screenTimer.stop();
    },
    destroy() { listTimer.stop(); screenTimer.stop(); unsubscribe(); sized.disconnect(); void closePreview(); },
  };
}
