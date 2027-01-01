// An agent whose last turn broke off. The Hook keeps such a row's status as done, for apps
// that do not know `stopped`, and says why in a fixed word, never in the error's own text.

/** Marks the rows that stopped on a fault, as they arrive. */
export function markStopped(merged) {
  for (const { overview } of merged?.computers ?? []) {
    for (const child of (overview?.groups ?? []).flatMap((group) => group.children ?? [])) {
      if (child.stopped?.reason && ["idle", "done"].includes(child.agentStatus)) child.agentStatus = "error";
    }
  }
  return merged;
}

const WHY = { server: "server fault", "sign-in": "signed out", killed: "out of memory or killed" };

/** When a limit ends: "5:10 PM" today, "Thu 5:10 PM" within a week, else "Jan 7". */
function backAt(until, now) {
  const at = new Date(until), time = at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (at.toDateString() === new Date(now).toDateString()) return time;
  return at - now < 6 * 86_400_000 ? `${at.toLocaleDateString([], { weekday: "short" })} ${time}` : at.toLocaleDateString([], { month: "short", day: "numeric" });
}

/** "stopped: usage limit, back 5:10 PM", or "stopped with an error" when no reason is known. */
export function stopWords({ stopped } = {}, now = Date.now()) {
  if (stopped?.continueAt) return `stopped: usage limit, continues ${Date.parse(stopped.continueAt) > now ? backAt(stopped.continueAt, now) : "now"}`;
  if (stopped?.reason === "usage-limit") return `stopped: usage limit${Date.parse(stopped.until) > now ? `, back ${backAt(stopped.until, now)}` : ""}`;
  return Object.hasOwn(WHY, stopped?.reason ?? "") ? `stopped: ${WHY[stopped.reason]}` : "stopped with an error";
}
/** The same as a line of its own. */
export const stopLine = (child) => stopWords(child).replace("s", "S");

/** One id for "Try again" on one stop of one conversation: two windows, or a press after a lost answer, send one message. */
export const againId = ({ stopped, target }) => `again-${Date.parse(stopped.at)}-${target.session}`.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);

/** The one step that fits the reason, or null: then a message is all there is. */
export function stopStep({ stopped, target } = {}, now = Date.now()) {
  if (!target) return null;
  if (stopped?.reason === "server") return { kind: "again", label: "Try again" };
  if (stopped?.reason === "sign-in") return { kind: "terminal", label: "Sign in" };
  if (stopped?.reason !== "usage-limit" || !stopped.until) return null;
  if (stopped.continueAt) return { kind: "cancel", label: "Do not continue" };
  if (Date.parse(stopped.until) <= now) return { kind: "again", label: "Continue" };
  return { kind: "later", label: `Continue ${new Date(stopped.until).toDateString() === new Date(now).toDateString() ? "at " : ""}${backAt(stopped.until, now)}` };
}
