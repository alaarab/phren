import { findPhrenPath } from "../phren-paths.js";
import { creditsText, HARNESS_NAMES, resetsIn, USAGE_SOURCES } from "../computers/read.js";
import { hookRequest } from "./client.js";
import { notLinkedFrom, type NotLinkedComputer } from "./hand-off.js";
import { optionalHookPeers, peerRequest, type HookPeer } from "./peers.js";
import { peersThroughHook } from "./peer-fanout.js";
import { creditSummary } from "./claude-credits.js";
import { errorCode, object, type Json } from "./protocol.js";
import { NEAR_LIMIT_LEFT, windowExhausted, windowLeft, type AccountUsage, type ApiCredit, type Subscription, type UsageCredits, type UsageWindow } from "./usage.js";

export { NEAR_LIMIT_LEFT };

/**
 * Every computer's agent usage merged by account, for a conductor choosing
 * where to send work: `account_usage` and `phren dispatch usage`. Read like
 * `live_sessions`: this Hook, then each linked Hook over its pinned pipe, with
 * unreachable and unlinked computers listed apart.
 *
 * The merge follows the phone's cards: one account is one allowance whichever
 * computers report it, so each window comes from the newest report that has
 * it (`mergedWindows`). Claude and Codex
 * rows merge by their account key; a Claude login with no identity
 * (`claude:home:<id>`) stays per computer, since two unknown logins are not
 * one account. A window whose reset time has passed says `reset` and has no
 * percent, and a report older than STALE_AFTER_MS is flagged stale.
 *
 * A Claude home with no readable login and nothing to show is a placeholder
 * named only by its label ("work Team"). When that label names an account
 * some computer reports (its own label, its email, or the email's name with
 * its plan), the placeholder's computer joins that account's row instead of
 * standing as a row of its own (`placeholderTarget`).
 *
 * `nearLimit` is information: the owner often wants quota used before it
 * resets. Only `exhausted` (a window at 100% or refusing requests) rules an
 * account out.
 */

/** A report older than this is flagged: the Hook reads each account at most once a minute. */
export const STALE_AFTER_MS = 15 * 60_000;
/** ElevenLabs is left out: every read of it spends a request against its key's quota. */
const SOURCES = USAGE_SOURCES.join(",");
const USAGE_ROUTE = `/v1/usage?${new URLSearchParams({ sources: SOURCES, goPlan: "1", accounts: "all" })}`;

export interface AccountWindow {
  id: string;
  name: string;
  asOf?: string;
  usedPercent?: number;
  leftPercent?: number;
  resetsAt?: string;
  resetsIn?: string;
  /** Reset since its report: the allowance is back, but no new percent is known. */
  reset?: true;
  /** The service is refusing requests on this window now. */
  limited?: true;
  /** At 100% or refused: no quota on this window until it resets. */
  exhausted?: true;
  usedUSD?: number;
  limitUSD?: number;
  /** An API credit window: dollars left and its expiry. */
  remainingUSD?: number;
  expiresAt?: string;
}

export interface AccountUsageRow {
  /** `source` or `source|key`, as the phone keys its cards. */
  id: string;
  harness: string;
  name: string;
  /** The login's email, else the account's label, when the Hook names one. */
  account?: string;
  windows: AccountWindow[];
  /** Least room on any window with a percent, the API credits counted as one balance; `limited` counts as 0. */
  leftPercent?: number;
  /** Under 20% left on some window or the credits together. Information, not a reason to avoid the account. */
  nearLimit: boolean;
  /** A window is at 100% or refusing requests: never dispatch to it until `availableIn`. */
  exhausted: boolean;
  /** When the last exhausted window resets, as "3h 10m". */
  availableIn?: string;
  spend?: { amountUSD: number; period: string };
  subscription?: Subscription;
  /** Codex's credit balance from the newest report that has one. */
  credits?: UsageCredits;
  /** A Claude account's entered API credits added up over its unexpired credit windows (an estimate). */
  apiCredit?: ApiCredit;
  updatedAt?: string;
  /** How old the standing report is, as "4m" or "2d 3h". */
  age?: string;
  stale: boolean;
  /** The computer whose report stands. */
  from?: string;
  /** Where it is signed in, with the Claude account id dispatch takes there. */
  computers: Array<{ name: string; account?: string }>;
  message?: string;
}

