import { afterEach, expect, it, vi } from "vitest";
// @ts-expect-error plain browser module
import { readWork } from "../ui/sections/home/work.js";
// @ts-expect-error plain browser module
import { readChanges } from "../ui/changes/review.js";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("starts all schedules immediately and shows healthy returns during a five second dispatch delay", async () => {
  vi.useFakeTimers();
  const online = Array.from({ length: 6 }, (_, i) => ({ computer: String(i) }));
  const fetch = vi.fn(async (url: string) => {
    if (url.includes("/5/v1/dispatch")) await new Promise((resolve) => setTimeout(resolve, 5000));
    return Response.json({ dispatches: [{ id: url }], schedules: [] });
  });
  vi.stubGlobal("fetch", fetch);
  const receipts = new Map();
  const runs = new Map();
  const changed = vi.fn();
  const done = readWork(online, { receipts, runs, scheduleLists: new Map(), current: () => true, changed });
  expect(fetch.mock.calls.filter(([url]) => url.endsWith("/schedules"))).toHaveLength(6);
  await vi.advanceTimersByTimeAsync(4999);
  expect(receipts.size).toBe(5);
  expect(runs.size).toBe(6);
  expect(changed).toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await done).toBe(true);
  expect(receipts.size).toBe(6);
});

it("refuses a patch from a different staged tree", async () => {
  await expect(readChanges(async (route: string) => ({ indexTree: route }))).rejects.toThrow(/staged/i);
});

it("requests the diff while status is pending and rejects a superseded checkout", async () => {
  vi.useFakeTimers();
  const read = vi.fn(async (route: string) => {
    if (route.endsWith("/status")) {
      await new Promise((resolve) => setTimeout(resolve, 5000));
      throw new Error("superseded");
    }
    return { files: [] };
  });
  const done = expect(readChanges(read)).rejects.toThrow("superseded");
  expect(read.mock.calls).toEqual([["/v1/git/status"], ["/v1/diff"]]);
  await vi.advanceTimersByTimeAsync(5000);
  await done;
});

it("refuses an older patch when the save precedes the status fingerprint", async () => {
  await expect(readChanges(async (route: string) => ({
    indexTree: "same", files: [{ path: "a", fingerprint: route.endsWith("/status") ? "new" : "old" }],
  }))).rejects.toThrow(/file changed/i);
});
