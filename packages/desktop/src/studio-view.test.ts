import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error -- plain JavaScript of the Electron shell
import { askStudio, createStudioView, scaleBounds, studioRequestPasses, studioWholeFile } from "../electron/studio-view.js";

const ORIGIN = "http://my-mac.tailnet.ts.net:8470";
const OFF = "Tailscale is off on this computer.";
const NO_ANSWER = "Studio does not answer. Is Tailscale on, on this device and on the computer?";
const info = (extra: Record<string, unknown> = {}) => JSON.stringify({ name: "Phren Studio", interface: 1, ...extra });

function response(status: number, body: string) {
  return { status, text: async () => body };
}

function makeView(origin: string, order: string[]) {
  const wc: any = Object.assign(new EventEmitter(), {
    // A page without unsaved work goes at once.
    close: vi.fn((_options?: unknown) => { order.push(`close:${origin}`); wc.emit("destroyed"); }),
    isFocused: vi.fn(() => false),
    focus: vi.fn(),
    loadURL: vi.fn((url: string) => { order.push(`load:${url}`); }),
    reload: vi.fn(() => {
      order.push(`reload:${origin}`);
      wc.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    }),
  });
  return {
    webContents: wc,
    setBounds: vi.fn(),
    setVisible: vi.fn(),
    remove: vi.fn(() => order.push(`remove:${origin}`)),
  };
}

const resolver = (addresses: string[] = ["100.64.0.1"]) => vi.fn(async () => addresses);
const makeStudio = (options: Record<string, any> = {}) =>
  createStudioView({ resolveHost: resolver(), tailscaleUp: () => true, ...options });

const settle = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};

afterEach(() => { vi.useRealTimers(); });

it("finds the whole file behind a small picture of the list", () => {
  expect(studioWholeFile(`${ORIGIN}/api/mine/small/a%20b.png?k=1`)).toBe(`${ORIGIN}/api/mine/results/a%20b.png?k=1`);
  expect(studioWholeFile(`${ORIGIN}/api/mine/given/a.png?k=1`)).toBe(`${ORIGIN}/api/mine/given/a.png?k=1`);
});

