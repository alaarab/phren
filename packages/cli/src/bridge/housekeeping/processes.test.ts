import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import * as herdr from "../herdr.js";
import { paneOwners, type PaneRef, type ProcessRow } from "../resources.js";
import { terminalProvider } from "../terminal.js";
import { endProcess, listProcesses, processGroups, type ProcessSources } from "./processes.js";

const MB = 1024 ** 2;
const row = (pid: number, ppid: number, command: string, rssMB: number, cpu = 0): ProcessRow =>
  ({ pid, ppid, pgid: pid, cpu, rssKB: rssMB * 1024, command, args: `${command} --flag` });
const UID = 501;
const sources = (rows: ProcessRow[], over: Partial<ProcessSources> = {}): ProcessSources => ({
  rows: async () => rows, platform: "darwin", uid: UID, selfPid: 9999,
  uids: async pids => new Map(pids.map(pid => [pid, pid === 700 ? 0 : UID])),
  starts: async pids => new Map(pids.map(pid => [pid, `start-${pid}`])),
  swap: async () => new Map([[11, 300 * MB]]), cpu: async () => new Map(), ...over,
});

describe("processes", () => {
  // A browser with renderers, a hog, a busy compiler, Phren Hook, a root daemon, the session's compositor, an agent pane.
  const table = [
    row(1, 0, "/sbin/launchd", 20),
    row(10, 1, "/usr/lib/chromium/chromium", 400), row(11, 10, "/usr/lib/chromium/chromium", 900), row(12, 10, "/usr/lib/chromium/chromium", 700),
    row(20, 1, "/usr/bin/node", 2_000), row(30, 1, "swift-frontend", 120, 380),
    row(9998, 1, "node", 300), row(9999, 9998, "node", 200),
    row(700, 1, "/usr/sbin/mds_stores", 600), row(800, 1, "Hyprland", 500),
    row(900, 1, "zsh", 10), row(901, 900, "claude", 800),
    { ...row(40, 1, "/usr/bin/psql", 300), args: "psql postgres://admin:hunter2secret@db.internal/prod --set token=ghp_abcdefghijklmnopqrstuvwxyz0123456789" },
  ];
  const owners = new Map<number, PaneRef>([[900, { server: "default", pane: "w1:p1", label: "lead" }]]);

  it("groups a program's helpers under the process that started them", () => {
    expect(processGroups(table).get(10)?.map(r => r.pid)).toEqual([10, 11, 12]);
    expect(processGroups(table).has(11)).toBe(false);
  });

  it("lists the biggest programs with memory, swap and CPU, and says why one can't be ended", async () => {
    const list = await listProcesses(sources(table, { owners: async () => owners, conductors: async () => new Set() }));
    const by = (pid: number) => list.find(r => r.pid === pid)!;
    expect(list[0]).toMatchObject({ name: "chromium", pid: 10, processes: 3, memoryBytes: 2_000 * MB, swapBytes: 300 * MB });
    expect(by(10).action).toMatchObject({ kind: "end-process", allowed: true, label: "End chromium (3 processes)" });
    expect(by(20).action.allowed).toBe(true);
    expect(by(30)).toMatchObject({ cpuPercent: 380 });
    expect(by(9998).action.reason).toBe("It runs Phren Hook.");
    expect(by(700).action.reason).toBe("It belongs to another user.");
    expect(by(800).action.reason).toBe("Your computer or session needs Hyprland.");
    // The agent's own child is fair game; the pane's shell is closed from Sessions.
    expect(by(901)).toMatchObject({ pane: { server: "default", pane: "w1:p1", label: "lead" } });
    expect(by(901).action.allowed).toBe(true);
    // Secrets in a command line never leave the computer.
    expect(by(40).command).not.toMatch(/hunter2secret|ghp_abcdefghijklmnopqrstuvwxyz0123456789/);
    // Tiny processes (launchd at 20 MB, the shell) are not listed.
    expect(list.some(r => r.pid === 1 || r.pid === 900)).toBe(false);
  });

  it("never ends the conductor, and a changed process gets a new id", async () => {
    const conductor = await listProcesses(sources(table, { owners: async () => owners, conductors: async () => new Set(["default/w1:p1"]) }));
    expect(conductor.find(r => r.pid === 901)?.action.reason).toBe("It is the conductor.");
    const first = (await listProcesses(sources(table))).find(r => r.pid === 20)!.id;
    const restarted = (await listProcesses(sources(table, { starts: async pids => new Map(pids.map(pid => [pid, "later"])) }))).find(r => r.pid === 20)!.id;
    expect(restarted).not.toBe(first);
  });

  it("treats a failed snapshot or conductor lookup as unknown, never as an empty set", async () => {
    // A snapshot failure on any server rejects the conductor lookup; no row may look safe.
    const stalledConductors = sources(table, {
      owners: async () => owners,
      conductors: async () => { throw new Error("Herdr did not answer the snapshot in time; retry."); },
    });
    const list = await listProcesses(stalledConductors);
    expect(list.every(row => row.action.allowed === false && row.action.reason === "couldn't verify which panes own this process; try again")).toBe(true);
    const conductor = list.find(row => row.pid === 901)!;
    expect(conductor.pane).toMatchObject({ server: "default", pane: "w1:p1" });
    // Approval re-checks and refuses to signal the conductor-like process.
    expect(await endProcess(conductor.id, stalledConductors)).toEqual({ status: "refused", reason: "couldn't verify which panes own this process; try again" });

    // The same applies when pane ownership itself fails.
    const stalledOwners = sources(table, { owners: async () => { throw new Error("snapshot stalled"); }, conductors: async () => new Set() });
    expect((await listProcesses(stalledOwners)).every(row => !row.action.allowed)).toBe(true);
  });

  it.each([
    { scenario: "the conductor is in pane 65", count: 65, fails: false, incomplete: false },
    { scenario: "one pane lookup fails", count: 2, fails: true, incomplete: false },
    { scenario: "a provider returns only a shell pid", count: 2, fails: false, incomplete: true },
  ])("refuses to signal a conductor when $scenario", async ({ count, fails, incomplete }) => {
    const panes = Array.from({ length: count }, (_, i) => ({ pane_id: `p${i + 1}` }));
    const servers = [{ session: "default" }];
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const recent = vi.spyOn(herdr, "recentServers").mockResolvedValue(servers);
    const strict = vi.spyOn(herdr, "serversStrict").mockResolvedValue(servers);
    const shared = vi.spyOn(herdr, "sharedSnapshot").mockResolvedValue({ panes });
    const snapshot = vi.spyOn(herdr, "snapshot").mockResolvedValue({ panes });
    const lookup = vi.spyOn(terminalProvider(), "processes").mockImplementation(async (_server, pane) => {
      const conductor = pane === `p${count}`;
      if (conductor && fails) throw new Error("pane unavailable");
      const shellPid = conductor && !incomplete ? 900 : 1000 + Number(pane.slice(1));
      return { shellPid, foregroundPids: conductor && incomplete ? [] : [shellPid] };
    });
    try {
      const src = sources(table, { owners: () => paneOwners("complete", async () => panes[count - 1]) });
      const conductor = (await listProcesses(src)).find(r => r.pid === 901)!;
      const result = await endProcess(conductor.id, src, async () => {});
      expect(kill).not.toHaveBeenCalled();
      expect(result.status).toBe("refused");
      expect(conductor.action.allowed).toBe(false);
      expect(strict).toHaveBeenCalledTimes(2);
      expect(snapshot).toHaveBeenCalledTimes(2);
      if (fails || incomplete) expect(conductor.action.reason).toContain("couldn't verify");
      else expect(conductor.action.reason).toBe("It is the conductor.");
    } finally {
      for (const spy of [kill, recent, strict, shared, snapshot, lookup]) spy.mockRestore();
    }
  });

  it.each(["missing", "reused", "root changed"])("never signals an unverified process group member (%s)", async scenario => {
    let grace = false, reads = 0;
    const src = sources([row(50, 1, "browser", 300), row(51, 50, "browser", 200)], {
      starts: async pids => {
        reads++;
        return new Map(pids.filter(pid => scenario !== "missing" || pid !== 51).map(pid => [
          pid, (scenario === "root changed" && pid === 50 && reads >= 3) || (grace && pid === 51) ? "new" : "original",
        ]));
      },
    });
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    try {
      const [item] = await listProcesses(src);
      const result = await endProcess(item.id, src, async () => { grace = true; });
      expect(result.status).toBe("refused");
      if (scenario === "missing") expect(item.action.allowed).toBe(false);
      if (scenario !== "reused") expect(kill).not.toHaveBeenCalled();
      else expect(kill).toHaveBeenCalledWith(50, "SIGTERM");
      expect(kill).not.toHaveBeenCalledWith(51, "SIGKILL");
    } finally { kill.mockRestore(); }
  });

  it("ends the approved program, and refuses one that is gone or protected", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    await new Promise(done => child.once("spawn", done));
    const exited = new Promise(done => child.once("exit", done));
    const pid = child.pid!;
    const live = [row(pid, process.pid, "hog", 500)];
    const src = sources(live, { selfPid: 1, uids: async pids => new Map(pids.map(p => [p, UID])) });
    const [hog] = await listProcesses(src);
    expect(await endProcess("nope", src)).toMatchObject({ status: "gone" });
    expect(await endProcess(hog.id, src)).toEqual({ status: "done", freedBytes: 500 * MB });
    await exited;
    const protectedRow = await listProcesses(sources(table));
    const hyprland = protectedRow.find(r => r.pid === 800)!;
    expect(await endProcess(hyprland.id, sources(table))).toEqual({ status: "refused", reason: "Your computer or session needs Hyprland." });
  });
});
