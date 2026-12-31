import { cpuUtilization } from "../heavy/cpu.js";
import { readdir, readFile, statfs } from "node:fs/promises";
import { cpus, loadavg, totalmem, uptime } from "node:os";
import path from "node:path";
import { execProbe as exec } from "./probe-processes.js";
import { agentBudget, type AgentBudget } from "../heavy/budget-status.js";
import type { Pressure } from "../heavy/budget.js";
import { homeDir } from "../home-paths.js";
import { recentServers, serversStrict, sharedSnapshot, snapshot } from "./herdr.js";
import { JobRegistry, jobPgids, paneKey, type CleanupReport, type JobSource, type ProcessLike, type TrackedJob } from "./job-registry.js";
import { intervalFromEnv } from "./limits.js";
import { type Json, objects } from "./protocol.js";
import { MachineHealth, type HealthFinding } from "./machine-health.js";
import { PlatformProbes } from "./machine-probes.js";
import { type Gpu, type GpuJob, GpuMonitor } from "./gpus.js";
import { CpuMeter, HISTORY_EVERY_MS, ResourceHistory, type ResourceHistoryAnswer } from "./resource-history.js";


/**
 * This computer's live resources for `GET /v1/resources`, the overview
 * stream's `resources` frames and the memory-free `phren computers` surface:
 * load against cores, memory, free disk on the home volume, battery, uptime
 * and the heavy jobs (simulators, emulators, xcodebuild, Gradle, agent
 * workers) with the pane that started them where one did; any other program
 * holding half a core or more across its processes shows as `busy`. macOS reads
 * sysctl, pmset and ps; Linux reads /proc, /sys and ps. Nothing here needs a
 * permission the Hook does not already have.
 */

export const RESOURCES_MAX_AGE_MS = intervalFromEnv("PHREN_RESOURCES_MAX_AGE_MS", 10_000, 1_000, 60_000);
/** A collection this old is not coming back; the next read starts a fresh probe. */
export const RESOURCES_RETIRE_MS = 30_000;
/** Below this much free disk, or above twice the cores in load, a computer is stressed. */
export const LOW_DISK_BYTES = 10 * 1024 ** 3;
const GB = 1024 ** 3;

export type HeavyKind = "simulator" | "emulator" | "xcodebuild" | "gradle" | "java" | "codex" | "opencode" | "claude" | "busy";

export interface PaneRef { server: string; workspace?: string; pane: string; agent?: string; label?: string; conductor?: boolean }

export interface HeavyProcess {
  kind: HeavyKind;
  name: string;
  pid: number;
  /** OS processes, including helpers; never a count of agents or working sessions. */
  processes: number;
  cpuPercent: number;
  memoryBytes: number;
  /** Why this process group is listed; resource use does not establish session activity. */
  resourceReason?: "cpu" | "memory" | "tracked";
  /** The harness that owns the job, when a pane or a registered group says so. */
  agent?: string;
  /** True when the group is one the Hook registered for a dispatched worker. */
  tracked?: boolean;
  pane?: PaneRef;
}

export interface ComputerResources {
  collectedAt: string;
  platform: string;
  uptimeSeconds: number;
  cpu: { cores: number; load1: number; load5: number; load15: number; loadPerCore: number; utilization?: number;
    /** 0 to 1 of all cores since the reading before. For showing only: placement and `pressure` keep to load and `utilization`. */
    busy?: number };
  memory: {
    totalBytes: number; availablePercent?: number; pressure?: "normal" | "warn" | "critical"; swapUsedBytes?: number;
    swapTotalBytes?: number;
    /** Bytes read back from swap since boot; the rate between two reads says whether the computer is paging now. */
    swapInBytes?: number;
  };
  disk?: { path: string; totalBytes: number; freeBytes: number };
  battery?: { percent: number; charging: boolean; onAC: boolean };
  hardware?: ComputerHardware;
  heavy: HeavyProcess[];
  /** 0 idle to 1 saturated, per resource and overall (the highest), so every client fills its gauge the same way. */
  pressure: { cpu: number; memory: number; disk: number; overall: number };
  level: "ok" | "busy" | "stressed";
  warnings: Array<"load-high" | "memory-low" | "disk-low" | "battery-low">;
  /** Named health findings with severity and a fix (machine-health.ts), worst first. */
  health?: HealthFinding[];
  /** The budget for agent work and its two pools (heavy/budget-status.ts). */
  budget?: AgentBudget;
  /** Graphics cards (gpus.ts); absent until the first reading, empty when there are none. */
  gpus?: Array<Omit<Gpu, "jobs"> & { jobs?: Array<GpuJob & { pane?: PaneRef }> }>;
  /** Launchable CLI names only. Account details stay on the capacity route. */
  usableHarnesses?: string[];
}

/** What the computer is, read once per Hook run: "MacBook Pro", "Apple M1 Max",
 * 32 GB; on Linux the DMI vendor and product ("Dell XPS 13 9310") and the CPU's
 * model name. Never a serial number or any other identifier. */
