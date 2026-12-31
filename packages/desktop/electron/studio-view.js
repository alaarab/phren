// The Studio view's lifecycle: check the address and its resolved Tailscale
// addresses, ask the API, then load its page in a WebContentsView that the
// shell builds and secures. Electron stays outside so order, failures, time
// limits and late answers can be tested.
import { isTailnetAddress, parseStudioAddress, readStudioInfo, studioRequestAllowed } from "./studio-address.js";

const NO_ANSWER = "Studio does not answer. Is Tailscale on, on this device and on the computer?";
const STOPPED = "Studio stopped. Try again.";
const PROBE_TIMEOUT_MS = 8000;
const LOAD_TIMEOUT_MS = 20000;
const MAX_RESPONSE_BYTES = 65536;

function whole(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.round(number)) : 0;
}

/** Page pixels to window pixels at the page's zoom factor, whole and non-negative. */
export function scaleBounds(bounds, zoom) {
  const factor = Number.isFinite(Number(zoom)) && Number(zoom) > 0 ? Number(zoom) : 1;
  const scaled = (value) => {
    const number = Number(value);
    return Math.max(0, Math.round((Number.isFinite(number) ? number : 0) * factor));
  };
  return { x: scaled(bounds?.x), y: scaled(bounds?.y), width: scaled(bounds?.width), height: scaled(bounds?.height) };
}

function normalizeBounds(bounds, max) {
  let x = whole(bounds?.x);
  let y = whole(bounds?.y);
  let width = whole(bounds?.width);
  let height = whole(bounds?.height);
  if (max) {
    const maxWidth = Math.max(0, Math.floor(max.width));
    const maxHeight = Math.max(0, Math.floor(max.height));
    x = Math.min(x, maxWidth);
    y = Math.min(y, maxHeight);
    width = Math.min(width, maxWidth - x);
    height = Math.min(height, maxHeight - y);
  }
  return { x, y, width, height };
}

function bytesOf(value) {
  if (value instanceof Uint8Array) return value;
  if (typeof value === "string") return new TextEncoder().encode(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return new TextEncoder().encode(String(value ?? ""));
}

async function readBounded(response, limit) {
  const body = response?.body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = bytesOf(value);
        if (total + chunk.byteLength > limit) {
          try { await reader.cancel(); } catch { /* already closed */ }
          return { tooLarge: true };
        }
        chunks.push(chunk);
        total += chunk.byteLength;
      }
    } finally {
      try { reader.releaseLock?.(); } catch { /* reader already gone */ }
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return { text: new TextDecoder().decode(bytes) };
  }
  if (typeof response?.text === "function") {
    const text = await response.text();
    return new TextEncoder().encode(text).byteLength > limit ? { tooLarge: true } : { text };
  }
  return { tooLarge: true };
}

function runWithLimit(work, controller, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      controller.signal.removeEventListener?.("abort", onAbort);
      fn(value);
    };
    const onAbort = () => finish(reject, new Error("Aborted"));
    if (controller.signal.aborted) { onAbort(); return; }
    controller.signal.addEventListener?.("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      try { controller.abort(); } catch { /* already aborted */ }
      finish(reject, new Error("Timed out"));
    }, timeoutMs);
    Promise.resolve(work).then((value) => finish(resolve, value), (error) => finish(reject, error));
  });
}

function addressesOf(result) {
  if (Array.isArray(result)) {
    return result.map((entry) => (typeof entry === "string" ? entry : typeof entry?.address === "string" ? entry.address : null));
  }
  if (result && Array.isArray(result.endpoints)) {
    return result.endpoints.map((entry) => (typeof entry?.address === "string" ? entry.address : null));
  }
  return null;
}

async function hostIsTailnet(host, resolveHost, controller = new AbortController()) {
  if (typeof resolveHost !== "function") return false;
  let resolving;
  try {
    resolving = Promise.resolve(resolveHost(host));
  } catch {
    return false;
  }
  try {
    const result = await runWithLimit(resolving, controller, PROBE_TIMEOUT_MS);
    const addresses = addressesOf(result);
    return Array.isArray(addresses) && addresses.length > 0 &&
      addresses.every((address) => typeof address === "string" && isTailnetAddress(address));
  } catch {
    return false;
  }
}

/** Whether a request of the Studio session may go out: to the view's origin, or without a page to the
 * address under test, and only while that name leads to a Tailscale address. The name is asked again for
 * each request: Tailscale may go off while the page is open. */
