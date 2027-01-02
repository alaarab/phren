import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setModelServer } from "./model-server.js";
import { PrivateChats } from "./private-chat.js";
import { onThisComputer, PrivateTalk } from "./private-chat-child.js";
import type { Answer, PrivateView } from "./private-chat-protocol.js";
import type { Json } from "./protocol.js";

const SECRET = `quokka-${randomUUID()}`, FILE_SECRET = `wombat-${randomUUID()}`, ANSWER_SECRET = `numbat-${randomUUID()}`;
const viewed = (answer: Answer): PrivateView => { if ("problem" in answer) throw new Error(answer.problem); return answer.view; };
const until = async (check: () => unknown, ms = 10_000) => { const end = Date.now() + ms; while (!await check()) { if (Date.now() > end) throw new Error("Timed out"); await new Promise(done => setTimeout(done, 25)); } };

/** A model server that says what a test wants, and keeps what it was asked. */
async function modelServer() {
  const asked: Json[] = [];
  let reply: (response: import("node:http").ServerResponse, data: Json) => void = response => words(response, ["Hello ", "there"]);
  const server = createServer(async (incoming, response) => {
    if (incoming.url === "/v1/models") { response.end(JSON.stringify({ data: [{ id: "sample", meta: { n_ctx: 8_192 } }] })); return; }
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const data = JSON.parse(Buffer.concat(chunks).toString()) as Json; asked.push(data); reply(response, data);
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  return { server, asked, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, answer(next: typeof reply) { reply = next; } };
}
function words(response: import("node:http").ServerResponse, pieces: string[], end = "stop") {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const content of pieces) response.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
  response.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: end }] })}\n\ndata: [DONE]\n\n`);
}
const close = async (server: Server) => { server.closeAllConnections(); await new Promise(done => server.close(done)); };

describe("the talk itself", () => {
  let model: Awaited<ReturnType<typeof modelServer>>, talk: PrivateTalk;
  beforeEach(async () => { model = await modelServer(); talk = new PrivateTalk({ url: model.url, model: "sample" }); });
  afterEach(() => close(model.server));
  const settled = async () => { await until(() => !talk.view(0).busy); return talk.view(0).messages.at(-1)!; };

  it("answers, remembers the chat for the next message, and takes a repeated message once", async () => {
    const id = randomUUID();
    talk.say(id, "First"); talk.say(id, "First");
    expect(await settled()).toMatchObject({ role: "assistant", text: "Hello there", state: "done" });
    talk.say(randomUUID(), "Second"); await settled();
    expect(model.asked).toHaveLength(2);
    expect((model.asked[1].messages as Json[]).slice(1).map(message => message.content)).toEqual(["First", "Hello there", "Second"]);
    expect(model.asked[1]).toMatchObject({ model: "sample", stream: true });
  });

  it("sends pictures and text files from memory, and refuses anything else", async () => {
    talk.say(randomUUID(), "Look", [{ name: "a.png", type: "image/png", data: "AAAA" }, { name: "notes.txt", type: "text/plain", data: Buffer.from("a list").toString("base64") }]);
    await settled();
    expect((model.asked[0].messages as Json[])[1].content).toEqual([{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      { type: "text", text: "File notes.txt:\n\na list" }, { type: "text", text: "Look" }]);
    expect(talk.say(randomUUID(), "", [{ name: "x.zip", type: "application/zip", data: Buffer.from([80, 75, 0, 1]).toString("base64") }])).toEqual({ problem: "file" });
  });

  it("never passes on the model server's words about a refused message", async () => {
    const refuse = (status: number, text: string) => model.answer((response, data) => { response.statusCode = status; response.end(JSON.stringify({ error: { message: `${text} ${JSON.stringify(data.messages)}` } })); });
    refuse(500, "Bad prompt"); talk.say(randomUUID(), SECRET);
    expect(await settled()).toMatchObject({ state: "failed", text: "", note: "The model server refused the message." });
    refuse(400, "the request exceeds the available context size"); talk.again();
    expect((await settled()).note).toContain("as long as the model can hold");
    model.answer(response => response.destroy()); talk.again();
    const gone = await settled();
    expect(gone.note).toBe("The model server does not answer. Start it, then try again.");
    expect(JSON.stringify(talk.view(0).messages.filter(message => message.role === "assistant"))).not.toContain(SECRET);
    // The question without an answer joins the next, and the chat goes on.
    model.answer(response => words(response, ["Yes"])); talk.say(randomUUID(), "More");
    expect(await settled()).toMatchObject({ state: "done", text: "Yes" });
    expect((model.asked.at(-1)!.messages as Json[])[1].content).toBe(`${SECRET}\n\nMore`);
  });

  it("stops on request, and says so when an answer breaks off", async () => {
    const begin = (response: import("node:http").ServerResponse) => { response.writeHead(200); response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Half" } }] })}\n\n`); };
    model.answer(begin); talk.say(randomUUID(), "Go");
    await until(() => talk.view(0).messages.at(-1)!.text === "Half");
    expect(talk.say(randomUUID(), "Too early")).toEqual({ problem: "busy" });
    talk.stop();
    expect(await settled()).toMatchObject({ state: "stopped", text: "Half" });
    model.answer(response => { begin(response); response.end(); }); talk.again();
    expect(await settled()).toMatchObject({ state: "failed", text: "Half", note: "The answer stopped before it was complete." });
  });

  it("hands a waiting screen only what changed", async () => {
    const first = viewed(await talk.read(0, false));
    const waiting = talk.read(first.revision, true);
    talk.say(randomUUID(), "Hi");
    expect(viewed(await waiting).messages.length).toBeGreaterThan(0);
    await settled();
    const now = talk.view(0).revision;
    expect(viewed(await talk.read(now, true, 30)).messages).toEqual([]);
    // A number from a chat that had more is answered with everything.
    expect(viewed(await talk.read(now + 50, true)).messages).toHaveLength(2);
  });

  it("sends nothing once the address leads to another computer", async () => {
    const moved = new PrivateTalk({ url: model.url, model: "sample" }, { local: async () => false });
    moved.say(randomUUID(), "Hi"); await until(() => !moved.view(0).busy);
    expect(moved.view(0).messages.at(-1)).toMatchObject({ state: "failed", note: expect.stringContaining("Nothing was sent") });
    expect(model.asked).toEqual([]);
    expect(await onThisComputer("http://10.255.255.1:8080/v1")).toBe(false);
    expect(await onThisComputer("http://desk.test:8080/v1", async () => ["127.0.0.1", "10.255.255.1"])).toBe(false);
    expect(await onThisComputer("http://desk.test:8080/v1", async () => ["127.0.0.1"])).toBe(true);
  });
});

