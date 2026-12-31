import { createReadStream, existsSync } from "node:fs";
import { readdir, readFile, readlink } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { execProbe } from "./probe-processes.js";

/**
 * The graphics cards behind `resources.gpus`: how busy, how full, how warm and
 * which programs hold memory on them. Read in the background and served from
 * memory, so a driver that hangs never holds up a resources read.
 *
 * AMD on Linux comes from sysfs, with the programs from /proc/<pid>/fdinfo.
 * NVIDIA comes from nvidia-smi on Linux, on Windows and in Linux inside
 * Windows. A Mac's graphics come from ioreg. None of it needs extra rights; a
 * program of another user is left out.
 *
 * A card that is powered down is reported `asleep` from its runtime status
 * alone: asking the driver, as nvidia-smi does, would wake it and cost a
 * laptop its battery. Windows does not tell, so a laptop there is asked only
 * while someone looks at its numbers.
 */

export const GPU_REFRESH_MS = 10_000;
/** Numbers older than this are withheld; the card is then `silent`. */
export const GPU_STALE_MS = 90_000;
/** Which program holds which card changes slowly and costs a walk over /proc. */
export const GPU_JOBS_MS = 30_000;
/** How long one look at the numbers counts as watching them. */
export const GPU_WATCHED_MS = 60_000;
/** Phones refuse a resources frame over 16 KB, so the list is bounded. */
export const GPU_LIMIT = 8, GPU_JOBS_PER_CARD = 3, GPU_JOBS_LIMIT = 12;
/** gpu_busy_percent is the state of one moment: this many are averaged. */
const SAMPLES = 10, SAMPLE_EVERY_MS = 150;
/** Every desktop program holds a little; a job holds more. */
const JOB_BYTES = 64 * 1024 ** 2;
const MIB = 1024 ** 2;
const WSL_SMI = "/usr/lib/wsl/lib/nvidia-smi";

export interface GpuJob { name: string; pid: number; memoryBytes: number }
export interface Gpu {
  /** The PCI slot, or the position where there is none. */
  id: string;
  name: string;
  /** Shares the computer's memory. */
  integrated?: true;
  /** `asleep`: powered down and left so. `silent`: the driver did not answer. Absent when the numbers are current. */
  state?: "asleep" | "silent";
  busyPercent?: number;
  memoryUsedBytes?: number;
  memoryTotalBytes?: number;
  temperatureC?: number;
  /** Programs holding memory on the card, the largest first. */
  jobs?: GpuJob[];
}

export interface GpuDeps {
  platform: NodeJS.Platform;
  now: () => number;
  /** A small file's text, or undefined. */
  text: (file: string) => Promise<string | undefined>;
  /** A directory's names; empty when it is missing. */
  list: (dir: string) => Promise<string[]>;
  link: (file: string) => Promise<string | undefined>;
  exists: (file: string) => boolean;
  run: (file: string, args: string[]) => Promise<string>;
  wait: (ms: number) => Promise<unknown>;
  /** The marketing name of a PCI device, e.g. from pci.ids. */
  pciName: (vendor: string, device: string) => Promise<string | undefined>;
}

const number = (text: string | undefined): number | undefined => {
  const trimmed = text?.trim();
  return trimmed && Number.isFinite(Number(trimmed)) ? Number(trimmed) : undefined;
};
const clean = (name: string) => name.replace(/\s+/g, " ").trim().slice(0, 60);
const silent = ({ id, name, integrated }: Gpu): Gpu => ({ id, name, ...(integrated ? { integrated } : {}), state: "silent" });
const defined = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

/** "Navi 48 [Radeon AI PRO R9700]" → "Radeon AI PRO R9700". */
export const marketingName = (entry: string): string => clean(/\[([^\]]+)\]/.exec(entry)?.[1] ?? entry);

/** nvidia-smi writes `00000000:01:00.0`, sysfs `0000:01:00.0`. */
export const pciSlot = (bus: string): string => bus.trim().toLowerCase().replace(/^[0-9a-f]{4}([0-9a-f]{4}:)/, "$1");

const SMI_CARDS = ["pci.bus_id", "name", "utilization.gpu", "memory.used", "memory.total", "temperature.gpu"];
const SMI_JOBS = ["gpu_bus_id", "pid", "used_gpu_memory", "process_name"];
const smiArgs = (kind: "gpu" | "compute-apps", fields: string[], slots: string[]) =>
  [`--query-${kind}=${fields.join(",")}`, "--format=csv,noheader,nounits", ...(slots.length ? ["-i", slots.join(",")] : [])];