export interface ComputerHardware { model?: string; chip?: string; memoryBytes: number; cores: number }

/** `system_profiler SPHardwareDataType -json` → model and chip. Intel Macs name
 * the processor in `cpu_type` instead of `chip_type`. */
export function parseMacHardware(json: string): Pick<ComputerHardware, "model" | "chip"> {
  const item = (JSON.parse(json) as { SPHardwareDataType?: Array<Record<string, unknown>> }).SPHardwareDataType?.[0] ?? {};
  const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim().slice(0, 80) : undefined;
  const model = text(item.machine_name), chip = text(item.chip_type) ?? text(item.cpu_type);
  return { ...(model ? { model } : {}), ...(chip ? { chip } : {}) };
}

/** DMI vendor and product → "Dell XPS 13 9310", "Lenovo ThinkPad X1 Carbon";
 * placeholder strings firmware leaves in are dropped. */
export function linuxModel(vendor: string | undefined, product: string | undefined, version?: string): string | undefined {
  const clean = (value?: string) => {
    const text = value?.replace(/\s+/g, " ").trim();
    return text && !/^(to be filled|default string|system (product name|manufacturer)|not specified|none|o\.e\.m\.?|unknown)/i.test(text) ? text : undefined;
  };
  const brand = clean(vendor)?.replace(/,?\s+(Inc\.?|Corporation|Corp\.?|Co\.,? Ltd\.?|Ltd\.?|GmbH|Technology)$/i, "");
  // Lenovo puts the marketing name in product_version and a part number in product_name.
  const name = brand === "LENOVO" || brand === "Lenovo" ? clean(version) ?? clean(product) : clean(product);
  if (!name) return brand;
  const label = brand && !name.toLowerCase().startsWith(brand.toLowerCase()) ? `${brand === "LENOVO" ? "Lenovo" : brand} ${name}` : name;
  return label.slice(0, 80);
}

/** /proc/cpuinfo's first `model name`, without the (R)/(TM) marks, "CPU" and clock. */
export function linuxChip(cpuinfo: string): string | undefined {
  const raw = /^model name\s*:\s*(.+)$/m.exec(cpuinfo)?.[1];
  const chip = raw?.replace(/\((R|TM|tm|r)\)/g, "").replace(/\s+@\s+.*$/, "").replace(/\bCPU\b/g, "")
    .replace(/\b\d+-Core Processor\b/i, "").replace(/\s+/g, " ").trim();
  return chip ? chip.slice(0, 80) : undefined;
}

let hardwareRead: Promise<ComputerHardware> | undefined;
/** Read once; the answer can't change while the Hook runs. */
export function computerHardware(platform: NodeJS.Platform = process.platform): Promise<ComputerHardware> {
  hardwareRead ??= (async () => {
    const base = { memoryBytes: totalmem(), cores: cpus().length || 1 };
    if (platform === "darwin") {
      // system_profiler takes about half a second, more under load.
      const found = await exec("/usr/sbin/system_profiler", ["SPHardwareDataType", "-json"], { timeout: 20_000, maxBuffer: 1024 * 1024 })
        .then(result => parseMacHardware(result.stdout)).catch(() => undefined);
      // A failed read is tried again on the next collection rather than kept.
      if (!found) hardwareRead = undefined;
      return { ...found, ...base };
    }
    if (platform === "linux") {
      const dmi = (name: string) => readFile(`/sys/devices/virtual/dmi/id/${name}`, "utf8").catch(() => undefined);
      const [vendor, product, version, cpuinfo] = await Promise.all([dmi("sys_vendor"), dmi("product_name"), dmi("product_version"),
        readFile("/proc/cpuinfo", "utf8").catch(() => "")]);
      const model = linuxModel(vendor, product, version), chip = linuxChip(cpuinfo);
      return { ...(model ? { model } : {}), ...(chip ? { chip } : {}), ...base };
    }
    return base;
  })();
  return hardwareRead;
}

/** A `ps` row; `pgid` is the process group the job registry attributes work by. */
export interface ProcessRow extends ProcessLike { cpu: number; rssKB: number; command: string; args: string }

/** `ps -axo pid=,ppid=,pgid=,pcpu=,rss=,comm=` paired with the `args=` listing by
 * pid. The older five-column stats (no pgid) still parse, with pgid 0. */
export function parsePs(stats: string, args: string): ProcessRow[] {
  const argv = new Map<number, string>();
  for (const line of args.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match) argv.set(Number(match[1]), match[2]);
  }
  const rows: ProcessRow[] = [];
  for (const line of stats.split("\n")) {
    const six = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(.*)$/.exec(line);
    const five = six ? undefined : /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(.*)$/.exec(line);
    const match = six ?? five;
    if (!match) continue;
    const pid = Number(match[1]);
    const pgid = six ? Number(match[3]) : 0;
    const command = (six ? match[6] : match[5]).trim();
    rows.push({ pid, ppid: Number(match[2]), pgid, cpu: Number(six ? match[4] : match[3]), rssKB: Number(six ? match[5] : match[4]),
      command, args: argv.get(pid) ?? command });
  }
  return rows;
}

