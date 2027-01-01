import { stableOrder } from "../refresh.js";
import { el } from "../../dom.js";
import { projectOf, sessionKind, sessions, store } from "../../shell/store.js";
import { age, hostMark, READING, rowShell, replySub, setText } from "./rows.js";
import { decorateHomeHandoff } from "../../shell/handoff-view.js";
import { checked, countLines, NEW_MS, returnFiles, returnKey, tellSeen, turnKey, waitingWork } from "../../shell/checked.js";
import { hookPost } from "../../api.js";
import { countOf } from "../../text.js";
import { sectionHandle, showSection } from "../../shell/sections.js";
import { ask } from "../../shell/end-session.js";
import { away } from "../../shell/away.js";
import { openUsage } from "../../shell/usage-rings.js";
const MAX_RETURNS = 5;
const RUN_STATE = { finished: "done", "needs-you": "needs you", failed: "failed", blocked: "blocked", skipped: "skipped" };

export const RETURN_STATE = { "done": "done", "needs-you": "needs you", "failed": "failed", "blocked": "blocked", "gone": "gone", "stalled": "stalled" };

export function createFinished({ state, open, openPrs, block, cacheOf, rowSig, fill, receipts, runs, isVisible = () => true }) {
  const NOW_WORD = { working: "working again", waiting: "waiting", blocked: "blocked" };
  // The one place for finished work: what ended while you were away first (until
  // dismissed), then chats, returns and scheduled runs you have not checked yet.
  // Rows are [key, sig, build] until drawn, so an unchanged one keeps its node.
  let awayRows = [];
  let returnRows = [];
  let returnTotal = 0;
  let before = 0;       // returns already checked, or too old to ask about
  let expanded = false;
  let waitingKeys = []; // everything that waits for a check, for "All look good"
  function renderFinished() {
    const scope = block("finished");
    const summary = away.current();
    setText(scope.querySelector(".home-away-for"), summary ? ` · away ${age(new Date(summary.since).toISOString())}` : "");
    const dismiss = scope.querySelector(".home-away-dismiss");
    if (dismiss.hidden !== !summary) dismiss.hidden = !summary;
    const rows = [...awayRows, ...returnRows];
    if (returnTotal > MAX_RETURNS) {
      const text = expanded ? "Show fewer" : `${returnTotal - MAX_RETURNS} more to check`;
      rows.push(["more", text, () => {
        const more = el("button", "home-more", text);
        more.type = "button";
        more.addEventListener("click", () => { expanded = !expanded; renderReturns(); });
        return more;
      }]);
    }
    if (before) {
      const text = `Older or checked before: ${before}`;
      rows.push(["before", text, () => {
        const older = el("button", "home-more home-before", text);
        older.type = "button";
        older.addEventListener("click", () => showSection("review"));
        return older;
      }]);
    }
    const allGood = scope.querySelector(".home-all-good");
    if (allGood.hidden !== returnTotal < 2) allGood.hidden = returnTotal < 2;
    const waiting = !state.merged || state.reading || state.merged.computers.some((c) =>
      c.state === "online" && (!receipts.has(c.computer) || !runs.has(c.computer)));
    scope.classList.toggle?.("awaiting-work", Boolean(waiting));
    fill("finished", rows.map((row) => cacheOf("finished").get(...row)), waiting ? READING : "", awayRows.length + returnTotal);
    // Nothing to check takes no room.
    const empty = !waiting && !rows.length;
    if (scope.hidden !== empty) scope.hidden = empty;
  }

  function renderAway() {
    const summary = away.current();
    if (!summary) { awayRows = []; renderFinished(); return; }
    const since = (at) => age(new Date(at).toISOString());
    const checkRows = (summary.checks ?? []).map((pull) => [`check:${pull.computer}/${pull.project}/${pull.number}`, JSON.stringify([pull, since(pull.at)]), () => {
      const failed = pull.checks === "failing";
      const shell = rowShell({ tone: failed ? "failed" : "done" });
      shell.title.textContent = `${pull.ref}${pull.number} ${pull.title}`;
      const meta = el("span", "home-row-meta");
      meta.append(el("span", "home-project", pull.project), hostMark(pull.computer),
        el("span", failed ? "home-failed" : "home-passed", failed ? "checks failed" : "checks passed"),
        el("span", "home-age", age(new Date(pull.at).toISOString())));
      shell.button.append(meta);
      shell.button.addEventListener("click", () => openPrs(pull.computer, store.find(pull.computer, pull.child.id)?.child ?? pull.child));
      return shell.button;
    }]);
    const activity = [...summary.rows, ...(summary.events ?? [])].sort((a, b) => b.at - a.at).slice(0, 20);
    // A chat still at "done" is asked about below; here it would stand twice, and a checked one is settled.
    const ended = activity.filter((entry) => {
      const live = entry.kind === "quota" ? null : store.find(entry.computer, entry.child.id);
      return !live || (sessionKind(live.child) !== "done" && !checked.has(turnKey(live)));
    });
    awayRows = [...checkRows, ...ended.map((entry) => {
      // The row as it is now, when the session is still there.
      const live = entry.kind === "quota" ? null : store.find(entry.computer, entry.child.id);
      const sig = JSON.stringify([entry, since(entry.at), Boolean(live)]) + (entry.kind === "quota" ? "" : rowSig({ computer: entry.computer, child: live?.child ?? entry.child }));
      return [`away:${entry.kind ?? "turn"}:${entry.key}`, sig, () => {
      if (entry.kind === "quota") {
        const shell = rowShell({ tone: "done" });
        shell.button.classList.add("home-quota-row");
        shell.title.textContent = entry.title;
        const meta = el("span", "home-row-meta");
        meta.append(hostMark(entry.computer), el("span", "home-age", age(new Date(entry.at).toISOString())));
        shell.button.append(meta);
        const usage = el("span", "handoff-link handoff-tag", "Usage ↗");
        meta.append(usage);
        shell.button.addEventListener("click", () => openUsage());
        return shell.button;
      }
      const child = live?.child ?? entry.child;
      const shell = rowShell({ tone: "done", sub: replySub(child) });
      shell.title.textContent = child.title || child.label || projectOf(child);
      const meta = el("span", "home-row-meta");
      meta.append(el("span", "home-project", projectOf(child)), hostMark(entry.computer));
      const now = !live ? "closed" : child.approvalPending ? "approval" : NOW_WORD[child.agentStatus];
      if (now) meta.append(el("span", "home-why", now));
      meta.append(el("span", "home-age", `done ${age(new Date(entry.at).toISOString())}`));
      shell.button.append(meta);
      shell.button.disabled = !live;
      shell.button.addEventListener("click", () => { if (live) open(entry.computer, live.child); });
      return decorateHomeHandoff(shell.button, entry.computer, child, sessions(state.merged, { includeOffline: true }));
      }];
    })];
    renderFinished();
  }
  block("finished").querySelector(".home-away-dismiss").addEventListener("click", () => away.dismiss());
  block("finished").querySelector(".home-all-good").addEventListener("click", async () => {
    // What is on the list now; work that ends while the question stands is not answered with it.
    const keys = [...waitingKeys];
    const rows = doneRows();
    const answer = await ask({ title: `Mark ${keys.length} jobs as checked?`, text: "They leave this list. The chats and their changes stay.",
      choices: [{ id: "good", label: `All ${keys.length} look good` }] });
    if (answer !== "good") return;
    for (const row of rows) tellSeen(row);
    checked.add(...keys, ...rows.map(turnKey));
  });

  function overviewChild(target) {
    if (!target) return null;
    for (const row of sessions(state.merged, { includeOffline: true })) {
      const t = row.child.target;
      if (t && t.server === target.server && t.workspace === target.workspace && t.tab === target.tab
        && t.pane === target.pane && t.source === target.source && t.session === target.session) return row;
    }
    return null;
  }

  /** The session a scheduled run was launched into, while the overview still lists it. */
  function launched({ run, computer }) {
    const launch = run.launch ?? {};
    return sessions(state.merged, { includeOffline: true }).find((row) => row.computer === computer && launch.paneId
      && row.child.target?.pane === launch.paneId && (!launch.server || row.child.target?.server === launch.server));
  }

  // ---- what waits for a check -------------------------------------------

  /** Chats that ended their turn and were not looked at. */
  const doneRows = () => sessions(state.merged).filter((row) => sessionKind(row.child) === "done" && !checked.has(turnKey(row)));

  const lines = new Map();   // return key -> { add, del }, once its changes are read
  const unread = new Map();  // return key -> when its changes could not be read; asked again after a minute
  const sendBack = new Map(); // key -> { open, text, note, busy }: survives a redraw

  function readLines(computer, receipt) {
    const key = returnKey(receipt);
    if (lines.has(key) || !receipt.target || Date.now() - (unread.get(key) ?? 0) < 60_000) return;
    lines.set(key, null);
    returnFiles(computer, receipt).then((files) => { lines.set(key, countLines(files)); renderReturns(); }, () => { lines.delete(key); unread.set(key, Date.now()); });
  }

  /** A return or a run is one job with the turn its session ended: both are checked, or the turn would ask again. */
  function check(key, row) {
    if (row) tellSeen(row);
    checked.add(key, ...(row && sessionKind(row.child) === "done" ? [turnKey(row)] : []));
  }

  /** One finished job: title and where it ran, then what it says, its changes and the two answers. */
  function checkRow({ key, title, tone, chip, tag, project, computer, at, text, diff, openIt, target, live }) {
    const sending = sendBack.get(key);
    const shell = rowShell({ tone, sub: el("span", "home-row-sub", text) });
    shell.title.textContent = title;
    const meta = el("span", "home-row-meta");
    if (tag) meta.append(el("span", "home-tag", tag));
    if (chip) meta.append(el("span", `home-chip ${chip.cls}`, chip.text));
    if (project) meta.append(el("span", "home-project", project));
    meta.append(hostMark(computer), el("span", "home-age", age(at)));
    shell.button.append(meta);
    shell.button.addEventListener("click", openIt);
    const acts = el("div", "home-acts");
    if (diff && (diff.add || diff.del)) acts.append(el("span", "home-add", `+${diff.add}`), el("span", "home-del", `\u2212${diff.del}`));
    const fine = el("button", "home-act good", "Looks good");
    fine.type = "button";
    fine.setAttribute("aria-label", `${title}: looks good`);
    fine.addEventListener("click", () => check(key, live?.()));
    acts.append(fine);
    if (target?.session) {
      const back = el("button", "home-act", "Send back");
      back.type = "button";
      back.setAttribute("aria-label", `Send ${title} back`);
      back.setAttribute("aria-expanded", String(Boolean(sending)));
      back.addEventListener("click", () => {
        if (sendBack.has(key)) sendBack.delete(key); else sendBack.set(key, { text: "", note: "", busy: false });
        renderReturns();
        [...block("finished").querySelectorAll(".home-send-back")].find((form) => form.dataset.key === key)?.querySelector("input")?.focus();
      });
      acts.append(back);
    }
    const item = el("div", "home-item check");
    item.append(shell.button, acts);
    if (sending) item.append(sendBackForm(key, title, computer, target, sending, live));
    return item;
  }

  function sendBackForm(key, title, computer, target, sending, live) {
    const form = el("form", "home-reply home-send-back");
    form.dataset.key = key;
    const input = el("input", "home-reply-input");
    input.type = "text";
    input.value = sending.text;
    input.placeholder = "What is missing?";
    input.setAttribute("aria-label", `What is missing in ${title}?`);
    input.readOnly = sending.busy;
    // Other words are another message: only an unchanged second try keeps its id.
    input.addEventListener("input", () => { sending.text = input.value; delete sending.deliveryId; });
    input.addEventListener("keydown", (event) => { if (event.key === "Escape") { event.stopPropagation(); sendBack.delete(key); renderReturns(); } });
    const send = el("button", "home-act", "Send");
    send.disabled = sending.busy;
    const note = el("span", `home-reply-note${sending.note && !sending.busy ? " error" : ""}`, sending.note);
    note.setAttribute("role", "status");
    form.append(input, send, note);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const text = sending.text.trim();
      if (!text || sending.busy) return;
      const before = live?.(); // the turn this answers, not one that ends while it is sent
      Object.assign(sending, { busy: true, note: "Sending\u2026" });
      renderReturns();
      try {
        // The same id on a second try: the Hook never types it twice.
        sending.deliveryId ??= crypto.randomUUID().replaceAll("-", "");
        const body = await hookPost(computer, "/v1/hand-off", { target, text, deliveryId: sending.deliveryId });
        if (!body?.delivered && !body?.queued) throw new Error(body?.deliveryUncertain ? "It may not have arrived; look in the chat." : "It could not be delivered.");
        sendBack.delete(key);
        check(key, before);
      } catch (error) {
        Object.assign(sending, { busy: false, note: error?.message || "Could not send." });
        renderReturns();
      }
    });
    return form;
  }

  const firstLine = (text) => String(text ?? "").split("\n").find((line) => line.trim())?.trim().slice(0, 240) ?? "";

  function returnItem(entry) {
    const r = entry.receipt;
    const key = returnKey(r);
    const status = String(r.returned.state);
    const cls = status === "failed" ? "failed" : status === "gone" ? "gone" : status === "done" ? "done" : "needs";
    return { key, at: String(r.returned.at), computer: entry.computer, project: r.project, title: r.label || r.project || "Worker",
      tone: cls === "needs" ? "waiting" : cls === "failed" ? "failed" : "done",
      chip: cls === "done" ? null : { cls, text: RETURN_STATE[status] ?? status },
      text: firstLine(r.returned.reply || r.returned.question || r.returned.error), target: r.target, receipt: r, live: () => overviewChild(r.target),
      openIt: () => { showSection("review"); sectionHandle("review")?.openReturn?.(key); } };
  }

  function runItem(entry) {
    const { run, schedule } = entry;
    const status = String(run.status);
    const cls = status === "failed" ? "failed" : status === "finished" ? "done" : status === "skipped" ? "gone" : "needs";
    const match = launched(entry);
    return { key: entry.id, at: entry.at, computer: entry.computer, project: run.project, title: schedule.name || "Scheduled prompt", tag: "Scheduled",
      tone: cls === "needs" ? "waiting" : cls === "failed" ? "failed" : "done",
      chip: cls === "done" ? null : { cls, text: RUN_STATE[status] ?? status }, text: firstLine(run.reason), target: match?.child.target, live: () => launched(entry),
      openIt: () => { const now = launched(entry); if (now) open(now.computer, now.child); else showSection("schedules"); } };
  }

  function turnItem(row) {
    const { computer, child } = row;
    return { key: turnKey(row), at: child.statusSince ?? child.lastChangedAt ?? "", computer, project: projectOf(child), title: child.title || child.label || projectOf(child),
      tone: "done", text: firstLine(child.lastReply), target: child.target, live: () => row, openIt: () => open(computer, store.find(computer, child.id)?.child ?? child) };
  }

  const order = stableOrder();
  function renderReturns() {
    const items = [];
    const mine = new Set(); // panes a return already speaks for
    before = 0;
    const recent = (at) => Date.now() - (Date.parse(at) || 0) < NEW_MS;
    const ids = new Set();
    for (const list of receipts.values()) for (const entry of list) {
      if (!entry.receipt?.returned) continue;
      const key = returnKey(entry.receipt);
      if (ids.has(key)) continue; // two computers can report the same return
      ids.add(key);
      if (checked.return(entry.receipt) || !recent(entry.receipt.returned.at)) {
        before++;
        // Checked on the other page or before an update: the turn that made this return is checked with it, a later one is not.
        const row = checked.return(entry.receipt) && overviewChild(entry.receipt.target);
        if (row && !(Date.parse(row.child.statusSince) > Date.parse(entry.receipt.returned.at) + 60_000)) mine.add(row.key);
        continue;
      }
      items.push(returnItem(entry));
      const row = overviewChild(entry.receipt.target);
      if (row) mine.add(row.key);
    }
    for (const list of runs.values()) for (const entry of list) {
      if (checked.run(entry.id) || !recent(entry.at)) continue;
      items.push(runItem(entry));
      const row = launched(entry);
      if (row) mine.add(row.key);
    }
    for (const row of doneRows()) if (!mine.has(row.key)) items.push(turnItem(row));
    items.sort((a, b) => b.at.localeCompare(a.at));
    waitingKeys = items.map((item) => item.key);
    waitingWork.set(items.map(({ key, computer, target }) => ({ key, computer, target })));
    returnTotal = items.length;
    const shown = order(expanded ? items : items.slice(0, MAX_RETURNS), (item) => item.key);
    returnRows = shown.map((item) => {
      if (item.receipt && isVisible()) readLines(item.computer, item.receipt);
      const diff = lines.get(item.key) ?? null;
      const sending = sendBack.get(item.key);
      // While a remark is being typed the age stands still, so the field is not rebuilt under the cursor.
      const sig = JSON.stringify([item, diff, sending ? [sending.busy, sending.note] : age(item.at)]);
      return [`check:${item.key}`, sig, () => checkRow({ ...item, diff })];
    });
    renderFinished();
  }
  return { renderAway, renderReturns, subscribe() {
    const stops = [away.subscribe(renderAway), checked.subscribe(() => { if (isVisible()) renderReturns(); })];
    return () => { for (const stop of stops) stop(); };
  } };
}