/** nvidia-smi's cards. A number the card does not give reads "[N/A]" and is left out. */
export function parseSmiCards(csv: string): Gpu[] {
  return csv.split("\n").filter(line => line.trim()).flatMap(line => {
    const [bus, name, busy, used, total, temperature] = line.split(",").map(s => s.trim());
    if (!name || temperature === undefined) return [];
    const mib = (text: string) => { const n = number(text); return n === undefined ? undefined : n * MIB; };
    return [defined<Gpu>({ id: pciSlot(bus), name: clean(name.replace(/^NVIDIA\s+/, "")), busyPercent: number(busy),
      memoryUsedBytes: mib(used), memoryTotalBytes: mib(total), temperatureC: number(temperature) })];
  });
}

/** nvidia-smi's computing programs by card. Inside Windows it lists none. */
export function parseSmiJobs(csv: string): Map<string, GpuJob[]> {
  const jobs = new Map<string, GpuJob[]>();
  for (const line of csv.split("\n")) {
    // The name comes last: it may hold a comma.
    const match = /^\s*([0-9A-Fa-f:.]+)\s*,\s*(\d+)\s*,\s*([^,]+),\s*(.+)$/.exec(line);
    if (!match) continue;
    const slot = pciSlot(match[1]);
    // Some drivers give the whole command line: keep the program alone.
    const program = /^.*?\.exe(?=\s|$)/i.exec(match[4])?.[0] ?? match[4].split(/\s/)[0];
    const name = clean(program.split(/[\\/]/).pop() ?? "").replace(/^\[.*/, "") || "program";
    jobs.set(slot, [...jobs.get(slot) ?? [], { name, pid: Number(match[2]), memoryBytes: (number(match[3]) ?? 0) * MIB }]);
  }
  return jobs;
}

/** One `/proc/<pid>/fdinfo/<fd>` of a graphics file: whose memory, on which card, how much. */
export function parseFdinfo(text: string): { slot: string; client: string; bytes: number } | undefined {
  const field = (name: string) => new RegExp(`^${name}:\\s*(.+)$`, "m").exec(text)?.[1].trim();
  const slot = field("drm-pdev"), client = field("drm-client-id");
  const memory = /^(\d+)(?:\s*(KiB|MiB))?$/.exec(field("drm-resident-vram") ?? field("drm-memory-vram") ?? "");
  if (!slot || !client || !memory) return undefined;
  return { slot, client, bytes: Number(memory[1]) * (memory[2] === "MiB" ? MIB : memory[2] === "KiB" ? 1024 : 1) };
}

/** "blender", or the script an interpreter runs ("train.py"). Never its arguments, which can hold anything. */
export function jobName(comm: string, cmdline: string): string {
  const argv = cmdline.split("\0");
  // A program that rewrites its title puts its arguments in the first part, so anything with a space is not trusted.
  const program = argv[0] && !/\s/.test(argv[0]) ? path.basename(argv[0]) : comm.trim();
  if (/^(python|node|ruby|perl)[\d.]*$/.test(program)) {
    const at = argv.findIndex((arg, index) => index > 0 && !arg.startsWith("-"));
    const script = at > 0 && !/^(-c|-e|-p|--eval|--print)$/.test(argv[at - 1]) ? argv[at] : undefined;
    if (script && /^\S+\.(py|m?js|cjs|ts|rb|pl)$/.test(script)) return clean(path.basename(script));
  }
  return clean(program);
}

/** `ioreg -r -d 1 -w 0 -c IOAccelerator`: the driver's own statistics. */
export function parseIoreg(text: string): Gpu[] {
  return text.split(/^\+-o /m).slice(1).flatMap((block, index) => {
    const statistics = /"PerformanceStatistics"\s*=\s*\{([^}]*)\}/.exec(block)?.[1];
    const model = /"model"\s*=\s*(?:<)?"([^"]+)"/.exec(block)?.[1];
    if (!statistics || !model) return [];
    const value = (key: string) => number(new RegExp(`"${key}"=(\\d+)`).exec(statistics)?.[1]);
    const shared = value("In use system memory");
    return [defined<Gpu>({ id: String(index), name: clean(model.replace(/^Apple\s+/, "")), ...(shared !== undefined ? { integrated: true as const } : {}),
      busyPercent: value("Device Utilization %"), memoryUsedBytes: shared ?? value("vramUsedBytes") })];
  });
}

