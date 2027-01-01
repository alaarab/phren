import { el } from "../dom.js";
import { hookGet } from "../api.js";
import { store } from "../shell/store.js";
import { createTabs } from "../shell/tabs.js";
import { registerCommand } from "../shell/palette.js";
import { showSection } from "../shell/sections.js";
import { mountLive } from "../browsers/live.js";
import { mountReplay } from "../browsers/replay.js";
import { duration } from "../browsers/logic.js";
import { createPoll, createReads } from "./refresh.js";

registerCommand({ id: "browsers", title: "Browsers", run: () => showSection("browsers") });

/**
 * `scoped`: inside another page. `open({ computer, pane })` says whose browsers: a computer's, or with
 * `pane` only those of the agent in that pane (a browser carries the pane it was started from).
 */
export function mountBrowsers(root, { scoped = false } = {}) {
  let scope = {};
  if (!document.querySelector("link[data-browsers-css]")) {
    const css = el("link"); css.rel = "stylesheet"; css.href = "./browsers/browsers.css"; css.dataset.browsersCss = "1"; document.head.append(css);
  }
  const header = el("div", "br-header"), heading = el("h1", "", "Browsers"), refresh = el("button", "br-button", "Refresh");
  header.append(heading, refresh);
  const layout = el("div", "br-layout"), rail = el("div", "br-rail"), stage = el("div", "br-stage");
  const bar = el("div", "doc-bar"), body = el("div", "doc-body br-docs"), empty = el("div", "br-empty", "Open a live browser to watch, or a recording to replay.");
  stage.append(bar, empty, body); layout.append(rail, stage); layout.classList.toggle("scoped", scoped); root.append(...(scoped ? [] : [header]), layout);
  const tabs = createTabs(bar, body, { storageKey: null, onActivate() { empty.hidden = true; }, onEmpty() { empty.hidden = false; } });
  let visible = false, generation = 0, onlineKey = "";
  const rows = new Map();
  const computers = () => (store.merged?.computers ?? []).filter(c => c.state === "online" && (!scoped || c.computer === scope.computer)).map(c => c.computer);
  const mine = list => scoped && scope.pane ? list.filter(item => item.session === scope.pane) : list;
  function updateAges(group) {
    for (const age of group.querySelectorAll("[data-started]")) age.textContent = `${duration(Date.now() - Number(age.dataset.started))} ago`;
  }
  function open(computer, item, replay) {
    const id = `${replay ? "replay" : "live"}:${computer}:${item.id}`;
    tabs.open({ id, kind: "browser", computer, replay, title: replay ? "Recording" : item.pages?.filter(p => p.live).at(-1)?.title || "Browser", subtitle: `${computer} · ${item.session || "Agent"}`,
      mount: node => replay ? mountReplay(node, computer, item) : mountLive(node, computer, item) });
  }
  function render() {
    // Keep list nodes (and focused buttons) for unchanged polls.
    const liveKeys = new Set();
    const hosts = computers();
    rail.querySelector(".br-offline")?.remove();
    if (!hosts.length) rail.replaceChildren(el("p", "br-note br-offline", "No computers online."));
    for (const computer of hosts) {
      let group = rail.querySelector(`[data-host="${CSS.escape(computer)}"]`);
      if (!group) { group = el("section", "br-computer"); group.dataset.host = computer; rail.append(group); }
      const entry = rows.get(computer);
      const signature = JSON.stringify(entry);
      liveKeys.add(computer);
      if (entry && group.dataset.signature === signature) { updateAges(group); continue; }
      group.dataset.signature = signature; group.replaceChildren(el("h2", "", computer));
      if (!entry) { group.append(el("p", "br-note", "Loading…")); continue; }
      if (entry.error) { group.append(el("p", "br-note", entry.error)); continue; }
      group.append(el("h3", "", "Live browsers"));
      if (!entry.browsers.length) group.append(el("p", "br-note", "No live browsers."));
      for (const browser of entry.browsers) {
        const page = browser.pages?.filter(p => p.live).at(-1);
        const button = el("button", "br-row");
        const age = el("span", "br-note"); age.dataset.started = String(browser.startedAt);
        button.append(el("strong", "", page?.title || page?.url || "Browser"), el("span", "br-row-url", page?.url || "Waiting for a page"), el("span", "br-note", browser.session || "Agent"), age);
        if (browser.help) button.append(el("span", "br-badge", "Needs you"));
        if (browser.control?.held) button.append(el("span", "br-note", "Being driven"));
        button.onclick = () => open(computer, browser, false); group.append(button);
      }
      updateAges(group);
      group.append(el("h3", "", "Recordings"));
      if (entry.recordingsError) group.append(el("p", "br-note", entry.recordingsError));
      else if (!entry.recordings.length) group.append(el("p", "br-note", "No recordings."));
      for (const recording of entry.recordings) {
        const button = el("button", "br-row");
        button.append(el("strong", "", recording.pages?.at(-1)?.title || recording.session || "Recording"), el("span", "br-note", new Date(recording.startedAt).toLocaleString()), el("span", "br-note", `${duration((recording.endedAt ?? Date.now()) - recording.startedAt)} · ${(recording.navigations ?? recording.pages ?? []).length} navigations${recording.endedAt === null ? " · Recording" : ""}`));
        button.onclick = () => open(computer, recording, true); group.append(button);
      }
    }
    for (const group of rail.querySelectorAll("[data-host]")) if (!liveKeys.has(group.dataset.host)) group.remove();
  }
  // Each computer's group is drawn as it answers, so a silent one holds up only its own.
  const read = createReads(async computer => {
    const round = generation;
    let entry;
    try {
      const caps = await store.capabilities(computer);
      if (!caps?.browsers) entry = { error: `Needs a newer Phren on ${computer}.` };
      else {
        const [live, recordings] = await Promise.allSettled([hookGet(computer, "/v1/browsers"), hookGet(computer, "/v1/browsers/recordings")]);
        if (live.status === "rejected") throw live.reason;
        entry = { browsers: mine((live.value.browsers ?? []).filter(b => b.live)), recordings: recordings.status === "fulfilled" ? mine(recordings.value.recordings ?? []) : [], recordingsError: recordings.status === "rejected" ? recordings.reason.message : null };
      }
    } catch (error) { entry = { error: error.message }; }
    if (round !== generation) return;
    rows.set(computer, entry);
    if (visible) render();
  });
  async function load() { if (visible) await read(computers()); }
  const timer = createPoll(load, 15_000);
  refresh.onclick = () => { rows.clear(); render(); void load(); };
  const unsubscribe = store.subscribe(() => {
    const key = computers().sort().join("\n");
    if (key === onlineKey) return; onlineKey = key;
    // Offline viewers must drop ownership even when their last frame remains mounted.
    for (const doc of tabs.list()) {
      if (!doc.replay) tabs.handle(doc.id)?.setOnline(computers().includes(doc.computer));
    }
    if (visible) { render(); void load(); }
  });
  return {
    open(next) {
      if (next.computer === scope.computer && next.pane === scope.pane) return;
      scope = next; generation++; rows.clear();
      for (const doc of tabs.list()) tabs.close(doc.id);
      if (visible) { render(); void load(); }
    },
    destroy() { visible = false; generation++; timer.stop(); unsubscribe(); for (const doc of tabs.list()) tabs.close(doc.id); },
    show() { visible = true; render(); void load(); timer.start(); tabs.activeHandle()?.show?.(); },
    hide() { visible = false; generation++; timer.stop(); tabs.activeHandle()?.hide?.(); },
    closeTab() { tabs.close(); }, nextTab() { tabs.step(1); }, previousTab() { tabs.step(-1); },
  };
}
