import { spawn } from "node:child_process";
import { once } from "node:events";
import { expect, it, vi, afterEach } from "vitest";
import { terminateWorker, processStartTime } from "./worker-identity.js";
import { routedTerminal } from "./terminal.js";
import { herdrTerminal } from "./terminal-herdr.js";
import { codexServers } from "./codex-servers.js";
import { workspaceSnapshot } from "./herdr.js";
import { fleetOverview } from "./fleet.js";

afterEach(() => { vi.restoreAllMocks(); });

for (const mode of ["dispatch", "pane"]) it.skipIf(process.platform === "win32")(`${mode} stops a TERM-resistant descendant after its parent exits`, async () => {
  const root = spawn("sh", ["-c", `sh -c 'trap "" TERM; echo $$; exec sleep 30' & wait`], { detached: true });
  const [data] = await once(root.stdout, "data");
  const pid = Number(String(data).trim());
  const exited = once(root, "exit");
  try {
    if (mode === "dispatch") await terminateWorker(root.pid!, (await processStartTime(root.pid!))!);
    else {
      vi.spyOn(herdrTerminal, "processes").mockResolvedValue({ foregroundPids: [root.pid!] });
      vi.spyOn(herdrTerminal, "closePane").mockImplementation(async () => { root.kill(); });
      await routedTerminal.closePane("default", "p");
    }
    await exited;
    // Containers can leave an orphaned zombie for init to reap.
    const { execFileSync } = await import("node:child_process");
    let state = "";
    try { state = execFileSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" }).trim(); } catch { /* reaped */ }
    expect(state).toMatch(/^Z|^$/);
  } finally { try { process.kill(-root.pid!, "SIGKILL"); } catch { /* gone */ } }
});

async function overview(shell = false) {
  const panes = Array.from({ length: 5 }, (_, i) => ({ workspace_id: "w", tab_id: "t" + i, pane_id: "p" + i, agent: "claude" }));
  vi.spyOn(routedTerminal, "processes").mockResolvedValue({ shellPid: 2147483646, foregroundPids: shell ? [2147483646] : [2147483645] });
  return fleetOverview(async (_, s) => workspaceSnapshot(s), ["default", "second"], async server =>
    server === "default" ? {} : { workspaces: [{ workspace_id: "w" }], tabs: panes, panes });
}

it("includes all five Claude leads on a peer's second terminal server", async () => {
  expect(JSON.stringify(await overview()).match(/"agent":"claude"/g)).toHaveLength(5);
});
it("ignores stale agent hints at a bare shell", async () => {
  expect(JSON.stringify(await overview(true))).not.toContain('"agent":"claude"');
});
it.skipIf(process.platform === "win32")("lists a dispatched server without a pane exactly once", async () => {
  const dispatchId = "60000000-0000-4000-8000-000000000001";
  vi.spyOn(codexServers, "entries").mockReturnValue([{ dispatchId, pid: process.pid, server: "default", pane: "absent", cwd: "/repo", activeTurn: "turn" } as never]);
  expect(JSON.stringify(await overview()).split(dispatchId)).toHaveLength(2);
});

it.skipIf(process.platform === "win32")("stops a detached Codex server by dispatch even when its pane is gone", async () => {
  const { stopLocal } = await import("./worker-close.js");
  const dispatch = "60000000-0000-4000-8000-000000000012";
  const socket = "/tmp/fleet-test/app.sock";
  const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); console.log('ready'); setInterval(()=>{},1000)", "app-server", "--listen", "unix://" + socket]);
  try {
    await once(child.stdout, "data");
    const exit = once(child, "exit");
    vi.spyOn(routedTerminal, "snapshot").mockResolvedValue({ panes: [] });
    vi.spyOn(codexServers, "entries").mockReturnValue([{ id: "abcd00000001", dispatchId: dispatch, pid: child.pid!, socket,
      server: "default", workspace: "w", tab: "t", pane: "absent", cwd: "/repo", startedAt: new Date().toISOString() }]);
    expect(await stopLocal({ dispatch }, async () => ({}))).toMatchObject({ closed: true });
    expect(await exit).toEqual([null, "SIGKILL"]);
  } finally { child.kill("SIGKILL"); }
});

it("refuses to close a replacement conversation", async () => {
  const { stopLocal } = await import("./worker-close.js");
  const close = vi.spyOn(routedTerminal, "closePane");
  const session = "60000000-0000-4000-8000-000000000002";
  const target = { server: "default", workspace: "w", tab: "t", pane: "p", source: "claude", session };
  vi.spyOn(routedTerminal, "snapshot").mockResolvedValue({ panes: [
    { workspace_id: "w", tab_id: "t", pane_id: "p", agent: "codex" },
  ] });
  await expect(stopLocal({ session }, async () => ({ groups: [{ children: [{ target }] }] }))).rejects.toThrow();
  expect(close).not.toHaveBeenCalled();
});

it.skipIf(process.platform !== "linux")("recovers a native interactive Claude registration only for its original process", async () => {
  const { liveClaude } = await import("./claude-live.js");
  const { startTicks } = await import("./process-tree.js");
  const { mkdir, mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const root = await mkdtemp(tmpdir() + "/phren-claude-live-");
  vi.stubEnv("CLAUDE_CONFIG_DIR", root);
  try {
    const pid = process.pid;
    const table = new Map([[pid, { command: "claude", start: "", parent: process.ppid }]]);
    const sessionId = "60000000-0000-4000-8000-000000000003";
    await mkdir(root + "/sessions");
    const write = (procStart?: string) => writeFile(`${root}/sessions/${pid}.json`,
      JSON.stringify({ pid, sessionId, kind: "interactive", status: "busy", procStart }));
    await write(await startTicks(pid));
    expect(await liveClaude(table)).toMatchObject([{ tab: { session: sessionId, agentStatus: "working" } }]);
    await write("1");
    expect(await liveClaude(table)).toEqual([]);
  } finally { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); }
});
