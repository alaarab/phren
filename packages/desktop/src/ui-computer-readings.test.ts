import { expect, it } from "vitest";
// @ts-expect-error plain ESM without declarations
import { bars, upFor } from "../ui/sections/computers/readings.js";

const GB = 1024 ** 3;
const row = (key: string, resources: object) => bars(resources).find((one: { key: string }) => one.key === key);

it("turns readings into percent used, and marks a disk that is nearly full", () => {
  const rows = bars({ cpu: { cores: 8, load1: 2, busy: 0.61 }, memory: { totalBytes: 32 * GB, availablePercent: 52 }, disk: { totalBytes: 100 * GB, freeBytes: 12 * GB } });
  expect(rows.map((one: { label: string; percent: number; level?: string }) => [one.label, one.percent, one.level ?? ""])).toEqual([["CPU", 61, ""], ["Memory", 48, ""], ["Disk", 88, "full"]]);
});

it("falls back to the load of an older Hook, and leaves out what it does not know", () => {
  expect(row("cpu", { cpu: { cores: 8, load1: 4 } })).toMatchObject({ percent: 50 });
  expect(bars({ cpu: { cores: 0 } })).toEqual([]);
  expect(bars(undefined)).toEqual([]);
});

it("names each graphics card, tells two of a kind apart, and never calls a silent one idle", () => {
  const gpus = [
    { id: "a", name: "AMD Radeon RX 7900 XTX", busyPercent: 73, memoryUsedBytes: 18 * GB, memoryTotalBytes: 24 * GB, temperatureC: 61 },
    { id: "b", name: "AMD Radeon RX 7900 XTX", state: "asleep" },
    { id: "c", name: "NVIDIA RTX 5090", state: "silent" },
  ];
  const rows = bars({ gpus });
  expect(rows.map((one: { label: string; percent?: number; note?: string }) => [one.label, one.percent ?? one.note])).toEqual([["GPU 1", 73], ["GPU 2", "asleep"], ["RTX 5090", "\u2013"]]);
  expect(rows[1].title).toContain("AMD Radeon RX 7900 XTX");
  expect(rows[0].title).toContain("18.0 GB of 24.0 GB in use");
});

it("says how long a computer has been on", () => {
  expect([30, 3600, 90_000, 21 * 86_400].map(upFor)).toEqual(["on for 1 minute", "on for 1 hour", "on for 25 hours", "on for 21 days"]);
  expect(upFor(undefined)).toBe("");
});
