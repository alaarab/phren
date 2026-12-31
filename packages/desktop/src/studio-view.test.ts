import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error -- plain JavaScript of the Electron shell
import { askStudio, createStudioView, scaleBounds } from "../electron/studio-view.js";

const ORIGIN = "http://my-mac.tailnet.ts.net:8470";
const NO_ANSWER = "Studio does not answer. Is Tailscale on, on this device and on the computer?";
const info = (extra: Record<string, unknown> = {}) => JSON.stringify({ name: "Phren Studio", interface: 1, ...extra });

function response(status: number, body: string) {
  return { status, text: async () => body };
}

function makeView(origin: string, order: string[]) {
  const wc = Object.assign(new EventEmitter(), {
    close: vi.fn(() => order.push(`close:${origin}`)),
    loadURL: vi.fn((url: string) => { order.push(`load:${url}`); }),
    reload: vi.fn(() => { order.push(`reload:${origin}`); }),
  });
  return {
    webContents: wc,
    setBounds: vi.fn(),
    setVisible: vi.fn(),
    remove: vi.fn(() => order.push(`remove:${origin}`)),
  };
}

const settle = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};

afterEach(() => { vi.useRealTimers(); });

describe("studio view", () => {
  it("asks the API before loading the page and only shows it once loaded", async () => {
    const order: string[] = [];
    const states: Array<{ state: string; message?: string }> = [];
    const view = makeView(ORIGIN, order);
    const createView = vi.fn(() => view);
    let resolveRequest!: (value: { status: number; text: () => Promise<string> }) => void;
    const request = vi.fn(() => new Promise((resolve) => { resolveRequest = resolve; }));
    const studio = createStudioView({ createView, request, onState: (state: { state: string; message?: string }) => states.push(state) });
    const opening = studio.open("my-mac.tailnet.ts.net", { x: 1.4, y: -2, width: 100.6, height: 50 });
    expect(states).toEqual([{ state: "opening" }]);
    expect(request).toHaveBeenCalledWith(`${ORIGIN}/api`, expect.objectContaining({
      method: "GET",
      headers: { "X-Phren-Studio": "app" },
      redirect: "manual",
      credentials: "omit",
      cache: "no-store",
    }));
    expect(request.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    expect(createView).not.toHaveBeenCalled();
    expect(view.webContents.loadURL).not.toHaveBeenCalled();

    resolveRequest(response(200, info()));
    await opening;
    expect(createView).toHaveBeenCalledWith(ORIGIN);
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 1, y: 0, width: 101, height: 50 });
    expect(view.webContents.loadURL).toHaveBeenCalledWith(`${ORIGIN}/`);
    expect(view.setVisible).toHaveBeenLastCalledWith(false);
    expect(states).toEqual([{ state: "opening" }]);
    view.webContents.emit("did-finish-load");
    expect(states).toEqual([{ state: "opening" }, { state: "ready" }]);
    expect(view.setVisible).toHaveBeenLastCalledWith(true);
  });

  it("reports a network error or the 8 second timeout as no answer", async () => {
    const states: Array<{ state: string; message?: string }> = [];
    const createView = vi.fn();
    const broken = createStudioView({
      createView,
      request: vi.fn(async () => { throw new Error("offline"); }),
      onState: (state: { state: string; message?: string }) => states.push(state),
    });
    await broken.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    expect(states).toEqual([{ state: "opening" }, { state: "failed", message: NO_ANSWER }]);
    expect(createView).not.toHaveBeenCalled();

    vi.useFakeTimers();
    const timed = [];
    const hanging = createStudioView({
      createView,
      request: vi.fn(() => new Promise(() => {})),
      onState: (state: { state: string; message?: string }) => timed.push(state),
    });
    const pending = hanging.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    await vi.advanceTimersByTimeAsync(7999);
    expect(timed).toEqual([{ state: "opening" }]);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(timed).toEqual([{ state: "opening" }, { state: "failed", message: NO_ANSWER }]);
  });

  it.each([
    [403, info(), "Studio does not know this device. Sign in to Tailscale on it with the same account as the computer."],
    [200, info({ name: "Other" }), "Something else answers at this address, not Phren Studio."],
    [200, "{broken", "Something else answers at this address, not Phren Studio."],
    [500, info(), "Something else answers at this address, not Phren Studio."],
    [200, info({ interface: 2 }), "This Studio is newer than the app. Update Phren."],
    [200, info({ interface: 0 }), "This Studio is older than the app needs. Update Phren Studio."],
  ])("reports the API answer %i %s", async (status, body, message) => {
    const states: Array<{ state: string; message?: string }> = [];
    const createView = vi.fn();
    const studio = createStudioView({
      createView,
      request: vi.fn(async () => response(status, body)),
      onState: (state: { state: string; message?: string }) => states.push(state),
    });
    await studio.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    expect(states).toEqual([{ state: "opening" }, { state: "failed", message }]);
    expect(createView).not.toHaveBeenCalled();
  });

  it("reports a failed load of the main page as no answer", async () => {
    const order: string[] = [];
    const view = makeView(ORIGIN, order);
    const states: Array<{ state: string; message?: string }> = [];
    const studio = createStudioView({
      createView: () => view,
      request: vi.fn(async () => response(200, info())),
      onState: (state: { state: string; message?: string }) => states.push(state),
    });
    await studio.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    view.webContents.emit("did-fail-load", {}, -105, "NAME_NOT_RESOLVED", `${ORIGIN}/`, true);
    expect(states.at(-1)).toEqual({ state: "failed", message: NO_ANSWER });
    expect(view.remove).toHaveBeenCalled();
    expect(view.webContents.close).toHaveBeenCalled();

    const rejectingOrder: string[] = [];
    const rejectView = makeView(ORIGIN, rejectingOrder);
    rejectView.webContents.loadURL.mockImplementation(() => Promise.reject(new Error("load failed")));
    const rejected: Array<{ state: string; message?: string }> = [];
    const second = createStudioView({
      createView: () => rejectView,
      request: vi.fn(async () => response(200, info())),
      onState: (state: { state: string; message?: string }) => rejected.push(state),
    });
    await second.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    await settle();
    expect(rejected.at(-1)).toEqual({ state: "failed", message: NO_ANSWER });
  });

  it("drops answers for an older open or after close", async () => {
    const order: string[] = [];
    const requests: Array<(value: { status: number; text: () => Promise<string> }) => void> = [];
    const createView = vi.fn((origin: string) => makeView(origin, order));
    const states: Array<{ state: string; message?: string }> = [];
    const studio = createStudioView({
      createView,
      request: vi.fn(() => new Promise((resolve) => { requests.push(resolve); })),
      onState: (state: { state: string; message?: string }) => states.push(state),
    });
    const first = studio.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    const second = studio.open("box.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    expect(states).toEqual([{ state: "opening" }, { state: "opening" }]);
    requests[1](response(200, info()));
    await second;
    expect(createView.mock.calls.map(([origin]) => origin)).toEqual(["http://box.tailnet.ts.net:8470"]);
    requests[0](response(200, info()));
    await first;
    expect(createView.mock.calls.map(([origin]) => origin)).toEqual(["http://box.tailnet.ts.net:8470"]);
    expect(states).toEqual([{ state: "opening" }, { state: "opening" }]);

    const pendingStates: Array<{ state: string; message?: string }> = [];
    let late!: (value: { status: number; text: () => Promise<string> }) => void;
    const closed = createStudioView({
      createView,
      request: vi.fn(() => new Promise((resolve) => { late = resolve; })),
      onState: (state: { state: string; message?: string }) => pendingStates.push(state),
    });
    const opening = closed.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    closed.close();
    late(response(200, info()));
    await opening;
    expect(pendingStates).toEqual([{ state: "opening" }]);

    const oldView = createView.mock.results[0].value;
    studio.close();
    oldView.webContents.emit("did-fail-load", {}, -105, "x", `${ORIGIN}/`, true);
    expect(states.at(-1)).toEqual({ state: "opening" });
  });

  it("shows the same open address again without loading it twice", async () => {
    const order: string[] = [];
    const view = makeView(ORIGIN, order);
    const request = vi.fn(async () => response(200, info()));
    const createView = vi.fn(() => view);
    const states: Array<{ state: string; message?: string }> = [];
    const studio = createStudioView({ createView, request, onState: (state: { state: string; message?: string }) => states.push(state) });
    await studio.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    view.webContents.emit("did-finish-load");
    expect(states).toEqual([{ state: "opening" }, { state: "ready" }]);
    request.mockClear();
    createView.mockClear();
    view.webContents.loadURL.mockClear();
    view.setBounds.mockClear();
    view.setVisible.mockClear();
    studio.hide();
    expect(view.setVisible).toHaveBeenLastCalledWith(false);
    await studio.open("MY-MAC.TAILNET.TS.NET", { x: 4, y: 5, width: 200, height: 150 });
    expect(request).not.toHaveBeenCalled();
    expect(createView).not.toHaveBeenCalled();
    expect(view.webContents.loadURL).not.toHaveBeenCalled();
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 4, y: 5, width: 200, height: 150 });
    expect(view.setVisible).toHaveBeenLastCalledWith(true);
    expect(states).toEqual([{ state: "opening" }, { state: "ready" }]);
  });

  it("closes the old view before asking the next address", async () => {
    const order: string[] = [];
    const views = new Map<string, ReturnType<typeof makeView>>();
    const createView = vi.fn((origin: string) => {
      const view = makeView(origin, order);
      views.set(origin, view);
      order.push(`create:${origin}`);
      return view;
    });
    const request = vi.fn(async (url: string) => {
      order.push(`request:${url}`);
      return response(200, info());
    });
    const studio = createStudioView({ createView, request, onState: () => {} });
    await studio.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    const first = views.get(ORIGIN)!;
    first.webContents.emit("did-finish-load");
    order.length = 0;
    await studio.open("box.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    expect(order.slice(0, 2)).toEqual(["remove:http://my-mac.tailnet.ts.net:8470", "close:http://my-mac.tailnet.ts.net:8470"]);
    expect(order).toContain("request:http://box.tailnet.ts.net:8470/api");
    expect(order.indexOf("close:http://my-mac.tailnet.ts.net:8470")).toBeLessThan(order.indexOf("create:http://box.tailnet.ts.net:8470"));
  });

  it("keeps bounds whole, non-negative and inside the window", async () => {
    const order: string[] = [];
    const view = makeView(ORIGIN, order);
    const studio = createStudioView({
      createView: () => view,
      request: vi.fn(async () => response(200, info())),
      onState: () => {},
      contentSize: () => ({ width: 500, height: 300 }),
    });
    await studio.open("my-mac.tailnet.ts.net", { x: -10.4, y: 299.4, width: 900.2, height: 40.8 });
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 299, width: 500, height: 1 });
    studio.setBounds({ x: 400.6, y: 10.2, width: 300, height: 100.9 });
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 401, y: 10, width: 99, height: 101 });
  });

  it("reloads, hides, shows and closes the view, dropping events after close", async () => {
    const order: string[] = [];
    const first = makeView(ORIGIN, order);
    const second = makeView(ORIGIN, order);
    const views = [first, second];
    const request = vi.fn(async () => response(200, info()));
    const createView = vi.fn(() => views.shift()!);
    const states: Array<{ state: string; message?: string }> = [];
    const studio = createStudioView({ createView, request, onState: (state: { state: string; message?: string }) => states.push(state) });
    await studio.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    first.webContents.emit("did-finish-load");
    studio.hide();
    expect(first.setVisible).toHaveBeenLastCalledWith(false);
    studio.show();
    expect(first.setVisible).toHaveBeenLastCalledWith(true);
    studio.reload();
    expect(states.at(-1)).toEqual({ state: "opening" });
    expect(first.webContents.reload).toHaveBeenCalledOnce();
    first.webContents.emit("did-finish-load");
    expect(states.at(-1)).toEqual({ state: "ready" });

    studio.close();
    expect(first.remove).toHaveBeenCalledOnce();
    expect(first.webContents.close).toHaveBeenCalledOnce();
    const afterClose = states.length;
    first.webContents.emit("did-fail-load", {}, -105, "x", `${ORIGIN}/`, true);
    first.webContents.emit("did-finish-load");
    expect(states).toHaveLength(afterClose);
    studio.close();
    expect(first.webContents.close).toHaveBeenCalledOnce();

    await studio.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    expect(request).toHaveBeenCalledTimes(2);
    expect(createView).toHaveBeenCalledTimes(2);
    expect(second.webContents.loadURL).toHaveBeenCalledWith(`${ORIGIN}/`);
  });

  it("fails the address sentence without a view", async () => {
    const states: Array<{ state: string; message?: string }> = [];
    const createView = vi.fn();
    const studio = createStudioView({ createView, request: vi.fn(), onState: (state: { state: string; message?: string }) => states.push(state) });
    await studio.open("https://my-mac.tailnet.ts.net", { x: 0, y: 0, width: 10, height: 10 });
    expect(createView).not.toHaveBeenCalled();
    expect(states).toEqual([{ state: "failed", message: "Studio needs the computer's Tailscale address, like my-mac.tailnet.ts.net or 100.64.0.1." }]);
  });

  it("treats a crashed Studio page as failed and ignores an old view's events", async () => {
    const order: string[] = [];
    const first = makeView("http://my-mac.tailnet.ts.net:8470", order);
    const second = makeView("http://box.tailnet.ts.net:8470", order);
    const views = [first, second];
    const createView = vi.fn(() => views.shift()!);
    const states: Array<{ state: string; message?: string }> = [];
    const studio = createStudioView({ createView, request: vi.fn(async () => response(200, info())), onState: (state: { state: string; message?: string }) => states.push(state) });
    await studio.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    first.webContents.emit("did-finish-load");
    await studio.open("box.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    second.webContents.emit("did-finish-load");
    expect(states.at(-1)).toEqual({ state: "ready" });
    first.webContents.emit("render-process-gone", {}, { reason: "crashed" });
    expect(states.at(-1)).toEqual({ state: "ready" });
    expect(second.remove).not.toHaveBeenCalled();
    second.webContents.emit("render-process-gone", {}, { reason: "crashed" });
    expect(states.at(-1)).toEqual({ state: "failed", message: "Studio stopped. Try again." });
    expect(second.remove).toHaveBeenCalled();
    expect(second.webContents.close).toHaveBeenCalled();
  });

  it("scales page bounds to window pixels at 1, 1.25 and 0.8 zoom", () => {
    const bounds = { x: 20, y: 40, width: 400, height: 200 };
    expect(scaleBounds(bounds, 1)).toEqual({ x: 20, y: 40, width: 400, height: 200 });
    expect(scaleBounds(bounds, 1.25)).toEqual({ x: 25, y: 50, width: 500, height: 250 });
    expect(scaleBounds(bounds, 0.8)).toEqual({ x: 16, y: 32, width: 320, height: 160 });
    expect(scaleBounds({ x: 13, y: 7, width: 101, height: 51 }, 1.25)).toEqual({ x: 16, y: 9, width: 126, height: 64 });
  });
});

