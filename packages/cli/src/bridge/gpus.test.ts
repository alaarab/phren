import { describe, expect, it } from "vitest";
import { fdinfoJobs, GPU_REFRESH_MS, GPU_STALE_MS, type GpuDeps, GpuMonitor, jobName, lookupPciName, marketingName, parseFdinfo, parseIoreg, parseSmiCards, parseSmiJobs } from "./gpus.js";

const DRM = "/sys/class/drm", NV = "/sys/bus/pci/drivers/nvidia";

/** A computer made of files. A value that is a list is read one step further each time. */
function machine(files: Record<string, string | string[]>, extra: Partial<GpuDeps> = {}) {
  const reads = new Map<string, number>();
  const commands: string[][] = [];
  const deps: Partial<GpuDeps> = {
    platform: "linux", now: () => 0, wait: async () => {}, exists: file => file in files,
    text: async file => {
      const value = files[file];
      if (!Array.isArray(value)) return value;
      const at = reads.get(file) ?? 0; reads.set(file, at + 1);
      return value[at % value.length];
    },
    list: async dir => [...new Set(Object.keys(files).filter(f => f.startsWith(`${dir}/`)).map(f => f.slice(dir.length + 1).split("/")[0]))],
    link: async file => { const value = files[file]; return typeof value === "string" && value.startsWith("->") ? value.slice(2) : undefined; },
    pciName: async (_vendor, device) => ({ "7551": "Navi 48 [Radeon AI PRO R9700]", "13c0": "Granite Ridge [Radeon 610M]" })[device],
    run: async (file, args) => { commands.push([file, ...args]); throw Object.assign(new Error("missing"), { code: "ENOENT" }); },
    ...extra,
  };
  return { deps, commands };
}
const amd = (card: string, slot: string, device: string, values: Record<string, string | string[]>): Record<string, string | string[]> => ({
  [`${DRM}/${card}/device/uevent`]: `DRIVER=amdgpu\nPCI_CLASS=30000\nPCI_ID=1002:${device}\nPCI_SLOT_NAME=${slot}\n`,
  [`${DRM}/${card}/device/power/runtime_status`]: "active\n",
  ...Object.fromEntries(Object.entries(values).map(([k, v]) => [`${DRM}/${card}/device/${k}`, v])),
});
const read = async (deps: Partial<GpuDeps>) => { const monitor = new GpuMonitor(deps); await monitor.refresh(); return monitor.current(); };

// Recorded from two cards and a processor's own graphics.
const workstation = {
  ...amd("card0", "0000:07:00.0", "7551", { gpu_busy_percent: ["42\n", "99\n", "23\n", "56\n"], mem_info_vram_used: "28732932096\n",
    mem_info_vram_total: "34208743424\n", mem_info_vram_vendor: "samsung\n", board_info: "type : cem\n", "hwmon/hwmon3/temp1_input": "60000\n" }),
  ...amd("card1", "0000:03:00.0", "7551", { gpu_busy_percent: "0\n", mem_info_vram_used: "1728307200\n",
    mem_info_vram_total: "34208743424\n", mem_info_vram_vendor: "samsung\n", board_info: "type : cem\n", "hwmon/hwmon2/temp1_input": "45000\n" }),
  ...amd("card2", "0000:7e:00.0", "13c0", { gpu_busy_percent: "0\n", mem_info_vram_used: "18317312\n", mem_info_vram_total: "2147483648\n",
    "hwmon/hwmon4/temp1_input": "49000\n" }),
  [`${DRM}/card0-DP-1/status`]: "connected\n",
};
const fdinfo = (slot: string, client: number, kib: number) =>
  `pos:\t0\nflags:\t02100002\ndrm-driver:\tamdgpu\ndrm-client-id:\t${client}\ndrm-pdev:\t${slot}\ndrm-total-vram:\t26186116 KiB\ndrm-resident-vram:\t${kib} KiB\ndrm-memory-vram:\t${kib} KiB\n`;

