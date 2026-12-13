import { expect, it } from "vitest";
import { busyFraction } from "./cpu.js";
import { defaultBudget, pressureReason } from "./budget.js";

it("measures busy ticks across cores and ignores unchanged counters", () => {
  const core = (idle: number, user: number) => ({ model: "", speed: 0, times: { idle, user, nice: 0, sys: 0, irq: 0 } });
  const start = [core(100, 100), core(100, 100)];
  expect(busyFraction(start, [core(200, 100), core(150, 150)])).toBe(0.25);
  expect(busyFraction(start, start)).toBeUndefined();
});

it("uses sampled CPU for the worker budget and retains the legacy fallback", () => {
  const pressure = { totalBytes: 16 * 1024 ** 3, load1: 12, cores: 4 };
  const budget = defaultBudget(pressure.totalBytes);
  expect(pressureReason({ ...pressure, utilization: 0.1 }, budget)).toBeUndefined();
  expect(pressureReason({ ...pressure, load1: 0, utilization: 0.98 }, budget)).toContain("CPU");
  expect(pressureReason(pressure, budget)).toContain("load");
});