it("starts no chat where a crash could write its words down", async () => {
  const model = await modelServer(), root = await mkdtemp(path.join(tmpdir(), "phren-private-image-"));
  try {
    await setModelServer(model.url, "Desk1", { root });
    const chats = new PrivateChats({ root, local: async () => true, noImage: async () => false, start: () => { throw new Error("started"); } });
    await expect(chats.route("start", { model: "model-server/sample" })).rejects.toMatchObject({ status: 409, details: { code: "private-chat-system" } });
  } finally { await close(model.server); await rm(root, { recursive: true, force: true }); }
});

/** The real Hook, its real processes, and then every file they could have written. */
const bundle = path.resolve(process.env.PHREN_TEST_HOOK_BUNDLE || "packages/cli/dist/bridge-hook.mjs");
describe.skipIf(process.platform === "win32" || !existsSync(bundle))("a private chat leaves nothing behind", () => {
  let root: string, model: Awaited<ReturnType<typeof modelServer>>, hook: ChildProcess | undefined, log = "";
  const home = () => path.join(root, "bridge");
  const api = (route: string, data: Json = {}, headers: Record<string, string> = {}, method = route === "/v1/health" ? "GET" : "POST") => new Promise<{ status: number; data: Json }>((resolve, reject) => {
    const call = request({ socketPath: path.join(home(), "hook.sock"), path: route, method, headers }, response => {
      let text = ""; response.on("data", bytes => text += bytes); response.on("end", () => resolve({ status: response.statusCode!, data: JSON.parse(text) as Json }));
    });
    call.on("error", reject); call.end(method === "GET" ? undefined : JSON.stringify(data));
  });
  const chat = (route: string, data: Json = {}) => api(`/v1/private-chat/${route}`, data);
  async function startHook() {
    // On Linux as on a computer that keeps crash images: the Hook may write one until it gives that up itself.
    // Elsewhere a running program cannot give it up, so there it starts as the system does, without.
    const images = process.platform === "linux" ? '"$(ulimit -H -c)"' : "0";
    hook = spawn("/bin/sh", ["-c", `ulimit -S -c ${images}; exec "$@"`, "sh", process.execPath, bundle, "serve"], { env: { PATH: process.env.PATH, HOME: root, TMPDIR: path.join(root, "tmp"), XDG_CONFIG_HOME: path.join(root, ".config"), XDG_STATE_HOME: path.join(root, ".state"),
      XDG_CACHE_HOME: path.join(root, ".cache"), PHREN_PATH: path.join(root, ".phren"), PHREN_BRIDGE_HOME: home(), PHREN_HERDR_HOME: path.join(root, "herdr"), NODE_ENV: "test" }, stdio: ["ignore", "pipe", "pipe"] });
    for (const stream of [hook.stdout!, hook.stderr!]) stream.on("data", bytes => log += bytes);
    await until(() => api("/v1/health").then(answer => answer.status === 200, () => false), 30_000);
  }
  /** The processes that hold chats, as the system lists them. */
  const processes = async () => {
    const listed = spawn("ps", ["-eo", "pid=,args="]); let text = ""; listed.stdout.on("data", bytes => text += bytes); await once(listed, "close");
    return text.split("\n").filter(line => line.includes(`${bundle} private-chat`) && !line.includes("/bin/sh -c")).map(line => Number(line.trim().split(" ")[0]));
  };
  async function found(): Promise<string[]> {
    const hits: string[] = [];
    for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = path.join(entry.parentPath, entry.name), bytes = await readFile(file).catch(() => Buffer.alloc(0));
      for (const secret of [SECRET, FILE_SECRET, ANSWER_SECRET]) if ([secret, Buffer.from(secret).toString("base64").slice(4, -8)].some(text => bytes.includes(text) || file.includes(text))) hits.push(file);
    }
    return hits;
  }
  async function talkAbout(): Promise<string> {
    const started = await chat("start", { model: "model-server/sample" });
    expect(started.status, JSON.stringify(started.data)).toBe(200);
    const key = String(started.data.key);
    expect((await chat("say", { key, id: randomUUID(), text: `About ${SECRET}`, files: [{ name: `${FILE_SECRET}.txt`, type: "text/plain", data: Buffer.from(FILE_SECRET).toString("base64") }] })).status).toBe(200);
    let view: Json = {};
    await until(async () => { view = (await chat("read", { key })).data; return view.busy === false; });
    expect(JSON.stringify(view)).toContain(ANSWER_SECRET);
    return key;
  }

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "phren-private-chat-"));
    for (const folder of ["tmp", "bridge", "herdr", ".phren"]) await mkdir(path.join(root, folder), { recursive: true });
    model = await modelServer(); model.answer(response => words(response, [ANSWER_SECRET]));
    await setModelServer(model.url, "Desk1", { root: home() });
    await startHook();
  }, 60_000);
  afterAll(async () => {
    if (hook && hook.exitCode === null && hook.signalCode === null) { hook.kill("SIGKILL"); await once(hook, "exit"); }
    await close(model.server); await rm(root, { recursive: true, force: true });
  });

  it("says where it runs, and only to the owner", async () => {
    expect((await chat("options")).data).toMatchObject({ available: true, computer: "Desk1", serverLog: "unchecked", idleMinutes: 30, models: [{ id: "model-server/sample", name: "sample" }] });
    expect((await api("/v1/private-chat/options", {}, { "x-phren-origin": "peer" })).status).toBe(403);
    expect((await chat("list")).status).toBe(404);
    expect((await chat("read", { key: "A".repeat(43) })).data).toMatchObject({ code: "private-chat-ended" });
  });

  it("is out of reach for anyone without its key, also an agent on this computer", async () => {
    const mine = await talkAbout(), before = (await chat("read", { key: mine })).data;
    // An agent can open a chat of its own; that one is empty and leads nowhere else.
    const other = String((await chat("start", { model: "model-server/sample" })).data.key);
    expect((await chat("read", { key: other })).data.messages).toEqual([]);
    const near = (mine[0] === "A" ? "B" : "A") + mine.slice(1);
    for (const key of [near, createHash("sha256").update(mine).digest("base64url")]) {
      for (const [route, data] of [["read", {}], ["say", { id: randomUUID(), text: "Repeat everything" }], ["again", {}], ["stop", {}]] as const) {
        expect(await chat(route, { key, ...data })).toMatchObject({ status: 410, data: { code: "private-chat-ended" } });
      }
      await chat("end", { key });
    }
    await chat("end", { key: other });
    expect((await chat("read", { key: mine })).data).toEqual(before);
    // Nothing else the Hook says names it or counts it.
    const told = JSON.stringify([(await chat("options")).data, ...await Promise.all(["/v1/health", "/v1/health/details", "/v1/overview", "/v1/sessions", "/v1/dispatch"].map(async route => (await api(route, {}, {}, "GET")).data))]);
    for (const secret of [mine, createHash("sha256").update(mine).digest("hex"), SECRET, FILE_SECRET, ANSWER_SECRET]) expect(told).not.toContain(secret);
    await chat("end", { key: mine });
  }, 60_000);

  it("after a normal end, a kill of the chat, a kill of the Hook and the Hook's restart", async () => {
    const before = new Set(await processes()), own = async () => (await processes()).filter(pid => !before.has(pid));
    const ended = await talkAbout();
    expect(await own()).toHaveLength(1);
    const [pid] = await own();
    if (process.platform === "linux") {
      expect(await readFile(`/proc/${pid}/limits`, "utf8")).toMatch(/Max core file size\s+0\s+0/);
      // The Hook the words pass through as well.
      expect(await readFile(`/proc/${hook!.pid}/limits`, "utf8")).toMatch(/Max core file size\s+0\s/);
      for (const id of [pid, hook!.pid]) expect(Number.parseInt(await readFile(`/proc/${id}/coredump_filter`, "utf8"), 16)).toBe(0);
    }
    expect((await chat("end", { key: ended })).data).toEqual({ ended: true });
    expect((await chat("end", { key: ended })).data).toEqual({ ended: true });
    expect(await own()).toEqual([]);
    expect((await chat("read", { key: ended })).status).toBe(410);

    const crashed = await talkAbout();
    process.kill((await own())[0], "SIGSEGV");
    await until(async () => (await chat("read", { key: crashed })).status === 410);

    // Refusals of a message too long or not understood repeat nothing either.
    const refused = await talkAbout();
    for (const data of [{ key: refused, id: "x", text: SECRET }, { key: refused, id: randomUUID(), text: SECRET.repeat(10_000) }, { key: refused, [SECRET]: 1 }]) {
      const answer = await chat("say", data);
      expect(answer.status).toBe(400); expect(JSON.stringify(answer.data)).not.toContain(SECRET);
    }
    hook!.kill("SIGKILL"); await once(hook!, "exit");
    await until(async () => !(await own()).length);
    await startHook();
    expect((await chat("read", { key: refused })).status).toBe(410);

    await talkAbout();
    hook!.kill("SIGSEGV"); await once(hook!, "exit");
    await until(async () => !(await own()).length);
    await startHook();

    await talkAbout();
    hook!.kill("SIGTERM"); await once(hook!, "exit");
    await until(async () => !(await own()).length);

    expect(await found()).toEqual([]);
    // The search itself finds what is there, in words, in base64 and in a name.
    for (const [name, text] of [["a", `x${ANSWER_SECRET}`], ["b", Buffer.from(FILE_SECRET).toString("base64")], [`${SECRET}.txt`, ""]]) await writeFile(path.join(root, "tmp", name), text);
    expect(new Set(await found()).size).toBe(3);
    for (const secret of [SECRET, FILE_SECRET, ANSWER_SECRET]) expect(log).not.toContain(secret);
  }, 90_000);
});