describe("askStudio", () => {
  it("asks once with no credentials or cache, and reports 403, redirect, too long, timeout and a broken connection", async () => {
    vi.useFakeTimers();
    const request = vi.fn(async (_url: string, _options: any) => ({ status: 403, body: { cancel: async () => {} } }));
    expect(await askStudio(ORIGIN, request)).toEqual({
      ok: false,
      message: "Studio does not know this device. Sign in to Tailscale on it with the same account as the computer.",
    });
    expect(request.mock.calls[0][0]).toBe(`${ORIGIN}/api`);
    expect(request.mock.calls[0][1]).toMatchObject({
      method: "GET",
      headers: { "X-Phren-Studio": "app" },
      redirect: "manual",
      credentials: "omit",
      cache: "no-store",
    });

    expect(await askStudio(ORIGIN, vi.fn(async () => ({ status: 302, body: { cancel: async () => {} } })))).toEqual({
      ok: false,
      message: "Something else answers at this address, not Phren Studio.",
    });

    let reads = 0;
    let cancelled = false;
    const oversized = {
      status: 200,
      body: {
        getReader: () => ({
          read: async () => {
            reads += 1;
            return { done: false, value: new Uint8Array(10_000) };
          },
          cancel: async () => { cancelled = true; },
          releaseLock: () => {},
        }),
      },
    };
    expect(await askStudio(ORIGIN, vi.fn(async () => oversized))).toEqual({
      ok: false,
      message: "Something else answers at this address, not Phren Studio.",
    });
    expect(reads).toBeLessThanOrEqual(7);
    expect(cancelled).toBe(true);

    const hanging = askStudio(ORIGIN, vi.fn(() => new Promise(() => {})));
    await vi.advanceTimersByTimeAsync(8000);
    expect(await hanging).toEqual({
      ok: false,
      message: "Studio does not answer. Is Tailscale on, on this device and on the computer?",
    });

    expect(await askStudio(ORIGIN, vi.fn(async () => { throw new Error("connection refused"); }))).toEqual({
      ok: false,
      message: "Studio does not answer. Is Tailscale on, on this device and on the computer?",
    });
  });
});