const DRM = "/sys/class/drm", NVIDIA = "/sys/bus/pci/drivers/nvidia";
const SLOT = /^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.\d$/;

async function amdCards(deps: GpuDeps): Promise<Gpu[]> {
  const nodes = (await deps.list(DRM)).filter(name => /^card\d+$/.test(name));
  const cards = await Promise.all(nodes.map(async (node): Promise<Gpu | undefined> => {
    const dir = `${DRM}/${node}/device`;
    const uevent = await deps.text(`${dir}/uevent`) ?? "";
    const slot = /^PCI_SLOT_NAME=(.+)$/m.exec(uevent)?.[1];
    if (!slot || !/^DRIVER=amdgpu$/m.test(uevent)) return undefined;
    const [vendor, device] = /^PCI_ID=(.+)$/m.exec(uevent)?.[1].toLowerCase().split(":") ?? [];
    const found = await deps.pciName(vendor ?? "", device ?? "");
    const base: Gpu = { id: slot, name: found ? marketingName(found) : "AMD graphics" };
    if ((await deps.text(`${dir}/power/runtime_status`))?.trim() === "suspended") return { ...base, state: "asleep" };
    const read = async (name: string) => number(await deps.text(`${dir}/${name}`));
    // Only a card with memory of its own names who made it.
    const integrated = await deps.text(`${dir}/mem_info_vram_vendor`) === undefined && await deps.text(`${dir}/board_info`) === undefined;
    const samples: number[] = [];
    for (let i = 0; i < SAMPLES; i++) {
      if (i) await deps.wait(SAMPLE_EVERY_MS);
      const busy = await read("gpu_busy_percent");
      if (busy === undefined) break;
      samples.push(busy);
    }
    const sensor = (await deps.list(`${dir}/hwmon`))[0];
    // One at a time: a card that hangs then holds one of Node's four file threads, not three.
    const used = await read("mem_info_vram_used"), total = await read("mem_info_vram_total");
    const heat = sensor ? await read(`hwmon/${sensor}/temp1_input`) : undefined;
    return defined<Gpu>({ ...base, ...(integrated ? { integrated: true as const } : {}),
      busyPercent: samples.length ? Math.round(samples.reduce((a, b) => a + b, 0) / samples.length) : undefined,
      memoryUsedBytes: used, memoryTotalBytes: total, temperatureC: heat === undefined ? undefined : Math.round(heat / 1000) });
  }));
  return cards.filter((card): card is Gpu => card !== undefined);
}

/** The programs on AMD cards, by card. One pause every 32 processes keeps the Hook answering meanwhile. */
export async function fdinfoJobs(deps: Pick<GpuDeps, "list" | "link" | "text" | "wait">): Promise<Map<string, GpuJob[]>> {
  const jobs = new Map<string, GpuJob[]>();
  const pids = (await deps.list("/proc")).filter(name => /^\d+$/.test(name));
  for (const [index, pid] of pids.entries()) {
    if (index % 32 === 31) await deps.wait(1);
    const held = new Map<string, number>(), clients = new Set<string>();
    for (const fd of await deps.list(`/proc/${pid}/fd`)) {
      if (!(await deps.link(`/proc/${pid}/fd/${fd}`))?.startsWith("/dev/dri/")) continue;
      const info = parseFdinfo(await deps.text(`/proc/${pid}/fdinfo/${fd}`) ?? "");
      // Copies of one file share a client and would count twice.
      if (!info || clients.has(`${info.slot} ${info.client}`)) continue;
      clients.add(`${info.slot} ${info.client}`);
      held.set(info.slot, (held.get(info.slot) ?? 0) + info.bytes);
    }
    const large = [...held].filter(([, bytes]) => bytes >= JOB_BYTES);
    if (!large.length) continue;
    const name = jobName(await deps.text(`/proc/${pid}/comm`) ?? "", await deps.text(`/proc/${pid}/cmdline`) ?? "") || "program";
    for (const [slot, memoryBytes] of large) jobs.set(slot, [...jobs.get(slot) ?? [], { name, pid: Number(pid), memoryBytes }]);
  }
  return jobs;
}

async function nvidiaName(deps: GpuDeps, slot: string): Promise<string> {
  const model = /^Model:\s*(.+)$/m.exec(await deps.text(`/proc/driver/nvidia/gpus/${slot}/information`) ?? "")?.[1];
  return clean((model ?? "NVIDIA graphics").replace(/^NVIDIA\s+(?=GeForce|RTX|Quadro|Tesla)/, ""));
}

