import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { finished as streamFinished } from "node:stream/promises";
import { askpassEnv } from "./sudo.js";
import { claudeHome, claudeLaunchEnv } from "./claude-accounts.js";
import { pickClaudeAccount } from "./account-choice.js";
import { fanoutRoot } from "./fanouts.js";
import { pretrustFolder } from "./folder-trust.js";
import { findPane, paneIdentity, servers, snapshot } from "./herdr.js";
import { agentNotReady, terminalProvider } from "./terminal.js";
import { atomicInPrivateDir, BridgeError, object, objects, type Json, type Target } from "./protocol.js";
import { defaultPhrenPath } from "../shared.js";
import type { Schedule, ScheduleLauncher, ScheduleLaunchContext, ScheduleLaunchRecord, ScheduleLaunchResult, ScheduleRun, ScheduleRunOutcome } from "./schedule-format.js";
import { realTranscriptStamp, watchHerdrRun } from "./schedule-watch.js";
import { claudeTeachAutoModeDialog } from "./pane-status.js";
import type { HandOffQueue } from "./hand-off-queue.js";

/** Starting a scheduled run: in a Herdr pane when a server is live, otherwise
 * as a headless job under the fan-out root. */

const CLAUDE_SCHEDULE_SETTINGS = JSON.stringify({ enableAllProjectMcpServers: true });

type HerdrLauncher = (server: string, data: Json) => Promise<Json>;
/** Types a prompt into a live session: the Hook's hand-off queue. */
export type ScheduleDeliver = (target: Target, text: string, deliveryId: string) => Promise<Json>;
type ScheduleQueue = Pick<HandOffQueue, "withdraw"> & Partial<Pick<HandOffQueue, "status">>;
const deliveryFor = (runId: string) => `schedule-${runId.replaceAll("-", "")}`;
async function withdrawDelivery(queue: ScheduleQueue | undefined, runId: string, reason: string, target?: Target) {
  return queue?.withdraw(deliveryFor(runId), target, reason);
}

export function createScheduleLauncher(launchHerdr: HerdrLauncher, store = defaultPhrenPath(), deliver?: ScheduleDeliver,
  handOffs?: ScheduleQueue, delivered?: ContinueEnv["delivered"]): ScheduleLauncher {
  const abort = new AbortController(), children = new Set<ChildProcess>();
  const launcher: ScheduleLauncher = async context => {
    if (context.reuse && deliver) {
      const continued = await continueSession(context, context.reuse, deliver, abort.signal, { handOffs, delivered });
      if (continued) return continued;
    }
    const live = await servers();
    if (live.length) return launchInHerdr(String(live[0].session), context, launchHerdr, abort.signal);
    return launchHeadless(context, store, child => { children.add(child); child.once("exit", () => children.delete(child)); });
  };
  launcher.close = () => { abort.abort(); for (const child of children) child.kill("SIGTERM"); children.clear(); };
  if (handOffs) launcher.withdraw = (id, reason) => withdrawDelivery(handOffs, id, reason);
  launcher.resume = async (run, schedule) => {
    if (run.status === "launched" || run.launch.reused) {
      const reason = "Phren Hook restarted before the scheduled prompt was delivered.";
      const delivery = await launcher.withdraw?.(run.id, reason);
      if (delivery && delivery !== "delivered") return { status: "failed", reason };
    }
    return resumeScheduleRun(run, schedule, abort.signal);
  };
  return launcher;
}

export interface ContinueEnv {
  handOffs?: ScheduleQueue;
  delivered?: (target: Target, id: string) => boolean;
  panes?: (server: string) => Promise<Json[]>;
  transcriptStamp?: typeof realTranscriptStamp;
  watch?: typeof watchHerdrRun;
  /** The conversation a pane runs, including a fresh check before closing it. */
  identity?: (server: string, pane: Json) => Promise<string | undefined>;
  /** The pane's visible lines, to see a dialog that would swallow the prompt. */
  screen?: (server: string, pane: string) => Promise<string>;
  keys?: (server: string, pane: string, keys: string[]) => Promise<void>;
  /** Closes a finished pane of this schedule once a newer one has taken the firing. */
  close?: (server: string, pane: Json) => Promise<void>;
}

function busyReason(status: string): string {
  const state = status === "blocked" || status === "waiting" ? "is waiting for you" : status === "working" || status === "starting" ? "is still working" : `is ${status || "busy"}`;
  return `The session this schedule continues ${state}, so this firing was skipped.`;
}

const finishedPane = (pane: Json) => pane.agent_status === "idle" || pane.agent_status === "done";