/** What kind of heavy job a process is, if any. */
export function heavyKind(row: ProcessRow): { kind: HeavyKind; name: string } | undefined {
  const base = path.basename(row.command);
  const args = row.args;
  if (base === "launchd_sim") {
    return { kind: "simulator", name: /XCTestDevices|Clone \d+ of /.test(args) ? "Simulator test clone" : "Simulator" };
  }
  if (/^qemu-system/.test(base) || base === "emulator" || /^emulator\d*-/.test(base)) return { kind: "emulator", name: "Android emulator" };
  if (base === "xcodebuild") return { kind: "xcodebuild", name: "xcodebuild" };
  if (base === "java") {
    if (/Gradle(?:Daemon|Worker|Main)|gradle-launcher|org\.gradle\./.test(args)) return { kind: "gradle", name: /Kotlin/.test(args) ? "Kotlin daemon" : "Gradle" };
    if (/KotlinCompileDaemon/.test(args)) return { kind: "gradle", name: "Kotlin daemon" };
    return { kind: "java", name: "Java" };
  }
  if (base === "codex" || base === "node" && /^\S*node\s+\S*\/codex(?:\.js)?(?:\s|$)/.test(args)) {
    const service = /^\S+\s+(app-server|mcp-server)(?:\s|$)/.exec(args)?.[1];
    return { kind: "codex", name: service === "app-server" ? "Codex app server" : service === "mcp-server" ? "Codex MCP server" : "Codex" };
  }
  if (base === "opencode" || base === ".opencode") return { kind: "opencode", name: "OpenCode" };
  if (base === "claude" || /(?:^|\/)claude\/versions\/\d+\.\d+\.\d+$/.test(row.command)) return { kind: "claude", name: "Claude Code" };
  return undefined;
}

/** The pane that owns a process: by the registered process group first, then
 * by following its ancestry to a pane's shell or foreground process. */
function owningPane(row: ProcessRow, byPid: Map<number, ProcessRow>, owners: Map<number, PaneRef>, jobsByPgid: ReturnType<typeof jobPgids>): PaneRef | undefined {
  for (let at: ProcessRow | undefined = row, hops = 0; at && hops < 64; at = byPid.get(at.ppid), hops++) {
    const pane = owners.get(at.pid);
    if (pane) return pane;
    const job = jobsByPgid.get(at.pgid);
    if (job?.pane) return job.pane;
    if (at.ppid === at.pid || at.ppid <= 1) break;
  }
  return jobsByPgid.get(row.pgid)?.pane;
}

const clipped = (pane: PaneRef): PaneRef => ({ ...pane, ...(pane.workspace ? { workspace: pane.workspace.slice(0, 40) } : {}), ...(pane.label ? { label: pane.label.slice(0, 40) } : {}) });

/** The cards with the pane that started each program on them. */
export function gpusWithPanes(gpus: readonly Gpu[], rows: ProcessRow[], owners: Map<number, PaneRef>, jobs: readonly TrackedJob[]): ComputerResources["gpus"] {
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const jobsByPgid = jobPgids(jobs);
  return gpus.map(gpu => gpu.jobs ? { ...gpu, jobs: gpu.jobs.map(job => {
    const row = byPid.get(job.pid), pane = row && owningPane(row, byPid, owners, jobsByPgid);
    // Names people give are clipped: a phone refuses the whole reading over 16 KB.
    return pane ? { ...job, pane: clipped(pane) } : job;
  }) } : gpu);
}

/**
 * The heavy jobs in a process table. Every process counts toward its nearest
 * heavy ancestor-or-self, so a Codex worker running xcodebuild shows both,
 * each with only its own share. Any other program shows as `busy` when its
 * processes together hold half a core. Known programs below both a core's
 * tenth and 200 MiB are left out, including simulators and emulators.
 * A memory-only row can be an idle session or helper; it is not evidence of
 * agent activity. Counts include OS helpers, not just the named executable.
 * On Linux, ps pcpu is a process lifetime average, so these cutoffs can miss
 * daemons that spike briefly.
 */