export async function studioRequestPasses(details, { origin, probe }, resolveHost) {
  const { url } = details;
  if (!studioRequestAllowed(url, origin) && (details.webContentsId || !studioRequestAllowed(url, probe))) return false;
  const { protocol, hostname } = new URL(url);
  return protocol === "http:" || protocol === "ws:" ? hostIsTailnet(hostname, resolveHost) : true;
}

/** Ask one Studio origin's API, with the shared time limit, cookies and cache off, and a bounded body. */
export async function askStudio(origin, request, { timeoutMs = PROBE_TIMEOUT_MS, controller = new AbortController() } = {}) {
  const work = (async () => {
    const asking = (() => {
      try {
        return Promise.resolve(request(`${origin}/api`, {
          method: "GET",
          headers: { "X-Phren-Studio": "app" },
          redirect: "manual",
          credentials: "omit",
          cache: "no-store",
          signal: controller.signal,
        }));
      } catch (error) {
        return Promise.reject(error);
      }
    })();
    const response = await asking;
    if (response.status !== 200) {
      try { await response.body?.cancel?.(); } catch { /* no body to cancel */ }
      return { ok: false, message: readStudioInfo(response.status, "") };
    }
    const body = await readBounded(response, MAX_RESPONSE_BYTES);
    if (body.tooLarge) return { ok: false, message: readStudioInfo(200, null) };
    const message = readStudioInfo(response.status, body.text);
    return message ? { ok: false, message } : { ok: true };
  })();
  try {
    return await runWithLimit(work, controller, timeoutMs);
  } catch {
    return { ok: false, message: NO_ANSWER };
  }
}

