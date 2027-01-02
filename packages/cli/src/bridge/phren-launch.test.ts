import { addStoreToRegistry, registerStoreIdentity } from "../store-registry.js";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessInventory } from "./harnesses.js";
import { registeredLaunch } from "./dispatch.js";
import { setModelServer } from "./model-server.js";
import { BridgeError, type Json } from "./protocol.js";
import { launchSession, makeConductor, resetLaunchIds, setLaunchInventory, workspaceAction } from "./server-launch.js";
import { type AgentStart, type PanePlacement, setTerminalProvider, terminalProvider, type TerminalProvider } from "./terminal.js";

const inventory = (sources = ["claude", "codex", "opencode", "copilot", "phren"]): HarnessInventory =>
  ({ harnesses: sources.map(source => ({ source, installed: true, usable: true })) }) as HarnessInventory;

describe("launching phren's own agent", () => {
  let home: string, cwd: string, restore: () => void, placements: PanePlacement[], starts: AgentStart[], state: Json;
  beforeEach(() => {
    home = realpathSync.native(mkdtempSync(path.join(tmpdir(), "phren-launch-phren-")));
    cwd = path.join(home, "project"); mkdirSync(cwd);
    vi.stubEnv("HOME", home); vi.stubEnv("CLAUDE_CONFIG_DIR", ""); vi.stubEnv("PHREN_BRIDGE_HOME", path.join(home, "bridge"));
    setLaunchInventory(async () => inventory());
    placements = []; starts = []; state = { workspaces: [], tabs: [], panes: [] };
    restore = setTerminalProvider({
      kind: "fake",
      snapshot: async () => structuredClone(state),
      create: async (_server: string, placement: PanePlacement) => {
        placements.push(placement);
        const n = placements.length;
        state.workspaces.push({ workspace_id: `w${n}`, label: placement.label });
        state.tabs.push({ tab_id: `w${n}:t1`, workspace_id: `w${n}`, label: placement.label });
        state.panes.push({ pane_id: `w${n}:p1`, tab_id: `w${n}:t1`, workspace_id: `w${n}`, terminal_id: `term-${n}` });
      },
      startAgent: async (_server: string, _pane: string, agent: AgentStart) => { starts.push(agent); },
    } as unknown as TerminalProvider);
  });
  afterEach(() => { restore(); setLaunchInventory(undefined); resetLaunchIds(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

  it.each(["coordinates", "snapshot"])("places overlapping same-label launches in their own roots using %s", async mode => {
    const other = path.join(home, "other"); mkdirSync(other);
    const roots = new Map<string, string>(), started: string[] = [];
    const restoreOverlap = setTerminalProvider({
      kind: "fake",
      snapshot: async () => ({
        workspaces: [...roots.keys()].map(key => ({ workspace_id: key, label: "Sweep" })),
        tabs: [...roots.keys()].map(key => ({ workspace_id: key, tab_id: `${key}:t1`, label: "Sweep" })),
        panes: [...roots.keys()].map(key => ({ workspace_id: key, tab_id: `${key}:t1`, pane_id: `${key}:p1` })),
      }),
      create: async (_server: string, placement: PanePlacement) => {
        // Another same-label shell can appear first even when create tells us exactly which pane it opened.
        if (mode === "coordinates" && !roots.size) roots.set("w0", home);
        const workspace = `w${roots.size + 1}`;
        roots.set(workspace, placement.cwd!);
        await new Promise<void>(resolve => setImmediate(resolve));
        return mode === "coordinates" ? { workspace, tab: `${workspace}:t1`, pane: `${workspace}:p1` } : undefined;
      },
      startAgent: async (_server: string, pane: string, agent: AgentStart) => {
        if (starts.some(start => start.name === agent.name)) throw new Error("Duplicate agent name");
        starts.push(agent);
        started.push(pane);
      },
    } as unknown as TerminalProvider);
    try {
      const results = await Promise.all([cwd, other].map(root => launchSession("tmux", { cwd: root, label: "Sweep", kind: "phren" })));
      expect(results.map(row => roots.get(String(row.workspaceId)))).toEqual([cwd, other]);
      expect(started.sort()).toEqual(results.map(row => row.paneId).sort());
      expect(new Set(started).size).toBe(2);
      expect(starts.map(start => start.name).sort()).toEqual(["sweep", "sweep-2"]);
    } finally { restoreOverlap(); }
  }, 5000);

  it("queues a workspace create behind a launch still discovering its pane", async () => {
    const base = terminalProvider();
    let other: Promise<Json> | undefined;
    const undo = setTerminalProvider({ ...base, create: async (server, placement) => {
      if (placement.cwd === cwd) {
        other = workspaceAction(server, "create", { label: "Sweep", cwd: home });
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      return base.create(server, placement);
    } });
    try {
      const launched = await launchSession("default", { cwd, label: "Sweep", kind: "phren" });
      await other;
      expect(placements.map(item => item.cwd)).toEqual([cwd, home]);
      expect(launched.paneId).toBe("w1:p1");
    } finally { undo(); }
  }, 5000);

  it("refuses ambiguous new tabs even when one has the requested label", async () => {
    const base = terminalProvider();
    const undo = setTerminalProvider({ ...base, create: async (server, placement) => {
      await base.create(server, { label: "Other", cwd: home });
      await base.create(server, placement);
    } });
    try {
      await expect(launchSession("default", { cwd, label: "Sweep", kind: "phren" })).rejects.toMatchObject({ status: 409 });
      expect(starts).toEqual([]);
    } finally { undo(); }
  });

  it("reserves a starting agent's name per server and releases it after failure", async () => {
    const request = { cwd, label: "Sweep", kind: "phren" };
    const undo = setTerminalProvider({ ...terminalProvider(), startAgent: async (_server, _pane, agent) => {
      starts.push(agent);
      if (starts.length === 1) {
        await launchSession("default", request);
        await launchSession("other", request);
        throw new Error("Start failed");
      }
    } });
    try {
      await expect(launchSession("default", request)).rejects.toMatchObject({ status: 409 });
      await launchSession("default", request);
      expect(starts.map(agent => agent.name)).toEqual(["sweep", "sweep-2", "sweep", "sweep"]);
    } finally { undo(); }
  }, 5000);

  it("starts a quick chat without cwd in the configured Phren directory", async () => {
    // A nonstandard store: never derive its location from the SSH username or home.
    vi.stubEnv("PHREN_PATH", cwd);
    const result = await launchSession("default", { agentFolder: true, label: "Quick chat", kind: "phren", mode: "chat" });
    // Windows can return a short 8.3 path from the JS realpath implementation.
    expect(realpathSync.native(path.dirname(String(result.cwd)))).toBe(realpathSync.native(path.join(cwd, ".runtime", "agents")));
    expect(statSync(String(result.cwd)).isDirectory()).toBe(true);
    expect(placements[0].cwd).toBe(result.cwd);
    expect(starts[0].args).toEqual(["agent", "-i", "--mode", "chat"]);
  });

  it.skipIf(process.platform === "win32").each([".runtime", ".runtime/agents"])("refuses a symlink at %s before creating a pane or chat folder", async parent => {
    vi.stubEnv("PHREN_PATH", cwd);
    const outside = path.join(home, "outside");
    mkdirSync(outside);
    writeFileSync(path.join(outside, "keep.txt"), "owner's file");
    const link = path.join(cwd, parent);
    mkdirSync(path.dirname(link), { recursive: true });
    symlinkSync(outside, link, "dir");

    await expect(launchSession("default", { agentFolder: true, label: "New chat", kind: "phren" }))
      .rejects.toMatchObject({ status: 403 });
    expect(placements).toEqual([]);
    expect(starts).toEqual([]);
    expect(readdirSync(outside)).toEqual(["keep.txt"]);
  });

  it("removes only the new chat folder when pane creation fails, and allows retry", async () => {
    vi.stubEnv("PHREN_PATH", cwd);
    const agents = path.join(cwd, ".runtime", "agents");
    const retained = path.join(agents, "retained-chat");
    mkdirSync(retained, { recursive: true });
    writeFileSync(path.join(retained, "keep.txt"), "earlier chat");
    let failedCwd: string | undefined;
    const restoreFailure = setTerminalProvider({
      kind: "fake",
      snapshot: async () => structuredClone(state),
      create: async (_server: string, placement: PanePlacement) => {
        failedCwd = placement.cwd;
        expect(statSync(failedCwd!).isDirectory()).toBe(true);
        throw new Error("Pane creation failed");
      },
    } as unknown as TerminalProvider);
    const request = { agentFolder: true, label: "New chat", kind: "phren", launchId: "5a9a5e3c-7f4b-4a0c-9e63-4b8d0f2a9c35" };
    try { await expect(launchSession("default", request)).rejects.toThrow("Pane creation failed"); }
    finally { restoreFailure(); }
    expect(failedCwd).toBeDefined();
    expect(existsSync(failedCwd!)).toBe(false);
    expect(readdirSync(agents)).toEqual(["retained-chat"]);
    expect(starts).toEqual([]);
    const retried = await launchSession("default", request);
    expect(statSync(String(retried.cwd)).isDirectory()).toBe(true);
    expect(existsSync(path.join(retained, "keep.txt"))).toBe(true);
    expect(starts).toHaveLength(1);
  });

  function namesakes() {
    const main = path.join(home, "main"), team = path.join(home, "team");
    vi.stubEnv("PHREN_PATH", main);
    for (const store of [main, team]) {
      mkdirSync(path.join(store, "shop"), { recursive: true });
      const tag = path.basename(store);
      writeFileSync(path.join(store, "shop/phren.project.yaml"), JSON.stringify({ sourcePath: cwd }));
      writeFileSync(path.join(store, "shop/FINDINGS.md"), `# shop Findings\n\n- [pitfall] Deploying shop requires the ${tag}-deploy script for packaging and uploading releases.\n`);
      writeFileSync(path.join(store, "shop/truths.md"), `- Deploy shop releases with the ${tag}-truth packaging rule.\n`);
      writeFileSync(path.join(store, "shop/summary.md"), `<!-- phren:knows:start -->\n${tag}-summary\n<!-- phren:knows:end -->\n`);
    }
    // Give the relevance floor a corpus in which checkout terms are distinctive.
    mkdirSync(path.join(main, "global"));
    mkdirSync(path.join(team, "shop/reference"), { recursive: true });
    for (let i = 0; i < 12; i++) {
      writeFileSync(path.join(team, `shop/reference/notes-${i}.md`), `# Notes ${i}\n\n- Check the calendar before booking meetings.\n`);
    }
    const store = registerStoreIdentity(team);
    addStoreToRegistry(main, { name: "shared", id: "1234abcd", path: team, role: "team", sync: "managed-git" });
    return { main, team, store };
  }

  it("keeps the pin in a linked worktree and ignores it in another project with an inherited environment", () => {
    const { main } = namesakes();
    const linked = path.join(home, "linked");
    const other = path.join(home, "other");
    mkdirSync(linked);
    writeFileSync(path.join(linked, ".git"), `gitdir: ${path.join(cwd, ".git/worktrees/linked")}\n`);
    mkdirSync(other);
    mkdirSync(path.join(main, "warehouse"));
    writeFileSync(path.join(main, "warehouse/phren.project.yaml"), JSON.stringify({ sourcePath: other }));
    writeFileSync(path.join(main, "warehouse/FINDINGS.md"), "# Findings\n\n- Warehouse shipments require the inventory audit before loading trucks.\n");
    const prompt = (dir: string, text: string) => {
      const result = spawnSync(process.execPath, [path.resolve("packages/cli/dist/index.js"), "hook-prompt"], {
        cwd: dir, input: JSON.stringify({ prompt: text, cwd: dir, session_id: path.basename(dir) }),
        env: { ...process.env, PHREN_PATH: main, PHREN_LAUNCH_PROJECT: "shared/shop", PHREN_PROFILE: "", PHREN_FEATURE_AUTO_EXTRACT: "0" },
        encoding: "utf8", timeout: 15_000,
      });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout;
    };
    expect(prompt(linked, "how do I deploy shop releases")).toContain("team-deploy");
    const reply = prompt(other, "how do warehouse shipments handle inventory before loading trucks");
    expect(reply).toContain("inventory audit");
    expect(reply).not.toContain("team-summary");
  }, 35_000);

  it("pins launched prompt memory without moving the main store", () => {
    const { main } = namesakes();
    const result = spawnSync(process.execPath, [path.resolve("packages/cli/dist/index.js"), "hook-prompt"], {
      cwd, input: JSON.stringify({ prompt: "how do I deploy shop releases", cwd, session_id: "launch-store" }),
      env: { ...process.env, PHREN_PATH: main, PHREN_LAUNCH_PROJECT: "shared/shop", PHREN_PROFILE: "", PHREN_FEATURE_AUTO_EXTRACT: "0" },
      encoding: "utf8", timeout: 10_000,
    });
    expect(result.status, result.stderr).toBe(0);
    for (const part of ["deploy", "truth", "summary"]) {
      expect(result.stdout, result.stderr).toContain(`team-${part}`);
      expect(result.stdout).not.toContain(`main-${part}`);
    }
  }, 15_000);

  it("pins launched quick chat memory without changing the session root", async () => {
    const { main, store } = namesakes();
    const selected = await registeredLaunch(main, store, "shop");
    await launchSession("default", { cwd, project: "shop", store, label: "shop", kind: "phren", mode: "chat" }, selected);
    expect(starts[0].env).not.toHaveProperty("PHREN_PATH");
    expect(starts[0].env).toMatchObject({ PHREN_LAUNCH_PROJECT: "shared/shop" });
    expect(starts[0].args).not.toContain("--project");
  });

  it("starts one quick chat for one launchId: a double tap or a retry gets the same pane", async () => {
    const launchId = "0b7e3c1a-5d2f-4e8a-9c41-2f6b8d0e7a13";
    const quick = { cwd, label: "Quick chat", kind: "phren", mode: "chat", launchId };
    const [first, second] = await Promise.all([launchSession("default", quick), launchSession("default", quick)]);
    expect(starts).toHaveLength(1);
    expect(second).toMatchObject({ workspaceId: first.workspaceId, tabId: first.tabId, reused: true });
    expect(await launchSession("default", quick)).toMatchObject({ tabId: first.tabId, reused: true });
    expect(starts).toHaveLength(1);
    // Another launchId is another chat; without one nothing is remembered.
    await launchSession("default", { ...quick, launchId: "1c8f4d2b-6e3a-4f9b-8d52-3a7c9e1f8b24" });
    await launchSession("default", { cwd, label: "Quick chat", kind: "phren", mode: "chat" });
    expect(starts).toHaveLength(3);
  });

  it("starts again when the launchId's pane is gone", async () => {
    const quick = { cwd, label: "Quick chat", kind: "phren", mode: "chat", launchId: "2d9a5e3c-7f4b-4a0c-9e63-4b8d0f2a9c35" };
    const first = await launchSession("default", quick);
    state.tabs = state.tabs.filter((tab: Json) => tab.tab_id !== first.tabId);
    expect(await launchSession("default", quick)).not.toHaveProperty("reused");
    expect(starts).toHaveLength(2);
    await expect(launchSession("default", { ...quick, launchId: "not-a-uuid" })).rejects.toThrow();
  });

  it("concurrent retries share one replacement when the old pane is gone", async () => {
    const quick = { cwd, label: "Quick chat", kind: "phren", mode: "chat", launchId: "3e9a5e3c-7f4b-4a0c-9e63-4b8d0f2a9c35" };
    const first = await launchSession("default", quick);
    // The tab can remain after its agent pane closes.
    state.panes = state.panes.filter((pane: Json) => pane.pane_id !== first.paneId);
    const [second, third] = await Promise.all([launchSession("default", quick), launchSession("default", quick)]);
    expect(starts).toHaveLength(2);
    expect(second.paneId).not.toBe(first.paneId);
    expect(third).toMatchObject({ paneId: second.paneId, reused: true });
  });

  it("keeps the original launch after a failed snapshot instead of duplicating it", async () => {
    const quick = { cwd, label: "Quick chat", kind: "phren", mode: "chat", launchId: "4f9a5e3c-7f4b-4a0c-9e63-4b8d0f2a9c35" };
    const first = await launchSession("default", quick);
    const restoreUnavailable = setTerminalProvider({ snapshot: async () => { throw new Error("Terminal unavailable"); } } as unknown as TerminalProvider);
    try { await expect(launchSession("default", quick)).rejects.toThrow("Terminal unavailable"); }
    finally { restoreUnavailable(); }
    expect(await launchSession("default", quick)).toMatchObject({ paneId: first.paneId, reused: true });
    expect(starts).toHaveLength(1);
  });

  it("runs `phren agent -i`, with --model and --reasoning when asked", async () => {
    expect(await launchSession("default", { cwd, label: "Phren plain", kind: "phren" })).toMatchObject({ ok: true, agent: "phren" });
    expect(starts[0]).toMatchObject({ name: "phren-plain", kind: "phren", args: ["agent", "-i"] });
    await launchSession("default", { cwd, label: "Phren tuned", kind: "phren", model: "openai-codex/gpt-6-sol", effort: "high" });
    expect(starts[1].args).toEqual(["agent", "-i", "--model", "openai-codex/gpt-6-sol", "--reasoning", "high"]);
    await launchSession("default", { cwd, label: "Custom", kind: "phren", model: "openai-compat/vendor/model" });
    expect(starts[2].args).toEqual(["agent", "-i", "--provider", "openai-compat", "--model", "vendor/model"]);
  });

  it("starts a model of the owner's own server with its address, and opens no pane while that server is off", async () => {
    const server = createServer((_request, response) => response.end(JSON.stringify({ data: [{ id: "sample", meta: { n_ctx: 65_536 } }, { id: "thinker", supported_reasoning_efforts: ["low", "high"] }] })));
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    try {
      await setModelServer(url, "Desk1");
      await launchSession("default", { cwd, label: "Own", kind: "phren", model: "model-server/sample", effort: "high" });
      expect(starts[0].args).toEqual(["agent", "-i", "--provider", "openai-compat", "--base-url", url, "--model", "sample", "--context-window", "65536"]);
      // A server that states levels gets the chosen one.
      await launchSession("default", { cwd, label: "Own levels", kind: "phren", model: "model-server/thinker", effort: "high" });
      expect(starts[1].args.slice(-2)).toEqual(["--reasoning", "high"]);
    } finally { server.closeAllConnections(); await new Promise(done => server.close(done)); }
    await expect(launchSession("default", { cwd, label: "Own off", kind: "phren", model: "model-server/sample" })).rejects.toMatchObject({ status: 409, details: { code: "model_server_off" } });
    expect(starts).toHaveLength(2);
    expect(placements).toHaveLength(2);
  });

  it("starts a model without reasoning levels without one, whatever the app sends", async () => {
    const models = { list: async () => [
      { id: "openai-compat/sample", name: "sample", isDefault: true, supportedReasoningEfforts: [] },
      { id: "anthropic/claude-sonnet-5", name: "Sonnet 5", supportedReasoningEfforts: ["low", "high"] },
      { id: "openrouter/unknown", name: "unknown" },
    ] };
    const args = async (data: Json, given: typeof models | undefined = models) => {
      await launchSession("default", { cwd, label: "Levels", kind: "phren", effort: "medium", ...data }, { models: given });
      return starts.at(-1)!.args as string[];
    };
    for (const effort of ["low", "medium", "high"]) expect(await args({ model: "openai-compat/sample", effort })).toEqual(["agent", "-i", "--provider", "openai-compat", "--model", "sample"]);
    expect(await args({}), "its default model takes none").toEqual(["agent", "-i"]);
    // A level the model lacks is phren agent's to refuse: it names those it takes.
    expect(await args({ model: "anthropic/claude-sonnet-5" })).toContain("--reasoning");
    // Nothing is known: as before.
    for (const model of ["openrouter/unknown", "openrouter/not-listed"]) expect(await args({ model })).toContain("--reasoning");
    expect(await args({ resumeSession: "7f9a5e3c-7f4b-4a0c-9e63-4b8d0f2a9c35" })).toContain("--reasoning");
    expect(await args({ model: "openai-compat/sample" }, { list: async () => { throw new Error("No list"); } })).toContain("--reasoning");
    // A conductor, also one that moves here with the level saved for its last model.
    const conductor = await args({ role: "conductor", model: "openai-compat/sample", effort: "high" });
    expect(conductor).toContain("--append-system-prompt-file");
    expect(conductor).not.toContain("--reasoning");
    expect(await args({ role: "conductor", model: "anthropic/claude-sonnet-5", effort: "high" })).toContain("--reasoning");
  });

  it("preserves the phone's model-supported efforts", async () => {
    const wanted: Record<string, string> = { minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
    for (const [effort, reasoning] of Object.entries(wanted)) {
      await launchSession("default", { cwd, label: `Phren ${effort}`, kind: "phren", effort });
      expect(starts.at(-1)!.args).toEqual(["agent", "-i", "--reasoning", reasoning]);
    }
  });

  it("types a dispatched brief afterwards: the TUI takes no first prompt", async () => {
    const launched = await launchSession("default", { cwd, label: "Phren worker", kind: "phren", brief: { id: "c".repeat(8) + "-0000-4000-8000-000000000000", text: "Do it." } });
    expect(launched).toMatchObject({ ok: true, briefLaunched: false });
    expect(starts[0].args).toEqual(["agent", "-i"]);
    expect(starts[0].env?.PHREN_DISPATCH_ID).toBe("c".repeat(8) + "-0000-4000-8000-000000000000");
  });

  it("refuses a tool-free conductor, a permission mode, an account, and a computer without the agent, before any pane exists", async () => {
    const refusal = (data: Json) => launchSession("default", { cwd, label: "Phren", kind: "phren", ...data }).catch(error => error as BridgeError);
    expect(await refusal({ role: "conductor", mode: "chat" })).toMatchObject({ status: 400, message: "A conductor needs agent mode with tools." });
    expect(await refusal({ permissionMode: "full-access" })).toMatchObject({ status: 400, message: expect.stringMatching(/phren agent takes its permissions/) });
    expect(await refusal({ account: "work" })).toMatchObject({ status: 409, details: { code: "account_unavailable" } });
    setLaunchInventory(async () => ({ harnesses: [...inventory(["claude"]).harnesses, { source: "phren", installed: false, usable: false, reason: "Not installed" }] }) as HarnessInventory);
    expect(await refusal({})).toMatchObject({ status: 409, details: { code: "harness_unavailable" } });
    expect(placements).toEqual([]);
    expect(starts).toEqual([]);
  });

  it("starts a quick chat, resumes it, and promotes it to an agent with the same history", async () => {
    const session = "0b6f3c2e-5d1a-4c7e-9f20-3a8b1c4d5e6f";
    await launchSession("default", { cwd, label: "Quick chat", kind: "phren", mode: "chat", model: "openai-codex/gpt-6-sol" });
    expect(starts[0].args).toEqual(["agent", "-i", "--mode", "chat", "--model", "openai-codex/gpt-6-sol"]);
    await launchSession("default", { cwd, label: "Quick chat again", kind: "phren", mode: "chat", resumeSession: session });
    expect(starts[1].args).toEqual(["agent", "-i", "--mode", "chat", "--session", session]);
    await launchSession("default", { cwd, label: "Promoted", kind: "phren", mode: "agent", resumeSession: session });
    expect(starts[2].args).toEqual(["agent", "-i", "--session", session]);
  });

  it("refuses chat mode and resume on another harness, and a session that is not an id, before any pane exists", async () => {
    await expect(launchSession("default", { cwd, label: "Claude chat", kind: "claude", mode: "chat" })).rejects.toMatchObject({ status: 400 });
    await expect(launchSession("default", { cwd, label: "Codex resume", kind: "codex", resumeSession: "0b6f3c2e-5d1a-4c7e-9f20-3a8b1c4d5e6f" })).rejects.toMatchObject({ status: 400 });
    await expect(launchSession("default", { cwd, label: "Bad", kind: "phren", resumeSession: "--yolo" })).rejects.toThrow();
    await expect(launchSession("default", { cwd, label: "Bad", kind: "phren", mode: "turbo" })).rejects.toThrow();
    expect(placements).toEqual([]);
  });

  it("refuses to resume a session that used tools as a quick chat, unless a compaction summary replaced them", async () => {
    const store = path.join(home, "store"), session = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
    vi.stubEnv("PHREN_PATH", store);
    mkdirSync(path.join(store, ".sessions"), { recursive: true });
    const event = (seq: number, type: string, data: Json) => JSON.stringify({ seq, time: "2026-10-01T00:00:00Z", type, data });
    const log = [
      JSON.stringify({ type: "header", version: 1, sessionId: session, cwd }),
      event(0, "user/message", { message: { role: "user", content: "List the files" }, source: "user", turn: 1 }),
      event(1, "assistant/message", { message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "shell", input: { command: "ls" } }] }, stop_reason: "tool_use", turn: 1 }),
      event(2, "tool/results", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "a b" }] }, turn: 1 }),
      event(3, "assistant/message", { message: { role: "assistant", content: [{ type: "text", text: "Two files." }] }, stop_reason: "end_turn", turn: 1 }),
    ];
    const file = path.join(store, ".sessions", `session-${session}.events.jsonl`);
    writeFileSync(file, log.join("\n") + "\n");
    await expect(launchSession("default", { cwd, label: "Back to chat", kind: "phren", mode: "chat", resumeSession: session }))
      .rejects.toMatchObject({ status: 400, details: { code: "chat-has-tools" } });
    expect(placements).toEqual([]);
    // As an agent it resumes, tools and all.
    await launchSession("default", { cwd, label: "As agent", kind: "phren", mode: "agent", resumeSession: session });
    expect(starts[0].args).toEqual(["agent", "-i", "--session", session]);
    // Compacted behind a summary, the model no longer sees the tool calls.
    writeFileSync(file, [...log, event(4, "log/replace", { start: 1, end: 3, message: { role: "user", content: "Summary: listed two files." } })].join("\n") + "\n");
    await launchSession("default", { cwd, label: "Chat again", kind: "phren", mode: "chat", resumeSession: session });
    expect(starts[1].args).toEqual(["agent", "-i", "--mode", "chat", "--session", session]);
  });

  it("starts a catalog model on its provider: --provider for those phren agent can't read off --model", async () => {
    await launchSession("default", { cwd, label: "Sonnet", kind: "phren", model: "anthropic/claude-sonnet-5" });
    expect(starts[0].args).toEqual(["agent", "-i", "--provider", "anthropic", "--model", "claude-sonnet-5"]);
    await launchSession("default", { cwd, label: "Router", kind: "phren", model: "openrouter/anthropic/claude-sonnet-5" });
    expect(starts[1].args).toEqual(["agent", "-i", "--provider", "openrouter", "--model", "anthropic/claude-sonnet-5"]);
    await launchSession("default", { cwd, label: "Sol", kind: "phren", model: "openai-codex/gpt-6-sol" });
    expect(starts[2].args).toEqual(["agent", "-i", "--model", "openai-codex/gpt-6-sol"]);
  });

  it("makes a running phren agent the conductor", async () => {
    state.panes.push({ pane_id: "w9:p1", tab_id: "w9:t1", workspace_id: "w9", agent: "phren", agent_status: "idle" });
    await expect(makeConductor("default", { paneId: "w9:p1" })).resolves.toMatchObject({ ok: true, conductor: { server: "default" } });
  });
});
