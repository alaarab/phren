import { schedules } from "../shell/resources.js";
import { createPaint } from "./refresh.js";
import { countOf } from "../text.js";
import { readWork } from "./home/work.js";
import { projectOf, sessions, store } from "../shell/store.js";
import { approvals } from "../shell/approvals.js";
import { followUsage } from "../shell/usage-rings.js";
import { loadQuotaState } from "../shell/quota-warn-prefs.js";
import { homeRows } from "./home/rows.js";
import { createNeeds } from "./home/needs-you.js";
import { createRunningLow } from "./home/running-low.js";
import { createWorking } from "./home/working.js";
import { createFinished } from "./home/finished.js";
import { homeHosts } from "./home/hosts.js";
import { createChecks } from "./home/checks.js";
import { createPulls } from "./home/pulls.js";
import { computerReady } from "../shell/transcript-prefetch.js";
import { sectionHandle, setSectionNote, showSection } from "../shell/sections.js";
import { sessionsForProject } from "../shell/project-today.js";
import { createUpNext } from "./home/up-next.js";
import { updatedLabel, UPDATED_TICK_MS } from "./home/updated.js";
import { pauseAllAgents } from "../shell/pause-all.js";
import { createQuiet } from "./home/quiet.js";

const RETURN_POLL_MS = 30_000;
// index.html loads home.css before first paint (Home is the first screen); this covers other hosts.
function ensureCss() {
  if (!document.head || document.getElementById("home-css")) return;
  const link = document.createElement("link");
  link.id = "home-css";
  link.rel = "stylesheet";
  link.href = "./sections/home.css";
  document.head.append(link);
}