export function createStudioView({ createView, request, onState, contentSize, resolveHost }) {
  let view = null;
  let origin = null;
  let generation = 0;
  let loadSeq = 0;
  let ready = false;
  let desiredVisible = false;
  let active = false;
  let bounds = normalizeBounds(null);
  let pendingController = null;
  let loadTimer = null;
  let loadCleanup = null;

  const emit = (state) => { onState?.(state); };
  const maxSize = () => {
    try {
      const size = contentSize?.();
      if (size && Number.isFinite(size.width) && Number.isFinite(size.height)) return size;
    } catch { /* the window is gone */ }
    return null;
  };
  const setBounds = (next) => {
    bounds = normalizeBounds(next, maxSize());
    view?.setBounds?.(bounds);
  };
  const addListener = (target, name, fn) => {
    if (target?.on) target.on(name, fn);
    else target?.addListener?.(name, fn);
  };
  const removeListener = (target, name, fn) => {
    if (target?.off) target.off(name, fn);
    else target?.removeListener?.(name, fn);
  };
  const closeView = (target) => {
    try { target?.remove?.(); } catch { /* the window is gone */ }
    try { target?.webContents?.close?.(); } catch { /* already gone */ }
  };
  const dropView = () => {
    const old = view;
    view = null;
    ready = false;
    closeView(old);
  };
  const abortPending = () => {
    try { pendingController?.abort(); } catch { /* already settled */ }
    pendingController = null;
  };
  const stopLoad = () => {
    if (loadTimer) {
      clearTimeout(loadTimer);
      loadTimer = null;
    }
    if (loadCleanup) {
      try { loadCleanup(); } catch { /* the view is already gone */ }
      loadCleanup = null;
    }
  };
  const resetViewState = () => {
    generation += 1;
    loadSeq += 1;
    origin = null;
    ready = false;
    desiredVisible = false;
    abortPending();
    stopLoad();
    dropView();
  };
  const fail = (token, message) => {
    if (token !== generation) return;
    generation += 1;
    loadSeq += 1;
    origin = null;
    ready = false;
    desiredVisible = false;
    abortPending();
    stopLoad();
    dropView();
    active = false;
    emit({ state: "failed", message });
  };
  const markReady = (token, target, seq) => {
    if (token !== generation || view !== target || !view || seq !== loadSeq) return;
    if (ready) return;
    stopLoad();
    ready = true;
    if (desiredVisible) {
      setBounds(bounds);
      view.setVisible?.(true);
    }
    emit({ state: "ready" });
  };

  function beginLoad(token, target, seq, start) {
    stopLoad();
    const wc = target.webContents;
    const stillActive = () => token === generation && view === target && seq === loadSeq;
    loadTimer = setTimeout(() => {
      loadTimer = null;
      if (stillActive()) fail(token, NO_ANSWER);
    }, LOAD_TIMEOUT_MS);
    let loading;
    try {
      loading = start();
    } catch {
      if (stillActive()) fail(token, NO_ANSWER);
      return;
    }
    const onFinish = () => { if (stillActive()) markReady(token, target, seq); };
    const onFail = (_event, errorCode, _description, _url, isMainFrame) => {
      if (!stillActive()) return;
      if (isMainFrame === false) return;
      if (errorCode === -3 && wc?.isLoading?.() === true) return;
      fail(token, NO_ANSWER);
    };
    addListener(wc, "did-finish-load", onFinish);
    addListener(wc, "did-fail-load", onFail);
    loadCleanup = () => {
      removeListener(wc, "did-finish-load", onFinish);
      removeListener(wc, "did-fail-load", onFail);
    };
    if (loading?.then) {
      loading.then(
        () => { if (stillActive()) markReady(token, target, seq); },
        () => { if (stillActive()) fail(token, NO_ANSWER); },
      );
    }
  }

  async function open(addressText, nextBounds) {
    let nextOrigin;
    let host;
    try {
      ({ origin: nextOrigin } = parseStudioAddress(addressText));
      host = new URL(nextOrigin).hostname;
    } catch (error) {
      resetViewState();
      active = false;
      emit({ state: "failed", message: error.message });
      return;
    }
    setBounds(nextBounds);
    desiredVisible = true;
    if (origin === nextOrigin && (view || pendingController)) {
      view?.setBounds?.(bounds);
      if (view && ready) view.setVisible?.(true);
      emit({ state: ready ? "ready" : "opening" });
      return;
    }
    resetViewState();
    desiredVisible = true;
    const token = generation;
    origin = nextOrigin;
    active = true;
    emit({ state: "opening" });

    const controller = new AbortController();
    pendingController = controller;
    const firstAllowed = await hostIsTailnet(host, resolveHost, controller);
    if (token !== generation) return;
    if (!firstAllowed) {
      pendingController = null;
      origin = null;
      active = false;
      emit({ state: "failed", message: NO_ANSWER });
      return;
    }
    const answer = await askStudio(nextOrigin, request, { controller });
    if (token !== generation) return;
    if (!answer.ok) {
      pendingController = null;
      origin = null;
      active = false;
      emit({ state: "failed", message: answer.message });
      return;
    }
    const stillAllowed = await hostIsTailnet(host, resolveHost, controller);
    if (token !== generation) return;
    if (!stillAllowed) {
      pendingController = null;
      origin = null;
      active = false;
      emit({ state: "failed", message: NO_ANSWER });
      return;
    }
    pendingController = null;

    let nextView;
    try {
      nextView = createView(nextOrigin);
    } catch {
      origin = null;
      active = false;
      emit({ state: "failed", message: NO_ANSWER });
      return;
    }
    if (token !== generation) {
      closeView(nextView);
      return;
    }
    view = nextView;
    view.setBounds?.(bounds);
    view.setVisible?.(false);
    const wc = view.webContents;
    const onCrash = () => {
      if (token !== generation || view !== nextView) return;
      fail(token, STOPPED);
    };
    const onDestroyed = () => {
      if (token !== generation || view !== nextView) return;
      const wasActive = active;
      generation += 1;
      loadSeq += 1;
      origin = null;
      ready = false;
      desiredVisible = false;
      abortPending();
      stopLoad();
      const old = view;
      view = null;
      try { old?.remove?.(); } catch { /* the window is gone */ }
      active = false;
      if (wasActive) emit({ state: "closed" });
    };
    addListener(wc, "render-process-gone", onCrash);
    addListener(wc, "destroyed", onDestroyed);
    const seq = ++loadSeq;
    beginLoad(token, nextView, seq, () => wc.loadURL(`${nextOrigin}/`));
  }

  async function reload() {
    const target = view;
    if (!target || !origin) return;
    const token = generation;
    const host = new URL(origin).hostname;
    stopLoad();
    ready = false;
    target.setVisible?.(false);
    const seq = ++loadSeq;
    emit({ state: "opening" });
    abortPending();
    const controller = new AbortController();
    pendingController = controller;
    const allowed = await hostIsTailnet(host, resolveHost, controller);
    if (pendingController === controller) pendingController = null;
    if (token !== generation || view !== target || seq !== loadSeq) return;
    if (!allowed) {
      fail(token, NO_ANSWER);
      return;
    }
    beginLoad(token, target, seq, () => target.webContents.reload());
  }

  function close() {
    const wasActive = active;
    resetViewState();
    active = false;
    if (wasActive) emit({ state: "closed" });
  }

  return {
    open,
    setBounds(next) { setBounds(next); },
    hide() {
      desiredVisible = false;
      view?.setVisible?.(false);
    },
    show() {
      desiredVisible = true;
      if (view && ready) {
        setBounds(bounds);
        view.setVisible?.(true);
      }
    },
    reload,
    close,
  };
}
