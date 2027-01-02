import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { dump } from "js-yaml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearModelServer, contextFromArgs, listModelServer, modelServerLaunch, modelServerUrl, privateAddress, readModelServer, readModelServerKey, setModelServer, setModelServerKey, UNKNOWN_CONTEXT, wireId, withModelServer } from "./model-server.js";

const modelServerArgs = async (...args: Parameters<typeof modelServerLaunch>) => (await modelServerLaunch(...args))?.args;

describe("the owner's own model server", () => {
  let root: string, server: Server | undefined, url: string, seen: { path?: string; key?: string }[], rows: object[], props: object | undefined, wanted: string | undefined;
  const stop = async () => { const running = server; server = undefined; if (running) { running.closeAllConnections(); await new Promise(done => running.close(done)); } };
  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), "phren-model-server-"));
    seen = []; props = undefined; wanted = undefined;
    rows = [{ id: "/srv/models/Sample-35B-Q4.gguf", meta: { n_ctx_train: 262_144, n_ctx: 65_536 } }];
    server = createServer((request, response) => {
      seen.push({ path: request.url, key: request.headers.authorization });
      if (wanted && request.headers.authorization !== `Bearer ${wanted}`) { response.statusCode = 401; response.end("{}"); return; }
      if (request.url === "/v1/models") response.end(JSON.stringify({ data: rows }));
      else if (request.url === "/props" && props) response.end(JSON.stringify(props));
      else { response.statusCode = 404; response.end("{}"); }
    });
    await new Promise<void>(done => server!.listen(0, "127.0.0.1", done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => { await stop(); rmSync(root, { recursive: true, force: true }); });

  it("lists its models under their computer and starts one with its address and served context", async () => {
    await setModelServer(url, "Desk1", { root });
    expect(await listModelServer({ root })).toEqual({
      models: [{ id: "model-server//srv/models/Sample-35B-Q4.gguf", name: "Sample-35B-Q4", computer: "Desk1", supportedReasoningEfforts: [], description: "Your own model on Desk1." }],
      modelServer: { computer: "Desk1", state: "on" },
    });
    expect(await modelServerArgs("model-server//srv/models/Sample-35B-Q4.gguf", { root })).toEqual(
      ["--provider", "openai-compat", "--base-url", `${url}/v1`, "--model", "/srv/models/Sample-35B-Q4.gguf", "--context-window", "65536"]);
    expect(await modelServerArgs("openai-codex/sample", { root })).toBeUndefined();
  });

  it("reads the context from /props, and assumes a small one when nobody says", async () => {
    await setModelServer(url, "Desk1", { root });
    rows = [{ id: "sample", meta: { n_ctx_train: 262_144 } }];
    expect((await modelServerArgs("model-server/sample", { root }))?.at(-1)).toBe(String(UNKNOWN_CONTEXT));
    props = { default_generation_settings: { n_ctx: 16_384 } };
    expect((await modelServerArgs("model-server/sample", { root }))?.at(-1)).toBe("16384");
  });

  it("keeps the size of a model a router has not loaded", async () => {
    await setModelServer(url, "Desk1", { root });
    const size = async () => (await modelServerArgs("model-server/sample", { root }))?.at(-1);
    const unloaded = (...args: string[]) => ({ id: "sample", status: { value: "unloaded", args: ["llama-server", ...args] } });
    rows = [{ id: "sample", meta: { n_ctx: 65_536 }, status: { value: "loaded", args: ["llama-server", "--ctx-size", "131072"] } }, { id: "other" }];
    expect(await size()).toBe("65536");
    // Nothing says it now: the size it last ran with stays, also after the list was read again.
    rows = [unloaded(), { id: "other" }];
    await listModelServer({ root });
    expect(await size()).toBe("65536");
    expect((await modelServerArgs("model-server/other", { root }))?.at(-1)).toBe(String(UNKNOWN_CONTEXT));
    // Its start arguments are newer than what was remembered.
    rows = [unloaded("--ctx-size", "32000", "--parallel", "2"), { id: "other" }];
    expect(await size()).toBe("16000");
    // A size from another address is not this server's.
    rows = [unloaded(), { id: "other" }];
    await setModelServer(url.replace("127.0.0.1", "localhost"), "Desk1", { root });
    expect(await size()).toBe(String(UNKNOWN_CONTEXT));
  });

  it("reads one chat's share from the router's start arguments", () => {
    for (const [line, size] of [
      ["--ctx-size 65536", 65_536], ["-c 65536 -np 4", 16_384], ["-c 65536 --parallel -1", 65_536],
      ["-c 65536 -np 4 --kv-unified", 65_536], ["-c 65536 -np 4 -kvu --no-kv-unified", 16_384],
      ["-c 65536 -kvu --kv-unified-per-slot 8192", 8_192], ["-c 4096 -c 8192", 8_192],
      ["--ctx-size 0", undefined], ["--ctx-size", undefined], ["--ctx-size 8k", undefined], ["-c 65536 -np 0", undefined], ["-c 65536 -np two", undefined], ["", undefined],
    ] as const) expect(contextFromArgs(["llama-server", ...line.split(" ").filter(Boolean)]), line).toBe(size);
    expect(contextFromArgs("--ctx-size 65536")).toBeUndefined();
    expect(contextFromArgs(undefined)).toBeUndefined();
  });

  it("says the server is off, keeps its last models as unavailable and refuses to start one", async () => {
    await setModelServer(url, "Desk1", { root });
    rows = [{ id: "sample" }];
    await listModelServer({ root });
    await stop();
    expect(await listModelServer({ root })).toEqual({
      models: [{ id: "model-server/sample", name: "sample", computer: "Desk1", supportedReasoningEfforts: [], description: "The model server on Desk1 is off.", unavailable: true }],
      modelServer: { computer: "Desk1", state: "off" },
    });
    await expect(modelServerArgs("model-server/sample", { root })).rejects.toMatchObject({ status: 409, details: { code: "model_server_off" } });
  });

  it("makes no model up for a server it never reached, and lists nothing when none is set", async () => {
    expect(await listModelServer({ root })).toEqual({ models: [] });
    await setModelServer(url, "Desk1", { root });
    await stop();
    expect(await listModelServer({ root })).toEqual({ models: [], modelServer: { computer: "Desk1", state: "off" } });
    await clearModelServer(root);
    expect(await readModelServer(root)).toBeUndefined();
  });

  it("sends ids every app accepts and starts the served model by its real name", async () => {
    await setModelServer(url, "Desk1", { root });
    const awkward = ["/srv/my models/Sample 35B@Q4+x.gguf", `/srv/${"long/".repeat(30)}sample.gguf`, "C:\\models\\Sample.gguf"];
    rows = awkward.map(id => ({ id }));
    const { models } = await listModelServer({ root });
    expect(models.map(model => model.name)).toEqual(["Sample 35B@Q4+x", "sample", "Sample"]);
    for (const [n, model] of models.entries()) {
      expect(model.id).toMatch(/^model-server\/[A-Za-z0-9._[\]:/-]+$/);
      expect(model.id.length).toBeLessThanOrEqual(100);
      const args = await modelServerArgs(model.id, { root });
      expect(args?.[args.indexOf("--model") + 1]).toBe(awkward[n]);
    }
    expect(wireId("/a b.gguf")).not.toBe(wireId("/a  b.gguf"));
  });

  it("offers an app that did not ask only what answers now, last but within the first 64 rows", () => {
    const others = Array.from({ length: 80 }, (_, n) => ({ id: `openrouter/sample-${n}`, name: `Sample ${n}` }));
    const on = { id: "model-server/own-mini", name: "own-mini", computer: "fast-desk", description: "Your own model on fast-desk." };
    const off = { ...on, unavailable: true as const };
    const view = { computer: "fast-desk", state: "off" as const };
    expect(withModelServer(others.slice(0, 2), { models: [off], modelServer: view }, false)).toEqual({ models: others.slice(0, 2) });
    expect(withModelServer(others.slice(0, 2), { models: [off], modelServer: view }, true)).toEqual({ models: [...others.slice(0, 2), off], modelServer: view });
    const old = withModelServer(others, { models: [on], modelServer: { ...view, state: "on" } }, false).models;
    expect(old).toHaveLength(81);
    expect(old[63]).toEqual({ ...on, description: "Your own model." });
    expect(old.some(model => model.isDefault)).toBe(false);
  });

  it("refuses a model the server does not hold, and one with no server set", async () => {
    await expect(modelServerArgs("model-server/sample", { root })).rejects.toMatchObject({ details: { code: "model_server_unset" } });
    await setModelServer(url, "Desk1", { root });
    await expect(modelServerArgs("model-server/other", { root })).rejects.toMatchObject({ details: { code: "model_server_model" } });
  });

  it("keeps the key private on this computer and sends it only to the address it is for", async () => {
    wanted = "sample-key";
    await setModelServer(url, "Desk1", { root });
    expect((await listModelServer({ root })).modelServer).toEqual({ computer: "Desk1", state: "off" });
    await expect(modelServerArgs("model-server/sample", { root })).rejects.toMatchObject({ details: { code: "model_server_key" } });
    await setModelServerKey("sample-key\n", root);
    expect((await listModelServer({ root })).modelServer?.state).toBe("on");
    if (process.platform !== "win32") expect(statSync(path.join(root, "model-server-key.json")).mode & 0o777).toBe(0o600);
    expect(await readModelServerKey(`${url}/v1`, root)).toBe("sample-key");
    seen = [];
    await setModelServer(`${url}/other/v1`, "Desk1", { root });
    await listModelServer({ root });
    expect(seen).toEqual([{ path: "/other/v1/models", key: undefined }]);
  });

  it("accepts private addresses only, also behind a name", async () => {
    for (const address of ["10.1.2.3", "172.31.0.1", "192.168.1.9", "100.64.0.1", "100.127.255.254", "fd12::1", "127.0.0.1"]) expect(privateAddress(address)).toBe(true);
    for (const address of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::1", "desk"]) expect(privateAddress(address)).toBe(false);
    expect(modelServerUrl("http://desk:8080")).toBe("http://desk:8080/v1");
    for (const bad of ["http://8.8.8.8/v1", "ftp://desk", "http://me:secret@desk/v1", "desk"]) expect(() => modelServerUrl(bad)).toThrow();
    const resolve = async () => ["192.168.1.9", "8.8.8.8"];
    await expect(setModelServer("http://desk.example:8080", undefined, { root, resolve })).rejects.toThrow("private network");
    // The name moved to a public address after it was set: nothing is sent.
    await setModelServer("http://desk:8080", undefined, { root, resolve: async () => ["192.168.1.9"] });
    let asked = 0;
    expect((await listModelServer({ root, resolve, fetch: async () => { asked++; return new Response("{}"); } })).modelServer).toEqual({ computer: "desk", state: "off" });
    expect(asked).toBe(0);
  });

  it("shares one address through the private store and refuses localhost there", async () => {
    const store = mkdtempSync(path.join(tmpdir(), "phren-model-store-"));
    try {
      writeFileSync(path.join(root, "computer-store"), store);
      await expect(setModelServer(url, "Desk1", { root })).rejects.toThrow("localhost");
      expect(await setModelServer("http://192.168.1.9:8080", "Desk1", { root })).toMatchObject({ shared: true });
      writeFileSync(path.join(store, "computers.yaml"), dump({ version: 1, removed: [], computers: [{ name: "Studio", aliases: ["desk1"], address: "192.168.1.9", username: "me", port: 22, server: "default", hostKey: `ssh-ed25519 ${Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 7)]).toString("base64")}` }] }));
      expect((await setModelServer("http://192.168.1.9:8080", undefined, { root })).computer).toBe("Studio");
      expect((await setModelServer("http://192.168.1.9:8080", "Desk1", { root })).computer).toBe("Studio");
      const other = mkdtempSync(path.join(tmpdir(), "phren-model-other-"));
      try {
        writeFileSync(path.join(other, "computer-store"), store);
        expect(await readModelServer(other)).toEqual({ url: "http://192.168.1.9:8080/v1", computer: "Studio" });
      } finally { rmSync(other, { recursive: true, force: true }); }
    } finally { rmSync(store, { recursive: true, force: true }); }
  });
});
