import { hostname } from "node:os";
import { BridgeError, type Json, object, objects } from "./protocol.js";
import { peerRead } from "./peer-reads.js";
import { hookPeers, peerRequest } from "./peers.js";
import { inboxWire, issueInTitle, ownerInboxSchema, parseIssueLink, pasteCommand, type OwnerInbox } from "./owner-inbox.js";
import { isLocalComputer } from "./dispatch-hosts.js";
import { ownerInboxKey } from "./owner-inbox-key.js";

/** What the phone's list and a notification need. Everything else a Hook
 * computes for its own screen (commands, paste, dispatch links, live
 * bookkeeping, history) stays on the Hook. */
const COMPACT_FIELDS = ["id", "title", "kind", "state", "createdAt", "updatedAt", "inboxComputer", "project", "computer", "target"] as const;
/** Keys peer aggregation filters and dedupes on. Kept in the peer exchange,
 * never in what a phone reads. */
const RECONCILE_FIELDS = ["live", "source", "actionId"] as const;
/** What `actions=1` adds to a row (owner-inbox-actions.ts). */
const ACTION_FIELDS = ["recommendation", "question", "action", "category", "blocking", "actionState", "actionStartedAt", "actionResult"] as const;

/** The row as a reader of `actions=1` gets it: the issue as a repository and a number, and no machine notices. */
function actionRows(items: Json[]): Json[] {
  return items.filter(item => item.category !== "machine").map(item => {
    const link = typeof item.issue === "string" ? parseIssueLink(item.issue) : undefined;
    return link ? { ...item, issue: link } : item;
  });
}

/** The phone gives one aggregate read ten seconds, so a compact peer read gets
 * six: a slow Hook lands in `unreachable` while the others' rows stay. */
export const COMPACT_PEER_TIMEOUT_MS = 6_000;

/** A compact item: the fields above, and nothing an older or newer peer added.
 * `reconcile` keeps the aggregation keys, for a Hook reading another Hook.
 * `issues` adds the structured issue link for a reader that asked for it; every
 * other reader gets the link appended to the title instead (see `inboxWire`). */
export function compactInboxItem(item: Json, reconcile = false, issues = false, rules = false, actions = false): Json {
  const wire = inboxWire(item, issues);
  const compact: Json = {};
  for (const field of COMPACT_FIELDS) if (wire[field] !== undefined) compact[field] = wire[field];
  if (reconcile) for (const field of RECONCILE_FIELDS) if (wire[field] !== undefined) compact[field] = wire[field];
  if (typeof wire.source === "string" && wire.source.startsWith("schedule-approval:")) {
    compact.source = wire.source;
    compact.actionId = wire.actionId;
  }
  if (actions) for (const field of ACTION_FIELDS) if (wire[field] !== undefined) compact[field] = wire[field];
  if (issues && wire.issue !== undefined) compact.issue = wire.issue;
  if (rules && wire.blocks === true) compact.blocks = true;
  if (rules && Array.isArray(wire.also)) compact.also = wire.also;
  return compact;
}

/** What a manual row is about, when it says: its issue link, else a title that
 * opens with `name#N`. A link names the repository by its last two segments and
 * by its name alone, since agents write either. */
export function inboxSubjects(item: Json): string[] {
  if (item.kind !== "manual" || typeof item.title !== "string") return [];
  const link = typeof item.issue === "string" ? item.issue : issueInTitle(item.title).issue;
  if (link) {
    const [repo, number] = link.toLowerCase().split("#"), parts = repo.split("/");
    return [`${parts.slice(-2).join("/")}#${number}`, `${parts[parts.length - 1]}#${number}`];
  }
  const lead = /^([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)?)#([1-9][0-9]*)(?![0-9A-Za-z])/.exec(item.title);
  return lead ? [`${lead[1].toLowerCase()}#${lead[2]}`] : [];
}

/** One row per subject: the newest stands for the group and lists the others in
 * `also` (`{id,updatedAt,inboxComputer,title}`), so a reader can show and close
 * them together. Rows that name no subject are left alone. */