describe("studio view", () => {
  it("asks the API before loading the page and only shows it once loaded", async () => {
    const order: string[] = [];
    const states: Array<{ state: string; message?: string }> = [];
    const view = makeView(ORIGIN, order);
    const createView = vi.fn(() => view);
    let resolveRequest!: (value: { status: number; text: () => Promise<string> }) => void;
    const request = vi.fn(() => new Promise((resolve) => { resolveRequest = resolve; }));
    const studio = makeStudio({ createView, request, onState: (state: { state: string; message?: string }) => states.push(state) });
    const opening = studio.open("my-mac.tailnet.ts.net", { x: 1.4, y: -2, width: 100.6, height: 50 });
    expect(states).toEqual([{ state: "opening" }]);
    await settle();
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
    const broken = makeStudio({
      createView,
      request: vi.fn(async () => { throw new Error("offline"); }),
      onState: (state: { state: string; message?: string }) => states.push(state),
    });
    await broken.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    expect(states).toEqual([{ state: "opening" }, { state: "failed", message: NO_ANSWER }]);
    expect(createView).not.toHaveBeenCalled();

    vi.useFakeTimers();
    const timed = [];
    const hanging = makeStudio({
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
    const studio = makeStudio({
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
    const studio = makeStudio({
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
    const second = makeStudio({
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
    const studio = makeStudio({
      createView,
      request: vi.fn(() => new Promise((resolve) => { requests.push(resolve); })),
      onState: (state: { state: string; message?: string }) => states.push(state),
    });
    const first = studio.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    await settle();
    const second = studio.open("box.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    expect(states).toEqual([{ state: "opening" }, { state: "opening" }]);
    await settle();
    requests[1](response(200, info()));
    await second;
    expect(createView.mock.calls.map(([origin]) => origin)).toEqual(["http://box.tailnet.ts.net:8470"]);
    requests[0](response(200, info()));
    await first;
    expect(createView.mock.calls.map(([origin]) => origin)).toEqual(["http://box.tailnet.ts.net:8470"]);
    expect(states).toEqual([{ state: "opening" }, { state: "opening" }]);

    const pendingStates: Array<{ state: string; message?: string }> = [];
    let late!: (value: { status: number; text: () => Promise<string> }) => void;
    const closed = makeStudio({
      createView,
      request: vi.fn(() => new Promise((resolve) => { late = resolve; })),
      onState: (state: { state: string; message?: string }) => pendingStates.push(state),
    });
    const opening = closed.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    await settle();
    closed.close();
    late(response(200, info()));
    await opening;
    expect(pendingStates).toEqual([{ state: "opening" }, { state: "closed" }]);

    const oldView = createView.mock.results[0].value;
    studio.close();
    oldView.webContents.emit("did-fail-load", {}, -105, "x", `${ORIGIN}/`, true);
    expect(states.at(-1)).toEqual({ state: "closed" });
  });

  it("shows the same open address again without loading it twice", async () => {
    const order: string[] = [];
    const view = makeView(ORIGIN, order);
    const request = vi.fn(async () => response(200, info()));
    const createView = vi.fn(() => view);
    const states: Array<{ state: string; message?: string }> = [];
    const studio = makeStudio({ createView, request, onState: (state: { state: string; message?: string }) => states.push(state) });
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
    expect(states).toEqual([{ state: "opening" }, { state: "ready" }, { state: "ready" }]);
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
    const studio = makeStudio({ createView, request, onState: () => {} });
    await studio.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    const first = views.get(ORIGIN)!;
    first.webContents.emit("did-finish-load");
    order.length = 0;
    await studio.open("box.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    expect(order.slice(0, 2)).toEqual(["close:http://my-mac.tailnet.ts.net:8470", "remove:http://my-mac.tailnet.ts.net:8470"]);
    expect(order).toContain("request:http://box.tailnet.ts.net:8470/api");
    expect(order.indexOf("close:http://my-mac.tailnet.ts.net:8470")).toBeLessThan(order.indexOf("create:http://box.tailnet.ts.net:8470"));
  });

  it("keeps bounds whole, non-negative and inside the window", async () => {
    const order: string[] = [];
    const view = makeView(ORIGIN, order);
    const studio = makeStudio({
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
    const studio = makeStudio({ createView, request, onState: (state: { state: string; message?: string }) => states.push(state) });
    await studio.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    first.webContents.emit("did-finish-load");
    studio.hide();
    expect(first.setVisible).toHaveBeenLastCalledWith(false);
    studio.show();
    expect(first.setVisible).toHaveBeenLastCalledWith(true);
    studio.reload();
    await settle();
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
    const studio = makeStudio({ createView, request: vi.fn(), onState: (state: { state: string; message?: string }) => states.push(state) });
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
    const studio = makeStudio({ createView, request: vi.fn(async () => response(200, info())), onState: (state: { state: string; message?: string }) => states.push(state) });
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

  it("gives each load and each reload 20 seconds, cleared by ready, close and a newer load", async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    const view = makeView(ORIGIN, order);
    const states: Array<{ state: string; message?: string }> = [];
    const studio = makeStudio({
      createView: () => view,
      request: vi.fn(async () => response(200, info())),
      onState: (state: { state: string; message?: string }) => states.push(state),
    });
    const opening = studio.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    await vi.advanceTimersByTimeAsync(0);
    expect(view.webContents.loadURL).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(19_999);
    expect(states).toEqual([{ state: "opening" }]);
    await vi.advanceTimersByTimeAsync(1);
    await opening;
    expect(states.at(-1)).toEqual({ state: "failed", message: NO_ANSWER });

    const reloadOrder: string[] = [];
    const reloadView = makeView(ORIGIN, reloadOrder);
    const reloadStates: Array<{ state: string; message?: string }> = [];
    const reloadStudio = makeStudio({
      createView: () => reloadView,
      request: vi.fn(async () => response(200, info())),
      onState: (state: { state: string; message?: string }) => reloadStates.push(state),
    });
    await reloadStudio.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    await vi.advanceTimersByTimeAsync(0);
    reloadView.webContents.emit("did-finish-load");
    expect(reloadStates.at(-1)).toEqual({ state: "ready" });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reloadStates.at(-1)).toEqual({ state: "ready" });
    reloadStudio.reload();
    await vi.advanceTimersByTimeAsync(0);
    expect(reloadView.webContents.reload).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reloadStates.at(-1)).toEqual({ state: "failed", message: NO_ANSWER });

    const closeView = makeView(ORIGIN, []);
    const closeStates: Array<{ state: string; message?: string }> = [];
    const closeStudio = makeStudio({
      createView: () => closeView,
      request: vi.fn(async () => response(200, info())),
      onState: (state: { state: string; message?: string }) => closeStates.push(state),
    });
    const pending = closeStudio.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    await vi.advanceTimersByTimeAsync(0);
    closeStudio.close();
    await vi.advanceTimersByTimeAsync(20_000);
    await pending;
    expect(closeStates).toEqual([{ state: "opening" }, { state: "closed" }]);
  });

  it("goes on after an aborted main load (-3), and fails when nothing follows for 20 seconds", async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    const view = makeView(ORIGIN, order);
    const states: Array<{ state: string; message?: string }> = [];
    const studio = makeStudio({
      createView: () => view,
      request: vi.fn(async () => response(200, info())),
      onState: (state: { state: string; message?: string }) => states.push(state),
    });
    await studio.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    view.webContents.emit("did-fail-load", {}, -3, "ABORTED", `${ORIGIN}/`, true);
    expect(states.at(-1)).toEqual({ state: "opening" });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(states.at(-1)).toEqual({ state: "failed", message: NO_ANSWER });

    const replaceOrder: string[] = [];
    const replaceView = makeView(ORIGIN, replaceOrder);
    let rejectOld!: (reason?: unknown) => void;
    replaceView.webContents.loadURL.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOld = reject; }));
    const replacedStates: Array<{ state: string; message?: string }> = [];
    const replacing = makeStudio({
      createView: () => replaceView,
      request: vi.fn(async () => response(200, info())),
      onState: (state: { state: string; message?: string }) => replacedStates.push(state),
    });
    await replacing.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    replacing.reload();
    await settle();
    rejectOld(new Error("aborted"));
    await settle();
    expect(replacedStates.at(-1)).toEqual({ state: "opening" });
    replaceView.webContents.emit("did-finish-load");
    expect(replacedStates.at(-1)).toEqual({ state: "ready" });
  });

  it("tells the page closed once when the shell closes or the view is destroyed, never for a replaced view", async () => {
    const view = makeView(ORIGIN, []);
    const states: Array<{ state: string; message?: string }> = [];
    const studio = makeStudio({ createView: () => view, request: vi.fn(async () => response(200, info())), onState: (state: { state: string; message?: string }) => states.push(state) });
    await studio.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    view.webContents.emit("did-finish-load");
    studio.close();
    studio.close();
    view.webContents.emit("destroyed");
    expect(states.filter((state) => state.state === "closed")).toHaveLength(1);
    expect(states.at(-1)).toEqual({ state: "closed" });

    const destroyedView = makeView(ORIGIN, []);
    const destroyedStates: Array<{ state: string; message?: string }> = [];
    const destroyed = makeStudio({ createView: () => destroyedView, request: vi.fn(async () => response(200, info())), onState: (state: { state: string; message?: string }) => destroyedStates.push(state) });
    await destroyed.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    destroyedView.webContents.emit("did-finish-load");
    destroyedView.webContents.emit("destroyed");
    destroyedView.webContents.emit("destroyed");
    expect(destroyedStates.filter((state) => state.state === "closed")).toHaveLength(1);

    const oldView = makeView(ORIGIN, []);
    const newView = makeView("http://box.tailnet.ts.net:8470", []);
    const views = [oldView, newView];
    const replacedStates: Array<{ state: string; message?: string }> = [];
    const replaced = makeStudio({ createView: () => views.shift()!, request: vi.fn(async () => response(200, info())), onState: (state: { state: string; message?: string }) => replacedStates.push(state) });
    await replaced.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    oldView.webContents.emit("did-finish-load");
    await replaced.open("box.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    newView.webContents.emit("did-finish-load");
    oldView.webContents.emit("destroyed");
    expect(replacedStates.at(-1)).toEqual({ state: "ready" });
    expect(replacedStates.some((state) => state.state === "closed")).toBe(false);
  });

  it("resolves the host before asking, again before loading, and refuses unresolved or mixed addresses", async () => {
    const order: string[] = [];
    const view = makeView(ORIGIN, order);
    const resolveHost = vi.fn(async (host: string) => { order.push(`resolve:${host}`); return ["100.64.0.1"]; });
    const request = vi.fn(async (url: string) => { order.push(`request:${url}`); return response(200, info()); });
    const createView = vi.fn((origin: string) => { order.push(`create:${origin}`); return view; });
    const studio = makeStudio({ resolveHost, request, createView, onState: () => {} });
    await studio.open("100.64.0.1", { x: 0, y: 0, width: 100, height: 100 });
    expect(order).toEqual([
      "resolve:100.64.0.1",
      `request:http://100.64.0.1:8470/api`,
      "resolve:100.64.0.1",
      "create:http://100.64.0.1:8470",
      "load:http://100.64.0.1:8470/",
    ]);

    const noneStates: Array<{ state: string; message?: string }> = [];
    const noneRequest = vi.fn();
    const none = makeStudio({ resolveHost: vi.fn(async () => []), request: noneRequest, createView: vi.fn(), onState: (state: { state: string; message?: string }) => noneStates.push(state) });
    await none.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    expect(noneStates.at(-1)).toEqual({ state: "failed", message: NO_ANSWER });
    expect(noneRequest).not.toHaveBeenCalled();

    const mixedStates: Array<{ state: string; message?: string }> = [];
    const mixedRequest = vi.fn();
    const mixed = makeStudio({ resolveHost: resolver(["100.64.0.1", "100.128.0.1"]), request: mixedRequest, createView: vi.fn(), onState: (state: { state: string; message?: string }) => mixedStates.push(state) });
    await mixed.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    expect(mixedStates.at(-1)).toEqual({ state: "failed", message: NO_ANSWER });
    expect(mixedRequest).not.toHaveBeenCalled();

    const ipv6States: Array<{ state: string; message?: string }> = [];
    const ipv6View = makeView(ORIGIN, []);
    const ipv6 = makeStudio({ resolveHost: resolver(["fd7a:115c:a1e0::1"]), createView: () => ipv6View, request: vi.fn(async () => response(200, info())), onState: (state: { state: string; message?: string }) => ipv6States.push(state) });
    await ipv6.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    expect(ipv6States).toEqual([{ state: "opening" }]);
    expect(ipv6View.webContents.loadURL).toHaveBeenCalledOnce();
  });

  it("gives a slow resolution the 8 second limit and drops one that resolves after close", async () => {
    vi.useFakeTimers();
    const slowStates: Array<{ state: string; message?: string }> = [];
    const slowRequest = vi.fn();
    const slow = makeStudio({ resolveHost: vi.fn(() => new Promise(() => {})), request: slowRequest, createView: vi.fn(), onState: (state: { state: string; message?: string }) => slowStates.push(state) });
    const slowOpen = slow.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    await vi.advanceTimersByTimeAsync(8000);
    await slowOpen;
    expect(slowStates).toEqual([{ state: "opening" }, { state: "failed", message: NO_ANSWER }]);
    expect(slowRequest).not.toHaveBeenCalled();

    let finish!: (value: string[]) => void;
    const afterStates: Array<{ state: string; message?: string }> = [];
    const afterRequest = vi.fn();
    const afterCreate = vi.fn();
    const after = makeStudio({ resolveHost: vi.fn(() => new Promise((resolve) => { finish = resolve; })), request: afterRequest, createView: afterCreate, onState: (state: { state: string; message?: string }) => afterStates.push(state) });
    const opening = after.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    await settle();
    after.close();
    finish(["100.64.0.1"]);
    await opening;
    await settle();
    expect(afterRequest).not.toHaveBeenCalled();
    expect(afterCreate).not.toHaveBeenCalled();
    expect(afterStates).toEqual([{ state: "opening" }, { state: "closed" }]);
  });

  it("resolves the host again before a reload and fails when it is not a Tailscale address", async () => {
    const view = makeView(ORIGIN, []);
    const resolveHost = vi.fn();
    resolveHost.mockResolvedValueOnce(["100.64.0.1"]).mockResolvedValueOnce(["100.64.0.1"]).mockResolvedValueOnce(["100.128.0.1"]);
    const states: Array<{ state: string; message?: string }> = [];
    const studio = makeStudio({ resolveHost, createView: () => view, request: vi.fn(async () => response(200, info())), onState: (state: { state: string; message?: string }) => states.push(state) });
    await studio.open("my-mac.tailnet.ts.net", { x: 0, y: 0, width: 100, height: 100 });
    view.webContents.emit("did-finish-load");
    studio.reload();
    await settle();
    expect(states.at(-1)).toEqual({ state: "failed", message: NO_ANSWER });
    expect(view.webContents.reload).not.toHaveBeenCalled();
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

    expect(await askStudio(ORIGIN, vi.fn(async () => { throw new Error("Redirect was cancelled"); }))).toEqual({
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

describe("asking again for the address that is open", () => {
  it("tells the page where the view stands, so that it never waits for a message that was sent before", async () => {
    const states: string[] = [];
    const view = makeView(ORIGIN, []);
    const studio = makeStudio({ createView: () => view, request: vi.fn(async () => response(200, info())), onState: (state: { state: string }) => states.push(state.state) });
    const box = { x: 0, y: 0, width: 100, height: 100 };
    const opening = studio.open(ORIGIN, box);
    await studio.open(ORIGIN, box);
    expect(states).toEqual(["opening", "opening"]);
    await opening;
    view.webContents.emit("did-finish-load");
    await studio.open(ORIGIN, box);
    expect(states).toEqual(["opening", "opening", "ready", "ready"]);
    expect(view.webContents.loadURL).toHaveBeenCalledTimes(1);
  });
});

describe("work in the Studio page", () => {
  const box = { x: 0, y: 0, width: 100, height: 100 };
  const flush = async () => { for (let i = 0; i < 30; i += 1) await Promise.resolve(); };
  /** An open Studio whose page has unsaved work: it goes only when the person says so. */
  async function working(options: Record<string, any> = {}) {
    const states: Array<{ state: string; message?: string }> = [];
    const order: string[] = [];
    const view = makeView(ORIGIN, order);
    const wc = view.webContents;
    const unload = () => {
      const event = { preventDefault: vi.fn() };
      wc.emit("will-prevent-unload", event);
      return event.preventDefault.mock.calls.length > 0;
    };
    wc.close.mockImplementation((how?: { waitForBeforeUnload?: boolean }) => {
      if (!how?.waitForBeforeUnload || unload()) wc.emit("destroyed");
    });
    const confirmLeave = vi.fn(() => false);
    const next = makeView("next", order);
    const views = [view, next];
    const studio = makeStudio({
      createView: vi.fn(() => views.shift()), request: vi.fn(async () => response(200, info())),
      onState: (state: { state: string }) => states.push(state), confirmLeave, ...options,
    });
    await studio.open(ORIGIN, box);
    wc.emit("did-finish-load");
    expect(states.at(-1)).toEqual({ state: "ready" });
    return { studio, view, wc, states, confirmLeave, unload, next };
  }

  it("asks before a reload, and stays on the page when told to", async () => {
    vi.useFakeTimers();
    const { studio, view, wc, states, confirmLeave, unload } = await working();
    let went = null as boolean | null;
    wc.reload.mockImplementation(() => { went = unload(); });
    await studio.reload();
    expect(confirmLeave).toHaveBeenCalledTimes(1);
    expect(went).toBe(false);
    expect(states.at(-1)).toEqual({ state: "ready" });
    expect(view.setVisible).toHaveBeenLastCalledWith(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(states.at(-1)).toEqual({ state: "ready" });
    expect(wc.close).not.toHaveBeenCalled();

    confirmLeave.mockReturnValue(true);
    await studio.reload();
    expect(went).toBe(true);
    expect(states.at(-1)).toEqual({ state: "opening" });
    wc.emit("did-finish-load");
    expect(states.at(-1)).toEqual({ state: "ready" });
  });

  it("keeps the page when Tailscale is off at a reload, and shows it again once Tailscale is back", async () => {
    let up = true;
    const { studio, view, wc, states } = await working({ tailscaleUp: () => up });
    up = false;
    await studio.reload();
    expect(states.at(-1)).toEqual({ state: "failed", message: OFF });
    expect(view.setVisible).toHaveBeenLastCalledWith(false);
    await studio.open(ORIGIN, box);
    expect(states.at(-1)).toEqual({ state: "failed", message: OFF });
    up = true;
    await studio.open(ORIGIN, box);
    expect(states.at(-1)).toEqual({ state: "ready" });
    expect(view.setVisible).toHaveBeenLastCalledWith(true);
    expect([wc.reload, wc.close].map((fn) => fn.mock.calls.length)).toEqual([0, 0]);
    expect(wc.loadURL).toHaveBeenCalledTimes(1);
  });

  it("asks before it goes to another address, keeps the old page and its origin when told to stay", async () => {
    const { studio, view, states, confirmLeave, next } = await working();
    await studio.open("other-mac.tailnet.ts.net", box);
    expect(confirmLeave).toHaveBeenCalledTimes(1);
    expect(studio.origin()).toBe(ORIGIN);
    expect(states.at(-1)).toEqual({ state: "ready" });
    expect(view.setVisible).toHaveBeenLastCalledWith(true);

    // Reload then goes to the address of the settings.
    confirmLeave.mockReturnValue(true);
    await studio.reload();
    await flush();
    expect(studio.origin()).toBe("http://other-mac.tailnet.ts.net:8470");
    expect(next.webContents.loadURL).toHaveBeenCalledWith("http://other-mac.tailnet.ts.net:8470/");
    expect(states.map((state) => state.state)).not.toContain("closed");
  });

  it("asks before it is left for good", async () => {
    vi.useFakeTimers();
    const { studio, wc, states, confirmLeave } = await working();
    expect(await studio.leave()).toBe(false);
    expect(studio.origin()).toBe(ORIGIN);
    confirmLeave.mockReturnValue(true);
    expect(await studio.leave()).toBe(true);
    expect(states.at(-1)).toEqual({ state: "closed" });
    expect(await studio.leave()).toBe(true);
    expect(wc.close).toHaveBeenCalledTimes(2);
  });

  it("never closes a page that does not answer without asking", async () => {
    vi.useFakeTimers();
    const confirmHung = vi.fn(() => false);
    const { studio, wc, states } = await working({ confirmHung });
    wc.close.mockImplementation(() => {});
    wc.reload.mockImplementation(() => {});
    let leaving = studio.leave();
    await vi.advanceTimersByTimeAsync(4999);
    expect(confirmHung).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(confirmHung).toHaveBeenCalledTimes(1);
    expect(await leaving).toBe(false);
    expect(studio.origin()).toBe(ORIGIN);
    expect(states.at(-1)).toEqual({ state: "ready" });

    // Nor when it does not even begin a reload, whatever is asked of it meanwhile.
    void studio.reload();
    await settle();
    expect(states.at(-1)).toEqual({ state: "opening" });
    leaving = studio.leave();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await leaving).toBe(false);
    void studio.reload();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(confirmHung).toHaveBeenCalledTimes(3);
    expect(studio.origin()).toBe(ORIGIN);
    expect(states.at(-1)).toEqual({ state: "ready" });

    confirmHung.mockReturnValue(true);
    leaving = studio.leave();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await leaving).toBe(true);
    expect(studio.origin()).toBe(null);
  });

  it("does not count the time the person takes to answer", async () => {
    vi.useFakeTimers();
    const confirmHung = vi.fn(() => true);
    const { studio, wc, states, confirmLeave, unload } = await working({ confirmHung });
    confirmLeave.mockImplementation(() => { vi.advanceTimersByTime(60_000); return true; });
    wc.reload.mockImplementation(() => { unload(); wc.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false }); });
    await studio.reload();
    expect(states.at(-1)).toEqual({ state: "opening" });
    await vi.advanceTimersByTimeAsync(19_999);
    expect(states.at(-1)).toEqual({ state: "opening" });
    // The old page is gone by now: nothing is left to ask about.
    await vi.advanceTimersByTimeAsync(1);
    expect(states.at(-1)).toEqual({ state: "failed", message: NO_ANSWER });
    expect(confirmHung).not.toHaveBeenCalled();

    const other = await working({ confirmHung });
    other.confirmLeave.mockImplementation(() => { vi.advanceTimersByTime(60_000); return false; });
    expect(await other.studio.leave()).toBe(false);
    expect(confirmHung).not.toHaveBeenCalled();
    expect(other.studio.origin()).toBe(ORIGIN);
  });

  it("asks before a wrong address takes the page away", async () => {
    const { studio, states, confirmLeave } = await working();
    await studio.open("example.com", box);
    expect(confirmLeave).toHaveBeenCalledTimes(1);
    expect(studio.origin()).toBe(ORIGIN);
    expect(states.at(-1)).toEqual({ state: "ready" });
  });

  it("goes on saying that Tailscale is off when the page is kept meanwhile", async () => {
    let up = true;
    const { studio, view, states } = await working({ tailscaleUp: () => up });
    up = false;
    await studio.reload();
    expect(await studio.leave()).toBe(false);
    expect(states.at(-1)).toEqual({ state: "failed", message: OFF });
    expect(view.setVisible).toHaveBeenLastCalledWith(false);
    up = true;
    await studio.open(ORIGIN, box);
    expect(states.at(-1)).toEqual({ state: "ready" });
    expect(view.setVisible).toHaveBeenLastCalledWith(true);
  });
});

describe("a Studio page that moves by itself", () => {
  const box = { x: 0, y: 0, width: 100, height: 100 };
  async function opened(load?: () => unknown) {
    const states: Array<{ state: string; message?: string }> = [];
    const view = makeView(ORIGIN, []);
    if (load) view.webContents.loadURL.mockImplementation(load as any);
    const focusApp = vi.fn();
    const studio = makeStudio({
      createView: () => view, request: vi.fn(async () => response(200, info())), focusApp,
      onState: (state: { state: string }) => states.push(state),
    });
    await studio.open(ORIGIN, box);
    await settle();
    return { studio, view, wc: view.webContents, states, focusApp };
  }

  it("may redirect while it loads", async () => {
    const aborted = Object.assign(new Error("ERR_ABORTED (-3) loading"), { code: "ERR_ABORTED", errno: -3 });
    const { wc, states } = await opened(() => Promise.reject(aborted));
    expect(states.at(-1)).toEqual({ state: "opening" });
    wc.emit("did-finish-load");
    expect(states.at(-1)).toEqual({ state: "ready" });
  });

  it("offers Try again when a later page does not come, and minds neither frames nor stopped loads", async () => {
    const { wc, states } = await opened();
    wc.emit("did-finish-load");
    wc.emit("did-fail-load", {}, -102, "REFUSED", `${ORIGIN}/frame`, false);
    wc.emit("did-fail-load", {}, -3, "ABORTED", `${ORIGIN}/file`, true);
    expect(states.at(-1)).toEqual({ state: "ready" });
    wc.emit("did-fail-load", {}, -102, "REFUSED", `${ORIGIN}/next`, true);
    expect(states.at(-1)).toEqual({ state: "failed", message: NO_ANSWER });
  });

  it("gives the keyboard back to the app when it hides with it", async () => {
    const { studio, wc, focusApp } = await opened();
    wc.emit("did-finish-load");
    studio.hide();
    expect(focusApp).not.toHaveBeenCalled();
    studio.show();
    wc.isFocused.mockReturnValue(true);
    studio.hide();
    expect(focusApp).toHaveBeenCalledTimes(1);
  });

  it("takes the keyboard back after a cover goes, unless the person left it or types in the app", async () => {
    const { studio, wc } = await opened();
    wc.emit("did-finish-load");
    const cover = () => { wc.isFocused.mockReturnValue(true); studio.hide(true); wc.isFocused.mockReturnValue(false); studio.hide(true); };
    cover();
    studio.show(true);
    expect(wc.focus).toHaveBeenCalledTimes(1);
    studio.show(true);
    expect(wc.focus).toHaveBeenCalledTimes(1);
    cover();
    studio.show(false);
    studio.show(true);
    cover();
    studio.hide(false);
    studio.show(true);
    expect(wc.focus).toHaveBeenCalledTimes(1);
  });
});

describe("Studio with Tailscale off", () => {
  it("says so and asks nobody", async () => {
    const states: unknown[] = [];
    const [request, resolveHost] = [vi.fn(), resolver()];
    const studio = makeStudio({ tailscaleUp: () => false, createView: vi.fn(), request, resolveHost, onState: (state: unknown) => states.push(state) });
    await studio.open("100.64.0.1", { x: 0, y: 0, width: 100, height: 100 });
    expect(states).toEqual([{ state: "opening" }, { state: "failed", message: OFF }]);
    expect(request).not.toHaveBeenCalled();
    expect(resolveHost).not.toHaveBeenCalled();
  });
});

describe("every request of the Studio session", () => {
  const OTHER = "http://other-mac.tailnet.ts.net:8470";
  const passes = (details: Record<string, unknown>, addresses = ["100.64.0.1"], origins: Record<string, unknown> = { origin: ORIGIN, probes: [OTHER] }, up = true) => {
    const resolveHost = resolver(addresses);
    return studioRequestPasses(details, origins, resolveHost, () => up).then((passed: boolean) => ({ passed, asked: resolveHost.mock.calls.length }));
  };

  it("goes out only while the name leads to a Tailscale address", async () => {
    expect(await passes({ url: `${ORIGIN}/api/upload`, webContentsId: 3 })).toEqual({ passed: true, asked: 1 });
    expect(await passes({ url: "ws://my-mac.tailnet.ts.net:8470/live", webContentsId: 3 })).toEqual({ passed: true, asked: 1 });
    expect((await passes({ url: `${ORIGIN}/api/upload`, webContentsId: 3 }, ["192.168.1.20"])).passed).toBe(false);
    expect((await passes({ url: `${ORIGIN}/api/upload`, webContentsId: 3 }, [])).passed).toBe(false);
    expect(await passes({ url: `${ORIGIN}/api/upload`, webContentsId: 3 }, ["100.64.0.1"], undefined, false)).toEqual({ passed: false, asked: 0 });
  });

  it("lets a connection test reach its own address, and the page never that one", async () => {
    expect((await passes({ url: `${OTHER}/api` })).passed).toBe(true);
    expect((await passes({ url: `${OTHER}/api` }, ["10.0.0.5"])).passed).toBe(false);
    expect(await passes({ url: `${OTHER}/api`, webContentsId: 3 })).toEqual({ passed: false, asked: 0 });
    // Nor a worker of the page, which has no page number either: the test asks for nothing but /api.
    expect(await passes({ url: `${OTHER}/api/upload` })).toEqual({ passed: false, asked: 0 });
  });

  it("asks no name server for what is refused anyway or never leaves the page", async () => {
    expect(await passes({ url: "http://other.example/", webContentsId: 3 })).toEqual({ passed: false, asked: 0 });
    expect(await passes({ url: "data:text/plain,a", webContentsId: 3 })).toEqual({ passed: true, asked: 0 });
    expect(await passes({ url: `${ORIGIN}/`, webContentsId: 3 }, ["100.64.0.1"], { origin: null, probes: [] })).toEqual({ passed: false, asked: 0 });
  });
});
