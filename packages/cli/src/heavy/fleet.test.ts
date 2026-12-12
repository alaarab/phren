import { expect, it } from "vitest";
import { readComputers } from "../computers/read.js";
import { choose, fleetRows } from "./fleet.js";

function health(slots: number) {
  return { budget: { workers: { slots, running: 1, waiting: 0 }, heavy: { slots, running: 0, waiting: 1 },
    minFreeBytes: 2 ** 30, maxLoadPerCore: 1.5 }, cpu: { cores: 4, load1: 3 },
    memory: { totalBytes: 16 * 2 ** 30, availablePercent: 50 } };
}

it("uses the Hook pools, excludes local and offline machines and ranks spare slots", async () => {
  const { computers } = await readComputers({ request: async () => ({
    resources: health(20), peers: [{ name: "down", error: "offline", resources: health(12) },
      { name: "linux", resources: health(3) }, { name: "Mac.local", resources: health(6) }],
  }) });
  expect(choose(fleetRows(computers, {}), "heavy")).toBe("Mac.local");
  const rows = fleetRows(computers, { machines: { mac: { lightOnly: true } } });
  expect(choose(rows, "heavy")).toBe("linux");
  expect(choose(rows, "workers")).toBe("Mac.local");
  expect(rows[1].reason).toBe("offline");
  expect(rows[2].heavy).toEqual({ slots: 3, running: 0, queued: 1, free: 2 });
});

it("never loosens peer caps and accounts for waiting jobs", async () => {
  const { computers } = await readComputers({ request: async () => ({ peers: [
    { name: "busy", resources: health(1) },
    { name: "load", resources: { ...health(4), cpu: { cores: 4, load1: 7 } } },
    { name: "memory", resources: { ...health(4), memory: { totalBytes: 2 ** 30, availablePercent: 10 } } },
    { name: "limited", resources: health(4) },
  ] }) });
  const rows = fleetRows(computers, { machines: { load: { maxLoadPerCore: 8 }, limited: { workers: 1 } } });
  expect(choose(rows, "workers")).toBeUndefined();
  expect(choose(rows, "heavy")).toBeUndefined();
});
