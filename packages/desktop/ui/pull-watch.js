// Watch on a pull request, as the screens say it: the switch and its line in
// Changes, the eye in the list of agents, and the card of a wake in the chat.
// The Hook does the watching (packages/cli/src/bridge/pull-watch.ts).

const EYE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3"/></svg>';

/** An eye; with `label` it speaks for itself, without one the words stand beside it. */
export function eye(className, label = "") {
  const mark = document.createElement("span");
  mark.className = className;
  mark.innerHTML = EYE;
  if (label) { mark.title = label; mark.setAttribute("role", "img"); mark.setAttribute("aria-label", label); }
  return mark;
}

const LAST = { working: "The agent is working on it.", other: "The agent was told." };

/** What a request says about its Watch: `{ state, title, lines }`. `request` is the host's word, "pull request". */
export function watchWords(watch, { request = "pull request", working = false } = {}) {
  const { on, wakes = 0, limit = 3, stopped, last, mine, error } = watch;
  const cause = last && wakes ? `${last.cause}.` : "";
  if (on) return { state: "on", title: `Watching · ${wakes} of ${limit} wakes`, lines: [
    ...(mine === false ? ["It wakes another agent. Turn it off and on here to have it wake this one."] : []),
    ...(cause ? [`${cause} ${mine !== false && working ? LAST.working : LAST.other}`] : []),
    ...(error ? ["The host did not answer the last time. Phren keeps trying."] : [])] };
  if (stopped === "limit") return { state: "stopped", title: "Watch stopped", lines: [`The agent woke ${limit} times. Turn Watch on again to allow ${limit} more.`] };
  if (stopped === "gone") return { state: "stopped", title: "Watch stopped", lines: ["The agent it woke was closed. Turn Watch on again to wake this one."] };
  return { state: "off", title: "", lines: [`A failed check, a review, a comment or a conflict on this ${request} wakes the agent when Watch is on.`] };
}

const WAKE = /^Watch woke you \((\d+) of (\d+)\) · (.{1,80}?) · (.+) · ([0-9a-f]{0,7})\n/;
const ORDINAL = { 1: "First", 2: "Second", 3: "Third" };

/** The parts of a wake's message, or null for any other text. */
export function parseWake(text) {
  const found = WAKE.exec(text ?? "");
  if (!found) return null;
  const [line, number, limit, request, cause, sha] = found, rest = text.slice(line.length), url = /^(https?:\/\/\S+)/.exec(rest)?.[1] ?? "";
  return { request, cause, sha, url, count: `${ORDINAL[number] ?? `${number}.`} wake of ${limit}`, body: rest.slice(url.length).trim() };
}

export const WATCH_CSS = `
.chg-watch{display:flex;align-items:center;gap:7px;margin-left:auto;padding:0;border:0;background:none;color:var(--text-2);font:12px system-ui,sans-serif;cursor:pointer}
.chg-watch:disabled{cursor:default;opacity:.6}
.chg-watch-track{width:30px;height:17px;box-sizing:border-box;border:1px solid var(--muted);border-radius:999px;position:relative;transition:background .15s ease}
.chg-watch-track::after{content:"";position:absolute;top:2px;left:2px;width:11px;height:11px;border-radius:50%;background:var(--muted);transition:transform .15s ease,background .15s ease}
.chg-watch[aria-checked="true"] .chg-watch-track{background:var(--accent-solid);border-color:var(--accent-solid)}
.chg-watch[aria-checked="true"] .chg-watch-track::after{transform:translateX(13px);background:var(--on-accent)}
.chg-watch-note{display:flex;flex-direction:column;gap:3px;margin:8px 0;font-size:12.5px;color:var(--muted)}
.chg-watch-title{display:flex;align-items:center;gap:6px;color:var(--accent)}.chg-watch-note.stopped .chg-watch-title{color:var(--waiting);font-weight:600}
.chg-watch-eye{display:inline-flex;width:15px;height:15px;flex:none}.chg-watch-eye svg{width:100%;height:100%}
.chg-card-watch{display:inline-flex;width:14px;height:14px;align-self:center;color:var(--accent)}.chg-card-watch svg{width:100%;height:100%}
@media (prefers-reduced-motion:reduce){.chg-watch-track,.chg-watch-track::after{transition:none}}
`;
