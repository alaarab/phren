import { describe, expect, it, vi } from "vitest";
import { OverviewMemory, OVERVIEW_HELD_MS, OVERVIEW_WARM_MS } from "./overview-memory.js";
import type { Json } from "./protocol.js";
import { CHANGES_PANES } from "./server-routes.js";

/** An overview reader whose builds finish when the test says so. */
function world(patience = 5) {
  let now = 1_000_000, version = 0, hold = false;
  const waiting: Array<() => void> = [];
  const reader = vi.fn(async () => {
    const value = { version: ++version } as Json;
    if (hold) await new Promise<void>(resolve => waiting.push(resolve));
    return value;
  });
  const memory = new OverviewMemory(reader, undefined, async () => ({ panes: [] }), patience, () => now);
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

  /** A Hook with one pane: the terminal's own status for it, and whether the Hook holds an open request there. */
  function asking() {
    let status = "blocked", now = 1_000_000;
    const open = new Set(["w1:p1"]);
    const snapshot = (): Json => ({ panes: [{ pane_id: "w1:p1", tab_id: "w1:t1", workspace_id: "w1", agent_status: status }] });
    let latest = snapshot();
    const reader = vi.fn(async (_server: string, s: Json): Promise<Json> => ({ waiting: open.has("w1:p1") || (s.panes as Json[])[0].agent_status === "blocked" }));
    const memory = new OverviewMemory(reader, { pending: () => open, latest: () => latest }, async () => latest = snapshot(), 5, () => now++);
    return { memory, reader, open, status: (value: string) => { status = value; }, look: () => { latest = snapshot(); } };
  }

  it("never shows an approval or a question as open once the Hook knows its answer", async () => {
    const { memory, open, status } = asking();
    await memory.get("default", false);
    expect(memory.recent("default")).toEqual({ waiting: true });
    // Answered on the phone or in the terminal: the request leaves the Hook's own list first.
    open.clear();
    expect(memory.recent("default")).toBeUndefined();
    status("working");
    expect(await memory.get("default", false)).toEqual({ waiting: false });
    expect(memory.recent("default")).toEqual({ waiting: false });
    // The same for one that has just come up.
    open.add("w1:p1");
    expect(memory.recent("default")).toBeUndefined();
  });

  it("does not remember what was read while a request was being answered", async () => {
    const { memory, reader, open } = asking();
    reader.mockImplementationOnce(async () => { open.clear(); return { waiting: true }; });
    await memory.get("default", false);
    expect(memory.recent("default")).toBeUndefined();
  });

  it("drops a dialog only the terminal reports as soon as a look at the pane finds it gone", async () => {
    const { memory, open, status, look } = asking();
    open.clear(); await memory.get("default", false);
    expect(memory.recent("default")).toEqual({ waiting: true });
    status("idle"); look();
    expect(memory.recent("default")).toBeUndefined();
  });

  it("waits for a new list after every request that answers a prompt or changes the panes", () => {
    for (const route of ["approvals/answer", "questions/answer", "push/answer", "dispatch/approve", "conductor/call", "keys", "prompt",
      "workspaces/launch", "workspaces/close", "sessions/stop", "sessions/rename", "sessions/move"]) expect(CHANGES_PANES.test(`/v1/${route}`), route).toBe(true);
    for (const route of ["sessions/seen", "push/presence", "prompt/status", "speech"]) expect(CHANGES_PANES.test(`/v1/${route}`), route).toBe(false);
  });

  it("keeps the held overview when a build fails", async () => {
    const { memory, reader } = world();
    await memory.get("default", false);
    reader.mockRejectedValueOnce(new Error("no answer"));
    await expect(memory.get("default", false)).rejects.toThrow("no answer");
    expect(memory.recent("default")).toEqual({ version: 1 });
  });
});
