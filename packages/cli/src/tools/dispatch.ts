import { stopSchema, stopSession } from "../bridge/session-stop.js";
import { randomBytes } from "node:crypto";
import { prsSchema } from "../bridge/return-contract.js";
import { ownerInboxSchema } from "../bridge/owner-inbox.js";
import { requireAction, withSession } from "../bridge/owner-inbox-actions.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { hookRequest } from "../bridge/client.js";
import { dispatchSchema } from "../bridge/dispatch.js";
import { dispatchIssueSchema } from "../bridge/dispatch-issue.js";
import { handOff, handOffSchema, listLiveSessions, moveSession, moveSessionSchema } from "../bridge/hand-off.js";
import { readAccountUsage, usageSummary } from "../bridge/account-usage.js";
import { machineHealthReport, readComputers } from "../computers/read.js";
import { terminalPaneFromEnv } from "../bridge/terminal.js";
import { dispatchIdFromEnv } from "../bridge/launch-brief.js";
import { approvalDecisions } from "../bridge/protocol.js";
import { mcpResponse, type McpContext } from "./types.js";

const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function register(server: McpServer, ctx?: McpContext): void {
  server.registerTool("dispatch", {
    title: "◆ phren · dispatch",
    description: "Send a worker brief to an enrolled computer through the local Phren Hook. Returns a launch receipt and remote target. The worker's finish, question or exit comes back later through dispatch_returns. Never automatically retry an uncertain delivery.",
    inputSchema: dispatchSchema,
  }, async input => {
    try {
      // The pane this agent runs in receives the one-line return notices.
      const origin = await terminalPaneFromEnv();
      const result = await hookRequest("/v1/dispatch", { ...input, ...(origin ? { origin } : {}) }, undefined, 180_000);
      return mcpResponse({ ok: result.ok === true, data: result, message: `${result.computer}: ${result.state}.` });
    } catch (error) {
      return mcpResponse({ ok: false, error: error instanceof Error ? error.message : "Dispatch failed." });
    }
  });
  server.registerTool("dispatch_report", {
    title: "◆ phren · report PRs",
    description: "Report PR evidence to this worker's own Hook before finishing the turn. The done return carries prs (url, repo, branch, tests summary, notes), and the Hook queues it to the configured integrator. The Hook posts each PR link on the dispatch's issue or the issue named here. Check issueLinks for the result.",
    inputSchema: { prs: prsSchema, issue: dispatchIssueSchema.optional() },
  }, async input => {
    try {
      const origin = await terminalPaneFromEnv();
      if (!origin) throw new Error("Run dispatch_report inside the worker's terminal pane.");
      // The launch's dispatch id lets the Hook accept a report whose turn it did not record (worker-reports.ts).
      const dispatch = dispatchIdFromEnv();
      const result = await hookRequest("/v1/dispatch/report", { ...input, origin, ...(dispatch ? { dispatch } : {}) });
      const linkError = object(result.issueLinks).error;
      return mcpResponse({ ok: result.ok === true, data: result, message: typeof linkError === "string"
        ? `PR evidence recorded for this turn's done return. Issue linkage: ${linkError}`
        : "PR evidence recorded for this turn's done return." });
    } catch (error) { return mcpResponse({ ok: false, error: error instanceof Error ? error.message : "Could not report PR evidence." }); }
  });
  server.registerTool("owner_inbox", {
    title: "◆ phren · owner inbox",
    description: "One owner inbox on this conductor's Hook for everything that waits on the owner. Post each owner-only action as a title and a paste-able command, with PR and issue (domain/owner/name#N) links where available. The paste resolves that revision of the item after the command succeeds. Resolve can also supply ifUpdatedAt to require the item's current updatedAt. Open actions resolve automatically when their GitHub or gitboy PR merges or closes. GitLab merge requests can be linked for reference. A PR or key matches an open item, and conflicting identifiers are rejected. Re-adding a resolved manual id with changed fields reopens it. Automatic needs-you and blocked items are deduplicated by pane, session and question, and resolve when their source stops waiting or disappears. Lists show verified live automatic items. Resolving an inbox item leaves any worker prompt awaiting its own answer. Set blocks only when work is stopped until the owner acts: those items count on the phone, alert and never expire. Everything else waits quietly and closes itself after 14 days unless the same add is repeated. An issue link identifies an open item like a PR or key does, and a list shows one item per issue with the others in also. Every add needs recommendation (one sentence of advice) and suggest, the one-tap action that carries it out: reply (text goes to session, your own unless you name another, as the owner's answer), open (an https url) or run (runs command on this computer, in folder). label is the button, at most 24 characters. Set confirm when it costs money, deletes something or cannot be undone. Use operation add, list or resolve (also through phren_admin action owner_inbox). Set includeResolved to list history.",
    inputSchema: ownerInboxSchema.omit({ action: true, issues: true, rules: true, actions: true }).extend({ operation: ownerInboxSchema.shape.action }),
  }, async input => {
    try {
      const { operation, ...rest } = withSession(input);
      if (operation === "add") requireAction(rest);
      // This build reads and writes the structured `issue` link. The flag is a
      // query parameter, never a body key: a Hook from before the field existed
      // parses the body with a strict schema.
      const result = await hookRequest("/v1/owner-inbox?issues=1&rules=1", { ...rest, action: operation ?? "list" });
      return mcpResponse({ ok: result.ok === true, data: result, message: input.operation === "add" ? "Added to the owner inbox." : input.operation === "resolve" ? "Owner inbox item resolved." : `${Array.isArray(result.items) ? result.items.length : 0} owner inbox items.` });
    } catch (error) { return mcpResponse({ ok: false, error: error instanceof Error ? error.message : "Could not read the owner inbox." }); }
  });
  server.registerTool("dispatch_returns", {
    title: "◆ phren · dispatch returns",
    description: "List unread returns from dispatched workers and mark them read: the worker finished (done, with its final reply), finished by asking the owner something (needs-you, with the question), is parked waiting on something that is not the owner (waiting: CI, background work or a queue, with waitingOn ci|background|queue|other and waitingFor, the sentence its turn ended on), failed (the harness ended the turn on an error such as a usage limit, with the error), is blocked on terminal input, or its pane is gone. Resume a parked worker with hand_off when the work it awaits is ready. A needs-you row with approval.actionId and questions carries a live request. Answer it with dispatch_approve using the offered choices. A worker that ended its turn with background tasks pending is waited on for up to two hours; a row has `waited` (the most tasks it waited on) or, if some were still running after that, `background`. A stalled row flags an unchanged working screen and transcript. A done row can include structured prs and integratorDelivery. Delivery of the done notice or reading a done return closes its finished pane unless closeOnFinish:false was specified, after rechecking new and queued work. Each row has the dispatch id, computer, project, label, the worker's target for hand_off, and phase (working, waiting, needs-owner or done) folding the worker's own state into one word. When the owner has turned on `phren config account-failover on` (off by default), a Claude worker that stopped at its usage limit is continued on another signed-in account with room (same computer first, never the same login before its window resets): its row comes back with continued (the new dispatch id, computer and account, or why none could) and the error says \"Continued on account X\".",
    inputSchema: {},
  }, async () => {
    try {
      const origin = await terminalPaneFromEnv();
      const result = await hookRequest("/v1/dispatch/returns", { ...(origin ? { origin } : {}) });
      const returns = Array.isArray(result.returns) ? result.returns : [];
      return mcpResponse({ ok: true, data: result, message: returns.length ? `${returns.length} unread returns.` : "No unread returns." });
    } catch (error) {
      return mcpResponse({ ok: false, error: error instanceof Error ? error.message : "Could not read dispatch returns." });
    }
  });
  server.registerTool("dispatch_approve", {
    title: "◆ phren · dispatch approve",
    description: "For request_user_input pass decision as an array of option labels or free text in question order. For permissions pass approve or deny. Answer the request a dispatched worker is waiting on, forwarded from its computer: a dispatch_returns row with an approval field names it. The owner's standing grants already answer the dispatch and hand_off requests they cover. Only the agent that dispatched the worker can answer, never the worker itself. Pass the approval's actionId, so a request that changed since you read it is never answered blind. Deny when unsure and ask the owner.",
    inputSchema: {
      id: z.string().uuid().describe("Dispatch id from dispatch_returns."),
      decision: z.union([z.enum(approvalDecisions), z.array(z.string().trim().min(1).max(4000)).min(1).max(8)]),
      actionId: z.string().min(1).max(200).describe("The approval's actionId from dispatch_returns; a request that has since changed is refused."),
    },
  }, async input => {
    try {
      const origin = await terminalPaneFromEnv();
      const result = await hookRequest("/v1/dispatch/approve", { ...input, ...(origin ? { origin } : {}) });
      return mcpResponse({ ok: result.ok === true, data: result, message: Array.isArray(input.decision) ? "Answered." : input.decision === "deny" ? "Denied." : "Approved." });
    } catch (error) {
      return mcpResponse({ ok: false, error: error instanceof Error ? error.message : "Could not answer the approval." });
    }
  });
  server.registerTool("stop_session", {
    title: "◆ phren · stop session",
    description: "End an agent and its descendants, escalating SIGTERM to SIGKILL. Pass one local session id or one dispatch id on the sending computer.",
    inputSchema: stopSchema,
  }, async input => {
    try {
      const result = await stopSession(input);
      return mcpResponse(result.ok ? { ok: true, data: result, message: "Stopped or already gone." }
        : { ok: false, data: result, error: "Stop unconfirmed. Refresh live_sessions before retrying." });
    } catch (error) { return mcpResponse({ ok: false, error: error instanceof Error ? error.message : "Stop failed." }); }
  });
  server.registerTool("live_sessions", {
    title: "◆ phren · live sessions",
    description: "List the live agent sessions on this computer and every enrolled computer: computer, project, harness, status (working, with backgroundTasks, while background work runs after the main turn ended), idleFor (seconds since the tab last changed), role, the target hand_off takes, and for Claude sessions quota (the account's 5-hour and weekly percent left and reset time). Standalone sessions have headless:true and a session or dispatch id for stop_session. workers lists headless jobs under each lead with state, queue position and harness. working counts working tabs and running workers. claudeAccounts lists every signed-in Claude account per computer with the same room. Computers that could not be reached are listed separately, and computers registered in the store but not linked in hooks.yaml come back in notLinked: their sessions are unknown, not absent.",
    inputSchema: {},
  }, async () => {
    try {
      const result = await listLiveSessions();
      const note = result.peerError ? ` Enrolled computers were skipped: ${result.peerError}`
        : result.enrolled === 0 && !result.notLinked.length ? " No other computers are linked here; `phren bridge discover` lists the ones you already reach over ssh, and `phren bridge link <host>` links one." : "";
      const unlinked = result.notLinked.length
        ? ` Not linked, so not checked (this does not mean nothing is running there): ${result.notLinked.map(item => item.aliases?.length ? `${item.name} (also ${item.aliases.join(", ")})` : item.name).join("; ")}. If you reach one over ssh, the owner can link it with \`phren bridge link <host>\`; never link a computer without the owner asking.` : "";
      return mcpResponse({ ok: true, data: result, message: `${result.sessions.length} live sessions, ${result.working} working including headless workers, across ${result.enrolled + 1} computers.${note}${unlinked}` });
    } catch (error) {
      return mcpResponse({ ok: false, error: error instanceof Error ? error.message : "Could not list live sessions." });
    }
  });
  server.registerTool("account_usage", {
    title: "◆ phren · account usage",
    description: "Agent usage on this computer and every enrolled computer, merged by account: one row per Claude login, Codex, OpenCode, OpenCode Go, OpenRouter and GitHub Copilot, with its windows (percent used, percent left, reset time), leftPercent (the least room on any window, the account's API credits counted as one balance, limits and spend summed, as dispatch counts them), nearLimit (under 20% left: information, not a reason to avoid it), exhausted (a window at 100% or refusing requests, with availableIn), freshness (updatedAt, age, stale), and the computers where it is signed in with the Claude account id dispatch takes there. A window whose reset passed says reset and has no percent; a report over 15 minutes old is stale. Call it before dispatch: never send work to an exhausted account; a low one is fine, and one that resets soon is worth using before it does. Harnesses no computer reported are in noData; unreachable computers and computers not linked in hooks.yaml are listed separately: their usage is unknown, not zero.",
    inputSchema: {},
  }, async () => {
    try {
      const result = await readAccountUsage();
      const note = result.peerError ? ` Enrolled computers were skipped: ${result.peerError}` : "";
      return mcpResponse({ ok: true, data: result, message: `${usageSummary(result)}${note}` });
    } catch (error) {
      return mcpResponse({ ok: false, error: error instanceof Error ? error.message : "Could not read account usage." });
    }
  });
  server.registerTool("machine_health", {
    title: "◆ phren · machine health",
    description: "Named health findings for this computer and every linked computer, worst computer first: swap, disk, load pileups, memory hogs and leaks, orphaned processes, simulator clones, restart loops, failed units, backup age, pending updates, crashes, OOM kills, GPU errors and stale locks. Each finding has id, check, severity (high, warn, info), title, detail and fix. A computer whose Hook predates health findings says unsupported; an unreachable one says offline. For the conductor's watchdog: act on or report high findings; warn is worth a mention. Read-only.",
    inputSchema: {},
  }, async () => {
    try {
      const read = await readComputers();
      const report = machineHealthReport(read.computers);
      const note = read.hookError ? ` ${read.hookError}` : read.peerError ? ` Linked computers were skipped: ${read.peerError}` : "";
      return mcpResponse({ ok: true, data: report, message: `${report.message}${note}` });
    } catch (error) {
      return mcpResponse({ ok: false, error: error instanceof Error ? error.message : "Could not read machine health." });
    }
  });
  server.registerTool("authority", {
    title: "◆ phren · release authority",
    description: "Read the owner's release authority policy: per project, which release-type actions (merge, publish, deploy, app-store, github-admin) are go and which are ask-first, and the highest permission mode an agent may start a worker in there. Quote the project's `line` in a brief that asks for release work, and declare those actions in dispatch's releaseActions. An ask-first action needs the owner's confirmation first; ask the owner, never try to confirm it yourself. Read-only: only the owner changes the policy. Without project, lists every project the policy names.",
    inputSchema: { project: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/).optional().describe("Project slug; omit to list the whole policy.") },
  }, async input => {
    try {
      const result = await hookRequest(`/v1/authority${input.project ? `?project=${encodeURIComponent(input.project)}` : ""}`);
      const one = result.authority as { line?: string } | undefined;
      return mcpResponse({ ok: true, data: result, message: one?.line ?? `${Array.isArray(result.projects) ? result.projects.length : 0} projects in the release authority policy.` });
    } catch (error) {
      return mcpResponse({ ok: false, error: error instanceof Error ? error.message : "Could not read the release authority policy." });
    }
  });
  server.registerTool("move_session", {
    title: "◆ phren · move session",
    description: "Move a live session to another agent on its own computer: the agent writes a structured hand-off (goal, done, current state, decisions, next steps, open questions, key files), exits with its own exit command, and the target harness (claude with an optional account, codex, opencode or copilot, with an optional model and effort) starts in the same pane and folder with that hand-off as its first prompt. If the agent writes no hand-off in time, Phren builds one from the end of its transcript, the git state and the original brief. Nothing is committed; the hand-off lists the uncommitted changes. Only harnesses signed in and usable on that computer are accepted. A dispatched worker keeps its dispatch: its receipt follows the new agent and records the move under moves. With resume:true (Claude to another Claude account on the same computer) there is no hand-off: the transcript is copied into the target account's home and the same conversation resumes, so an exhausted account can still switch. Waits up to five minutes; pass id with status:true to check a move later.",
    inputSchema: moveSessionSchema,
  }, async input => {
    try {
      const result = await moveSession(input, { agent: true });
      const move = result.move;
      const message = move.state === "moved" ? move.continuation === "resume" ? `Switched to Claude account ${String(object(move.to).account)} (${String(move.placement)}); the same conversation resumed.`
        : `Moved to ${String(object(move.to).harness)} (${String(move.placement)}); hand-off at ${String(object(move.handoff).path)}.`
        : move.state === "failed" ? `Move failed: ${String(move.error ?? "unknown error")}` : `Move ${String(move.id)} is ${String(move.state)}; check again with status:true.`;
      return mcpResponse({ ok: result.ok, data: result, message });
    } catch (error) {
      return mcpResponse({ ok: false, error: error instanceof Error ? error.message : "Could not move the session." });
    }
  });
  // A client outside a terminal pane can supersede its own messages during this MCP session.
  const senderId = ctx?.senderId ?? randomBytes(32).toString("hex");
  server.registerTool("hand_off", {
    title: "◆ phren · hand off",
    description: "Deliver a prompt to an existing local or enrolled-computer agent session through Phren Hook. A message for a busy worker queues by default: a working Claude takes it at its next step, others at their turn's end, within 12 hours. Set mode to now to interrupt and deliver at idle. replaceQueued withdraws your older queued messages to this session. Keep deliveryId on retries. Use status:true with deliveryId and target or session to read queued, interrupted, typed (awaiting submission), delivered, uncertain or failed without sending. Uncertain delivery is never retried automatically.",
    inputSchema: handOffSchema,
  }, async input => {
    try {
      const result = await handOff(input, { senderId });
      return mcpResponse({ ok: result.ok, data: result, message: result.interrupted && result.queued ? "Turn interrupted. Waiting for the idle prompt." : result.state === "typed" ? "Prompt typed. Check status with the same deliveryId until submitted." : result.delivered ? "Prompt delivered to the existing session." : result.queued ? `Prompt queued as ${result.deliveryId}. The Hook delivers it as soon as the session can take it and writes to you only if that fails; check with status:true.` : "Prompt delivery was not confirmed; do not resend with a new id." });
    } catch (error) {
      return mcpResponse({ ok: false, error: error instanceof Error ? error.message : "Hand-off failed." });
    }
  });
}