export function heavyProcesses(rows: ProcessRow[], owners: Map<number, PaneRef> = new Map(), jobs: readonly TrackedJob[] = [], limit = 12): HeavyProcess[] {
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const kinds = new Map<number, { kind: HeavyKind; name: string }>();
  for (const row of rows) { const kind = heavyKind(row); if (kind) kinds.set(row.pid, kind); }
  // npm's node launcher and its native Codex child are one process group.
  // Keep independently launched/nested Codex workers as separate groups.
  for (const row of rows) {
    const parent = byPid.get(row.ppid);
    if (kinds.get(row.pid)?.kind === "codex" && parent && path.basename(parent.command) === "node" && kinds.get(parent.pid)?.kind === "codex") {
      kinds.set(parent.pid, kinds.get(row.pid)!);
      kinds.delete(row.pid);
    }
  }
  // Registered process groups: their pane names the job even when a detached
  // process has been reparented away from it.
  const jobsByPgid = jobPgids(jobs);
  const totals = new Map<number, HeavyProcess>();
  const busy = new Map<string, HeavyProcess & { top: number; row: ProcessRow }>();
  const claim = (row: ProcessRow): number | undefined => {
    for (let at: ProcessRow | undefined = row, hops = 0; at && hops < 64; at = byPid.get(at.ppid), hops++) {
      if (kinds.has(at.pid)) return at.pid;
      if (at.ppid === at.pid || at.ppid <= 1) break;
    }
    return undefined;
  };
  const owner = (row: ProcessRow) => owningPane(row, byPid, owners, jobsByPgid);
  const trackedRoots = new Set<number>();
  for (const row of rows) {
    const root = claim(row);
    if (root !== undefined && jobsByPgid.has(row.pgid)) trackedRoots.add(root);
  }
  for (const row of rows) {
    const root = claim(row);
    const tracked = jobsByPgid.has(row.pgid) || (root !== undefined && trackedRoots.has(root));
    if (root === undefined) {
      // Unclaimed work groups by program: twelve swift-frontends at 40% each
      // are one busy job. A registered group keeps its own bucket, so two
      // workers' helpers are not merged under one pane.
      const name = path.basename(row.command).slice(0, 60);
      const key = tracked ? `job:${row.pgid}\0${name}` : name;
      const group = busy.get(key);
      if (!group) busy.set(key, { kind: "busy", name, pid: row.pid, processes: 1, cpuPercent: row.cpu, memoryBytes: row.rssKB * 1024, top: row.cpu, row, ...(tracked ? { tracked: true } : {}) });
      else {
        group.processes++; group.cpuPercent += row.cpu; group.memoryBytes += row.rssKB * 1024;
        if (tracked) group.tracked = true;
        if (row.cpu > group.top) { group.top = row.cpu; group.pid = row.pid; group.row = row; }
      }
      continue;
    }
    let total = totals.get(root);
    if (!total) {
      const { kind, name } = kinds.get(root)!;
      const pane = owner(byPid.get(root)!);
      total = { kind, name, pid: root, processes: 0, cpuPercent: 0, memoryBytes: 0, ...(tracked ? { tracked: true } : {}),
        ...(pane ? { pane } : {}), ...(pane?.agent ? { agent: pane.agent } : {}) };
      totals.set(root, total);
    }
    total.processes++; total.cpuPercent += row.cpu; total.memoryBytes += row.rssKB * 1024;
    if (tracked) total.tracked = true;
  }
  for (const { top: _top, row, ...group } of busy.values()) {
    if (group.cpuPercent < 50 && !group.tracked) continue;
    const pane = owner(row);
    totals.set(group.pid, { ...group, ...(pane ? { pane } : {}), ...(pane?.agent ? { agent: pane.agent } : {}) });
  }
  return [...totals.values()]
    .filter(item => item.kind === "busy" || item.cpuPercent >= 10 || item.memoryBytes >= 200 * 1024 ** 2 || item.tracked)
    .map(item => ({ ...item, cpuPercent: Math.round(item.cpuPercent * 10) / 10,
      resourceReason: (item.cpuPercent >= 10 ? "cpu" : item.memoryBytes >= 200 * 1024 ** 2 ? "memory" : "tracked") as HeavyProcess["resourceReason"] }))
    .sort((a, b) => b.cpuPercent - a.cpuPercent || b.memoryBytes - a.memoryBytes)
    .slice(0, limit);
}

/** `pmset -g batt`: "Now drawing from 'AC Power'" then " -InternalBattery-0 (id=…)	87%; charging; …". */
export function parsePmset(output: string): ComputerResources["battery"] {
  const match = /(\d{1,3})%;\s*([^;]+);/.exec(output);
  if (!match) return undefined;
  const state = match[2].trim().toLowerCase();
  return { percent: Math.min(100, Number(match[1])), charging: state === "charging" || state === "charged" || state === "finishing charge",
    onAC: /'AC Power'/.test(output) };
}

/** `sysctl vm.swapusage`: "total = 2048.00M  used = 798.50M  free = …". */
export function parseSwap(output: string, field: "used" | "total" = "used"): number | undefined {
  const match = new RegExp(`${field}\\s*=\\s*([\\d.]+)([KMG])`).exec(output);
  if (!match) return undefined;
  return Math.round(Number(match[1]) * { K: 1024, M: 1024 ** 2, G: GB }[match[2] as "K" | "M" | "G"]);
}

/** `vm_stat`: "Mach Virtual Memory Statistics: (page size of 16384 bytes)" … "Swapins: 12345." */
export function parseVmStatSwapins(output: string): number | undefined {
  const page = Number(/page size of (\d+) bytes/.exec(output)?.[1]), swapins = Number(/^Swapins:\s+(\d+)/m.exec(output)?.[1]);
  return Number.isFinite(page) && page > 0 && Number.isFinite(swapins) ? swapins * page : undefined;
}