/** Claude's optional "Teach auto mode about your environment?" dialog takes a typed prompt as an answer. */
async function dismissAutoModeDialog(server: string, pane: string, env: ContinueEnv): Promise<boolean> {
  const screen = env.screen ?? ((name: string, id: string) => terminalProvider().readScreen(name, id, { scope: "pane", source: "visible", lines: 120, stripAnsi: true, timeoutMs: 1000 }));
  const keys = env.keys ?? ((name: string, id: string, pressed: string[]) => terminalProvider().sendKeys(name, id, pressed));
  for (let attempt = 0; attempt < 2; attempt++) {
    const shown = await screen(server, pane).then(text => claudeTeachAutoModeDialog(text), () => false);
    if (!shown) return true;
    await keys(server, pane, ["esc"]).catch(() => undefined);
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  return !await screen(server, pane).then(text => claudeTeachAutoModeDialog(text), () => false);
}

/**
 * `session: reuse`: types the prompt into the newest session of this schedule
 * whose pane still runs its harness (`previous`, newest first). A busy newest
 * session is skipped rather than given a second prompt; a pane whose prompt
 * cannot be delivered (a dialog that will not dismiss, a refused delivery)
 * passes the firing to the next older one. Once a pane has taken the firing,
 * the schedule's older finished panes are closed. Undefined when no session is
 * left (the panes closed, their agents exited, their conversations were
 * replaced), so the caller starts a new one, which the next firing continues.
 */
export async function continueSession(context: ScheduleLaunchContext, previous: ScheduleLaunchRecord[], deliver: ScheduleDeliver, signal: AbortSignal,
  env: ContinueEnv = {}): Promise<ScheduleLaunchResult | undefined> {
  const source = context.schedule.harness;
  const panes = env.panes ?? (async (name: string) => objects((await snapshot(name)).panes));
  const identity = env.identity ?? ((name: string, pane: Json) => paneIdentity(name, pane, true));
  const looked = new Map<string, Json[]>(), live: { record: ScheduleLaunchRecord; pane: Json }[] = [];
  for (const record of previous) {
    const { server, workspaceId, tabId, paneId } = record;
    if (!server || !workspaceId || !tabId || !paneId) continue;
    if (!looked.has(server)) looked.set(server, await panes(server).catch(() => []));
    const pane = findPane({ panes: looked.get(server) }, { workspace: workspaceId, tab: tabId, pane: paneId, source });
    if (pane && (!record.terminalId || record.terminalId === pane.terminal_id)) live.push({ record, pane });
  }
  if (!live.length) return undefined;
  const recordOf = (item: typeof live[number], sessionId: string | undefined): ScheduleLaunchRecord =>
    ({ mode: "herdr", server: item.record.server, workspaceId: item.record.workspaceId, tabId: item.record.tabId, paneId: item.record.paneId,
      ...(typeof item.pane.terminal_id === "string" ? { terminalId: item.pane.terminal_id } : {}), ...(sessionId ? { sessionId } : {}), reused: true });
  const newest = live[0];
  if (!finishedPane(newest.pane)) return { launch: recordOf(newest, newest.record.sessionId), skipped: busyReason(String(newest.pane.agent_status ?? "")) };
  for (const [index, item] of live.entries()) {
    if (!finishedPane(item.pane)) continue;
    const { server, workspaceId, tabId, paneId } = item.record as Required<ScheduleLaunchRecord>;
    const sessionId = item.record.sessionId ?? await identity(server, item.pane).catch(() => undefined);
    if (!sessionId) continue;
    if (source === "claude" && !await dismissAutoModeDialog(server, paneId, env)) continue;
    const transcript = await (env.transcriptStamp ?? realTranscriptStamp)(source, sessionId).catch(() => undefined);
    const target: Target = { server, workspace: workspaceId, tab: tabId, pane: paneId, source, session: sessionId };
    const deliveryId = deliveryFor(context.runId);
    const withdraw = (reason: string) => withdrawDelivery(env.handOffs, context.runId, reason, target);
    let result: Json;
    try {
      result = await deliver(target, context.schedule.prompt, deliveryId);
    } catch (error) {
      const state = await withdraw("The scheduled prompt could not be queued.");
      // The pane or its conversation went away between the look and the send.
      if (!state && error instanceof BridgeError && (error.status === 404 || error.status === 409)) continue;
      throw error;
    }
    if (result.state === "failed") { await withdraw("The scheduled delivery failed."); continue; }
    if (result.delivered !== true && result.queued !== true) {
      await withdraw("The scheduled delivery was not confirmed.");
      throw new Error(`The prompt to the session this schedule continues was not confirmed${typeof result.error === "string" ? `: ${result.error}` : "."}`);
    }
    // A Claude /clear in the same terminal moves the delivery to the new conversation.
    const session = typeof object(result.target).session === "string" ? String(object(result.target).session) : sessionId;
    const close = env.close ?? closeFinishedPane;
    for (const other of live.slice(index + 1)) {
      if (!finishedPane(other.pane)) continue;
      // Delivery can take time. Never close on coordinates alone, including
      // for older launch records that lack a terminal or conversation id.
      const { server: host, workspaceId: workspace, tabId: tab, paneId: pane, sessionId: expected, terminalId } = other.record;
      if (!host || !workspace || !tab || !pane || !expected || !terminalId) continue;
      const verifiedPane = async () => {
        const current = findPane({ panes: await panes(host).catch(() => []) }, { workspace, tab, pane, source });
        if (!current || current.terminal_id !== terminalId || !finishedPane(current)) return undefined;
        return await identity(host, current).catch(() => undefined) === expected ? current : undefined;
      };
      const current = await verifiedPane();
      if (current) await close(host, current, verifiedPane).catch(() => undefined);
    }
    let delivered = result.delivered === true;
    const confirmed = delivered ? undefined : async () => {
      delivered = env.handOffs?.status ? (await env.handOffs.status(deliveryId, target)).delivered === true
        : env.delivered?.(target, deliveryId) === true;
      return delivered;
    };
    const follow = async () => {
      try {
        const outcome = await (env.watch ?? watchHerdrRun)(server, { workspaceId, tabId, paneId }, signal,
          { source, startedAt: Date.now(), sessionId: session, continued: { transcript, confirmed } });
        if (outcome.status !== "failed" && !delivered) {
          return { status: "failed" as const, reason: "The scheduled prompt was not delivered." };
        }
        return outcome;
      } finally {
        if (!delivered) await withdraw("The scheduled run ended before delivery.");
      }
    };
    return { launch: recordOf(item, session), completion: follow() };
  }
  return undefined;
}

async function closeFinishedPane(server: string, pane: Json, verifiedPane: () => Promise<Json | undefined>): Promise<void> {
  const { markPaneClosed } = await import("./worker-close.js");
  await markPaneClosed(server, pane).catch(() => undefined);
  // Recording the close can itself wait on worker state.
  if (await verifiedPane()) await terminalProvider().closePane(server, String(pane.pane_id));
}

/**
 * The outcome of a run a previous Hook process launched and never saw finish
 * (a restart or crash mid-run). A Herdr pane is followed again to its real
 * end; a headless job's manifest says how it ended, if it got that far. A run
 * whose end cannot be known fails with that reason rather than staying open,
 * since an open run blocks its schedule for good.
 */
export async function resumeScheduleRun(run: ScheduleRun, schedule: Schedule, signal: AbortSignal,
  watch: typeof watchHerdrRun = watchHerdrRun): Promise<ScheduleRunOutcome> {
  const launch = run.launch;
  if (run.status === "launched") return { status: "failed", reason: "Phren Hook restarted before this run finished launching." };
  if (launch.mode === "herdr" && launch.server && launch.workspaceId && launch.tabId && launch.paneId) {
    return watch(launch.server, { workspaceId: launch.workspaceId, tabId: launch.tabId, paneId: launch.paneId }, signal,
      { source: schedule.harness, startedAt: Date.parse(run.startedAt), sessionId: launch.sessionId });
  }
  if (launch.mode === "headless" && launch.jobDir) {
    const manifest = await readFile(path.join(launch.jobDir, "manifest.json"), "utf8").then(text => JSON.parse(text) as Json).catch(() => undefined);
    if (manifest?.status === "completed") return { status: "finished" };
    if (manifest?.status === "failed") {
      return { status: "failed", reason: typeof manifest.exitCode === "number" ? `The scheduled agent exited with code ${manifest.exitCode}.` : "The scheduled agent failed." };
    }
  }
  return { status: "failed", reason: "Phren Hook restarted while this run was going, so its end was not observed." };
}

async function launchInHerdr(server: string, context: ScheduleLaunchContext, launchHerdr: HerdrLauncher, signal: AbortSignal): Promise<ScheduleLaunchResult> {
  // The prompt goes with the launch where the harness takes one (Claude,
  // Codex); otherwise it is typed once the agent is ready.
  const brief = context.schedule.prompt.trim() ? { brief: { id: context.runId, text: context.schedule.prompt } } : {};
  const launched = await launchHerdr(server, { cwd: context.cwd, label: context.schedule.name, kind: context.schedule.harness, model: context.schedule.model, project: context.project, ...(context.schedule.account ? { account: context.schedule.account } : {}), ...brief });
  const workspaceId = String(launched.workspaceId), tabId = String(launched.tabId), paneId = String(launched.paneId);
  if (launched.briefLaunched !== true) await promptWhenReady(server, paneId, context.schedule.prompt, signal);
  let sessionId = typeof launched.sessionId === "string" ? launched.sessionId : undefined;
  let terminalId = typeof launched.terminalId === "string" ? launched.terminalId : undefined;
  for (let attempt = 0; attempt < 10 && !sessionId; attempt++) {
    const pane = findPane(await snapshot(server), { workspace: workspaceId, tab: tabId, pane: paneId });
    if (terminalId && pane && pane.terminal_id !== terminalId) break;
    if (typeof pane?.terminal_id === "string") terminalId = pane.terminal_id;
    if (pane) sessionId = await paneIdentity(server, pane).catch(() => undefined);
    if (!sessionId) await new Promise(resolve => setTimeout(resolve, 200));
  }
  const launch: ScheduleLaunchRecord = { mode: "herdr", server, workspaceId, tabId, paneId,
    ...(terminalId ? { terminalId } : {}), ...(sessionId ? { sessionId } : {}) };
  return { launch, completion: watchHerdrRun(server, { workspaceId, tabId, paneId }, signal,
    { source: context.schedule.harness, startedAt: Date.now(), sessionId, onBlocked: context.blockedStartup }) };
}

/** Herdr refuses a prompt until the agent has finished starting; a run
 * launched a moment ago waits for it rather than failing on the first try. */
async function promptWhenReady(server: string, paneId: string, text: string, signal: AbortSignal, waitMs = 60_000): Promise<void> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try { await terminalProvider().prompt(server, paneId, text, signal); return; }
    catch (error) {
      const starting = agentNotReady(error);
      if (!starting || signal.aborted) throw error;
      if (Date.now() >= deadline) throw new BridgeError(409, `The agent in ${paneId} never became ready for the prompt; it may be waiting at a startup screen on the computer.`);
      await new Promise(resolve => setTimeout(resolve, 1_000));
    }
  }
}

