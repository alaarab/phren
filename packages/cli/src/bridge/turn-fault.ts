// Why an agent's last turn broke off, for its row. Read from the record the
// agent itself keeps, and told in a few fixed words: the error's own text can
// carry addresses or account names and never leaves the Hook. Any later turn,
// answer or stop by the person means the fault is over.
//
// Claude sends no Stop for such a turn, so its pane would go on reading as
// working. The row's `agentStatus` becomes idle, which an app that does not
// know `stopped` shows as done.
import { open } from "node:fs/promises";
import { type Json, object, objects } from "./protocol.js";
import { transcriptPath } from "./transcripts.js";

export const FAULT_REASONS = ["usage-limit", "server", "sign-in", "killed", "other"] as const;
export interface TurnFault { reason: typeof FAULT_REASONS[number]; /** When the turn broke off. */ at: string; /** When a usage limit ends, if the record says so. */ until?: string }

const SOURCES = new Set(["claude", "codex", "opencode"]);
const TAIL_BYTES = 128 * 1024;
const LIMIT = /\b(?:hit your|usage limit|limit reached|out of (?:extra )?usage|insufficient (?:quota|credits?|balance))\b/i;
const SERVER = /\b(?:timed? ?out|timeout|overloaded|stream disconnected|error sending request|connection (?:dropped|refused|reset|error|failed)|no response from|internal server error|bad gateway|service unavailable)\b|\b5\d\d\b/i;
const SIGN_IN = /\b(?:please run \/login|not logged in|log ?in again|sign ?in again|invalid api key|token (?:has )?expired|unauthorized)\b/i;
const KILLED = /\b(?:out of memory|heap limit|SIGKILL|was killed)\b/i;

/** The words of the error decide only where its kind says nothing. */
function fromText(text: string): TurnFault["reason"] {
  return LIMIT.test(text) ? "usage-limit" : SIGN_IN.test(text) ? "sign-in" : KILLED.test(text) ? "killed" : SERVER.test(text) ? "server" : "other";
}
const fromStatus = (status: unknown): TurnFault["reason"] | undefined =>
  status === 401 ? "sign-in" : status === 402 || status === 429 ? "usage-limit" : status === 408 || (typeof status === "number" && status >= 500) ? "server" : undefined;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
/** "try again at Jan 7th, 2027 5:10 PM", "resets 3pm", "resets Jan 2, 12pm (Europe/Berlin)": this computer's
 * time, as the agent wrote it. Another time zone, or anything else, is left out rather than guessed. */
export function limitEnds(text: string, from: number): string | undefined {
  const match = /\b(?:resets|try again)(?: at)? (?:([a-z]{3})[a-z]* (\d{1,2})(?:st|nd|rd|th)?,?(?: (\d{4}))?,? (?:at )?)?(\d{1,2})(?::(\d{2}))? ?([ap])\.?m\b\.?(?: \(([\w/+-]+)\))?/i.exec(text);
  if (!match || !Number.isFinite(from)) return undefined;
  const [, month, day, year, hour, minute, half, zone] = match, now = new Date(from);
  if (zone && zone !== Intl.DateTimeFormat().resolvedOptions().timeZone) return undefined;
  const monthIndex = month ? MONTHS.indexOf(month.toLowerCase()) : now.getMonth();
  if (monthIndex < 0 || Number(hour) < 1 || Number(hour) > 12 || Number(minute ?? 0) > 59) return undefined;
  const at = new Date(year ? Number(year) : now.getFullYear(), monthIndex, day ? Number(day) : now.getDate(), Number(hour) % 12 + (half!.toLowerCase() === "p" ? 12 : 0), Number(minute ?? 0));
  // Without a day, or without a year, the next such time is meant.
  if (at.getTime() <= from && !year) { if (month) at.setFullYear(at.getFullYear() + 1); else at.setDate(at.getDate() + 1); }
  return at.getTime() > from ? at.toISOString() : undefined;
}

function claudeFault(raw: Json): TurnFault["reason"] | undefined {
  if (raw.isApiErrorMessage !== true) return undefined;
  const kind = String(raw.error ?? ""), text = claudeText(raw);
  // A full limit says so; any other refusal for too many requests is the server's.
  if (kind === "rate_limit") return LIMIT.test(text) || raw.quotaLimits ? "usage-limit" : "server";
  if (kind === "billing_error") return "usage-limit";
  if (/^(?:authentication|oauth)/.test(kind)) return "sign-in";
  if (/^(?:server_error|overloaded)/.test(kind)) return "server";
  return fromStatus(raw.apiErrorStatus) ?? fromText(text);
}
function claudeText(raw: Json): string {
  const content = object(raw.message).content;
  return (typeof content === "string" ? content : objects(content).map(block => String(block.text ?? "")).join(" ")).slice(0, 2_000);
}