/** /proc/vmstat `pswpin`: pages read back from swap since boot. */
export function parseProcVmstatSwapins(text: string, pageBytes = 4096): number | undefined {
  const match = /^pswpin\s+(\d+)$/m.exec(text);
  return match ? Number(match[1]) * pageBytes : undefined;
}

/** /proc/meminfo: MemTotal, MemAvailable and swap, in kB. */
export function parseMeminfo(text: string): ComputerResources["memory"] {
  const field = (name: string) => { const match = new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(text); return match ? Number(match[1]) * 1024 : undefined; };
  const total = field("MemTotal") ?? totalmem(), available = field("MemAvailable");
  const swapTotal = field("SwapTotal"), swapFree = field("SwapFree");
  const availablePercent = available !== undefined && total ? Math.round(available / total * 100) : undefined;
  return { totalBytes: total, ...(availablePercent !== undefined ? { availablePercent, pressure: availablePercent < 5 ? "critical" : availablePercent < 15 ? "warn" : "normal" } : {}),
    ...(swapTotal !== undefined && swapFree !== undefined ? { swapUsedBytes: swapTotal - swapFree, swapTotalBytes: swapTotal } : {}) };
}

/** Gauge fill and warnings from the numbers. */
export function assess(value: Omit<ComputerResources, "pressure" | "level" | "warnings">): Pick<ComputerResources, "pressure" | "level" | "warnings"> {
  const cpu = value.cpu.utilization ?? Math.min(1, value.cpu.loadPerCore / 2);
  const memory = value.memory.pressure === "critical" ? 1
    : Math.max(value.memory.pressure === "warn" ? 0.75 : 0, value.memory.availablePercent === undefined ? 0 : 1 - value.memory.availablePercent / 100);
  const free = value.disk?.freeBytes, total = value.disk?.totalBytes;
  // Plenty of room reads by fraction used; under 50 GB it climbs to full at 10 GB.
  const disk = free === undefined || !total ? 0
    : free >= 50 * GB ? 0.5 * (1 - free / total) : Math.min(1, 0.5 + (50 * GB - free) / (80 * GB));
  const round = (n: number) => Math.round(Math.max(0, n) * 100) / 100;
  const warnings: ComputerResources["warnings"] = [];
  if (value.cpu.utilization === undefined && value.cpu.loadPerCore > 2) warnings.push("load-high");
  if (value.memory.pressure === "critical" || (value.memory.availablePercent ?? 100) < 5) warnings.push("memory-low");
  if (free !== undefined && free < LOW_DISK_BYTES) warnings.push("disk-low");
  if (value.battery && !value.battery.onAC && value.battery.percent < 15) warnings.push("battery-low");
  const overall = Math.max(cpu, memory, disk);
  return { pressure: { cpu: round(cpu), memory: round(memory), disk: round(disk), overall: round(overall) },
    level: warnings.some(w => w !== "battery-low") || overall >= 0.9 ? "stressed" : overall >= 0.6 ? "busy" : "ok", warnings };
}

async function run(file: string, args: string[]): Promise<string> {
  return (await exec(file, args, { timeout: 4_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } })).stdout;
}

async function darwinMemory(): Promise<ComputerResources["memory"]> {
  const [level, pressure, swap, vmStat] = await Promise.all([
    run("/usr/sbin/sysctl", ["-n", "kern.memorystatus_level"]).catch(() => ""),
    run("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"]).catch(() => ""),
    run("/usr/sbin/sysctl", ["-n", "vm.swapusage"]).catch(() => ""),
    run("/usr/bin/vm_stat", []).catch(() => ""),
  ]);
  const available = Number(level.trim()), code = Number(pressure.trim()), swapUsedBytes = parseSwap(swap);
  const swapTotalBytes = parseSwap(swap, "total"), swapInBytes = parseVmStatSwapins(vmStat);
  return { totalBytes: totalmem(),
    ...(level.trim() && Number.isFinite(available) ? { availablePercent: available } : {}),
    ...(pressure.trim() && Number.isFinite(code) ? { pressure: code >= 4 ? "critical" : code >= 2 ? "warn" : "normal" } : {}),
    ...(swapUsedBytes !== undefined ? { swapUsedBytes } : {}), ...(swapTotalBytes !== undefined ? { swapTotalBytes } : {}),
    ...(swapInBytes !== undefined ? { swapInBytes } : {}) };
}

async function linuxMemory(): Promise<ComputerResources["memory"]> {
  const [meminfo, vmstat] = await Promise.all([readFile("/proc/meminfo", "utf8"), readFile("/proc/vmstat", "utf8").catch(() => "")]);
  const swapInBytes = parseProcVmstatSwapins(vmstat);
  return { ...parseMeminfo(meminfo), ...(swapInBytes !== undefined ? { swapInBytes } : {}) };
}

