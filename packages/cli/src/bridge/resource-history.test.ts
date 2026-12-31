import type { CpuInfo } from "node:os";
import { describe, expect, it } from "vitest";
import { CpuMeter, HISTORY_POINTS, ResourceHistory } from "./resource-history.js";

const MIN = 60_000;
const cpu = (user: number, idle: number): CpuInfo[] => [{ model: "", speed: 0, times: { user, idle, nice: 0, sys: 0, irq: 0 } }];

describe("the last hour", () => {
  it("keeps a point a minute, with a gap where nothing was measured", () => {
    let now = 100 * MIN;
    const history = new ResourceHistory(() => now);
    history.add({ cpu: 0.5, memory: 0.25, gpus: [{ id: "a", name: "A", busyPercent: 80 }, { id: "b", name: "B", state: "asleep" }] });
    now += 2 * MIN;
    history.add({ cpu: 0.1, gpus: [{ id: "a", name: "A", busyPercent: 20 }] });
    // The same minute again replaces its point.
    history.add({ cpu: 0.2, gpus: [{ id: "a", name: "A", busyPercent: 30 }] });
    const answer = history.answer();
    expect(answer.everySeconds).toBe(60);
    expect(answer.cpu).toHaveLength(HISTORY_POINTS);
    expect(answer.cpu.slice(-4)).toEqual([null, 50, null, 20]);
    expect(answer.memory.slice(-3)).toEqual([25, null, null]);
    expect(Object.keys(answer.gpus)).toEqual(["a"]);
    expect(answer.gpus.a.slice(-3)).toEqual([80, null, 30]);
  });

  it("adds the cards to their own minute once they are read, and never to another", () => {
    let now = 100 * MIN;
    const history = new ResourceHistory(() => now), card = [{ id: "a", name: "A", busyPercent: 80 }];
    history.add({ cpu: 0.5 });
    history.addGpus(now, card);
    expect(history.answer().gpus.a.at(-1)).toBe(80);
    const asked = now += MIN;
    history.add({ cpu: 0.5 });
    now += 3 * MIN;
    history.addGpus(asked, card);
    expect(history.answer().gpus.a.slice(-5)).toEqual([80, null, null, null, null]);
  });

  it("forgets after an hour and never grows", () => {
    let now = 0;
    const history = new ResourceHistory(() => now);
    for (let i = 0; i < 200; i++) { now = i * MIN; history.add({ cpu: i / 200 }); }
    expect(history.answer().cpu.every(v => v !== null)).toBe(true);
    now += HISTORY_POINTS * MIN;
    expect(history.answer().cpu.every(v => v === null)).toBe(true);
  });

  it("measures the processor between two calls and not over an old quiet stretch", () => {
    let now = 0, times = cpu(0, 0);
    const meter = new CpuMeter(() => now, () => times);
    expect(meter.busy()).toBeUndefined();
    now = 10_000; times = cpu(75, 25);
    expect(meter.busy()).toBe(0.75);
    now = 10_500; times = cpu(75, 9_000);
    expect(meter.busy()).toBe(0.75);
    now = 600_000; times = cpu(75, 100_000);
    meter.renew(30_000);
    now = 610_000; times = cpu(175, 100_000);
    expect(meter.busy()).toBe(1);
  });
});
