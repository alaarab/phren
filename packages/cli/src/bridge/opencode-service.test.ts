import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as http from "node:http";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AgentHooks } from "./agent-hooks.js";
import { paneRoute } from "./server-pane-routes.js";
import { paneClient, sendServedPrompt, servedPane } from "./opencode-panes.js";
import { setTerminalProvider, type TerminalProvider } from "./terminal.js";
import { refreshTranscript, transcriptPath } from "./transcripts.js";
import {
  bindServicePane, commandSession, materializeOpencodeSession, opencodeService, opencodeServiceSession, opencodeServiceStatus, resetOpencodeService,
  serviceLaunchArgs, switchOpencodeModel,
} from "./opencode-service.js";

// Shapes are the ones OpenCode 2.3.0's service returned on 2026-11-17.
const PASSWORD = "pw-service";
const auth = "Basic " + Buffer.from(`opencode:${PASSWORD}`).toString("base64");
const ROOT = "ses_e1439b8daffewluQBSB9HJjrG9", CHILD = "ses_e14396524ffeJNfYQ5sUd6fQ5J", OTHER = "ses_e161e786effeQ5XZ0AtGsXOPk9";
const DIRECTORY = "/home/owner/Projects/app";

interface Fake {
  sessions: Record<string, unknown>[];
  listing?: (cursor: string | null) => { data: Record<string, unknown>[]; cursor: { next?: string } };
  page?: (cursor: string | null) => unknown;
  cursorError?: number;
  messages: Record<string, Record<string, unknown>[]>;
  permissions: Record<string, unknown>[];
  forms: Record<string, unknown>[];
  calls: Array<{ method: string; path: string; query: string; body?: unknown }>;
  events: string[];
}

let fake: Fake, server: http.Server, home: string;
const saved = { state: process.env.XDG_STATE_HOME, bridge: process.env.PHREN_BRIDGE_HOME, off: process.env.PHREN_OPENCODE_SERVICE };

beforeEach(async () => {
  fake = { sessions: [], messages: {}, permissions: [], forms: [], calls: [], events: [] };
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", chunk => raw += chunk);
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://fake"), method = req.method ?? "";
      const body = raw ? JSON.parse(raw) : undefined;
      fake.calls.push({ method, path: url.pathname, query: url.search, ...(body === undefined ? {} : { body }) });
      const reply = (status: number, value?: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(value === undefined ? "" : JSON.stringify(value)); };
      if (req.headers.authorization !== auth) return reply(401, {});
      const one = /^\/api\/session\/(ses_\w+)(\/.*)?$/.exec(url.pathname);
      const found = one ? fake.sessions.find(value => value.id === one[1]) : undefined;
      if (url.pathname === "/api/event") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: {"id":"evt_1","type":"server.connected","data":{}}\n\n: heartbeat\n\n`);
        for (const event of fake.events) res.write(`data: ${event}\n\n`);
        return res.end();
      }
      if (url.pathname === "/api/info") return reply(200, { version: "2.3.0", pid: process.pid });
      if (url.pathname === "/api/session" && method === "GET") {
        if (fake.listing) return reply(200, fake.listing(url.searchParams.get("cursor")));
        const directory = url.searchParams.get("directory");
        const roots = fake.sessions.filter(value => !value.parentID && (!directory || (value.location as { directory: string }).directory === directory));
        return reply(200, { data: roots.slice(0, 100), cursor: {} });
      }
      if (url.pathname === "/api/permission/request") return reply(200, { location: { directory: DIRECTORY }, data: fake.permissions });
      if (url.pathname === "/api/form") return reply(200, { location: { directory: DIRECTORY }, data: fake.forms });
      if (!one || !found) return reply(404, { error: "not found" });
      const rest = one[2] ?? "";
      if (!rest && method === "GET") return reply(200, { data: found });
      if (!rest && method === "PATCH") { Object.assign(found, body); return reply(204); }
      if (rest === "/message" && fake.cursorError && url.searchParams.has("cursor")) return reply(fake.cursorError, {});
      if (rest === "/message") return reply(200, fake.page?.(url.searchParams.get("cursor")) ?? { data: fake.messages[one[1]] ?? [], cursor: {} });
      if (rest === "/prompt") return reply(200, { data: { id: "msg_1ebc64b1b001nb0I71I2P7WERe", sessionID: one[1], type: "user", payload: body, delivery: "steer" } });
      if (rest === "/model") { found.model = (body as { model: unknown }).model; return reply(204); }
      if (rest === "/interrupt") return reply(200, { interrupted: true });
      return reply(204);
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  home = await mkdtemp(path.join(tmpdir(), "phren-oc2-"));
  await mkdir(path.join(home, "opencode"), { recursive: true });
  const port = (server.address() as { port: number }).port;
  await writeFile(path.join(home, "opencode", "service.json"), JSON.stringify({ id: "x", version: "2.3.0", url: `http://127.0.0.1:${port}`, pid: process.pid, password: PASSWORD }));
  process.env.XDG_STATE_HOME = home; process.env.PHREN_BRIDGE_HOME = path.join(home, "bridge"); process.env.PHREN_OPENCODE_SERVICE = "on";
  await mkdir(process.env.PHREN_BRIDGE_HOME, { recursive: true });
  resetOpencodeService();
});