function codexFault(error: Json): TurnFault["reason"] {
  const info = error.codex_error_info, kind = typeof info === "string" ? info : Object.keys(object(info))[0] ?? "";
  if (kind === "usage_limit_exceeded") return "usage-limit";
  if (kind === "unauthorized") return "sign-in";
  if (/^(?:server_overloaded|internal_server_error|http_connection_failed|response_)/.test(kind)) return "server";
  return fromText(String(error.message ?? ""));
}

function opencodeFault(error: Json): TurnFault["reason"] {
  const byStatus = fromStatus(error.status);
  if (byStatus) return byStatus;
  const byText = fromText(String(error.message ?? ""));
  return byText === "other" && error.type === "provider.auth" && error.status === undefined ? "sign-in" : byText;
}

/** The fault the conversation's last turn ended on, or undefined. */
export function turnFaultFromLines(lines: readonly string[], source: string): TurnFault | undefined {
  let fault: TurnFault | undefined;
  const ended = (reason: TurnFault["reason"], text: string, at: unknown) => {
    const time = Date.parse(String(at));
    if (!Number.isFinite(time)) return undefined;
    const until = reason === "usage-limit" ? limitEnds(text, time) : undefined;
    return { reason, at: new Date(time).toISOString(), ...(until ? { until } : {}) };
  };
  for (const line of lines) {
    if (!line.trim()) continue;
    let raw: Json;
    try { raw = object(JSON.parse(line)); } catch { continue; }
    if (source === "claude") {
      if (raw.isSidechain === true || (raw.type !== "user" && raw.type !== "assistant")) continue;
      const reason = raw.type === "assistant" ? claudeFault(raw) : undefined;
      fault = reason && ended(reason, claudeText(raw), raw.timestamp);
    } else if (source === "codex") {
      const payload = object(raw.payload), type = String(payload.type);
      if (raw.type === "event_msg" && /^task_completed?$/.test(type)) {
        const error = object(payload.error);
        fault = Object.keys(error).length ? ended(codexFault(error), String(error.message ?? ""), raw.timestamp) : undefined;
      } else if (raw.type === "event_msg" && ["task_started", "turn_aborted", "user_message"].includes(type)) fault = undefined;
      else if (raw.type === "response_item" && payload.type === "message" && payload.role === "user") fault = undefined;
    } else if (source === "opencode") {
      if (raw.type !== "assistant/message" && raw.type !== "user/message") continue;
      const error = object(object(raw.data).error);
      fault = Object.keys(error).length && !/abort|interrupt/i.test(String(error.type)) ? ended(opencodeFault(error), String(error.message ?? ""), raw.time) : undefined;
    }
  }
  return fault;
}

/** One answer per transcript while its file is unchanged: every overview asks for every agent. */
const answers = new Map<string, { stamp: string; fault: TurnFault | undefined }>();

/** The same for a conversation on this computer. `since` is when its last prompt was sent: an older fault is not that turn's. */
export async function readTurnFault(source: string, session: string, since?: string): Promise<TurnFault | undefined> {
  if (!SOURCES.has(source)) return undefined;
  const file = await transcriptPath(source as "claude", session).catch(() => undefined);
  const handle = file ? await open(file, "r").catch(() => undefined) : undefined;
  if (!file || !handle) return undefined;
  try {
    const { size, dev, ino, mtimeMs } = await handle.stat();
    const key = `${source}\0${file}`, stamp = `${dev}:${ino}:${size}:${mtimeMs}`;
    let answer = answers.get(key);
    if (answer?.stamp !== stamp) {
      const start = Math.max(0, size - TAIL_BYTES), buffer = Buffer.alloc(size - start);
      await handle.read(buffer, 0, buffer.length, start);
      const lines = buffer.toString("utf8").split("\n");
      answer = { stamp, fault: turnFaultFromLines(start > 0 ? lines.slice(1) : lines, source) };
      answers.delete(key); answers.set(key, answer);
      while (answers.size > 128) answers.delete(answers.keys().next().value!);
    }
    return answer.fault && !(since && Date.parse(answer.fault.at) < Date.parse(since)) ? answer.fault : undefined;
  } catch { return undefined; } finally { await handle.close().catch(() => undefined); }
}