export interface AccountUsageView {
  accounts: AccountUsageRow[];
  /** Harnesses no computer reported numbers for, with what each Hook said. */
  noData: Array<{ harness: string; name: string; computers: string[]; message?: string }>;
  /** The computers that answered, this one first. */
  computers: string[];
  unreachable: Array<{ computer: string; error: string; code?: string }>;
  /** Registered in the store but not linked in hooks.yaml: their usage is unknown, not zero. */
  notLinked: NotLinkedComputer[];
  enrolled: number;
  peerError?: string;
}

export interface ComputerUsage { computer: string; accounts: AccountUsage[] }

const date = (value: string | undefined) => value ? Date.parse(value) : NaN;
const hasData = (usage: AccountUsage) => usage.windows.length > 0 || Boolean(usage.spend) || Boolean(usage.subscription) || Boolean(usage.credits);
const newer = <T extends { usage: AccountUsage }>(a: T, b: T): T => (date(b.usage.updatedAt) || 0) > (date(a.usage.updatedAt) || 0) ? b : a;

export function ageText(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  const days = Math.floor(minutes / 1440), hours = Math.floor(minutes % 1440 / 60);
  return days ? `${days}d ${hours}h` : hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

/** The phone's card key, except that a Claude login with no identity stays on its own computer. */
export function accountIdentity(usage: AccountUsage, computer: string): string {
  const key = usage.account?.key;
  if (!key || key === usage.source) return usage.source;
  return key.startsWith(`${usage.source}:home:`) ? `${usage.source}|${key}@${computer}` : `${usage.source}|${key}`;
}

/** Percent used and left, with a passed reset reported as reset rather than as its old percent. */
export function settleWindow(window: UsageWindow, now: number): AccountWindow {
  const out: AccountWindow = { id: window.id, name: window.name };
  if (window.asOf) out.asOf = window.asOf;
  const resetAt = date(window.resetsAt);
  const reset = window.reset === true || Number.isFinite(resetAt) && resetAt <= now;
  const left = windowLeft(window, now);
  if (reset) out.reset = true;
  else if (typeof window.usedPercent === "number") out.usedPercent = window.usedPercent;
  if (left !== undefined) out.leftPercent = left;
  if (window.resetsAt && !reset) { out.resetsAt = window.resetsAt; const until = resetsIn(window.resetsAt, now); if (until) out.resetsIn = until; }
  if (window.limited && !reset) out.limited = true;
  if (windowExhausted(window, now)) out.exhausted = true;
  if (window.usedUSD !== undefined) out.usedUSD = window.usedUSD;
  if (window.limitUSD !== undefined) out.limitUSD = window.limitUSD;
  // A credit's expiry is its `resetsAt`; an older Hook sends only that.
  const credit = window.id.startsWith("credit:");
  const remaining = window.remainingUSD ?? (credit && window.usedUSD !== undefined && window.limitUSD !== undefined
    ? Math.round(Math.max(0, window.limitUSD - window.usedUSD) * 100) / 100 : undefined);
  const expiresAt = window.expiresAt ?? (credit ? window.resetsAt : undefined);
  if (remaining !== undefined) out.remainingUSD = remaining;
  if (expiresAt !== undefined) out.expiresAt = expiresAt;
  return out;
}

const isCredit = (window: AccountWindow) => window.id.startsWith("credit:");

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** The room in an account's API credits, one balance as capacityRoom counts them: the credits with a percent
 * pool, their limits and spend summed. */
function creditRoom(windows: readonly AccountWindow[]): number | undefined {
  const credit = windows.filter(w => isCredit(w) && w.leftPercent !== undefined);
  if (!credit.length) return undefined;
  if (credit.every(w => finite(w.usedUSD) && finite(w.limitUSD))) {
    const limit = credit.reduce((sum, w) => sum + w.limitUSD!, 0), used = credit.reduce((sum, w) => sum + w.usedUSD!, 0);
    return limit > 0 ? Math.max(0, Math.min(100, Math.round((limit - used) / limit * 100))) : 0;
  }
  const lefts = credit.map(w => w.leftPercent).filter((value): value is number => value !== undefined);
  return lefts.length ? Math.max(...lefts) : undefined;
}

/** Least room across an account's windows, its API credits counted as one; undefined when none has a percent. */
export function roomLeft(windows: readonly AccountWindow[]): number | undefined {
  const known = windows.filter(w => !isCredit(w)).map(w => w.leftPercent).filter((value): value is number => value !== undefined);
  const credit = creditRoom(windows);
  if (credit !== undefined) known.push(credit);
  return known.length ? Math.min(...known) : undefined;
}

function accountName(usage: AccountUsage): string | undefined {
  const named = (usage as AccountUsage & { accountName?: unknown }).accountName;
  const label = usage.account?.label;
  return usage.account?.email ?? (typeof named === "string" && named ? named : undefined)
    ?? (label && label.toLowerCase() !== (HARNESS_NAMES[usage.source] ?? usage.source).toLowerCase() ? label : undefined);
}

const words = (text: string) => text.trim().toLowerCase().replace(/\s+/g, " ");
/** A Claude home with no login Phren can read and no numbers: only its label names it. */
const isPlaceholder = (usage: AccountUsage) => usage.source === "claude" && Boolean(usage.account?.key?.startsWith("claude:home:")) && !hasData(usage);

export interface NamedAccount { labels: readonly string[]; email?: string; plan?: string }

/**
 * Which identified account a placeholder's label names, by index: one whose
 * home carries the same label, else one whose email, email name, or email
 * name and plan ("sam Team") the label spells. Two equally good matches name
 * neither, and the provider's bare name ("Claude") names nothing.
 */
export function placeholderTarget(label: string | undefined, accounts: readonly NamedAccount[], provider = "Claude"): number | undefined {
  const wanted = words(label ?? "");
  if (!wanted || wanted === words(provider)) return undefined;
  const unique = (found: number[]) => found.length === 1 ? found[0] : undefined;
  const same = accounts.flatMap((account, index) => account.labels.some(item => words(item) === wanted) ? [index] : []);
  if (same.length) return unique(same);
  const spelled = accounts.flatMap((account, index) => {
    const email = words(account.email ?? ""), name = email.split("@")[0], plan = words(account.plan ?? "");
    if (!email) return [];
    if (wanted === email || wanted === name) return [{ index, plan: false }];
    if (!wanted.startsWith(`${name} `)) return [];
    const rest = wanted.slice(name.length + 1);
    // A login whose plan is unknown still answers to "name <plan>".
    return !plan || rest === plan ? [{ index, plan: rest === plan }] : [];
  });
  const exact = spelled.filter(item => item.plan);
  return unique((exact.length ? exact : spelled).map(item => item.index));
}

/** One row per account across every computer's report. */
export function mergeAccountUsage(reports: readonly ComputerUsage[], now = Date.now()): Pick<AccountUsageView, "accounts" | "noData"> {
  const groups = new Map<string, Array<{ computer: string; usage: AccountUsage }>>();
  const placeholders: Array<{ computer: string; usage: AccountUsage }> = [];
  for (const report of reports) for (const usage of report.accounts) {
    if (isPlaceholder(usage)) { placeholders.push({ computer: report.computer, usage }); continue; }
    const id = accountIdentity(usage, report.computer);
    groups.set(id, [...groups.get(id) ?? [], { computer: report.computer, usage }]);
  }
  // A placeholder joins the account its label names; one naming none keeps its own group.
  const identified = [...groups].filter(([, group]) => group[0].usage.source === "claude" && group.some(item => hasData(item.usage)) && !group[0].usage.account?.key?.startsWith("claude:home:"));
  const named = identified.map(([, group]) => ({ labels: group.map(item => item.usage.account?.label ?? "").filter(Boolean),
    email: group.find(item => item.usage.account?.email)?.usage.account?.email, plan: group.find(item => item.usage.subscription)?.usage.subscription?.plan }));
  const joined = new Map<string, Array<{ computer: string; usage: AccountUsage }>>();
  for (const item of placeholders) {
    const target = placeholderTarget(item.usage.account?.label, named);
    const id = target === undefined ? accountIdentity(item.usage, item.computer) : identified[target][0];
    if (target === undefined) groups.set(id, [...groups.get(id) ?? [], item]);
    else joined.set(id, [...joined.get(id) ?? [], item]);
  }
  const accounts: AccountUsageRow[] = [];
  const empty = new Map<string, { computers: string[]; messages: string[] }>();
  for (const [id, group] of groups) {
    const reporting = group.filter(item => hasData(item.usage));
    if (!reporting.length) {
      const entry = empty.get(group[0].usage.source) ?? { computers: [], messages: [] };
      for (const item of group) {
        if (!entry.computers.includes(item.computer)) entry.computers.push(item.computer);
        if (item.usage.message && !entry.messages.includes(item.usage.message)) entry.messages.push(item.usage.message);
      }
      empty.set(group[0].usage.source, entry);
      continue;
    }
    const source = group[0].usage.source;
    const subscriptions = group.filter(item => item.usage.subscription);
    const subscription = subscriptions.sort((a, b) =>
      (date(b.usage.subscription?.checkedAt) || date(b.usage.updatedAt) || 0) - (date(a.usage.subscription?.checkedAt) || date(a.usage.updatedAt) || 0))[0]?.usage.subscription;
    const withWindows = reporting.filter(item => item.usage.windows.length);
    const standing = (withWindows.length ? withWindows : reporting).reduce(newer);
    // A credit that expired since its report is gone, not reset.
    const windows = mergedWindows(withWindows).filter(window => !(window.id.startsWith("credit:") && date(window.expiresAt ?? window.resetsAt) <= now))
      .map(window => settleWindow(window, now));
    const apiCredit = creditSummary(windows);
    const spend = mergedSpend(source, reporting);
    const withCredits = reporting.filter(item => item.usage.credits);
    const credits = withCredits.length ? withCredits.reduce(newer).usage.credits : undefined;
    // The oldest retained observation determines whether all the numbers are current.
    const updated = windows.length
      ? Math.min(...windows.map(w => date(w.asOf ?? standing.usage.updatedAt)))
      : date(standing.usage.updatedAt);
    const leftPercent = roomLeft(windows);
    // An account's API credits are one balance, as capacityRoom counts them: a spent credit exhausts the
    // account only when every credit is spent.
    const creditSpent = windows.filter(w => w.id.startsWith("credit:")).every(w => w.exhausted);
    const exhausted = windows.filter(w => w.exhausted && (!w.id.startsWith("credit:") || creditSpent));
    // A credit's date is when it expires, not when it comes back.
    const availableAt = exhausted.filter(w => !w.id.startsWith("credit:")).map(w => w.resetsAt).filter((value): value is string => Boolean(value)).sort().at(-1);
    const availableIn = availableAt ? resetsIn(availableAt, now) : undefined;
    const name = accountName(standing.usage);
    const computers = [...reporting, ...joined.get(id) ?? []].map(item => ({ name: item.computer, ...(source === "claude" && item.usage.account?.id ? { account: item.usage.account.id } : {}) }))
      .filter((item, index, list) => list.findIndex(other => other.name === item.name && other.account === item.account) === index);
    accounts.push({
      id, harness: source, name: HARNESS_NAMES[source] ?? source, ...(name ? { account: name } : {}), windows,
      ...(leftPercent !== undefined ? { leftPercent } : {}),
      nearLimit: windows.some(w => w.limited) || leftPercent !== undefined && leftPercent < NEAR_LIMIT_LEFT,
      exhausted: exhausted.length > 0, ...(availableIn ? { availableIn } : {}),
      ...(spend ? { spend } : {}),
      ...(subscription ? { subscription } : {}),
      ...(credits ? { credits } : {}),
      ...(apiCredit ? { apiCredit } : {}),
      ...(standing.usage.updatedAt ? { updatedAt: standing.usage.updatedAt } : {}),
      ...(Number.isFinite(updated) ? { age: ageText(now - updated) } : {}),
      stale: !Number.isFinite(updated) || now - updated > STALE_AFTER_MS || windows.some(w => w.reset),
      from: standing.computer, computers,
      ...(standing.usage.message ? { message: standing.usage.message } : {}),
    });
  }
  const order = (source: string) => { const at = (USAGE_SOURCES as readonly string[]).indexOf(source); return at < 0 ? USAGE_SOURCES.length : at; };
  accounts.sort((a, b) => order(a.harness) - order(b.harness) || (a.account ?? "").localeCompare(b.account ?? "") || a.id.localeCompare(b.id));
  const noData = [...empty].filter(([source]) => !accounts.some(row => row.harness === source))
    .map(([source, entry]) => ({ harness: source, name: HARNESS_NAMES[source] ?? source, computers: entry.computers, ...(entry.messages[0] ? { message: entry.messages[0] } : {}) }))
    .sort((a, b) => order(a.harness) - order(b.harness));
  return { accounts, noData };
}

/**
 * One account's windows across computers. Each window is taken from the
 * newest observation of it, so a computer that has only seen the 5-hour
 * window never hides the weekly one another computer reported. Between
 * equally new reports the one with a reset time wins. The newest report's
 * order leads; windows only older reports carry follow.
 */
function mergedWindows(reports: Array<{ usage: AccountUsage }>): UsageWindow[] {
  const sorted = [...reports].sort((a, b) => (date(b.usage.updatedAt) || 0) - (date(a.usage.updatedAt) || 0));
  const chosen = new Map<string, { window: UsageWindow; at: number }>();
  for (const { usage } of sorted) {
    for (const window of usage.windows) {
      const asOf = window.asOf ?? usage.updatedAt;
      const observed = date(asOf);
      const at = Number.isFinite(observed) ? observed : -Infinity;
      const seen = chosen.get(window.id);
      if (!seen || at > seen.at || seen.at === at && !seen.window.resetsAt && window.resetsAt) {
        const inherited = asOf && asOf !== sorted[0].usage.updatedAt;
        chosen.set(window.id, { window: inherited ? { ...window, asOf } : window, at });
      }
    }
  }
  return [...chosen.values()].map(item => item.window);
}

/** OpenCode's ledgers are per computer and add up; OpenRouter is one key seen from several, counted once per key. */
function mergedSpend(source: string, reporting: Array<{ computer: string; usage: AccountUsage }>): AccountUsageRow["spend"] | undefined {
  const spends = reporting.filter(item => item.usage.spend);
  if (!spends.length) return undefined;
  const round = (value: number) => Math.round(value * 100) / 100;
  if (source === "opencode" || source === "opencode-go") {
    return { amountUSD: round(spends.reduce((sum, item) => sum + item.usage.spend!.amountUSD, 0)), period: spends[0].usage.spend!.period };
  }
  if (source === "openrouter") {
    const byKey = new Map<string, { computer: string; usage: AccountUsage }>();
    for (const item of spends) { const key = item.usage.accountId ?? `computer:${item.computer}`; const seen = byKey.get(key); byKey.set(key, seen ? newer(seen, item) : item); }
    return { amountUSD: round([...byKey.values()].reduce((sum, item) => sum + item.usage.spend!.amountUSD, 0)), period: spends[0].usage.spend!.period };
  }
  return spends.reduce(newer).usage.spend;
}

export interface ReadAccountUsageOptions {
  /** This computer's Hook; tests pass the fixture's socket. */
  hook?: (route: string) => Promise<Json>;
  peers?: () => Promise<{ peers: HookPeer[]; peerError?: string }>;
  peer?: (peer: HookPeer, route: string) => Promise<Json>;
  store?: string | null;
  now?: number;
}

/** This Hook's usage and every linked Hook's, merged by account. */
export async function readAccountUsage(options: ReadAccountUsageOptions = {}): Promise<AccountUsageView> {
  const hook = options.hook ?? (route => hookRequest(route, undefined, undefined, 30_000));
  // Peers through the Hook, which knows which are off, unless a test names its own (peer-fanout.ts).
  const [health, local, linked] = await Promise.all([hook("/v1/health"), hook(USAGE_ROUTE),
    options.peers || options.peer ? (options.peers ?? optionalHookPeers)() : peersThroughHook([USAGE_ROUTE, "/v1/health"], hook)]);
  const through = linked as { ask?: (peer: HookPeer, route: string) => Promise<Json> };
  const ask = options.peer ?? through.ask ?? ((peer: HookPeer, route: string) => peerRequest(peer, route, undefined, 20_000));
  const here = typeof object(health.computer).name === "string" ? String(object(health.computer).name) : "this computer";
  const reports: ComputerUsage[] = [{ computer: here, accounts: accountsOf(local) }];
  const unreachable: AccountUsageView["unreachable"] = [];
  const peerNames = new Map<string, string[]>();
  await Promise.all(linked.peers.map(async peer => {
    try {
      const [usage, peerHealth] = await Promise.all([ask(peer, USAGE_ROUTE), ask(peer, "/v1/health").catch(() => ({}) as Json)]);
      reports.push({ computer: peer.name, accounts: accountsOf(usage) });
      const computer = object(object(peerHealth).computer);
      peerNames.set(peer.name, [computer.name, ...(Array.isArray(computer.aliases) ? computer.aliases : [])].filter((name): name is string => typeof name === "string"));
    } catch (error) {
      const code = errorCode(error);
      unreachable.push({ computer: peer.name, error: error instanceof Error ? error.message.slice(0, 300) : "Unreachable.", ...(code ? { code } : {}) });
    }
  }));
  // Peers answer in any order; this computer first, then by name, so the standing report never depends on timing.
  reports.sort((a, b) => a.computer === here ? -1 : b.computer === here ? 1 : a.computer.localeCompare(b.computer));
  unreachable.sort((a, b) => a.computer.localeCompare(b.computer));
  const store = options.store !== undefined ? options.store : findPhrenPath();
  const notLinked = notLinkedFrom(store, here, linked.peers.map(peer => ({ name: peer.name, address: peer.address, names: peerNames.get(peer.name) })));
  return { ...mergeAccountUsage(reports, options.now ?? Date.now()), computers: reports.map(report => report.computer), unreachable, notLinked,
    enrolled: linked.peers.length, ...(linked.peerError ? { peerError: linked.peerError } : {}) };
}

function accountsOf(answer: Json): AccountUsage[] {
  return Array.isArray(answer.accounts) ? (answer.accounts as unknown[]).filter((item): item is AccountUsage => {
    const row = object(item);
    return typeof row.source === "string" && Array.isArray(row.windows);
  }) : [];
}

const ago = (age: string) => age === "0m" ? "just now" : `${age} ago`;
const title = (row: AccountUsageRow) => row.account ? `${row.name} · ${row.account}` : row.name;

/** The one-line answer a conductor reads first: how many, and which accounts are tight or stale. */
export function usageSummary(view: AccountUsageView): string {
  const parts = [`${view.accounts.length} account${view.accounts.length === 1 ? "" : "s"} across ${view.computers.length} computer${view.computers.length === 1 ? "" : "s"}.`];
  const out = view.accounts.filter(row => row.exhausted);
  if (out.length) parts.push(`Out of quota, do not dispatch to: ${out.map(row => `${title(row)}${row.availableIn ? ` (back in ${row.availableIn})` : ""}`).join("; ")}.`);
  const near = view.accounts.filter(row => row.nearLimit && !row.exhausted);
  if (near.length) parts.push(`Low but usable: ${near.map(row => `${title(row)} (${row.leftPercent ?? 0}% left${tightestChange(row) ? `, ${tightestChange(row)}` : ""})`).join("; ")}.`);
  const limitedRows = view.accounts.filter(row => row.leftPercent !== undefined || row.exhausted);
  if (limitedRows.length && limitedRows.every(row => row.exhausted)) parts.push("Every account with limits is out of quota: tell the owner before dispatching.");
  const claude = view.accounts.filter(row => row.harness === "claude" && claudeRoom(row));
  if (claude.length) parts.push(`Claude room: ${claude.map(row => `${title(row)} ${claudeRoom(row)}`).join("; ")}.`);
  const credit = view.accounts.filter(row => row.apiCredit);
  if (credit.length) parts.push(`API credit: ${credit.map(row => `${title(row)} ${apiCreditText(row.apiCredit!)}`).join("; ")}.`);
  const stale = view.accounts.filter(row => row.stale);
  if (stale.length) parts.push(`Stale: ${stale.map(row => `${title(row)} (${row.windows.some(w => w.reset) ? "a window reset since its report" : `reported ${row.age ? ago(row.age) : "at an unknown time"}`})`).join("; ")}.`);
  if (view.unreachable.length) parts.push(`Unreachable: ${view.unreachable.map(item => item.computer).join(", ")}.`);
  if (view.notLinked.length) parts.push(`Not linked, so not checked: ${view.notLinked.map(item => item.name).join(", ")}.`);
  return parts.join(" ");
}

/** "5-hour 82% left (resets in 2h 10m), weekly 64% left (resets in 3d 4h)": what launch and failover rank Claude accounts by. */
export function claudeRoom(row: Pick<AccountUsageRow, "windows">): string {
  const part = (id: string, name: string) => {
    const w = row.windows.find(item => item.id === id);
    if (!w) return "";
    if (w.reset) return `${name} reset`;
    return w.leftPercent === undefined ? "" : `${name} ${w.leftPercent}% left${w.resetsIn ? ` (resets in ${w.resetsIn})` : ""}`;
  };
  return [part("five_hour", "5-hour"), part("seven_day", "weekly")].filter(Boolean).join(", ");
}

/** "about $142.50 left of $200.00, the soonest expires 2026-12-31". */
export function apiCreditText(credit: ApiCredit): string {
  return `about $${credit.remainingUSD.toFixed(2)} left of $${credit.limitUSD.toFixed(2)}${credit.expiresAt ? `, the soonest expires ${credit.expiresAt.slice(0, 10)}` : ""}`;
}

/** When the tightest room changes: a window's reset, or, when the API credits are tightest, the soonest expiry
 * among credits with money left (a credit's expiry is not a reset, and a spent one's says nothing). */
function tightestChange(row: AccountUsageRow): string | undefined {
  const window = row.windows.filter(w => !isCredit(w) && w.leftPercent !== undefined).sort((a, b) => a.leftPercent! - b.leftPercent!)[0];
  const credit = creditRoom(row.windows);
  if (credit !== undefined && (window === undefined || credit < window.leftPercent!)) {
    const soonest = row.windows.filter(w => isCredit(w) && w.resetsIn && (w.remainingUSD ?? 0) > 0)
      .sort((a, b) => (a.expiresAt ?? a.resetsAt ?? "").localeCompare(b.expiresAt ?? b.resetsAt ?? ""))[0];
    return soonest ? `credit expires in ${soonest.resetsIn}` : undefined;
  }
  return window?.resetsIn ? `resets in ${window.resetsIn}` : undefined;
}

/** `phren dispatch usage` without --json. */
export function formatAccountUsage(view: AccountUsageView): string {
  const lines = [`Usage by account from ${view.computers.join(", ")}`];
  for (const row of view.accounts) {
    const where = row.computers.map(c => c.account && c.account !== "default" ? `${c.name} (${c.account})` : c.name).join(", ");
    const flags = [row.exhausted ? `out of quota${row.availableIn ? `, back in ${row.availableIn}` : ""}` : row.nearLimit ? `low, ${row.leftPercent ?? 0}% left` : row.leftPercent !== undefined ? `${row.leftPercent}% left` : "",
      row.stale ? `stale${row.age ? `, reported ${ago(row.age)}` : ""}` : row.age ? ago(row.age) : ""].filter(Boolean).join("; ");
    lines.push(`${title(row)}  on ${where}${flags ? `  (${flags})` : ""}`);
    if (row.subscription) {
      const sub = row.subscription;
      lines.push(`  ${[sub.plan, sub.startedAt ? `since ${sub.startedAt.slice(0, 10)}` : "", sub.renewsAt ? `renews ${sub.renewsEstimated ? "about " : ""}${sub.renewsAt.slice(0, 10)}` : ""].filter(Boolean).join(" · ")}`);
    }
    for (const w of row.windows) {
      if (w.id.startsWith("credit:") && w.usedUSD !== undefined && w.limitUSD !== undefined) {
        lines.push(`  ${w.name.padEnd(30)} $${w.usedUSD.toFixed(2)} of $${w.limitUSD.toFixed(2)}, about $${Math.max(0, w.limitUSD - w.usedUSD).toFixed(2)} left${w.resetsAt ? `  expires ${w.resetsAt.slice(0, 10)}` : ""}`);
        continue;
      }
      const used = w.reset ? "reset, no new report" : w.usedPercent !== undefined ? `${w.usedPercent}% used${w.leftPercent !== undefined ? `, ${w.leftPercent}% left` : ""}` : w.usedUSD !== undefined ? `$${w.usedUSD.toFixed(2)}${w.limitUSD !== undefined ? ` of $${w.limitUSD.toFixed(2)}` : ""}` : "";
      lines.push(`  ${w.name.padEnd(30)} ${used.padEnd(22)}${w.limited ? "limited now  " : ""}${w.resetsIn ? `resets in ${w.resetsIn}${w.resetsAt ? ` (${w.resetsAt.slice(0, 16).replace("T", " ")} UTC)` : ""}` : ""}`.trimEnd());
    }
    if (row.apiCredit && row.windows.filter(w => w.id.startsWith("credit:")).length > 1) lines.push(`  ${"API credit, all".padEnd(30)} ${apiCreditText(row.apiCredit)}`);
    if (row.credits?.hasCredits) lines.push(`  credits${" ".repeat(24)}${creditsText(row.credits)}`);
    if (row.spend) lines.push(`  spend ${row.spend.period.replace(/_/g, " ").padEnd(24)} $${row.spend.amountUSD.toFixed(2)}`);
    if (row.message) lines.push(`  ${row.message}`);
  }
  if (view.noData.length) {
    lines.push("No numbers reported");
    for (const item of view.noData) lines.push(`  ${item.name} (${item.computers.join(", ")})${item.message ? `: ${item.message}` : ""}`);
  }
  if (view.unreachable.length) {
    lines.push("Unreachable");
    for (const item of view.unreachable) lines.push(`  ${item.computer}: ${item.error}`);
  }
  if (view.notLinked.length) {
    lines.push("Not linked, so not checked");
    for (const item of view.notLinked) lines.push(`  ${item.name}${item.aliases?.length ? ` (also ${item.aliases.join(", ")})` : ""}`);
  }
  if (view.peerError) lines.push(`Linked computers skipped: ${view.peerError}`);
  return lines.join("\n");
}