/** This computer's memory: the one reader behind the resources gauge and the agent budget (heavy/budget.ts). */
export function readMemory(platform: NodeJS.Platform = process.platform): Promise<ComputerResources["memory"]> {
  return platform === "darwin" ? darwinMemory()
    : platform === "linux" ? linuxMemory().catch(() => ({ totalBytes: totalmem() }))
    : Promise.resolve({ totalBytes: totalmem() });
}

async function linuxBattery(): Promise<ComputerResources["battery"]> {
  const root = "/sys/class/power_supply";
  const names = await readdir(root).catch(() => [] as string[]);
  const battery = names.find(name => /^BAT/.test(name));
  if (!battery) return undefined;
  const read = (name: string, field: string) => readFile(path.join(root, name, field), "utf8").then(text => text.trim()).catch(() => "");
  const [capacity, status] = await Promise.all([read(battery, "capacity"), read(battery, "status")]);
  const online = await Promise.all(names.filter(name => !/^BAT/.test(name)).map(name => read(name, "online")));
  const percent = Number(capacity);
  if (!capacity || !Number.isFinite(percent)) return undefined;
  return { percent, charging: status === "Charging" || status === "Full", onAC: online.includes("1") };
}

export async function processTable(): Promise<ProcessRow[]> {
  const [stats, args, elapsed] = await Promise.all([run("/bin/ps", ["-axo", "pid=,ppid=,pgid=,pcpu=,rss=,comm="]), run("/bin/ps", ["-axo", "pid=,args="]),
    run("/bin/ps", ["-axo", "pid=,etime="]).catch(() => "")]);
  return withStartTimes(parsePs(stats, args), elapsed, Date.now());
}

/** Seconds from `ps`'s `etime` (`[[dd-]hh:]mm:ss`), or undefined. */
export function parseEtime(value: string): number | undefined {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(value.trim());
  if (!match) return undefined;
  return Number(match[1] ?? 0) * 86_400 + Number(match[2] ?? 0) * 3_600 + Number(match[3]) * 60 + Number(match[4]);
}

/** Each row's start time (epoch ms, to about a second) from a `pid=,etime=`
 * listing. The job registry checks a process group's leader by it, so a group
 * id the system reused for another program is never signalled. */
export function withStartTimes(rows: ProcessRow[], elapsed: string, now: number): ProcessRow[] {
  const started = new Map<number, number>();
  for (const line of elapsed.split("\n")) {
    const match = /^\s*(\d+)\s+(\S+)\s*$/.exec(line);
    const seconds = match ? parseEtime(match[2]) : undefined;
    if (match && seconds !== undefined) started.set(Number(match[1]), now - seconds * 1000);
  }
  return rows.map(row => started.has(row.pid) ? { ...row, startedAt: started.get(row.pid) } : row);
}

/** Every pane of every terminal server this computer knows, or undefined when
 * any server's snapshot could not be read. Cleanup ends a job only when its
 * pane is missing from a complete listing: a pane that merely failed to
 * answer, or sat past a display cap, must never look gone. */
export async function livePanes(): Promise<{ panes: Set<string>; servers: Set<string> } | undefined> {
  const panes = new Set<string>(), servers = new Set<string>();
  for (const server of await recentServers()) {
    const name = String(server.session);
    const s = await sharedSnapshot(name, RESOURCES_MAX_AGE_MS).catch(() => undefined);
    if (!s) return undefined;
    servers.add(name);
    for (const pane of objects(s.panes)) panes.add(paneKey({ server: name, pane: String(pane.pane_id) }));
  }
  return { panes, servers };
}

/** Job labels can use a capped, best-effort listing. Ending a process requires
 * every server and pane to answer, with fresh snapshots and no display caps. */
export async function paneOwners(mode: "display" | "complete" = "display",
  conductorPane?: (server: string, snapshot: Json) => Promise<Json | undefined>): Promise<Map<number, PaneRef>> {
  const owners = new Map<number, PaneRef>();
  const { terminalProvider } = await import("./terminal.js");
  const provider = terminalProvider();
  const complete = mode === "complete";
  const servers = complete ? await serversStrict() : (await recentServers()).slice(0, 8);
  for (const server of servers) {
    const name = String(server.session);
    const s = complete ? await snapshot(name) : await sharedSnapshot(name, RESOURCES_MAX_AGE_MS);
    if (complete && !Array.isArray(s.panes)) throw new Error("Missing pane list.");
    const conductor = await conductorPane?.(name, s);
    const workspaces = new Map(objects(s.workspaces).map(w => [String(w.workspace_id), typeof w.label === "string" ? w.label : undefined]));
    const panes = objects(s.panes);
    const lookup = async (pane: typeof panes[number]) => {
      if (complete && !pane.pane_id) throw new Error("Missing pane id.");
      const pending = provider.processes(name, String(pane.pane_id), complete);
      const processes = complete ? await pending : await pending.catch(() => undefined);
      const pids = processes ? [processes.shellPid, ...processes.foregroundPids].filter((pid): pid is number => pid !== undefined) : [];
      if (complete && (!processes?.shellPid || !processes.foregroundPids.length || pids.some(pid => !Number.isSafeInteger(pid) || pid <= 0)))
        throw new Error("Invalid pane processes.");
      const ref: PaneRef = { server: name, pane: String(pane.pane_id),
        ...(conductor && conductor.pane_id === pane.pane_id ? { conductor: true } : {}),
        ...(workspaces.get(String(pane.workspace_id)) ? { workspace: workspaces.get(String(pane.workspace_id)) } : {}),
        ...(typeof pane.agent === "string" ? { agent: pane.agent } : {}),
        ...(typeof pane.label === "string" && pane.label ? { label: pane.label } : {}) };
      for (const pid of pids) if (pid > 0) owners.set(pid, ref);
    };
    const limit = complete ? panes.length : Math.min(64, panes.length);
    for (let i = 0; i < limit; i += 64) await Promise.all(panes.slice(i, i + 64).map(lookup));
  }
  return owners;
}