export function mergeInboxSubjects(items: Json[]): Json[] {
  const leader = new Map<string, Json[]>(), groups: Json[][] = [];
  for (const item of items) {
    const subjects = item.state === "open" ? inboxSubjects(item) : [];
    const group = subjects.map(subject => leader.get(subject)).find(found => found) ?? [];
    if (!group.length) groups.push(group);
    group.push(item);
    for (const subject of subjects) if (!leader.has(subject)) leader.set(subject, group);
  }
  return groups.map(group => {
    if (group.length === 1) return group[0];
    const [first, ...rest] = [...group].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return { ...first, ...(group.some(row => row.blocks === true) ? { blocks: true } : {}),
      ...(group.some(row => typeof row.blocking === "number") ? { blocking: group.reduce((sum, row) => sum + (typeof row.blocking === "number" ? row.blocking : 0), 0) } : {}),
      also: rest.map(row => ({ id: row.id, updatedAt: row.updatedAt, inboxComputer: row.inboxComputer, title: row.title })) };
  });
}

/** The paste must send the resolve to the Hook that owns this row. */
function placed(row: Json, inboxComputer: string): Json {
  const link = object(row.issue);
  const item: Json = typeof link.repo === "string" ? { ...row, issue: `${link.repo}#${String(link.number)}` } : row;
  const { id, command, updatedAt } = item;
  return item.kind === "manual" && typeof id === "string" && typeof command === "string" && typeof updatedAt === "string"
    ? { ...item, inboxComputer, paste: pasteCommand({ id, command, updatedAt }, inboxComputer) }
    : { ...item, inboxComputer };
}

/** Aggregate each Hook's own inbox once, without recursively listing peers.
 * inboxComputer identifies the Hook to send a resolution to; computer on a
 * dispatch row names the worker and can be a different computer.
 *
 * `compact` asks for the phone's wire item. It is sent to peers too, but every
 * read is projected again here: an older peer ignores it and answers in full,
 * and a newer peer may add fields this build does not know.
 *
 * A compact peer read also carries `reconcile=1`, which keeps the keys the
 * aggregation below filters and dedupes on (live, source, actionId); they are
 * stripped again before the phone sees the aggregate. A Hook answering its own
 * `?local=1&compact=1&reconcile=1` read keeps them for the same reason. */
