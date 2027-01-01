// A computer's readings as bars: processor, memory, disk and each graphics card,
// in percent of what it has. Pure: tested in src/ui-computer-readings.test.ts.

const PLATFORMS = { darwin: "macOS", linux: "Linux", win32: "Windows" };
export const platformName = (resources) => PLATFORMS[resources?.platform] ?? "";

const percent = (part) => Math.round(Math.min(1, Math.max(0, part)) * 100);
const gb = (bytes) => { const value = Number(bytes) / 1024 ** 3; return `${value >= 100 ? Math.round(value) : value.toFixed(1)} GB`; };
const known = (value) => typeof value === "number" && Number.isFinite(value);

/** How long it has been on: "on for 21 days". */
export function upFor(seconds) {
  if (!known(seconds)) return "";
  const hours = Math.floor(seconds / 3600);
  const [n, word] = hours >= 48 ? [Math.floor(hours / 24), "day"] : hours >= 1 ? [hours, "hour"] : [Math.max(1, Math.floor(seconds / 60)), "minute"];
  return `on for ${n} ${word}${n === 1 ? "" : "s"}`;
}

/** Names of cards without the maker's and the board's words, which do not fit a bar: "RX 7900 XTX". */
function cardName(name, index, all) {
  const short = String(name || "Graphics").replace(/^(NVIDIA|AMD|Advanced Micro Devices, Inc\.|Intel(\(R\))?)\s+/i, "").replace(/^(Radeon|GeForce)\s+(?=\S*X\b)/i, "").replace(/\s*\[.*\]$/, "");
  return all.filter((one) => one.name === name).length > 1 ? `${short} ${all.slice(0, index + 1).filter((one) => one.name === name).length}` : short;
}

/** @returns {Array<{key:string, label:string, percent?:number, note?:string, level?:string, title?:string}>} */
export function bars(resources) {
  if (!resources) return [];
  const rows = [];
  const { cpu, memory, disk, gpus } = resources;
  if (cpu) {
    const busy = known(cpu.busy) ? cpu.busy : known(cpu.load1) && cpu.cores ? cpu.load1 / cpu.cores : undefined;
    if (busy !== undefined) rows.push({ key: "cpu", label: "CPU", percent: percent(busy), title: `load ${cpu.load1} on ${cpu.cores} cores` });
  }
  if (known(memory?.availablePercent)) {
    const used = percent(1 - memory.availablePercent / 100);
    rows.push({ key: "memory", label: "Memory", percent: used, title: memory.totalBytes ? `of ${gb(memory.totalBytes)}` : "", level: memory.pressure === "critical" || used >= 95 ? "full" : "" });
  }
  if (disk?.totalBytes) {
    const used = percent(1 - disk.freeBytes / disk.totalBytes);
    rows.push({ key: "disk", label: "Disk", percent: used, title: `${gb(disk.freeBytes)} free of ${gb(disk.totalBytes)}`, level: used >= 88 || resources.warnings?.includes("disk-low") ? "full" : "" });
  }
  for (const [index, gpu] of (gpus ?? []).entries()) {
    const memoryText = known(gpu.memoryUsedBytes) && gpu.memoryTotalBytes ? `${gb(gpu.memoryUsedBytes)} of ${gb(gpu.memoryTotalBytes)} in use` : "";
    const title = [gpu.name, memoryText, known(gpu.temperatureC) ? `${Math.round(gpu.temperatureC)} \u00b0C` : "", ...(gpu.jobs ?? []).map((job) => `${job.name} ${gb(job.memoryBytes)}`)].filter(Boolean).join("\n");
    const row = { key: `gpu:${gpu.id ?? index}`, label: cardName(gpu.name, index, gpus), title };
    if (gpu.state === "asleep") rows.push({ ...row, note: "asleep" });
    else if (known(gpu.busyPercent)) rows.push({ ...row, percent: percent(gpu.busyPercent / 100) });
    else rows.push({ ...row, note: "\u2013", title: `${title}\nNo reading now` });
  }
  return rows;
}