export interface ResourceDeps {
  platform: NodeJS.Platform;
  now: () => number;
  home: () => string;
  processes: () => Promise<ProcessRow[]>;
  owners: () => Promise<Map<number, PaneRef>>;
  /** Every live pane and the servers listed, or undefined when the listing is incomplete (see `livePanes`). */
  panes: () => Promise<{ panes: Set<string>; servers: Set<string> } | undefined>;
  hardware?: () => Promise<ComputerHardware | undefined>;
  jobs?: JobSource;
  /** Named findings for this read from the numbers and the process table. */
  health?: (value: ComputerResources, rows: ProcessRow[]) => HealthFinding[];
  /** The agent budget for this read's memory and load. */
  budget?: (pressure: Pressure) => AgentBudget;
  /** The graphics cards as last read; must return at once. */
  gpus?: () => Gpu[] | undefined;
  /** The share of all cores in use since the reading before. */
  cpuBusy?: () => number | undefined;
}

export async function collectResources(deps: ResourceDeps): Promise<ComputerResources> {
  const [one, five, fifteen] = loadavg();
  const cores = cpus().length || 1;
  const platform = deps.platform;
  const registry = deps.jobs ?? new JobRegistry();
  const [memory, disk, battery, rows, registered, hardware, utilization] = await Promise.all([
    readMemory(platform),
    statfs(deps.home()).then(info => ({ path: "~", totalBytes: info.blocks * info.bsize, freeBytes: info.bavail * info.bsize })).catch(() => undefined),
    platform === "darwin" ? run("/usr/bin/pmset", ["-g", "batt"]).then(parsePmset).catch(() => undefined)
      : platform === "linux" ? linuxBattery() : Promise.resolve(undefined),
    deps.processes().catch(() => [] as ProcessRow[]),
    registry.list().catch(() => [] as TrackedJob[]),
    (deps.hardware ?? (() => computerHardware(platform)))().catch(() => undefined),
    cpuUtilization(platform),
  ]);
  // Pane pids cost one terminal call per pane: only when there is a job to name.
  const preliminary = heavyProcesses(rows, new Map(), registered);
  const gpus = deps.gpus?.();
  const owners = preliminary.length || registered.length || gpus?.some(gpu => gpu.jobs) ? await deps.owners().catch(() => new Map<number, PaneRef>()) : new Map<number, PaneRef>();
  // Resolve registered workers' process groups and pane names from the table,
  // so a detached job keeps the agent that owns it.
  const jobs = owners.size ? await registry.reconcile(rows, owners).catch(() => registered) : registered;
  const round = (n: number) => Math.round(n * 100) / 100;
  const busy = deps.cpuBusy?.();
  const value = {
    collectedAt: new Date(deps.now()).toISOString(), platform, uptimeSeconds: Math.round(uptime()),
    cpu: { cores, load1: round(one), load5: round(five), load15: round(fifteen), loadPerCore: round(one / cores), ...(utilization !== undefined ? { utilization } : {}), ...(busy !== undefined ? { busy } : {}) },
    memory, ...(disk ? { disk } : {}), ...(battery ? { battery } : {}), ...(hardware ? { hardware } : {}),
    heavy: owners.size || jobs.length ? heavyProcesses(rows, owners, jobs) : preliminary,
    ...(gpus ? { gpus: gpusWithPanes(gpus, rows, owners, jobs) } : {}),
  };
  const pressureNow: Pressure = { totalBytes: memory.totalBytes, load1: one, cores, utilization,
    ...(memory.availablePercent !== undefined ? { availableBytes: Math.round(memory.totalBytes * memory.availablePercent / 100) } : {}) };
  const budget = deps.budget ? (() => { try { return deps.budget!(pressureNow); } catch { return undefined; } })() : undefined;
  const result: ComputerResources = { ...value, ...assess(value), ...(budget ? { budget } : {}) };
  const check = deps.health;
  if (!check) return result;
  const health = (() => { try { return check(result, rows); } catch { return undefined; } })();
  return health ? { ...result, health } : result;
}

