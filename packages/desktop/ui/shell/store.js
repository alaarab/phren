import { markStopped } from "./stopped.js";
import { folderName } from "./folders.js";
// The app's shared state: the merged overview of every computer, who needs
// the owner, and each computer's Hook capabilities. Fed by the daemon's one
// /api/overview WebSocket; every section subscribes here instead of opening
// its own.

import { snoozes } from "./snooze.js";
import { muted } from "./muted.js";
import { checked, turnKey } from "./checked.js";

const listeners = new Set();
let merged = null;
const capabilities = new Map(); // computer -> { at, caps } | { at, error }
const CAPS_TTL = 5 * 60_000;
const healthReads = new Map(); // computer -> the /v1/health read in flight

export const store = {
  /** The latest merged overview, or null before the first frame. */
  get merged() { return merged; },

  /** Call `fn(merged)` now (when known) and on every change; returns an unsubscribe. */
  subscribe(fn) {
    listeners.add(fn);
    if (merged) fn(merged);
    return () => listeners.delete(fn);
  },

  /** Rows that need the owner: blocked or waiting agents, pending approvals and agents that stopped with an error nobody has looked at, minus what the owner snoozed. */
  needsYou() { return needsYou(merged); },

  /** Live agent rows, or last-seen rows too with includeOffline. */
  sessions(options) { return sessions(merged, options); },

  /** Find a session row by computer and child id. */
  find(computer, id) { return sessions(merged, { includeOffline: true }).find((s) => s.computer === computer && s.child.id === id) ?? null; },

  /**
   * The Hook's declared capabilities for a computer (`/v1/health`), cached and
   * refreshed when the computer reconnects. Resolves to {} when unknown.
   */
  async capabilities(computer) {
    const hit = capabilities.get(computer);
    if (hit && Date.now() - hit.at < CAPS_TTL) return hit.caps ?? {};
    // Callers that arrive while a read is in flight share it.
    if (!healthReads.has(computer)) {
      healthReads.set(computer, (async () => {
        try {
          const res = await fetch(`/hosts/${encodeURIComponent(computer)}/v1/health`, { cache: "no-store" });
          const body = res.ok ? await res.json() : {};
          const caps = body.capabilities && typeof body.capabilities === "object" ? body.capabilities : {};
          capabilities.set(computer, { at: Date.now(), caps, version: body.version });
          return caps;
        } catch {
          capabilities.set(computer, { at: Date.now(), caps: {} });
          return {};
        } finally {
          healthReads.delete(computer);
        }
      })());
    }
    return healthReads.get(computer);
  },

  /** Synchronous capability check from the cache: true, false, or undefined when not fetched yet. */
  can(computer, capability) {
    const hit = capabilities.get(computer);
    return hit ? Boolean(hit.caps?.[capability]) : undefined;
  },

  /** The Hook version a computer reported, when known. */
  version(computer) { return capabilities.get(computer)?.version; },
};

export function needsYou(m = merged) { return snoozes.visible(sessions(m).filter(asksForYou)); }

/** Asks for the person, snoozed or not: it waits, or it stopped with an error that was not looked at yet. */
export function asksForYou(row) {
  const kind = sessionKind(row.child);
  return kind === "needs" || (kind === "error" && !checked.has(turnKey(row)));
}

export function sessions(m = merged, { includeOffline = false } = {}) {
  const rows = [];
  for (const c of m?.computers ?? []) {
    if (!includeOffline && c.state !== "online") continue;
    for (const g of c.overview?.groups ?? []) {
      for (const child of g.children ?? []) {
        if (child.target) rows.push({ key: `${c.computer}/${child.id}`, computer: c.computer, group: g, child });
      }
    }
  }
  return rows;
}

// Snoozing, waking, expiry and looking at a result change what needs you without a new frame; muting changes the badge and the tray.
const refresh = () => {
  if (!merged) return;
  for (const fn of listeners) {
    try { fn(merged); } catch (err) { console.error(err); }
  }
};
snoozes.subscribe(refresh);
checked.subscribe(refresh);
muted.subscribe(refresh);

// Ages and "since" labels move without news. With every computer quiet no frame
// may come for a long time, so listeners then run every minute or so while the window shows.
const TICK_MS = 60_000;
let toldAt = 0;
let ticking = false;
function startTicking() {
  if (ticking) return;
  ticking = true;
  setInterval(() => { if (!globalThis.document?.hidden && Date.now() - toldAt >= TICK_MS - 1000) { toldAt = Date.now(); refresh(); } }, TICK_MS / 2);
}

let retry = 1000;
const states = new Map(); // computer -> state, to refresh capabilities on reconnect

/** Open the overview socket; reconnects with backoff. Call once. */
export function connectStore() {
  startTicking();
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/api/overview`);
  ws.addEventListener("open", () => { retry = 1000; });
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type !== "overview") return;
    merged = markStopped(msg.merged);
    toldAt = Date.now();
    snoozes.reconcile(sessions(merged, { includeOffline: true }));
    muted.prune(new Set(sessions(merged, { includeOffline: true }).map((row) => row.key)));
    for (const c of merged?.computers ?? []) {
      if (c.state === "online" && states.get(c.computer) !== "online") capabilities.delete(c.computer);
      states.set(c.computer, c.state);
      // The Hook's overview frames carry the same capabilities as /v1/health, so
      // sections never wait on a health round trip before their first request.
      const phren = c.overview?.phren;
      if (c.state === "online" && phren?.capabilities && typeof phren.capabilities === "object") {
        capabilities.set(c.computer, { at: Date.now(), caps: phren.capabilities, version: phren.version });
      }
    }
    for (const fn of listeners) {
      try { fn(merged); } catch (err) { console.error(err); }
    }
  });
  ws.addEventListener("close", () => {
    setTimeout(connectStore, retry);
    retry = Math.min(retry * 2, 10000);
  });
}

/** The project name a session row shows: the last folder of its working directory. */
export function projectOf(child) {
  return folderName(child.cwd) || child.label || "";
}

/** The sidebar status, sharing the attention predicate with needsYou. */
export function sessionKind(child) {
  const s = child.agentStatus;
  if (s === "blocked" || s === "waiting" || child.approvalPending === true) return "needs";
  if (["working", "done", "idle", "error"].includes(s)) return s;
  return "unknown";
}