/** The environment a headless run gets: this Hook's, SUDO_ASKPASS, plus the chosen Claude account's config directory. */
export function headlessEnv(schedule: Schedule, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const askpass = askpassEnv();
  if (askpass.SUDO_ASKPASS) env = { ...env, ...askpass };
  if (!schedule.account || schedule.harness !== "claude") return env;
  const home = claudeHome(schedule.account, env);
  if (!home) throw new Error(`Schedule "${schedule.name}" uses Claude account "${schedule.account}", which is not set up on this computer. Run \`phren bridge accounts\`.`);
  return { ...env, ...claudeLaunchEnv(home) };
}

async function launchHeadless(context: ScheduleLaunchContext, store: string, started: (child: ChildProcess) => void): Promise<ScheduleLaunchResult> {
  // Use the same pool and role decision as a phone or Herdr launch, in this launcher's store.
  const choice = context.schedule.harness === "claude" && !context.schedule.account
    ? await pickClaudeAccount(`Schedule "${context.schedule.name}"`, { project: context.project, cwd: context.cwd, phrenPath: store }) : undefined;
  const env = headlessEnv(choice ? { ...context.schedule, account: choice.account } : context.schedule);
  const root = fanoutRoot({ ...process.env, PHREN_PATH: store }), jobDir = path.join(root, context.runId);
  await mkdir(jobDir, { recursive: true, mode: 0o700 });
  const eventLog = "events.jsonl", now = new Date().toISOString();
  const manifest: Record<string, unknown> = { schemaVersion: 1, id: context.runId, provider: context.schedule.harness,
    taskLabel: context.schedule.name, cwd: context.cwd, worktree: context.cwd, ...(context.schedule.model ? { model: context.schedule.model } : {}),
    eventLog, createdAt: now, startedAt: now, updatedAt: now, status: "queued", schedule: { id: context.schedule.id, project: context.project } };
  await writeManifest(jobDir, manifest);
  const command = headlessCommand(context.schedule, context.cwd);
  // An untrusted directory only costs Codex a prompt; the run still starts, and the log says why.
  // Headless Claude (`-p`) has no trust screen, so only Codex needs it here.
  if (context.schedule.harness === "codex") await pretrustFolder("codex", context.cwd, `scheduled run ${context.runId}`);
  let child: ChildProcess;
  try { child = spawn(command.file, command.args, { cwd: command.cwd, env, stdio: ["pipe", "pipe", "pipe"] }); }
  catch (error) { await writeManifest(jobDir, { ...manifest, status: "failed", updatedAt: new Date().toISOString(), finishedAt: new Date().toISOString() }); throw error; }
  started(child);
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const output = createWriteStream(path.join(jobDir, eventLog), { flags: "a", mode: 0o600 });
  const errors = createWriteStream(path.join(jobDir, "stderr.log"), { flags: "a", mode: 0o600 });
  const streamsFinished = Promise.all([streamFinished(output), streamFinished(errors)]).then(() => undefined).catch(() => undefined);
  child.stdin?.on("error", () => { /* A child that exits before reading is reported by close. */ });
  child.stdout?.pipe(output); child.stderr?.pipe(errors); child.stdin?.end(context.schedule.prompt);
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  }).catch(async error => {
    output.end(); errors.end();
    await writeManifest(jobDir, { ...manifest, status: "failed", updatedAt: new Date().toISOString(), finishedAt: new Date().toISOString() });
    throw error;
  });
  const completion = closed.then(async ({ code, signal }): Promise<ScheduleRunOutcome> => {
    await Promise.all([streamsFinished, running]);
    const finishedAt = new Date().toISOString(), ok = code === 0;
    await writeManifest(jobDir, { ...manifest, status: ok ? "completed" : "failed", updatedAt: finishedAt, finishedAt,
      ...(typeof code === "number" ? { exitCode: code } : {}) }).catch(() => {});
    if (!ok) return { status: "failed", reason: signal ? `The scheduled agent exited after ${signal}.` : `The scheduled agent exited with code ${code ?? "unknown"}.` };
    const reply = await headlessReply(path.join(jobDir, eventLog), context.schedule.harness);
    return { status: "finished", ...(reply ? { reply } : {}) };
  });
  // The worker is live. Order the final manifest after this best-effort update.
  const running = writeManifest(jobDir, { ...manifest, status: "running", updatedAt: new Date().toISOString() })
    .catch(() => console.error(`[schedule] Could not record running worker ${context.runId} in its manifest.`));
  await running;
  return { launch: { mode: "headless", jobDir }, completion };
}