describe("graphics cards", () => {
  it("averages AMD cards over several samples and puts a processor's own graphics last", async () => {
    const cards = await read(machine(workstation).deps);
    expect(cards).toEqual([
      { id: "0000:03:00.0", name: "Radeon AI PRO R9700", busyPercent: 0, memoryUsedBytes: 1728307200, memoryTotalBytes: 34208743424, temperatureC: 45 },
      // 42, 99, 23, 56, 42, 99, 23, 56, 42, 99
      { id: "0000:07:00.0", name: "Radeon AI PRO R9700", busyPercent: 58, memoryUsedBytes: 28732932096, memoryTotalBytes: 34208743424, temperatureC: 60 },
      { id: "0000:7e:00.0", name: "Radeon 610M", integrated: true, busyPercent: 0, memoryUsedBytes: 18317312, memoryTotalBytes: 2147483648, temperatureC: 49 },
    ]);
  });

  it("names the programs on an AMD card and counts a shared file once", async () => {
    const { deps } = machine({ ...workstation,
      "/proc/100/comm": "python\n", "/proc/100/cmdline": "/venv/bin/python3.13\0-B\0/work/secret-project/train.py\0--token\0abc\0",
      "/proc/100/fd/4": "->/dev/dri/renderD128", "/proc/100/fdinfo/4": fdinfo("0000:07:00.0", 7, 17_369_648),
      "/proc/100/fd/5": "->/dev/dri/renderD128", "/proc/100/fdinfo/5": fdinfo("0000:07:00.0", 7, 17_369_648),
      "/proc/100/fd/6": "->/dev/dri/renderD129", "/proc/100/fdinfo/6": fdinfo("0000:03:00.0", 8, 36),
      "/proc/200/comm": "blender\n", "/proc/200/cmdline": "/opt/blender/blender\0-b\0scene.blend\0",
      "/proc/200/fd/9": "->/dev/dri/renderD128", "/proc/200/fdinfo/9": fdinfo("0000:07:00.0", 9, 2_097_152),
      "/proc/300/fd/1": "->/dev/null", "/proc/300/comm": "sh\n" });
    const cards = await read(deps);
    expect(cards?.find(c => c.id === "0000:07:00.0")?.jobs).toEqual([
      { name: "train.py", pid: 100, memoryBytes: 17_369_648 * 1024 }, { name: "blender", pid: 200, memoryBytes: 2 * 1024 ** 3 }]);
    // 36 KiB is an open file, not a job.
    expect(cards?.find(c => c.id === "0000:03:00.0")?.jobs).toBeUndefined();
    expect(JSON.stringify(cards)).not.toMatch(/token|secret-project/);
  });

  it("leaves a sleeping NVIDIA card asleep: the driver is never asked", async () => {
    const { deps, commands } = machine({ [`${NV}/0000:01:00.0/uevent`]: "", [`${NV}/bind`]: "", [`${NV}/module/x`]: "",
      "/sys/bus/pci/devices/0000:01:00.0/power/runtime_status": "suspended\n",
      "/proc/driver/nvidia/gpus/0000:01:00.0/information": "Model: \t\t NVIDIA GeForce RTX 4060 Laptop GPU\nIRQ:   \t\t 142\n" });
    expect(await read(deps)).toEqual([{ id: "0000:01:00.0", name: "GeForce RTX 4060 Laptop GPU", state: "asleep" }]);
    expect(commands).toEqual([]);
  });

  it("leaves a sleeping AMD card asleep", async () => {
    const files = { ...workstation, [`${DRM}/card0/device/power/runtime_status`]: "suspended\n" };
    const card = (await read(machine(files).deps))?.find(c => c.id === "0000:07:00.0");
    expect(card).toEqual({ id: "0000:07:00.0", name: "Radeon AI PRO R9700", state: "asleep" });
  });

  it("asks only the awake NVIDIA card when another sleeps", async () => {
    const { deps } = machine({ [`${NV}/0000:01:00.0/uevent`]: "", [`${NV}/0000:02:00.0/uevent`]: "",
      "/sys/bus/pci/devices/0000:01:00.0/power/runtime_status": "suspended\n", "/sys/bus/pci/devices/0000:02:00.0/power/runtime_status": "active\n" });
    const asked: string[][] = [];
    const cards = await read({ ...deps, run: async (_file, args) => { asked.push(args); return args[0].startsWith("--query-gpu") ? "00000000:02:00.0, NVIDIA RTX A2000, 5, 100, 6144, 40\n" : ""; } });
    expect(asked.map(a => a.slice(-2))).toEqual([["-i", "0000:02:00.0"], ["-i", "0000:02:00.0"]]);
    expect(cards?.map(c => [c.id, c.state])).toEqual([["0000:01:00.0", "asleep"], ["0000:02:00.0", undefined]]);
  });

  it("reads NVIDIA through Windows from Linux inside it", async () => {
    const { deps } = machine({ "/usr/lib/wsl/lib/nvidia-smi": "" });
    const asked: string[] = [];
    // Recorded.
    const cards = await read({ ...deps, run: async file => { asked.push(file); return "00000000:01:00.0, NVIDIA GeForce RTX 3080, 6, 1202, 10240, 43\n"; } });
    expect(asked).toEqual(["/usr/lib/wsl/lib/nvidia-smi"]);
    expect(cards).toEqual([{ id: "0000:01:00.0", name: "GeForce RTX 3080", busyPercent: 6, memoryUsedBytes: 1202 * 1024 ** 2, memoryTotalBytes: 10 * 1024 ** 3, temperatureC: 43 }]);
  });

  it("reads what nvidia-smi leaves out as unknown, not as zero", () => {
    expect(parseSmiCards("00000000:01:00.0, NVIDIA T400, [N/A], [N/A], [N/A], 51\n\n")).toEqual([{ id: "0000:01:00.0", name: "T400", temperatureC: 51 }]);
    expect(parseSmiCards("No devices were found\n")).toEqual([]);
    expect(parseSmiJobs("00000000:01:00.0, 4242, 5120, C:\\tools\\render, final.exe\n00000000:01:00.0, 7, [N/A], /usr/bin/ollama\n").get("0000:01:00.0"))
      .toEqual([{ name: "render, final.exe", pid: 4242, memoryBytes: 5 * 1024 ** 3 }, { name: "ollama", pid: 7, memoryBytes: 0 }]);
  });

  it("has no cards without a driver, and nothing to say before the first reading", async () => {
    const monitor = new GpuMonitor(machine({}).deps);
    expect(monitor.current()).toBeUndefined();
    await monitor.refresh();
    expect(monitor.current()).toEqual([]);
    const windows = new GpuMonitor({ ...machine({}).deps, platform: "win32" });
    windows.watch();
    await windows.refresh();
    expect(windows.current()).toEqual([]);
  });

  it("answers at once while the driver hangs, asks it once, and withholds old numbers", async () => {
    let now = 0, asked = 0, hang = false;
    const { deps } = machine({ [`${NV}/0000:01:00.0/uevent`]: "" });
    const monitor = new GpuMonitor({ ...deps, now: () => now, run: async (_file, args) => {
      if (args[0].startsWith("--query-gpu")) asked++;
      if (hang) return new Promise(() => {});
      return args[0].startsWith("--query-gpu") ? "00000000:01:00.0, NVIDIA RTX A2000, 5, 100, 6144, 40\n" : "";
    } });
    await monitor.refresh();
    expect(monitor.current()?.[0].busyPercent).toBe(5);
    hang = true;
    for (now = GPU_REFRESH_MS; now <= GPU_STALE_MS; now += GPU_REFRESH_MS) {
      expect(monitor.current()?.[0].busyPercent).toBe(5);
      await new Promise(setImmediate);
    }
    expect(asked).toBe(2);
    now = GPU_STALE_MS + 1;
    expect(monitor.current()).toEqual([{ id: "0000:01:00.0", name: "RTX A2000", state: "silent" }]);
  });

  it("still reads an AMD card when the NVIDIA driver is broken or hangs, and says so of the NVIDIA card", async () => {
    let now = 0, hang = false;
    const { deps } = machine({ ...workstation, [`${NV}/0000:01:00.0/uevent`]: "", "/proc/driver/nvidia/gpus/0000:01:00.0/information": "Model: \t\t NVIDIA RTX A2000\n" });
    const monitor = new GpuMonitor({ ...deps, now: () => now, run: () => hang ? new Promise(() => {}) : Promise.reject(new Error("driver/library version mismatch")) });
    await monitor.refresh();
    expect(monitor.current()?.map(c => [c.id, c.state])).toEqual([["0000:01:00.0", "silent"], ["0000:03:00.0", undefined], ["0000:07:00.0", undefined], ["0000:7e:00.0", undefined]]);
    hang = true;
    for (now = GPU_REFRESH_MS; now <= GPU_STALE_MS * 2; now += GPU_REFRESH_MS) { monitor.current(); await new Promise(r => setTimeout(r, 2)); }
    expect(monitor.current()?.find(c => c.id === "0000:07:00.0")?.busyPercent).toBeTypeOf("number");
  });

  it("asks a card that may sleep unseen only while someone looks: Windows does not say whether it sleeps", async () => {
    const line = "00000000:01:00.0, NVIDIA GeForce RTX 3080, 6, 1202, 10240, 43\n";
    const laptop = { "/usr/lib/wsl/lib/nvidia-smi": "", "/sys/class/power_supply/BAT1/status": "" };
    for (const [platform, files, unseen] of [["linux", laptop, false], ["win32", {}, false], ["linux", { "/usr/lib/wsl/lib/nvidia-smi": "" }, true]] as const) {
      let asked = 0, now = 0;
      const monitor = new GpuMonitor({ ...machine(files).deps, platform, now: () => now, run: async () => { asked++; return line; } });
      await monitor.refresh();
      expect(asked > 0).toBe(unseen);
      monitor.watch(); now = GPU_REFRESH_MS;
      await monitor.refresh();
      expect(monitor.current()?.[0].busyPercent).toBe(6);
    }
  });

  it("keeps the last reading through one failure", async () => {
    let now = 0, fail = false;
    const { deps } = machine({ [`${NV}/0000:01:00.0/uevent`]: "" });
    const monitor = new GpuMonitor({ ...deps, now: () => now, run: async (_file, args) => {
      if (fail) throw new Error("driver/library version mismatch");
      return args[0].startsWith("--query-gpu") ? "00000000:01:00.0, NVIDIA RTX A2000, 5, 100, 6144, 40\n" : "";
    } });
    await monitor.refresh();
    fail = true; now = GPU_REFRESH_MS;
    await monitor.refresh();
    expect(monitor.current()?.[0].busyPercent).toBe(5);
  });

  it("stays small enough for a phone's 16 KB frame with many cards and programs", async () => {
    const files: Record<string, string | string[]> = {};
    for (let i = 0; i < 12; i++) {
      const slot = `0000:${(16 + i).toString(16)}:00.0`;
      Object.assign(files, amd(`card${i}`, slot, "7551", { gpu_busy_percent: "50", mem_info_vram_used: "28732932096", mem_info_vram_total: "34208743424", mem_info_vram_vendor: "samsung" }));
      for (let j = 0; j < 6; j++) {
        const pid = 1000 + i * 10 + j;
        files[`/proc/${pid}/fd/3`] = "->/dev/dri/renderD128";
        files[`/proc/${pid}/fdinfo/3`] = fdinfo(slot, pid, 1_048_576 + j);
        files[`/proc/${pid}/comm`] = "a-program-with-a-long-name-".repeat(5);
      }
    }
    const cards = await read(machine(files).deps) ?? [];
    expect(cards).toHaveLength(8);
    expect(cards.flatMap(c => c.jobs ?? [])).toHaveLength(12);
    expect(JSON.stringify(cards).length).toBeLessThan(4_096);
  });

  it("reads a Mac's graphics from the driver's statistics", () => {
    // Recorded on two Macs, cut to the lines that are read.
    const mac = (kind: string, model: string, statistics: string) => `+-o ${kind}  <class ${kind}, registered, matched, active, busy 0>
    {
      "PerformanceStatistics" = {${statistics}}
      "model" = "${model}"
      "IOClass" = "${kind}"
    }
`;
    const m4 = mac("AGXAcceleratorG16G", "Apple M4", '"In use system memory (driver)"=0,"Alloc system memory"=1457160192,"Tiler Utilization %"=45,"recoveryCount"=0,"lastRecoveryTime"=0,"Renderer Utilization %"=45,"TiledSceneBytes"=2523136,"Device Utilization %"=46,"SplitSceneCount"=0,"Allocated PB Size"=57671680,"In use system memory"=798507008');
    const m1 = mac("AGXAcceleratorG13X", "Apple M1 Max", '"In use system memory (driver)"=0,"Alloc system memory"=1518059520,"Tiler Utilization %"=30,"recoveryCount"=0,"lastRecoveryTime"=0,"Renderer Utilization %"=29,"TiledSceneBytes"=21626880,"Device Utilization %"=30,"SplitSceneCount"=0,"Allocated PB Size"=44302336,"In use system memory"=292634624');
    expect(parseIoreg(m4)).toEqual([{ id: "0", name: "M4", integrated: true, busyPercent: 46, memoryUsedBytes: 798507008 }]);
    expect(parseIoreg(m1)).toEqual([{ id: "0", name: "M1 Max", integrated: true, busyPercent: 30, memoryUsedBytes: 292634624 }]);
    expect(parseIoreg("")).toEqual([]);
  });

  it("finds a card's name in its own vendor's block", async () => {
    const lines = ["# comment", "1002  Advanced Micro Devices, Inc. [AMD/ATI]", "\t13c0  Granite Ridge [Radeon 610M]", "\t\t1043 8877  Board",
      "10de  NVIDIA Corporation", "\t13c0  GM204 [GeForce GTX 980]"];
    expect(marketingName(await lookupPciName(lines, "10de", "13c0") ?? "")).toBe("GeForce GTX 980");
    expect(marketingName(await lookupPciName(lines, "1002", "13c0") ?? "")).toBe("Radeon 610M");
    expect(await lookupPciName(lines, "1002", "ffff")).toBeUndefined();
    expect(marketingName("Aldebaran")).toBe("Aldebaran");
  });

  it("names a program without its arguments", () => {
    expect(jobName("python", "python\0-m\0http.server\0")).toBe("python");
    expect(jobName("node", "/usr/bin/node\0/srv/render.mjs\0--key=1\0")).toBe("render.mjs");
    expect(jobName("llama-server\n", "")).toBe("llama-server");
    // Programs that rewrite their title leave one text with spaces.
    expect(jobName("app\n", "/opt/app/app --type=gpu-process --token=abc123\0\0\0")).toBe("app");
    expect(jobName("app\n", "/opt/app/app --user-data-dir=/srv/private/client --lang=en")).toBe("app");
    expect(jobName("python3\n", "python3\0-c\0open('/srv/private.py\0")).toBe("python3");
    const jobs = parseSmiJobs("00000000:01:00.0, 7, 900, /usr/bin/python3 /srv/private/run --token=abc\n00000000:01:00.0, 8, 900, C:\\Program Files\\Tool\\tool.exe --key abc\n00000000:01:00.0, 9, 900, [Not Found]\n");
    expect(jobs.get("0000:01:00.0")?.map(j => j.name)).toEqual(["python3", "tool.exe", "program"]);
    expect(parseFdinfo("pos:\t0\nflags:\t02\n")).toBeUndefined();
  });

  it("walks every process and survives one that ends meanwhile", async () => {
    const { deps } = machine({ "/proc/1/fd/3": "->/dev/dri/renderD128", "/proc/2/fd/3": "->/dev/dri/renderD128", "/proc/2/fdinfo/3": fdinfo("0000:07:00.0", 1, 1_048_576), "/proc/2/comm": "ollama\n" });
    expect([...await fdinfoJobs(deps as GpuDeps)]).toEqual([["0000:07:00.0", [{ name: "ollama", pid: 2, memoryBytes: 1024 ** 3 }]]]);
  });
});