export async function ownerInboxView(inbox: OwnerInbox, input: unknown, localOnly = false, compact = false, reconcile = false): Promise<Json> {
  const data = ownerInboxSchema.parse(input);
  const { computer, ...local } = data;
  const actions = data.actions === true, issues = data.issues === true || actions, rules = data.rules === true || actions;
  if (actions) { local.issues = true; local.rules = true; }
  const peers = await hookPeers().catch(() => []);
  // `issues=1` is a query flag: an older Hook ignores it and answers in full.
  const localList = `/v1/owner-inbox?local=1${data.includeResolved ? "&includeResolved=true" : ""}${compact ? "&compact=1" : ""}${issues ? "&issues=1" : ""}${rules ? "&rules=1" : ""}${actions ? "&actions=1" : ""}`;
  const peerList = compact ? `${localList}&reconcile=1` : localList;
  const options = compact ? { timeout: COMPACT_PEER_TIMEOUT_MS } : undefined;
  const project = (items: Json[], withReconciliation = false) => compact ? items.map(item => compactInboxItem(item, withReconciliation, issues, rules, actions)) : items.map(item => inboxWire(item, issues));
  if (computer && computer !== "local" && !isLocalComputer(computer)) {
    const peer = peers.find(peer => peer.name === computer);
    if (!peer) throw new BridgeError(404, "That inbox computer is not linked.");
    if (local.action === "list") {
      const view = await peerRead(peer, localList, options);
      const rows = project(objects(view.items).map(item => placed(item, computer)));
      return { ...view, items: actions ? actionRows(rows) : rows, unreachable: [] };
    }
    const needsActions = local.command !== undefined || local.pr !== undefined || local.key !== undefined || local.ifUpdatedAt !== undefined;
    const needsIssues = local.issue !== undefined, needsRules = local.blocks !== undefined;
    const needsTap = local.recommendation !== undefined || local.suggest !== undefined;
    if (needsActions || needsIssues || needsRules || needsTap) {
      const health = await peerRequest(peer, "/v1/health", undefined, 5_000);
      const supported = object(health.capabilities);
      if (needsActions && supported.ownerInboxActions !== true) {
        throw new BridgeError(409, `Upgrade the Hook on ${computer} to use inbox commands, PR links, keys or guarded resolves.`, { code: "owner-inbox-actions-unsupported" });
      }
      if (needsIssues && supported.ownerInboxIssues !== true) {
        throw new BridgeError(409, `Upgrade the Hook on ${computer} to link an inbox item to an issue.`, { code: "owner-inbox-issues-unsupported" });
      }
      if (needsTap && supported.inboxActions !== 1) {
        throw new BridgeError(409, `Upgrade the Hook on ${computer} to suggest an action on an inbox item.`, { code: "inbox-actions-unsupported" });
      }
      if (needsRules && supported.ownerInboxRules !== true) {
        throw new BridgeError(409, `Upgrade the Hook on ${computer} to mark an inbox item as blocking.`, { code: "owner-inbox-rules-unsupported" });
      }
    }
    // `issues` is this Hook's answer shape, not a field an older peer's strict
    // schema accepts; the answer is shaped here instead, and the peer is asked
    // through its query flag (an older peer ignores it).
    const { issues: _issues, rules: _rules, actions: _actions, ...peerBody } = local;
    const flags = [issues ? "issues=1" : "", rules ? "rules=1" : ""].filter(Boolean).join("&");
    const result = await peerRequest(peer, `/v1/owner-inbox${flags ? `?${flags}` : ""}`, peerBody);
    const item = object(result.item);
    const answer = local.action === "add" ? placed(item, computer) : { ...item, inboxComputer: computer };
    return { ...result, item: inboxWire(answer, issues) };
  }
  const result = await inbox.run(local);
  if (data.action !== "list") return result;
  if (localOnly) {
    // A peer's aggregate merges for itself (`reconcile`); any other reader of
    // this Hook alone gets its rows merged here.
    const rows = rules && !reconcile && !data.includeResolved ? mergeInboxSubjects(objects(result.items)) : objects(result.items);
    const shown = compact ? project(rows, reconcile) : rows;
    return { ...result, items: actions && !reconcile ? actionRows(shown) : shown };
  }
  const items: Json[] = objects(result.items).map(item => placed(item, "local")), unreachable: Json[] = [];
  await Promise.all(peers.map(async peer => {
    try {
      // No kept answer: the owner resolves a row and reads the list straight back.
      const view = await peerRead(peer, peerList, options);
      items.push(...objects(view.items).map(item => placed(item, peer.name)));
    } catch (error) { unreachable.push({ computer: peer.name, error: error instanceof Error ? error.message : "Unreachable." }); }
  }));
  // Older peers can still send stale automatic rows during a rolling upgrade.
  // A dispatching Hook and the worker's Hook may also describe the same ask.
  const seen = new Map<string, Json>(), instead = new Map<Json, Json>();
  const current = items.filter(item => {
    if (data.includeResolved || item.kind === "manual") return true;
    if (item.live !== true || item.state !== "open") return false;
    const computer = String(item.computer ?? item.inboxComputer);
    const key = ownerInboxKey(item, item.target && isLocalComputer(computer) ? hostname() : computer);
    if (key === undefined) return true;
    const first = seen.get(key);
    if (!first) { seen.set(key, item); return true; }
    // Only the Hook the worker runs on can answer it: the row to tap is that one.
    if (actions && !first.action && !first.question && (item.action || item.question)) instead.set(first, item);
    return false;
  });
  if (instead.size) current.splice(0, current.length, ...current.map(item => instead.get(item) ?? item));
  // A reader that asked for the rules gets one row per subject, across Hooks.
  const shown = project(rules && !data.includeResolved ? mergeInboxSubjects(current) : current);
  return { ok: true, items: actions ? actionRows(shown) : shown, unreachable };
}