afterEach(async () => {
  await new Promise(resolve => server.close(resolve));
  await rm(home, { recursive: true, force: true });
  for (const [key, value] of [["XDG_STATE_HOME", saved.state], ["PHREN_BRIDGE_HOME", saved.bridge], ["PHREN_OPENCODE_SERVICE", saved.off]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  resetOpencodeService();
});

const writeState = (fields: Record<string, unknown>) => writeFile(path.join(home, "opencode", "service.json"), JSON.stringify({
  id: "x", version: "2.3.0", url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, pid: process.pid, password: PASSWORD, ...fields }));

it("finds the service only at a loopback http address and only from version 2", async () => {
  expect((await opencodeService())?.version).toBe("2.3.0");
  for (const fields of [{ version: "1.14.2" }, { url: "http://192.168.1.20:4096" }, { url: "https://127.0.0.1:4096" }, { password: "" }, { pid: 2 ** 22 + 1 }]) {
    await writeState(fields);
    expect(await opencodeService(), JSON.stringify(fields)).toBeUndefined();
  }
  await writeState({ url: "http://[::1]:4096", version: "2.2.5" });
  expect((await opencodeService())?.port).toBe(4096);
  await rm(path.join(home, "opencode", "service.json"));
  expect(await opencodeService()).toBeUndefined();
});

const session = (id: string, title: string | undefined, extra: Record<string, unknown> = {}) => ({ id, ...(title ? { title } : {}),
  time: { created: 1794957002535, updated: 1794957006213 }, location: { directory: DIRECTORY }, ...extra });
const pane = (title: string, id = "p1") => ({ pane_id: id, terminal_title_stripped: title, cwd: DIRECTORY });

/** The pane bound to ROOT, and its client. */
async function boundClient() {
  fake.sessions.push(session(ROOT, "Fix the login page"));
  expect(await opencodeServiceSession("default", pane("OC | Fix the login page"))).toBe(ROOT);
  return paneClient(servedPane("default", "p1")!);
}

it("binds a pane to the one conversation its terminal title names", async () => {
  fake.sessions.push(session(ROOT, "Fix the login page"), session(OTHER, "A title that runs well past the forty characters the TUI shows"));
  expect(await opencodeServiceSession("default", pane("OC | Fix the login page"))).toBe(ROOT);
  expect(servedPane("default", "p1")).toMatchObject({ api: 2, session: ROOT, directory: DIRECTORY });
  // The TUI cuts a long title to 37 characters and an ellipsis.
  expect(await opencodeServiceSession("default", pane("OC | A title that runs well past the forty…", "p2"))).toBe(OTHER);
  // A pane with no conversation of its own yet shows the plain name.
  expect(await opencodeServiceSession("default", pane("OpenCode", "p3"))).toBeUndefined();
  expect(servedPane("default", "p3")).toBeUndefined();
});

it("checks a launch outside the listing and never prompts a matching title in another folder", async () => {
  fake.sessions.push(session(OTHER, "Fix", { location: { directory: "/work/other" } }),
    ...Array.from({ length: 100 }, (_, i) => session(`ses_recent${i}`, "Recent")), session(ROOT, "Fix"));
  const shown = pane("OC | Fix");
  expect(await opencodeServiceSession("default", shown)).toBeUndefined();
  expect(await opencodeServiceSession("default", shown, async () => [`opencode --session ${ROOT}`])).toBe(ROOT);
  expect(fake.calls.some(call => call.path === `/api/session/${ROOT}`)).toBe(true);
  const entry = servedPane("default", "p1")!;
  expect(await sendServedPrompt(entry, undefined, "continue")).toMatchObject({ sent: true, session: ROOT });
  expect(await sendServedPrompt(entry, OTHER, "wrong pane")).toMatchObject({ sent: false, identityMismatch: true });
  expect(fake.calls.filter(call => call.path.endsWith("/prompt")).map(call => call.path)).toEqual([`/api/session/${ROOT}/prompt`]);
});

it("never types a phone prompt after the served binding switches away from the validated session", async () => {
  await boundClient();
  fake.sessions.push(session(OTHER, "Other"));
  const target = { server: "default", workspace: "w", tab: "w:t", pane: "p1", source: "opencode", session: ROOT };
  const prompt = vi.fn();
  const restore = setTerminalProvider({ prompt, snapshot: async () => {
    bindServicePane("default", "p1", OTHER, DIRECTORY);
    return { panes: [{ ...pane("OC | Fix the login page"), workspace_id: "w", tab_id: "w:t", agent: "opencode",
      agent_session: { kind: "id", agent: "opencode", value: ROOT } }] };
  } } as unknown as TerminalProvider);
  const available = { assertAvailable() {} }, hooks = new AgentHooks();
  const ctx = { agentHooks: hooks, modelSwitcher: available, settingsSwitcher: available, permissionModeSwitcher: available, sideQuestions: available } as never;
  try {
    await expect(paneRoute(ctx, new URL("http://phren.local/v1/prompt"), { target, text: "continue" }, {} as never))
      .rejects.toMatchObject({ status: 409, details: { promptNotSent: true } });
    await expect(paneRoute(ctx, new URL("http://phren.local/v1/prompt"), { target, text: "/models" }, {} as never))
      .rejects.toMatchObject({ status: 409, details: { promptNotSent: true } });
    expect(prompt).not.toHaveBeenCalled();
    expect(fake.calls.some(call => call.path.endsWith("/prompt"))).toBe(false);
  } finally { hooks.close(); restore(); }
});

it("checks the explicit launch before accepting a cached matching title", async () => {
  fake.sessions.push(session(ROOT, "Fix"));
  expect(await opencodeServiceSession("default", pane("OC | Fix"))).toBe(ROOT);
  fake.sessions.push(session(OTHER, "Fix"));
  const launch = async () => [`opencode --session ${OTHER}`];
  expect(await opencodeServiceSession("default", pane("OC | Fix", "p2"), launch)).toBe(OTHER);
  expect(servedPane("default", "p2")?.session).toBe(OTHER);
  expect(await opencodeServiceSession("default", pane("OC | Fix", "p3"))).toBeUndefined();
  bindServicePane("default", "p4", ROOT, DIRECTORY);
  fake.sessions.pop();
  expect(await opencodeServiceSession("default", pane("OpenCode", "p4"), launch)).toBeUndefined();
});

it("lets the phone retry an unsent service prompt under the original delivery id", async () => {
  await boundClient();
  const target = { server: "default", workspace: "w", tab: "w:t", pane: "p1", source: "opencode", session: ROOT } as const;
  const prompt = vi.fn();
  const restore = setTerminalProvider({ prompt, snapshot: async () => ({ panes: [{ ...pane("OC | Fix the login page"),
    workspace_id: "w", tab_id: "w:t", agent: "opencode", agent_session: { kind: "id", agent: "opencode", value: ROOT } }] }) } as unknown as TerminalProvider);
  const available = { assertAvailable() {} }, hooks = new AgentHooks();
  const ctx = { agentHooks: hooks, modelSwitcher: available, settingsSwitcher: available, permissionModeSwitcher: available, sideQuestions: available } as never;
  const send = () => paneRoute(ctx, new URL("http://phren.local/v1/prompt"), { target, text: "continue", deliveryId: "service-retry-01" }, {} as never);
  try {
    fake.sessions = [];
    await expect(send()).rejects.toMatchObject({ status: 409, details: { promptNotSent: true } });
    expect(hooks.deliveries.holding(target)).toBe(false);
    fake.sessions.push(session(ROOT, "Fix the login page"));
    expect(await send()).toMatchObject({ delivered: true });
    expect(fake.calls.filter(call => call.path.endsWith("/prompt"))).toHaveLength(1);
    expect(prompt).not.toHaveBeenCalled();
  } finally { hooks.close(); restore(); }
});

it("requires a complete directory listing before trusting a unique title", async () => {
  const first = session(ROOT, "Fix"), older = session(OTHER, "Fix");
  fake.sessions.push(first, older);
  fake.listing = cursor => cursor ? { data: [older], cursor: {} } : { data: [first], cursor: { next: "older + 1" } };
  expect(await opencodeServiceSession("default", pane("OC | Fix"))).toBeUndefined();
  expect(new URLSearchParams(fake.calls.at(-1)?.query).get("cursor")).toBe("older + 1");
  expect(await opencodeServiceSession("default", pane("OC | Fix"), async () => [`opencode --session ${OTHER}`])).toBe(OTHER);
  resetOpencodeService();
  fake.listing = cursor => cursor ? { data: [older], cursor: {} } : { data: [], cursor: { next: "older" } };
  expect(await opencodeServiceSession("default", pane("OC | Fix"))).toBe(OTHER);
  resetOpencodeService();
  let pages = 0;
  fake.listing = cursor => ({ data: cursor ? [] : [first], cursor: { next: String(++pages) } });
  expect(await opencodeServiceSession("default", pane("OC | Fix"))).toBeUndefined();
  expect(pages).toBe(10);
  expect(await opencodeServiceSession("default", pane("OC | Fix"), async () => [`opencode --session ${OTHER}`])).toBe(OTHER);
  expect(fake.calls.at(-1)?.path).toBe(`/api/session/${OTHER}`);
  expect(pages).toBe(10);
});

it.each([{ terminal_id: "replacement" }, { agent_pid: 102 }])("retires an untitled launch when its instance changes %o", async changed => {
  fake.sessions.push(session(ROOT, undefined));
  await opencodeService();
  const original = { ...pane("OpenCode"), terminal_id: "term", agent_pid: 101 };
  bindServicePane("default", "p1", ROOT, DIRECTORY, original);
  expect(await opencodeServiceSession("default", original)).toBe(ROOT);
  expect(await opencodeServiceSession("default", { ...original, ...changed })).toBeUndefined();
  expect(servedPane("default", "p1")).toBeUndefined();
});

it("leaves a pane unbound when two conversations share its title, unless it was started on one", async () => {
  fake.sessions.push(session(ROOT, "Same title"), session(OTHER, "Same title"));
  expect(await opencodeServiceSession("default", pane("OC | Same title"))).toBeUndefined();
  expect(servedPane("default", "p1")).toBeUndefined();
  expect(await opencodeServiceSession("default", pane("OC | Same title"), async () => [`opencode --session ${OTHER}`])).toBe(OTHER);
  expect(commandSession("opencode -s not-a-session")).toBeUndefined();
  expect(commandSession(`vim --session ${ROOT}`)).toBeUndefined();
});

it("keeps a pane the Hook started on its conversation until a title names another", async () => {
  fake.sessions.push(session(ROOT, undefined), session(OTHER, "Another conversation"));
  await opencodeServiceSession("default", pane("OpenCode"));
  expect(bindServicePane("default", "p1", ROOT, DIRECTORY)).toMatchObject({ session: ROOT });
  // A launcher shim can hide the command line; the untitled pane still shows what it was started on.
  expect(await opencodeServiceSession("default", pane("OpenCode"))).toBe(ROOT);
  expect(await opencodeServiceSession("default", pane("OC | Another conversation"))).toBe(OTHER);
});

it("sends a prompt into the conversation and reports the service's own receipt", async () => {
  const client = await boundClient();
  expect(await client.prompt(ROOT, "run the tests")).toEqual({ delivered: true, messageId: "msg_1ebc64b1b001nb0I71I2P7WERe" });
  expect(fake.calls.find(call => call.path.endsWith("/prompt"))).toMatchObject({ method: "POST", path: `/api/session/${ROOT}/prompt`, body: { text: "run the tests" } });
});

it("lists only its own conversation's permission asks and answers the session that asked", async () => {
  const client = await boundClient();
  fake.sessions.push(session(CHILD, "subagent", { parentID: ROOT }), session(OTHER, "Someone else's"));
  fake.permissions.push(
    { id: "per_1ebc6ae7e001qnqiklM5TYncmT", sessionID: CHILD, action: "shell", resources: ["touch probe2.txt"], save: ["touch *"] },
    { id: "per_other", sessionID: OTHER, action: "edit", resources: ["a.ts"] });
  const asks = await client.permissions();
  expect(asks).toEqual([{ id: "per_1ebc6ae7e001qnqiklM5TYncmT", sessionID: CHILD, permission: "shell", patterns: ["touch probe2.txt"], metadata: { command: "touch probe2.txt" } }]);
  expect(fake.calls.find(call => call.path === "/api/permission/request")?.query).toBe(`?location%5Bdirectory%5D=${encodeURIComponent(DIRECTORY)}`);
  await client.replyPermission("per_1ebc6ae7e001qnqiklM5TYncmT", "once");
  expect(fake.calls.at(-1)).toMatchObject({ method: "POST", path: `/api/session/${CHILD}/permission/per_1ebc6ae7e001qnqiklM5TYncmT/reply`, body: { decision: "once" } });
  await expect(client.replyPermission("per_other", "once")).rejects.toThrow();
});

it("shows a question form as questions and answers each field by its option's value", async () => {
  const client = await boundClient();
  fake.forms.push({ id: "frm_1ebc65188001soLZ1BQNzhl69C", sessionID: ROOT, title: "Questions", metadata: { kind: "question" }, fields: [
    { key: "q0", title: "Choose a color", description: "Please choose one: Red or Blue?", type: "string", custom: true,
      options: [{ value: "red", label: "Red", description: "Pick the color red" }, { value: "blue", label: "Blue" }] },
    { key: "q1", title: "Sizes", description: "Which sizes?", type: "multiselect", options: [{ value: "S", label: "Small" }, { value: "L", label: "Large" }] }] },
  // A sign-in form is not a question the phone can show: it stays in the TUI.
  { id: "frm_login", sessionID: ROOT, title: "Sign in", metadata: { kind: "auth" }, fields: [{ key: "token", type: "string" }] });
  expect(await client.questions()).toEqual([{ id: "frm_1ebc65188001soLZ1BQNzhl69C", sessionID: ROOT, questions: [
    { question: "Please choose one: Red or Blue?", header: "Choose a color", multiple: false,
      options: [{ label: "Red", description: "Pick the color red" }, { label: "Blue" }] },
    { question: "Which sizes?", header: "Sizes", multiple: true, options: [{ label: "Small" }, { label: "Large" }] }] }]);
  await client.replyQuestion("frm_1ebc65188001soLZ1BQNzhl69C", [["Blue"], ["Small", "Large"]]);
  expect(fake.calls.at(-1)).toMatchObject({ method: "POST", path: `/api/session/${ROOT}/form/frm_1ebc65188001soLZ1BQNzhl69C/reply`, body: { answer: { q0: "blue", q1: ["S", "L"] } } });
  // Declining one cancels the form.
  await client.questions();
  await client.rejectQuestion("frm_1ebc65188001soLZ1BQNzhl69C");
  expect(fake.calls.at(-1)).toMatchObject({ method: "DELETE", path: `/api/session/${ROOT}/form/frm_1ebc65188001soLZ1BQNzhl69C` });
});

it("answers the service watcher's child permission and forms through AgentHooks", async () => {
  await boundClient();
  fake.sessions.push(session(CHILD, "Child", { parentID: ROOT }));
  fake.permissions.push({ id: "per_child", sessionID: CHILD, action: "shell", resources: ["pwd"] });
  const options = [{ label: "Red", value: "red" }, { label: "Blue", value: "blue" }];
  for (const id of ["frm_answer", "frm_digit", "frm_cancel"]) {
    fake.forms.push({ id, sessionID: ROOT, metadata: { kind: "question" }, fields: [{ key: "color", title: "Color?", type: "string", options }] });
  }
  const target = { server: "default", workspace: "w", tab: "w:t", pane: "p1", source: "opencode", session: ROOT } as const;
  const restore = setTerminalProvider({ kind: "fake", snapshot: async () => ({ panes: [{
    ...pane("OC | Fix the login page"), workspace_id: "w", tab_id: "w:t", agent: "opencode",
    agent_session: { kind: "id", agent: "opencode", value: ROOT },
  }] }) } as unknown as TerminalProvider);
  const hooks = new AgentHooks();
  try {
    hooks.paneServers.tick();
    const pending = (id: string) => vi.waitFor(() => expect(hooks.servedQuestion(target)?.actionId).toBe(id), { timeout: 3000 });
    await pending("frm_answer");
    expect(hooks.approval(target)).toMatchObject({ actionId: "per_child" });
    await hooks.answer(target, "per_child", "approve");
    await hooks.answerServedQuestion(target, [{ question: "Color?", options }], [{ options: [1] }], "frm_answer");
    await pending("frm_digit");
    await expect(hooks.answerServedQuestion(target, [{ question: "Color?", options }], [{ options: [1] }], "frm_answer"))
      .rejects.toMatchObject({ status: 409 });
    expect(hooks.servedQuestion(target)?.actionId).toBe("frm_digit");
    expect(await hooks.servedKeys(target, ["1"], "blocked")).toBe(true);
    await pending("frm_cancel");
    expect(await hooks.servedKeys(target, ["Escape"], "blocked")).toBe(true);
    expect(fake.calls.filter(call => call.method !== "GET")).toMatchObject([
      { method: "POST", path: `/api/session/${CHILD}/permission/per_child/reply`, body: { decision: "once" } },
      { method: "POST", path: `/api/session/${ROOT}/form/frm_answer/reply`, body: { answer: { color: "blue" } } },
      { method: "POST", path: `/api/session/${ROOT}/form/frm_digit/reply`, body: { answer: { color: "red" } } },
      { method: "DELETE", path: `/api/session/${ROOT}/form/frm_cancel` },
    ]);
  } finally { hooks.close(); restore(); }
});

it("interrupts, renames and names the events it streams", async () => {
  const client = await boundClient();
  expect(await client.abort(ROOT)).toBe(true);
  expect(await client.setTitle(ROOT, "Login page")).toBe("Login page");
  fake.events.push(`{"id":"evt_2","type":"permission.asked","location":{"directory":"${DIRECTORY}"},"data":{"id":"per_1","sessionID":"${ROOT}"}}`);
  const seen: string[] = [];
  for await (const event of client.events()) seen.push(event.type);
  expect(seen).toEqual(["server.connected", "permission.asked"]);
});

it("switches the conversation's model and reports what the service holds", async () => {
  await boundClient();
  const entry = servedPane("default", "p1")!;
  expect(await switchOpencodeModel(entry, "opencode-go/glm-5.3", "high")).toEqual({ id: "opencode-go/glm-5.3", variant: "high" });
  expect(fake.calls.find(call => call.path.endsWith("/model"))?.body).toEqual({ model: { providerID: "opencode-go", id: "glm-5.3", variant: "high" } });
  await expect(switchOpencodeModel(entry, "glm-5.3")).rejects.toThrow();
});

it("says whether the conversation is at work from the service's own times", async () => {
  fake.sessions.push(session(ROOT, "Busy", { time: { created: 1, updated: 2, busy: 1794957003553, idle: 1794957000000 } }),
    session(OTHER, "Resting", { time: { created: 1, updated: 2, busy: 1794957003553, idle: 1794957006218 } }));
  expect(await opencodeServiceStatus(ROOT)).toBe("working");
  expect(await opencodeServiceStatus(OTHER)).toBe("idle");
  expect(await opencodeServiceStatus("ses_unknown0000000000000000000")).toBeUndefined();
});

it("writes a conversation as the event log the transcript readers take", async () => {
  fake.sessions.push(session(ROOT, "Fix the login page", { time: { created: 1794957002535, updated: 1794957006213, busy: 1794957003553, idle: 1794957006218 } }));
  const model = { id: "glm-5.3", providerID: "opencode-go", variant: "default" };
  // The service lists newest first.
  fake.messages[ROOT] = [
    { id: "msg_5", type: "idle", time: { created: 1794957006218 }, outcome: "succeeded" },
    { id: "msg_4", type: "assistant", time: { created: 1794957005700, completed: 1794957005800 }, agent: "build", model: { id: "gpt-6.2-sol", providerID: "opencode" },
      content: [], finish: "error", error: { type: "provider.quota", message: "Insufficient balance." } },
    { id: "msg_3", type: "assistant", time: { created: 1794957005584, completed: 1794957005650 }, agent: "build", model, finish: "stop", tokens: { input: 239, output: 3 },
      content: [{ type: "reasoning", text: "The user chose Blue." }, { type: "text", text: "done" }] },
    { id: "msg_2", type: "assistant", time: { created: 1794957003567, completed: 1794957005572 }, agent: "build", model, finish: "tool-calls",
      content: [{ type: "tool", id: "call_f801", name: "shell", state: { status: "completed", input: { command: "touch probe.txt" }, content: [{ type: "text", text: "(no output)" }] } }] },
    { id: "msg_1", type: "user", time: { created: 1794957003559 }, text: "touch a file" },
    { id: "msg_0", type: "model-switched", time: { created: 1794957002540 }, model },
  ];
  const file = await materializeOpencodeSession(ROOT);
  const rows = (await readFile(file!, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  expect(rows.map(row => row.type)).toEqual(["user/message", "assistant/message", "tool/results", "assistant/message", "assistant/message"]);
  expect(rows[0].data.message.content).toEqual([{ type: "text", text: "touch a file" }]);
  expect(rows[1].data).toMatchObject({ stop_reason: "tool_use", message: { model: "opencode-go/glm-5.3",
    content: [{ type: "tool_use", id: "call_f801", name: "shell", input: { command: "touch probe.txt" } }] } });
  expect(rows[2].data.message.content).toEqual([{ type: "tool_result", tool_use_id: "call_f801", content: "(no output)", is_error: false }]);
  // Reasoning stays on the computer; the answer and its usage are kept.
  expect(rows[3].data).toMatchObject({ stop_reason: "end_turn", usage: { input_tokens: 239, output_tokens: 3 }, message: { content: [{ type: "text", text: "done" }] } });
  // A turn the provider refused shows why instead of nothing.
  expect(rows[4].data.message.content).toEqual([{ type: "text", text: "OpenCode could not finish this turn: Insufficient balance." }]);
  expect(await materializeOpencodeSession("ses_unknown0000000000000000000")).toBeUndefined();
});

it("restores full OpenCode prompt usage including cache reads and writes", async () => {
  fake.sessions.push(session(ROOT, "Usage", { time: { created: 1, updated: 3, idle: 3 } }));
  fake.messages[ROOT] = [{
    id: "msg_1", type: "assistant", time: { created: 1, completed: 2 }, finish: "stop",
    tokens: { input: 35, output: 20, cache: { read: 4000, write: 5 } },
    content: [{ type: "text", text: "hello" }],
  }];
  const file = await materializeOpencodeSession(ROOT);
  expect(JSON.parse(await readFile(file!, "utf8")).data.usage).toEqual({
    input_tokens: 4040, output_tokens: 20, cached_input_tokens: 4000,
  });
});

it("counts reasoning as part of total output without exposing its text", async () => {
  fake.sessions.push(session(ROOT, "Usage", { time: { created: 1, updated: 3, idle: 3 } }));
  fake.messages[ROOT] = [{
    id: "msg_1", type: "assistant", time: { created: 1, completed: 2 }, finish: "stop",
    tokens: { input: 15, output: 8, reasoning: 12 },
    content: [{ type: "reasoning", text: "internal" }, { type: "text", text: "answer" }],
  }];
  const file = await materializeOpencodeSession(ROOT);
  const data = JSON.parse(await readFile(file!, "utf8")).data;
  expect(data.message.content).toEqual([{ type: "text", text: "answer" }]);
  expect(data.usage).toEqual({ input_tokens: 15, output_tokens: 20, reasoning_output_tokens: 12 });
});

it("retries transient page failures but restarts a rejected cursor without losing the published history", async () => {
  const time = { created: 1, updated: 2, idle: 2 };
  fake.sessions.push(session(ROOT, "History", { time }));
  const message = (text: string) => ({ id: "msg_one", type: "user", time: { created: 1 }, text });
  fake.messages[ROOT] = [message("published")];
  const file = (await materializeOpencodeSession(ROOT))!;
  time.updated++;
  fake.page = () => ({ data: [message("incomplete")], cursor: { next: "stale" } });
  fake.cursorError = 503;
  await materializeOpencodeSession(ROOT);
  resetOpencodeService();
  fake.calls.length = 0;
  await materializeOpencodeSession(ROOT);
  expect(fake.calls.filter(call => call.path.endsWith("/message")).map(call => call.query)).toEqual(["?limit=50&cursor=stale"]);
  expect(await readFile(file, "utf8")).toContain("published");
  fake.cursorError = 400;
  fake.page = () => ({ data: [message("recovered")], cursor: {} });
  await materializeOpencodeSession(ROOT);
  expect(await readFile(file, "utf8")).toContain("recovered");
});

it("resumes 401 pages across a restart and keeps the oldest message during an idle refresh", async () => {
  const time = { created: 1, updated: 2, idle: 2 };
  fake.sessions.push(session(ROOT, "History", { time }));
  const cursors: number[] = [];
  fake.page = cursor => {
    const page = Number(cursor);
    cursors.push(page);
    return { data: Array.from({ length: page === 400 ? 1 : 50 }, (_, index) => {
      const n = 20_000 - page * 50 - index;
      const text = n === 20_000 && time.updated === 3 ? "revised newest" : n ? `message ${n}` : "unique oldest";
      return { id: `msg_${n}`, type: "user", time: { created: n + 1 }, text };
    }), cursor: page < 400 ? { next: String(page + 1) } : {} };
  };
  const file = await transcriptPath("opencode", ROOT);
  expect((await stat(file)).size).toBeGreaterThan(0);
  expect(cursors.at(-1)).toBeLessThan(400);
  const complete = async (newest: string) => {
    const lines = (await readFile(file, "utf8")).trimEnd().split("\n");
    expect(lines).toHaveLength(20_001);
    expect(JSON.parse(lines[0]).data.message.content[0].text).toBe("unique oldest");
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ seq: 20_000, data: { message: { content: [{ text: newest }] } } });
  };
  const finish = async (newest: string) => {
    // A refresh stops after two seconds, so a slow computer needs more of them. Each reads at least one page.
    for (let step = 0; step < 401 && cursors.at(-1) !== 400; step++) await refreshTranscript(file, "opencode", ROOT);
    expect(cursors).toEqual(Array.from({ length: 401 }, (_, index) => index));
    await complete(newest);
  };
  resetOpencodeService();
  await finish("message 20000");
  cursors.length = 0;
  time.updated = time.idle = 3;
  await refreshTranscript(file, "opencode", ROOT);
  await complete("message 20000");
  resetOpencodeService();
  await finish("revised newest");
  resetOpencodeService();
  expect(await materializeOpencodeSession(ROOT)).toBe(file);
  await complete("revised newest");
  cursors.length = 0;
  await refreshTranscript(file, "opencode", ROOT);
  expect(cursors[0]).toBeGreaterThan(0);
  await complete("revised newest");
}, process.platform === "win32" ? 120_000 : 30_000);

it("moves a 1.x launch's model, agent and variant flags off the command line", () => {
  expect(serviceLaunchArgs(["--model", "opencode-go/glm-5.3", "--agent", "conductor", "--variant", "high", "--auto"]))
    .toEqual({ args: ["--auto"], model: "opencode-go/glm-5.3", agent: "conductor", variant: "high" });
});

it("leaves the log alone while an answer is being written, and appends its rows when it is done", async () => {
  const time = { created: 1794957002535, updated: 1794957003600, busy: 1794957003553, idle: 0 };
  fake.sessions.push(session(ROOT, "Long answer", { time }));
  const answer = (text: string, done = false) => ({ id: "msg_2", type: "assistant", time: { created: 1794957003567, ...(done ? { completed: 1794957009000 } : {}) },
    ...(done ? { finish: "stop" } : {}), content: [{ type: "text", text }] });
  fake.messages[ROOT] = [answer("The"), { id: "msg_1", type: "user", time: { created: 1794957003559 }, text: "one" }];
  const file = (await materializeOpencodeSession(ROOT))!, first = await stat(file);
  for (const text of ["The answer", "The answer is"]) {
    fake.messages[ROOT][0] = answer(text);
    await materializeOpencodeSession(ROOT);
    expect(JSON.parse(await readFile(`${file}.preview.json`, "utf8")).text).toBe(text);
  }
  expect(await stat(file)).toMatchObject({ ino: first.ino, size: first.size, mtimeMs: first.mtimeMs });
  Object.assign(time, { updated: 1794957009000, idle: 1794957009000 });
  fake.messages[ROOT][0] = answer("The answer is 4.", true);
  await Promise.all([materializeOpencodeSession(ROOT), materializeOpencodeSession(ROOT)]);
  const rows = (await readFile(file, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  expect(rows.map(row => [row.seq, row.type])).toEqual([[0, "user/message"], [1, "assistant/message"]]);
  expect((await stat(file)).ino).toBe(first.ino);
});

it("serves an OpenCode 2 conversation as a transcript and refreshes it before a read", async () => {
  fake.sessions.push(session(ROOT, "Fix the login page", { time: { created: 1794957002535, updated: 1794957003600, busy: 1794957003553, idle: 1794957003600 } }));
  fake.messages[ROOT] = [
    { id: "msg_2", type: "assistant", time: { created: 1794957003567, completed: 1794957003590 }, finish: "stop", content: [{ type: "text", text: "first" }] },
    { id: "msg_1", type: "user", time: { created: 1794957003559 }, text: "one" },
  ];
  const file = await transcriptPath("opencode", ROOT);
  expect(file.startsWith(path.join(process.env.PHREN_BRIDGE_HOME!, "opencode-sessions") + path.sep)).toBe(true);
  const types = async () => (await readFile(file, "utf8")).trim().split("\n").map(line => JSON.parse(line).type);
  expect(await types()).toEqual(["user/message", "assistant/message"]);
  // A new turn in the service lands in the same file on the next read.
  Object.assign(fake.sessions[0], { time: { created: 1794957002535, updated: 1794957009000, busy: 1794957008000, idle: 1794957009000 } });
  fake.messages[ROOT].unshift(
    { id: "msg_4", type: "assistant", time: { created: 1794957008200, completed: 1794957008900 }, finish: "stop", content: [{ type: "text", text: "second" }] },
    { id: "msg_3", type: "user", time: { created: 1794957008100 }, text: "two" });
  await refreshTranscript(file, "opencode", ROOT);
  expect(await types()).toEqual(["user/message", "assistant/message", "user/message", "assistant/message"]);
  // An unchanged, idle conversation costs one request.
  const before = fake.calls.length;
  await refreshTranscript(file, "opencode", ROOT);
  expect(fake.calls.slice(before).map(call => call.path)).toEqual([`/api/session/${ROOT}`]);
});