export function mountHome(root, { openSession, openPulls, openTerminal } = {}) {
  ensureCss();
  const open = typeof openSession === "function" ? openSession : () => {};
  const openPrs = typeof openPulls === "function" ? openPulls : open;
  root.innerHTML = `
    <div class="home git-home">
      <div class="home-bar">
        <span class="home-updated" role="status"></span>
        <button class="home-refresh" type="button" title="Refresh Home" aria-label="Refresh Home">\u21bb</button>
      </div>
      <div class="home-cols">
        <div class="home-col">
          <section class="home-block" data-block="needs">
            <h2 class="section-label">Needs you <span class="count"></span><span class="home-keys"><kbd>\u2191\u2193</kbd> select <kbd>Enter</kbd> approve <kbd>P</kbd> allow for this project <kbd>D</kbd> deny <kbd>O</kbd> open</span></h2>
            <div class="home-list"></div>
            <details class="home-snoozed" hidden>
              <summary class="home-snoozed-label">Snoozed (0)</summary>
              <div class="home-snoozed-list"></div>
            </details>
          </section>
          <section class="home-block" data-block="finished">
            <h2 class="section-label">Finished, please check <span class="count"></span><span class="home-away-for"></span>
              <span class="home-head-acts"><button class="home-away-dismiss" type="button" hidden>Dismiss</button><button class="home-all-good" type="button" hidden>All look good</button></span></h2>
            <div class="home-list"></div>
          </section>
          <section class="home-block" data-block="low" hidden>
            <h2 class="section-label">Running low <span class="count"></span></h2>
            <div class="home-list"></div>
          </section>
        </div>
        <div class="home-col">
          <section class="home-block" data-block="working">
            <h2 class="section-label">Working <span class="count"></span><span class="home-head-acts"><button class="home-pause-all" type="button">Pause all\u2026</button></span></h2>
            <div class="home-list"></div>
          </section>
          <div class="home-git">
          <div data-block="filter"></div>
          <section class="home-block" data-block="pulls" hidden>
            <h2 class="section-label"><span class="pulls-title">Pull requests</span> <span class="count"></span></h2>
            <div class="home-list"></div>
          </section>
          <section class="home-block" data-block="checks" hidden>
            <h2 class="section-label"><span class="checks-title">Checks</span> <span class="count"></span></h2>
            <div class="home-checks"></div>
          </section>
          <section class="home-block" data-block="issues" hidden>
            <h2 class="section-label">Issues <span class="count"></span></h2>
            <div class="home-list"></div>
          </section>
          </div>
          <section class="home-block" data-block="upnext" hidden>
            <h2 class="section-label">Next <span class="count"></span></h2>
            <div class="home-list"></div>
          </section>
          <section class="home-block" data-block="quiet" hidden>
            <h2 class="section-label">Quiet <span class="count"></span></h2>
            <div class="home-list"></div>
          </section>
        </div>
      </div>
    </div>`;
  const block = (name) => root.querySelector(`[data-block="${name}"]`);

  const state = { merged: null };
  const updatedEl = root.querySelector(".home-updated");
  const refreshBtn = root.querySelector(".home-refresh");
  let updatedAt = null;
  let updatedTimer = null;
  let loading = false;
  let visible = false;
  let pollTimer = null;
  let stopUsage = null;
  const receipts = new Map();
  const runs = new Map();
  const scheduleLists = new Map();
  const shared = { root, state, open, block, ...homeRows({ state, open, block }) };
  const working = createWorking(shared);
  const needs = createNeeds({ ...shared, openTerminal, isVisible: () => visible });
  const low = createRunningLow(shared);
  const finished = createFinished({ ...shared, openPrs, receipts, runs, isVisible: () => visible });
  const hosts = homeHosts(block, () => { if (visible) pulls.render(); });
  const checks = createChecks({ block, openPrs, hosts, changed: () => pulls.render() });
  const onlineNames = () => (state.merged?.computers ?? []).filter((c) => c.state === "online").map((c) => c.computer);
  const WEEK_MS = 7 * 86_400_000;
  const paint = createPaint(paintWork);
  // Requests answer project by project for several seconds:
  // collect them, and show the rest as soon as the round is complete.
  const slowPaint = createPaint(() => {
    if (!visible) return;
    pulls.render();
  }, 1500);
  const pulls = createPulls({
    hosts, checks,
    changed: (loading) => {
      slowPaint.schedule();
      // With the rows above it, or the card would move when those settle.
      if (!loading) { paint.flush(); slowPaint.flush(); }
    },
    block, computers: onlineNames, isVisible: () => visible, openProject: openPullProject,
    // A session there moved in the last week; and not a computer that is stressed or low on battery.
    active: (computer, project) => sessions(state.merged).some((row) => row.computer === computer && projectOf(row.child) === project && Date.now() - (Date.parse(row.child.lastChangedAt ?? "") || 0) < WEEK_MS),
    ready: (computer) => computerReady(computer, state.merged),
  });
  const renderUpNext = createUpNext({ block, scheduleLists, state });
  const renderQuiet = createQuiet(shared);
  const unsubscribeAway = finished.subscribe();
  const { onKeydown } = needs;

  // The project's session on that computer with Changes on its requests, else the project's page.
  function openPullProject(pull) {
    const rows = sessions(state.merged).filter((row) => row.computer === pull.computer && projectOf(row.child) === pull.project);
    const inside = sessionsForProject(sessions(state.merged), { name: pull.project, checkouts: new Map([[pull.computer, pull.directory ? [pull.directory] : []]]) });
    const row = inside[0] ?? (pull.directory ? undefined : rows[0]);
    if (row) { openPrs(pull.computer, row.child); return; }
    showSection("projects");
    const projects = sectionHandle("projects");
    // The page can only open a project whose computer it has read.
    void Promise.resolve(projects?.load?.()).catch(() => {}).then(() => projects?.open?.({ computer: pull.computer, name: pull.project, ref: pull.project }));
  }

  let generation = 0;
  function placeGit() {
    const group = root.querySelector(".home-git");
    if (!group?.parentElement) return;
    const noNeeds = block("needs").querySelector(".home-keys").hidden;
    const finished = block("finished");
    // Keep the first paint in its final column while the returns list settles.
    const waiting = noNeeds && finished.classList.contains("awaiting-work") && !finished.querySelector(".count").textContent;
    if (group.hidden !== waiting) group.hidden = waiting;
    const quiet = noNeeds && finished.hidden;
    const above = block(quiet ? "finished" : "working");
    if (group.previousElementSibling !== above) above.after(group);
  }
  function paintWork() {
    if (!visible) return;
    finished.renderReturns();
    placeGit();
    renderUpNext();
    // The list says how many jobs are out, where the conductor's page is.
    let out = 0;
    for (const list of receipts.values()) for (const { receipt } of list) if (!receipt?.returned && ["working", "waiting", "blocked"].includes(receipt?.worker?.state)) out++;
    setSectionNote?.("conductor", out ? `${countOf(out, "job")} out` : "");
  }
  async function pollReceipts(force = false) {
    const mine = ++generation;
    const current = () => mine === generation;
    const online = (state.merged?.computers ?? []).filter((c) => c.state === "online");
    const ok = await readWork(online, { receipts, runs, scheduleLists, force, current, changed: paint.schedule });
    if (current() && visible) paint.schedule();
    return ok;
  }

  function paintUpdated() { updatedEl.textContent = updatedLabel(updatedAt); }
  function markUpdated() { updatedAt = Date.now(); paintUpdated(); }
  function startUpdatedTicks() {
    paintUpdated();
    if (updatedTimer === null) updatedTimer = setInterval(paintUpdated, UPDATED_TICK_MS);
  }
  function stopUpdatedTicks() {
    if (updatedTimer !== null) { clearInterval(updatedTimer); updatedTimer = null; }
  }

  // Refetch everything Home reads. A failure keeps what is shown, says so briefly and leaves the label alone.
  async function reload() {
    if (loading) return;
    loading = true;
    refreshBtn.disabled = true;
    refreshBtn.classList.add("loading");
    refreshBtn.setAttribute("aria-busy", "true");
    let ok = true;
    try {
      hosts.invalidate();
      const results = await Promise.all([pollReceipts(true), pulls.reload()]);
      ok = results[0] !== false;
    } catch { ok = false; }
    loading = false;
    refreshBtn.disabled = false;
    refreshBtn.classList.remove("loading");
    refreshBtn.removeAttribute("aria-busy");
    if (ok) markUpdated();
    else void import("../chat/talk.js").then(({ toast }) => toast("Refresh failed", { tone: "danger", ms: 3000 })).catch(() => {});
  }
  root.querySelector(".home-pause-all").addEventListener("click", () => pauseAllAgents());
  refreshBtn.addEventListener("click", () => { void reload(); });

  function startPolling() {
    if (pollTimer !== null) return;
    document.addEventListener("visibilitychange", onVisibility);
    polledFor = (state.merged?.computers ?? []).filter((c) => c.state === "online").map((c) => c.computer).sort().join("\n");
    poll();
    pollTimer = setInterval(() => { if (document.visibilityState !== "hidden") poll(); }, RETURN_POLL_MS);
  }
  let polledAt = 0;
  function poll() {
    polledAt = Date.now();
    void pollReceipts().then((ok) => { if (ok && visible) markUpdated(); });
  }
  // Nothing is read while the window is hidden; coming back reads at once when a poll was missed.
  function onVisibility() {
    if (document.visibilityState !== "hidden" && Date.now() - polledAt >= RETURN_POLL_MS) poll();
  }

  function stopPolling() {
    if (pollTimer !== null) { clearInterval(pollTimer); pollTimer = null; document.removeEventListener("visibilitychange", onVisibility); }
  }

  function render() {
    needs.render();
    finished.renderAway();
    low.render();
    working.render();
    pulls.render();
    finished.renderReturns();
    placeGit();
    renderUpNext();
    renderQuiet();
  }

  // Poll when online computers change while visible; show() reads on every visit.
  let polledFor = "";
  let left = false; // Home was open and is hidden now: frames only update `state`
  const unsubscribe = store.subscribe((value) => {
    state.merged = value;
    // Until some computer has answered, an empty list means "not read yet", not "nothing".
    if (state.reading !== false) state.reading = Boolean(value?.computers?.length) && value.computers.every((c) => c.state === "connecting" && !c.overview);
    if (left) return; // drawn again by show()
    render();
    const online = (value?.computers ?? []).filter((c) => c.state === "online").map((c) => c.computer).sort().join("\n");
    if (visible && online !== polledFor) { polledFor = online; void pollReceipts(); pulls.update(); }
  });
  const unsubscribeApprovals = approvals.subscribe(() => { if (!left) needs.render(); });

  return {
    show() {
      if (visible) return;
      visible = true;
      if (left) { left = false; render(); }
      startUpdatedTicks();
      startPolling();
      checks.follow();
      pulls.show();
      stopUsage = followUsage(low.update);
      void loadQuotaState().then(() => { low.ready(); if (visible) low.render(); }).catch((error) => console.warn("Home usage preferences:", error));
      document.addEventListener("keydown", onKeydown);
    },
    hide() {
      // A focused Run confirmation must recheck its revision on return.
      if (block("upnext").querySelector(".home-list").contains(document.activeElement)) {
        for (const computer of scheduleLists.keys()) schedules.invalidate(computer);
      }
      visible = false;
      left = true;
      stopUpdatedTicks();
      stopPolling();
      checks.unfollow();
      pulls.hide();
      stopUsage?.();
      stopUsage = null;
      document.removeEventListener("keydown", onKeydown);
    },
    destroy() {
      paint.cancel();
      slowPaint.cancel();
      schedules.clear();
      visible = false;
      stopUpdatedTicks();
      stopPolling();
      checks.unfollow();
      pulls.hide();
      stopUsage?.();
      stopUsage = null;
      working.destroy();
      renderUpNext.destroy();
      unsubscribe();
      unsubscribeAway();
      unsubscribeApprovals();
      document.removeEventListener("keydown", onKeydown);
    },
  };
}
