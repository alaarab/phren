import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

describe("store capabilities", () => {
  it("come from the overview frame's phren block, without a /v1/health read", async () => {
    let onMessage: ((ev: { data: string }) => void) | undefined;
    class FakeSocket {
      addEventListener(type: string, fn: (ev: { data: string }) => void) { if (type === "message") onMessage = fn; }
    }
    const fetch = vi.fn();
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("location", { protocol: "http:", host: "localhost" });
    vi.stubGlobal("fetch", fetch);
    // @ts-expect-error store.js is plain JavaScript without type declarations
    const { connectStore, store } = await import("../ui/shell/store.js");
    connectStore();
    onMessage!({ data: JSON.stringify({ type: "overview", merged: { computers: [
      { computer: "mini", state: "online", overview: { groups: [], phren: { version: "0.3.45", capabilities: { taskDependencies: true } } } },
    ] } }) });
    expect(await store.capabilities("mini")).toEqual({ taskDependencies: true });
    expect(store.version("mini")).toBe("0.3.45");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("share one /v1/health read between callers", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ capabilities: { code: true } })));
    vi.stubGlobal("fetch", fetch);
    // @ts-expect-error store.js is plain JavaScript without type declarations
    const { store } = await import("../ui/shell/store.js");
    const [a, b] = await Promise.all([store.capabilities("pj"), store.capabilities("pj")]);
    expect(a).toEqual({ code: true });
    expect(b).toEqual({ code: true });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("tells its listeners the time moved when no frame has come for a while", async () => {
    vi.useFakeTimers();
    let onMessage: ((ev: { data: string }) => void) | undefined;
    vi.stubGlobal("WebSocket", class { addEventListener(type: string, fn: (ev: { data: string }) => void) { if (type === "message") onMessage = fn; } });
    vi.stubGlobal("location", { protocol: "http:", host: "localhost" });
    const page = { hidden: false };
    vi.stubGlobal("document", page);
    // @ts-expect-error store.js is plain JavaScript without type declarations
    const { connectStore, store } = await import("../ui/shell/store.js");
    connectStore();
    const frame = () => onMessage!({ data: JSON.stringify({ type: "overview", merged: { computers: [] } }) });
    const heard = vi.fn();
    store.subscribe(heard);
    frame();
    // Frames keep the ages moving by themselves.
    for (let i = 0; i < 10; i++) { vi.advanceTimersByTime(12_000); frame(); }
    expect(heard).toHaveBeenCalledTimes(11);
    vi.advanceTimersByTime(180_000);
    expect(heard.mock.calls.length - 11).toBeGreaterThanOrEqual(2);
    expect(heard.mock.calls.length - 11).toBeLessThanOrEqual(3);
    const quiet = heard.mock.calls.length;
    page.hidden = true;
    vi.advanceTimersByTime(600_000);
    expect(heard).toHaveBeenCalledTimes(quiet);
    vi.useRealTimers();
  });
});