async function nvidiaCards(deps: GpuDeps, withJobs: boolean): Promise<Reading> {
  const slots = deps.platform === "linux" ? (await deps.list(NVIDIA)).filter(name => SLOT.test(name)) : [];
  const inWindows = deps.platform === "linux" && !slots.length && deps.exists(WSL_SMI);
  if (deps.platform === "linux" && !slots.length && !inWindows) return { cards: [] };
  const asleep: Gpu[] = [], awake: string[] = [];
  for (const slot of slots) {
    if ((await deps.text(`/sys/bus/pci/devices/${slot}/power/runtime_status`))?.trim() !== "suspended") { awake.push(slot); continue; }
    asleep.push({ id: slot, name: await nvidiaName(deps, slot), state: "asleep" });
  }
  if (slots.length && !awake.length) return { cards: asleep };
  // Name the awake ones only when another sleeps; the plain question is the one every driver knows.
  const only = asleep.length ? awake : [];
  const smi = inWindows ? WSL_SMI : "nvidia-smi";
  const cards = parseSmiCards(await deps.run(smi, smiArgs("gpu", SMI_CARDS, only)));
  const jobs = withJobs && !inWindows ? await deps.run(smi, smiArgs("compute-apps", SMI_JOBS, only)).then(parseSmiJobs, () => undefined) : undefined;
  // The process table names a script by its file, where the driver says only "python".
  if (deps.platform === "linux") for (const job of [...jobs?.values() ?? []].flat()) {
    job.name = jobName(await deps.text(`/proc/${job.pid}/comm`) ?? "", await deps.text(`/proc/${job.pid}/cmdline`) ?? "") || job.name;
  }
  return { cards: [...cards, ...asleep], ...(jobs ? { jobs } : {}) };
}

/** pci.ids is about 1.5 MB: read line by line until the device, once per device. */
const pciNames = new Map<string, Promise<string | undefined>>();
function pciName(vendor: string, device: string): Promise<string | undefined> {
  const key = `${vendor}:${device}`;
  let found = pciNames.get(key);
  if (!found) pciNames.set(key, found = findPciName(vendor, device));
  return found;
}
async function findPciName(vendor: string, device: string): Promise<string | undefined> {
  const file = ["/usr/share/hwdata/pci.ids", "/usr/share/misc/pci.ids"].find(existsSync);
  if (!file) return undefined;
  const input = createReadStream(file, "utf8");
  try { return await lookupPciName(createInterface({ input, crlfDelay: Infinity }), vendor, device); }
  catch { return undefined; }
  finally { input.destroy(); }
}
/** Device numbers repeat between vendors, so only the vendor's own block counts. */
export async function lookupPciName(lines: AsyncIterable<string> | Iterable<string>, vendor: string, device: string): Promise<string | undefined> {
  let inside = false;
  for await (const line of lines) {
    if (/^[0-9a-f]{4}\s/.test(line)) {
      if (inside) return undefined;
      inside = line.startsWith(`${vendor} `);
    } else if (inside && line.startsWith(`\t${device} `)) return line.slice(device.length + 1).trim();
  }
  return undefined;
}

const defaultDeps: GpuDeps = {
  platform: process.platform, now: Date.now,
  text: file => readFile(file, "utf8").catch(() => undefined),
  list: dir => readdir(dir).catch(() => []),
  link: file => readlink(file).catch(() => undefined),
  exists: existsSync,
  run: async (file, args) => (await execProbe(file, args, { timeout: 8_000, killSignal: "SIGKILL", maxBuffer: MIB, env: { ...process.env, LC_ALL: "C" } })).stdout,
  wait: delay,
  pciName,
};

type Kind = "amd" | "nvidia" | "mac";
interface Reading { cards: Gpu[]; jobs?: Map<string, GpuJob[]> }
interface Source {
  last?: { at: number; cards: Gpu[] };
  jobs: { at: number; byCard: Map<string, GpuJob[]> };
  pending?: Promise<void>;
  triedAt: number;
}

