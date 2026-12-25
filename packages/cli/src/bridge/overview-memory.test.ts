import { describe, expect, it, vi } from "vitest";
import { OverviewMemory, OVERVIEW_HELD_MS, OVERVIEW_WARM_MS } from "./overview-memory.js";
import type { Json } from "./protocol.js";

/** An overview reader whose builds finish when the test says so. */
function world(patience = 5) {
  let now = 1_000_000, version = 0, hold = false;
  const waiting: Array<() => void> = [];
  const reader = vi.fn(async () => {
    const value = { version: ++version } as Json;
    if (hold) await new Promise<void>(resolve => waiting.push(resolve));
    return value;
  });
  const memory = new OverviewMemory(reader, async () => ({ panes: [] }), patience, () => now);
  return { memory, reader, slow: (value: boolean) => { hold = value; }, finish: () => waiting.splice(0).forEach(done => done()), advance: (ms: number) => { now += ms; } };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

describe("the overview from memory", () => {
  it("answers with the held overview while a slow computer builds the next one", async () => {
    const { memory, slow, finish } = world();
    expect(await memory.get("default", false)).toEqual({ version: 1 });
    slow(true);
    expect(await memory.get("default", false)).toEqual({ version: 1 });
    slow(false); finish(); await settle();
    expect(memory.recent("default")).toEqual({ version: 2 });
  });

  it("answers with the new overview when it is ready in time", async () => {
    const { memory } = world(10_000);
    await memory.get("default", false);
    expect(await memory.get("default", false)).toEqual({ version: 2 });
  });

  it("waits for a new one when it holds none or too old a one, and for each server on its own", async () => {
    const { memory, slow, finish, advance } = world();
    await memory.get("default", false);
    slow(true); advance(OVERVIEW_HELD_MS);
    const old = memory.get("default", false), other = memory.get("work", false);
    await settle(); await settle(); finish();
    expect(await old).toEqual({ version: 2 });
    expect(await other).toEqual({ version: 3 });
  });

  it("shares one build between requests that arrive together under load", async () => {
    const { memory, reader, slow, finish } = world();
    await memory.get("default", false);
    slow(true);
    await Promise.all(Array.from({ length: 10 }, () => memory.get("default", false)));
    expect(reader).toHaveBeenCalledTimes(2);
    slow(false); finish(); await settle();
    // Those that came meanwhile share the one after it.
    expect(reader).toHaveBeenCalledTimes(3);
  });

  it("keeps an overview recent for half a day after someone looked, and builds none before", async () => {
    const { memory, reader, advance } = world();
    memory.keepWarm(); await settle();
    expect(reader).not.toHaveBeenCalled();
    await memory.get("default", false);
    memory.keepWarm(); await settle();
    expect(reader).toHaveBeenCalledTimes(1);
    advance(OVERVIEW_WARM_MS);
    memory.keepWarm(); memory.keepWarm(); await settle();
    expect(reader).toHaveBeenCalledTimes(2);
    expect(reader).toHaveBeenLastCalledWith("default", { panes: [] }, false, undefined, "cached");
    advance(13 * 60 * 60_000);
    memory.keepWarm(); await settle();
    expect(reader).toHaveBeenCalledTimes(2);
  });

  it("waits for a new one after a pane was opened, closed or renamed", async () => {
    const { memory, advance } = world();
    await memory.get("default", false);
    advance(1); memory.changed(); advance(1);
    expect(memory.recent("default")).toBeUndefined();
    expect(await memory.get("default", false)).toEqual({ version: 2 });
    expect(memory.recent("default")).toEqual({ version: 2 });
  });

  it("keeps the held overview when a build fails", async () => {
    const { memory, reader } = world();
    await memory.get("default", false);
    reader.mockRejectedValueOnce(new Error("no answer"));
    await expect(memory.get("default", false)).rejects.toThrow("no answer");
    expect(memory.recent("default")).toEqual({ version: 1 });
  });
});