export function headlessCommand(schedule: Schedule, cwd: string): { file: string; args: string[]; cwd: string } {
  const model = schedule.model ? ["--model", schedule.model] : [];
  if (schedule.harness === "codex") return { file: "codex", cwd, args: ["exec", ...model, "--sandbox", "workspace-write", "-C", cwd,
    "--skip-git-repo-check", "--json", "-"] };
  if (schedule.harness === "opencode") return { file: "opencode", cwd, args: ["run", "--format", "json", "--dir", cwd, ...model] };
  // Copilot's non-interactive mode needs every tool allowed up front; file
  // access stays inside the working folder. `=` keeps a prompt that starts
  // with "-" from reading as a flag.
  if (schedule.harness === "copilot") return { file: "copilot", cwd, args: [`--prompt=${schedule.prompt}`, "--allow-all-tools", "--output-format", "json", ...model] };
  return { file: "claude", cwd, args: ["-p", "--output-format", "stream-json", "--settings", CLAUDE_SCHEDULE_SETTINGS, ...model] };
}

async function writeManifest(jobDir: string, manifest: Record<string, unknown>): Promise<void> {
  await atomicInPrivateDir(path.join(jobDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
}

/**
 * A headless run's final answer from its JSON event log: Claude's `result`,
 * Codex's last `agent_message`, Copilot's last `assistant.message`,
 * OpenCode's last `text` part. Undefined for a log that cannot be read; the
 * run then notifies as any other.
 */
export async function headlessReply(file: string, harness: Schedule["harness"]): Promise<string | undefined> {
  const text = await readFile(file, "utf8").catch(() => "");
  const lines = text.slice(-512 * 1024).split("\n").reverse();
  for (const line of lines) {
    if (!line.trim()) continue;
    let event: Record<string, unknown>;
    try { event = JSON.parse(line); } catch { continue; }
    const item = event.item as Record<string, unknown> | undefined, data = event.data as Record<string, unknown> | undefined;
    const reply = harness === "claude" && event.type === "result" ? event.result
      : harness === "codex" && event.type === "item.completed" && item?.type === "agent_message" ? item.text
      : harness === "copilot" && event.type === "assistant.message" ? data?.content
      : harness === "opencode" && event.type === "text" ? (event.part as Record<string, unknown> | undefined)?.text : undefined;
    if (typeof reply === "string" && reply.trim()) return reply.slice(0, 4000);
  }
  return undefined;
}