export class GpuMonitor {
  /** Each kind of card is read by itself: a broken driver never hides another maker's card. */
  private readonly sources = new Map<Kind, Source>();
  private watchedAt = -Infinity;
  private readonly deps: GpuDeps;
  constructor(deps: Partial<GpuDeps> = {}) {
    this.deps = { ...defaultDeps, ...deps };
    const kinds: Partial<Record<NodeJS.Platform, Kind[]>> = { darwin: ["mac"], linux: ["amd", "nvidia"], win32: ["nvidia"] };
    for (const kind of kinds[this.deps.platform] ?? []) this.sources.set(kind, { jobs: { at: -Infinity, byCard: new Map() }, triedAt: -Infinity });
  }

  /** Someone is looking at this computer's numbers now. */
  watch(): void { this.watchedAt = this.deps.now(); }

  /** What is known now, at once; starts a new reading when one is due.
   * Undefined until the first reading has ended. */
  current(): Gpu[] | undefined {
    void this.refresh();
    const sources = [...this.sources.values()];
    const cards = sources.flatMap(source => {
      if (!source.last) return [];
      // Old numbers are not passed on as new ones.
      if (this.deps.now() - source.last.at > GPU_STALE_MS) return source.last.cards.map(silent);
      return source.last.cards.map(card => {
        const jobs = card.state ? undefined : source.jobs.byCard.get(card.id);
        return jobs?.length ? { ...card, jobs } : card;
      });
    });
    // No cards is an answer only once every driver has given one.
    if (!cards.length && sources.some(source => !source.last)) return undefined;
    let room = GPU_JOBS_LIMIT;
    // Real cards first, each kind in slot order.
    return cards
      .sort((a, b) => Number(a.integrated ?? false) - Number(b.integrated ?? false) || a.id.localeCompare(b.id))
      .slice(0, GPU_LIMIT)
      .map(({ jobs: all, ...card }) => {
        const jobs = [...all ?? []].sort((a, b) => b.memoryBytes - a.memoryBytes).slice(0, Math.min(GPU_JOBS_PER_CARD, room));
        room -= jobs.length;
        return jobs.length ? { ...card, jobs } : card;
      });
  }

  /** One reading of a kind at a time: a driver that hangs is not asked again on top. */
  async refresh(): Promise<void> {
    const now = this.deps.now();
    await Promise.all([...this.sources].map(([kind, source]) => {
      if (source.pending || now - source.triedAt < GPU_REFRESH_MS) return source.pending;
      source.triedAt = now;
      return source.pending = this.collect(kind, source).catch(() => {}).finally(() => { source.pending = undefined; });
    }));
  }

  private async collect(kind: Kind, source: Source): Promise<void> {
    if (kind === "nvidia" && await this.leaveAlone()) { source.last = undefined; return; }
    const jobsDue = this.deps.now() - source.jobs.at >= GPU_JOBS_MS;
    const { cards, jobs } = await this.read(kind, jobsDue, source.last !== undefined);
    source.last = { at: this.deps.now(), cards };
    if (jobsDue) source.jobs = { at: this.deps.now(), byCard: jobs ?? new Map() };
  }

  private async read(kind: Kind, jobsDue: boolean, known: boolean): Promise<Reading> {
    if (kind === "mac") return { cards: parseIoreg(await this.deps.run("/usr/sbin/ioreg", ["-r", "-d", "1", "-w", "0", "-c", "IOAccelerator"])) };
    if (kind === "amd") {
      const cards = await amdCards(this.deps);
      return { cards, ...(jobsDue && cards.some(card => !card.state) ? { jobs: await fdinfoJobs(this.deps) } : {}) };
    }
    try { return await nvidiaCards(this.deps, jobsDue); }
    catch (error) {
      // No driver at all is an answer: no such card. Any other failure keeps the last reading until it is too old.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { cards: [] };
      if (known) throw error;
      const slots = this.deps.platform === "linux" ? (await this.deps.list(NVIDIA)).filter(name => SLOT.test(name)) : [];
      if (!slots.length) throw error;
      return { cards: await Promise.all(slots.map(async slot => ({ id: slot, name: await nvidiaName(this.deps, slot), state: "silent" as const }))) };
    }
  }

  /** Windows does not say whether a card sleeps, and asking could wake it. A
   * computer that may run on a battery is therefore asked only while someone looks. */
  private async leaveAlone(): Promise<boolean> {
    const { platform, now, list, exists } = this.deps;
    if (now() - this.watchedAt <= GPU_WATCHED_MS) return false;
    if (platform === "win32") return true;
    return !(await list(NVIDIA)).some(name => SLOT.test(name)) && exists(WSL_SMI) && (await list("/sys/class/power_supply")).some(name => name.startsWith("BAT"));
  }
}