/** One collection at a time, reused for `RESOURCES_MAX_AGE_MS`. */
export class ResourceMonitor {
  private cached?: { at: number; value: ComputerResources };
  private pending?: { at: number; generation: number; promise: Promise<ComputerResources>; reject: (error: Error) => void };
  private generation = 0;
  private readonly deps: ResourceDeps;
  private readonly registry: JobSource;
  private readonly hour: ResourceHistory;
  private readonly hourCpu: CpuMeter;
  private readonly cpu: CpuMeter;
  private readonly gpus?: GpuMonitor;
  constructor(deps: Partial<ResourceDeps> & { primaryStore?: string; cards?: GpuMonitor } = {}, private maxAgeMs = RESOURCES_MAX_AGE_MS) {
    this.registry = deps.jobs ?? new JobRegistry();
    const now = deps.now ?? Date.now;
    this.hour = new ResourceHistory(now); this.hourCpu = new CpuMeter(now); this.cpu = new CpuMeter(now);
    this.gpus = process.env.PHREN_HEALTH_PROBES === "off" ? undefined : deps.cards ?? new GpuMonitor();
    const health = new MachineHealth(process.env.PHREN_HEALTH_PROBES === "off" ? undefined : new PlatformProbes(), deps.primaryStore);
    this.deps = { platform: process.platform, now: Date.now, home: homeDir, processes: processTable, owners: paneOwners, panes: livePanes,
      health: (value, rows) => health.assess(value, rows, this.deps.now()), budget: pressure => agentBudget(pressure, this.deps.now()),
      gpus: () => this.gpus?.current(), cpuBusy: () => this.cpu.busy(), ...deps, jobs: this.registry };
  }
  /** Notes one point of the last hour, once a minute (server.ts). */
  async note(): Promise<void> {
    this.cpu.renew(HISTORY_EVERY_MS / 2);
    const cpu = this.hourCpu.busy();
    const memory = await readMemory(this.deps.platform).catch(() => undefined);
    const at = this.deps.now();
    this.hour.add({ cpu, memory: memory?.availablePercent === undefined ? undefined : 1 - memory.availablePercent / 100 });
    // The cards follow when they are read: a driver that hangs must not cost the processor its line.
    void this.gpus?.refresh().then(() => this.hour.addGpus(at, this.deps.gpus?.()));
  }
  /** A reading for someone who looks at it, not for the Hook's own checks. */
  watched(): Promise<ComputerResources> { this.gpus?.watch(); return this.read(); }
  history(): ResourceHistoryAnswer { return this.hour.answer(); }
  private retire(entry: { generation: number; reject: (error: Error) => void }): void {
    if (this.pending !== entry) return;
    this.pending = undefined;
    // Bumped so a retired probe can never publish its late answer.
    if (this.generation === entry.generation) this.generation++;
    entry.reject(new Error("Resource collection stalled; retry."));
  }
  async read(): Promise<ComputerResources> {
    if (this.cached && this.deps.now() - this.cached.at < this.maxAgeMs) return this.cached.value;
    if (this.pending) {
      if (Date.now() - this.pending.at < RESOURCES_RETIRE_MS) return this.pending.promise;
      // Too old to answer: unblock its waiters and start a fresh probe.
      this.retire(this.pending);
    }
    const generation = ++this.generation;
    const started = Date.now();
    let entry: { at: number; generation: number; promise: Promise<ComputerResources>; reject: (error: Error) => void } | undefined;
    let rejectStalled!: (error: Error) => void;
    const stalled = new Promise<never>((_, reject) => { rejectStalled = reject; });
    let timer: NodeJS.Timeout | undefined;
    const result = collectResources(this.deps).then(value => {
      if (this.generation === generation) this.cached = { at: this.deps.now(), value };
      return value;
    }).finally(() => {
      clearTimeout(timer);
      if (this.pending === entry) this.pending = undefined;
    });
    const promise = Promise.race([result, stalled]);
    entry = { at: started, generation, promise, reject: rejectStalled };
    this.pending = entry;
    timer = setTimeout(() => this.retire(entry!), RESOURCES_RETIRE_MS);
    timer.unref();
    return promise;
  }
  /**
   * End only the registered process groups whose owning pane is gone. The
   * registry (job-registry.ts) does the safety checks; a failed pane read ends
   * nothing. Never the Hook's own service, never an owner's session, never an
   * unregistered process.
   */
  async cleanupJobs(): Promise<CleanupReport> {
    const rows = await this.deps.processes().catch(() => [] as ProcessRow[]);
    const owners = await this.deps.owners().catch(() => new Map<number, PaneRef>());
    // Gone means absent from a complete listing of every server's panes; the
    // owners map skips panes whose process read failed, so it can't say that.
    const live = await this.deps.panes().catch(() => undefined);
    const report = await this.registry.cleanup(rows, live?.panes ?? new Set<string>(),
      { owners, panesKnown: live !== undefined, ...(live ? { servers: live.servers } : {}) });
    this.cached = undefined;
    return report;
  }
}
