import { afterEach, describe, expect, it, vi } from "vitest";
import { assess, collectResources, gpusWithPanes, heavyKind, linuxChip, linuxModel, parseMacHardware, heavyProcesses, parseEtime, parseMeminfo, parsePmset, parsePs, parseSwap, parseProcVmstatSwapins, parseVmStatSwapins, type ProcessRow, ResourceMonitor, readMemory, RESOURCES_RETIRE_MS, withStartTimes } from "./resources.js";
import { GpuMonitor } from "./gpus.js";

const GB = 1024 ** 3;
const row = (pid: number, ppid: number, cpu: number, rssMB: number, command: string, args = command, pgid = pid): ProcessRow =>
  ({ pid, ppid, pgid, cpu, rssKB: rssMB * 1024, command, args });
afterEach(() => { vi.useRealTimers(); });

describe("resources", () => {
  it("reads process start times from ps etime", () => {
    expect(parseEtime("05:07")).toBe(307);
    expect(parseEtime("01:02:03")).toBe(3723);
    expect(parseEtime("2-01:02:03")).toBe(2 * 86_400 + 3723);
    expect(parseEtime("junk")).toBeUndefined();
    const rows = withStartTimes([row(10, 1, 0, 1, "/bin/claude"), row(11, 1, 0, 1, "/bin/zsh")], "   10       00:30\n", 100_000);
    expect(rows[0].startedAt).toBe(70_000);
    expect(rows[1].startedAt).toBeUndefined();
  });

  it("ends nothing when the pane listing is incomplete", async () => {
    let killed = 0;
    const jobs = { list: async () => [], reconcile: async () => [],
      cleanup: async (_rows: unknown, live: Set<string>, options: { panesKnown?: boolean; servers?: Set<string> }) => {
        if (options.panesKnown !== false && options.servers) killed++;
        return { killed: [], kept: [], forgotten: [], live: live.size };
      } };
    const monitor = new ResourceMonitor({ processes: async () => [], owners: async () => new Map(), panes: async () => undefined, jobs: jobs as never });
    await monitor.cleanupJobs();
    expect(killed).toBe(0);
  });

  it("parses ps output with spaces in program paths and a process group", () => {
    const rows = parsePs(
      "  10     1   10  12.5  2048 /Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild\n  11    10   10   3.0  1024 /Library/Some Dir/launchd_sim\n",
      "  10 xcodebuild test -scheme Phren\n  11 launchd_sim /Users/me/Library/Developer/XCTestDevices/ABC/data\n");
    expect(rows).toEqual([
      { pid: 10, ppid: 1, pgid: 10, cpu: 12.5, rssKB: 2048, command: "/Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild", args: "xcodebuild test -scheme Phren" },
      { pid: 11, ppid: 10, pgid: 10, cpu: 3, rssKB: 1024, command: "/Library/Some Dir/launchd_sim", args: "launchd_sim /Users/me/Library/Developer/XCTestDevices/ABC/data" },
    ]);
    // The older five-column listing still parses, with no group.
    expect(parsePs("  10     1  12.5  2048 /bin/xcodebuild\n", "  10 xcodebuild\n")[0]).toMatchObject({ pid: 10, pgid: 0 });
  });

  it("attributes each process to its nearest heavy job and names the pane that started it", () => {
    const rows = [
      row(100, 1, 0, 10, "/bin/zsh"),
      row(200, 100, 20, 300, "/Users/me/.local/share/claude/versions/2.1.283", "claude"),
      row(300, 200, 40, 100, "/opt/homebrew/bin/codex", "codex exec"),
      row(400, 300, 90, 200, "/usr/bin/xcodebuild", "xcodebuild test"),
      row(401, 400, 50, 50, "/usr/bin/swift-frontend"),
      row(500, 1, 5, 400, "/Library/Developer/launchd_sim", "launchd_sim /Users/me/Library/Developer/XCTestDevices/X/data"),
      row(501, 500, 60, 800, "/sim/SpringBoard"),
      row(502, 500, 30, 700, "/sim/backboardd"),
      row(600, 1, 45, 100, "/usr/libexec/mdworker_shared"),
      row(601, 1, 30, 100, "/usr/libexec/mdworker_shared"),
      row(700, 1, 0.5, 500, "/usr/bin/java", "java -cp gradle-launcher.jar org.gradle.launcher.daemon.bootstrap.GradleDaemon 8.10"),
      row(800, 1, 0, 50, "/sbin/idle"),
    ];
    const pane = { server: "default", pane: "w1:p1", workspace: "phren", agent: "claude" };
    const heavy = heavyProcesses(rows, new Map([[100, pane]]));
    expect(heavy.map(job => [job.kind, job.name, job.pid, job.processes, job.cpuPercent, job.pane?.pane])).toEqual([
      ["xcodebuild", "xcodebuild", 400, 2, 140, "w1:p1"],
      ["simulator", "Simulator test clone", 500, 3, 95, undefined],
      ["busy", "mdworker_shared", 600, 2, 75, undefined],
      ["codex", "Codex", 300, 1, 40, "w1:p1"],
      ["claude", "Claude Code", 200, 1, 20, "w1:p1"],
      ["gradle", "Gradle", 700, 1, 0.5, undefined],
    ]);
  });

  it("counts a Codex launcher, native child and helpers once without absorbing a nested worker or build", () => {
    const pane = { server: "default", pane: "w1:p1", workspace: "Conductor" };
    const rows = [row(10, 1, 0, 20, "/bin/zsh"),
      row(20, 10, 0, 30, "/usr/bin/node", "node /usr/local/bin/codex"),
      row(21, 20, 0, 220, "/vendor/bin/codex"),
      row(22, 21, 0, 40, "/vendor/bin/codex-code-mode-host"),
      row(23, 21, 1, 25, "/bin/node", "node phren mcp"),
      row(30, 21, 12, 100, "/vendor/bin/codex", "codex exec -"),
      row(40, 21, 70, 100, "/usr/bin/xcodebuild"),
      row(41, 40, 30, 50, "/usr/bin/swift-frontend")];
    const jobs = heavyProcesses(rows, new Map([[10, pane]]));
    expect(jobs.map(j => [j.pid, j.processes, j.cpuPercent, j.memoryBytes / 1024 ** 2, j.resourceReason])).toEqual([
      [40, 2, 100, 150, "cpu"], [30, 1, 12, 100, "cpu"], [20, 4, 1, 315, "memory"],
    ]);
    expect(jobs.every(j => j.pane === pane)).toBe(true);
    // Reversing ps order must not change ownership or totals.
    expect(heavyProcesses([...rows].reverse(), new Map([[10, pane]]))).toEqual(jobs);
  });

  it("keeps memory diagnostics without equating idle/helper processes to active sessions", () => {
    const jobs = heavyProcesses([
      row(10, 1, 0, 250, "/bin/codex", "codex app-server --listen unix:///tmp/codex.sock"),
      row(11, 10, 0, 30, "/bin/codex-code-mode-host"),
      row(20, 1, 0, 200, "/bin/codex", "codex mcp-server"),
      row(30, 1, 0, 199, "/bin/codex"),
      row(40, 1, 9.9, 1, "/bin/codex"),
      row(50, 1, 10, 1, "/bin/codex"),
      row(60, 1, 0, 1, "/bin/launchd_sim"),
    ]);
    expect(jobs.map(j => [j.name, j.processes, j.resourceReason])).toEqual([
      ["Codex", 1, "cpu"], ["Codex app server", 2, "memory"], ["Codex MCP server", 1, "memory"],
    ]);
    expect(jobs.filter(j => j.kind === "codex").reduce((sum, j) => sum + j.memoryBytes, 0)).toBe(481 * 1024 ** 2);
  });

  it("classifies executables without matching names in unrelated arguments", () => {
    for (const command of ["/bin/sh", "/usr/bin/python", "/some/tool/2.1.283"]) {
      expect(heavyKind(row(10, 1, 80, 500, command,
        `${command} investigate /sdk/emulator/qemu/bin/qemu-system-aarch64 claude codex`))).toBeUndefined();
    }
    expect(heavyKind(row(10, 1, 10, 200, "/Users/me/.local/share/claude/versions/2.1.283", "worker --prompt")))
      .toEqual({ kind: "claude", name: "Claude Code" });
    expect(heavyKind(row(10, 1, 10, 200, "/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64")))
      .toEqual({ kind: "emulator", name: "Android emulator" });
    expect(heavyKind(row(10, 1, 10, 200, "/usr/bin/node", "node unrelated.js /usr/local/bin/codex"))).toBeUndefined();
    expect(heavyProcesses([row(10, 1, 80, 500, "/bin/sh", "sh -c /sdk/emulator/qemu/bin/codex")])[0])
      .toMatchObject({ kind: "busy", name: "sh" });
  });

  it("requires CPU or memory use for every known job, including simulators and emulators", () => {
    for (const command of ["/bin/launchd_sim", "/sdk/emulator", "/bin/codex", "/bin/claude", "/bin/opencode", "/bin/java", "/bin/xcodebuild"]) {
      expect(heavyProcesses([row(10, 1, 9.9, 199, command)])).toEqual([]);
      expect(heavyProcesses([row(10, 1, 10, 1, command)])[0]).toMatchObject({ resourceReason: "cpu" });
      expect(heavyProcesses([row(10, 1, 0, 200, command)])[0]).toMatchObject({ resourceReason: "memory" });
      expect(heavyProcesses([row(10, 1, 0, 1, command), row(11, 10, 10, 1, "/bin/helper")])[0])
        .toMatchObject({ pid: 10, processes: 2, resourceReason: "cpu" });
    }
  });

  it("reads battery, swap and Linux memory", () => {
    expect(parsePmset("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t12%; discharging; 0:40 remaining present: true"))
      .toEqual({ percent: 12, charging: false, onAC: false });
    expect(parsePmset("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t100%; charged; 0:00 remaining")).toEqual({ percent: 100, charging: true, onAC: true });
    expect(parsePmset("Now drawing from 'AC Power'")).toBeUndefined();
    expect(parseSwap("total = 2048.00M  used = 798.50M  free = 1249.50M  (encrypted)")).toBe(Math.round(798.5 * 1024 ** 2));
    expect(parseMeminfo("MemTotal:  16000000 kB\nMemAvailable: 1600000 kB\nSwapTotal: 100 kB\nSwapFree: 40 kB\n"))
      .toEqual({ totalBytes: 16000000 * 1024, availablePercent: 10, pressure: "warn", swapUsedBytes: 60 * 1024, swapTotalBytes: 100 * 1024 });
    expect(parseSwap("total = 2048.00M  used = 798.50M  free = 1249.50M  (encrypted)", "total")).toBe(2048 * 1024 ** 2);
    expect(parseVmStatSwapins("Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:  1000.\nSwapins:  250.\nSwapouts: 9.\n")).toBe(250 * 16384);
    expect(parseProcVmstatSwapins("pgpgin 5\npswpin 1000\npswpout 2000\n")).toBe(1000 * 4096);
  });

  it("warns at under 10 GB free or load above twice the cores", () => {
    const base = { collectedAt: "", platform: "darwin", uptimeSeconds: 1, heavy: [],
      cpu: { cores: 10, load1: 5, load5: 5, load15: 5, loadPerCore: 0.5 }, memory: { totalBytes: 16 * GB, availablePercent: 70, pressure: "normal" as const },
      disk: { path: "~", totalBytes: 500 * GB, freeBytes: 300 * GB } };
    expect(assess(base)).toEqual({ pressure: { cpu: 0.25, memory: 0.3, disk: 0.2, overall: 0.3 }, level: "ok", warnings: [] });
    const lowDisk = assess({ ...base, disk: { ...base.disk, freeBytes: 4 * GB } });
    expect(lowDisk.level).toBe("stressed"); expect(lowDisk.warnings).toEqual(["disk-low"]); expect(lowDisk.pressure.disk).toBe(1);
    const loaded = assess({ ...base, cpu: { ...base.cpu, load1: 755, loadPerCore: 75.5 } });
    expect(loaded.warnings).toEqual(["load-high"]); expect(loaded.pressure.cpu).toBe(1);
    expect(assess({ ...base, cpu: { ...base.cpu, loadPerCore: 1.4 } }).level).toBe("busy");
  });

  it("collects once per interval and names panes only when there is a heavy job", async () => {
    let time = 0, owners = 0, processes = 0;
    const monitor = new ResourceMonitor({ now: () => time, home: () => process.cwd(), platform: "freebsd",
      processes: async () => { processes++; return [row(10, 1, 0, 1, "/bin/sh")]; },
      owners: async () => { owners++; return new Map(); },
      jobs: { list: async () => [], reconcile: async () => [] } as never }, 10_000);
    const [a, b] = await Promise.all([monitor.read(), monitor.read()]);
    expect(a).toBe(b); expect(processes).toBe(1); expect(owners).toBe(0);
    expect(a.disk?.freeBytes).toBeGreaterThan(0);
    time = 9_999; await monitor.read(); expect(processes).toBe(1);
    time = 10_000; await monitor.read(); expect(processes).toBe(2);
    const busy = await collectResources({ now: () => 0, home: () => process.cwd(), platform: "freebsd",
      processes: async () => [row(10, 1, 80, 1, "/usr/bin/xcodebuild")], owners: async () => { owners++; return new Map(); } });
    expect(owners).toBe(1); expect(busy.heavy[0].kind).toBe("xcodebuild");
  });

  it("rejects a joined read at expiry and never caches a retired probe's late result", async () => {
    vi.useFakeTimers();
    let time = 0, calls = 0;
    let releaseFirst!: (rows: ProcessRow[]) => void;
    const firstRows = new Promise<ProcessRow[]>(resolve => { releaseFirst = resolve; });
    const monitor = new ResourceMonitor({ now: () => time, home: () => process.cwd(), platform: "freebsd",
      processes: () => { calls++; return calls === 1 ? firstRows : Promise.resolve([row(10, 1, 0, 1, "/bin/sh")]); },
      owners: async () => new Map(), hardware: async () => undefined,
      jobs: { list: async () => [], reconcile: async () => [] } as never }, 10_000);
    const first = monitor.read().catch(error => error), joined = monitor.read().catch(error => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(RESOURCES_RETIRE_MS);
    await expect(first).resolves.toMatchObject({ message: expect.stringMatching(/stalled/i) });
    await expect(joined).resolves.toMatchObject({ message: expect.stringMatching(/stalled/i) });
    // The next read starts a fresh probe, and the retired one's late answer is not published.
    time = RESOURCES_RETIRE_MS;
    const fresh = await monitor.read();
    expect(calls).toBe(2);
    expect(fresh.heavy).toEqual([]);
    releaseFirst([row(20, 1, 90, 1, "/usr/bin/xcodebuild")]);
    await vi.advanceTimersByTimeAsync(0);
    const cached = await monitor.read();
    expect(calls).toBe(2);
    expect(cached.heavy).toEqual([]);
  });
});

describe("computer hardware", () => {
  it("names a Mac by model and chip from system_profiler, without its serial", () => {
    const json = JSON.stringify({ SPHardwareDataType: [{ machine_name: "MacBook Pro", chip_type: "Apple M1 Max", physical_memory: "32 GB", serial_number: "XYZ" }] });
    expect(parseMacHardware(json)).toEqual({ model: "MacBook Pro", chip: "Apple M1 Max" });
    expect(parseMacHardware(JSON.stringify({ SPHardwareDataType: [{ machine_name: "iMac", cpu_type: "Quad-Core Intel Core i5" }] })))
      .toEqual({ model: "iMac", chip: "Quad-Core Intel Core i5" });
    expect(parseMacHardware("{}")).toEqual({});
  });
  it("names a Linux machine by DMI vendor and product, and its CPU without marks", () => {
    expect(linuxModel("Dell Inc.\n", "XPS 13 9310\n")).toBe("Dell XPS 13 9310");
    expect(linuxModel("LENOVO", "20XWCTO1WW", "ThinkPad X1 Carbon Gen 9")).toBe("Lenovo ThinkPad X1 Carbon Gen 9");
    expect(linuxModel("To Be Filled By O.E.M.", "To Be Filled By O.E.M.")).toBeUndefined();
    expect(linuxModel("Framework", "Framework Laptop 13")).toBe("Framework Laptop 13");
    expect(linuxChip("processor\t: 0\nmodel name\t: 11th Gen Intel(R) Core(TM) i7-1185G7 @ 3.00GHz\n")).toBe("11th Gen Intel Core i7-1185G7");
    expect(linuxChip("model name\t: AMD Ryzen 7 7840U w/ Radeon  780M Graphics\n")).toBe("AMD Ryzen 7 7840U w/ Radeon 780M Graphics");
    expect(linuxChip("")).toBeUndefined();
  });
  it("adds the hardware to the resources report", async () => {
    const report = await collectResources({ now: () => 0, home: () => process.cwd(), platform: "freebsd", processes: async () => [],
      owners: async () => new Map(), panes: async () => undefined, hardware: async () => ({ model: "Dell XPS 13 9310", memoryBytes: 32 * 1024 ** 3, cores: 8 }) });
    expect(report.hardware).toEqual({ model: "Dell XPS 13 9310", memoryBytes: 32 * 1024 ** 3, cores: 8 });
  });

  it("passes the cards on with the pane behind each program, and leaves pressure and level alone", async () => {
    const pane = { server: "default", pane: "w1:p1", workspace: "phren" };
    const base = { now: () => 0, home: () => process.cwd(), platform: "freebsd" as NodeJS.Platform, hardware: async () => undefined,
      jobs: { list: async () => [], reconcile: async () => [] } as never,
      processes: async () => [row(10, 1, 0, 1, "/bin/zsh"), row(11, 10, 0, 1, "/bin/python")], owners: async () => new Map([[10, pane]]) };
    const gpus = [{ id: "a", name: "Card", busyPercent: 100, jobs: [{ name: "train.py", pid: 11, memoryBytes: GB }, { name: "gone", pid: 99, memoryBytes: GB }] }, { id: "b", name: "Other", state: "asleep" as const }];
    const value = await collectResources({ ...base, gpus: () => gpus, cpuBusy: () => 0.9 });
    expect(value.gpus).toEqual([{ ...gpus[0], jobs: [{ ...gpus[0].jobs![0], pane }, gpus[0].jobs![1]] }, gpus[1]]);
    expect(value.cpu.busy).toBe(0.9);
    const without = await collectResources({ ...base, gpus: () => undefined });
    expect(without).not.toHaveProperty("gpus");
    expect(without.cpu).not.toHaveProperty("busy");
    expect(value.level).toBe(without.level);
  });

  it("notes the last hour while a card's driver hangs", async () => {
    vi.stubEnv("PHREN_HEALTH_PROBES", "on");
    try {
      const monitor = new ResourceMonitor({ cards: new GpuMonitor({ platform: "darwin", run: () => new Promise(() => {}) }) });
      await monitor.note();
      // Windows does not say how much memory is free, so its line stays empty.
      const measured = (await readMemory()).availablePercent !== undefined;
      expect(monitor.history().memory.at(-1)).toEqual(measured ? expect.any(Number) : null);
      expect(monitor.history().gpus).toEqual({});
    } finally { vi.unstubAllEnvs(); }
  });

  it("clips the names people give, so cards never fill a phone's 16 KB frame", () => {
    const long = "x".repeat(5_000), pane = { server: "default", pane: "w1:p1", workspace: long, label: long };
    const jobs = Array.from({ length: 12 }, (_, i) => ({ name: "n".repeat(60), pid: 100 + i, memoryBytes: GB }));
    const gpus = gpusWithPanes([{ id: "a", name: "Card", jobs }], jobs.map(job => row(job.pid, 1, 0, 1, "/bin/x")), new Map(jobs.map(job => [job.pid, pane])), []);
    expect(JSON.stringify(gpus).length).toBeLessThan(4_096);
  });
});
