// The Studio view's lifecycle: check the address's API, then load its page in a
// WebContentsView that the shell builds and secures. Electron stays outside so
// the order, failures and late answers can be tested.
import { parseStudioAddress, readStudioInfo } from "./studio-address.js";

const NO_ANSWER = "Studio does not answer. Is Tailscale on, on this device and on the computer?";
const STOPPED = "Studio stopped. Try again.";
const PROBE_TIMEOUT_MS = 8000;
const MAX_RESPONSE_BYTES = 65536;
const TIMEOUT = { timeout: true };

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

/** Ask one Studio origin's API, with the shared time limit, cookies and cache off, and a bounded body. */
export async function askStudio(origin, request, { timeoutMs = PROBE_TIMEOUT_MS, controller = new AbortController() } = {}) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      try { controller.abort(); } catch { /* already aborted */ }
      resolve(TIMEOUT);
    }, timeoutMs);
  });
  try {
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
    const response = await Promise.race([asking, timeout]);
    if (response === TIMEOUT) return { ok: false, message: NO_ANSWER };
    if (response.status !== 200) {
      try { await response.body?.cancel?.(); } catch { /* no body to cancel */ }
      return { ok: false, message: readStudioInfo(response.status, "") };
    }
    const body = await Promise.race([readBounded(response, MAX_RESPONSE_BYTES), timeout]);
    if (body === TIMEOUT) return { ok: false, message: NO_ANSWER };
    if (body.tooLarge) return { ok: false, message: readStudioInfo(200, null) };
    const message = readStudioInfo(response.status, body.text);
    return message ? { ok: false, message } : { ok: true };
  } catch {
    return { ok: false, message: NO_ANSWER };
  } finally {
    clearTimeout(timer);
  }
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

export function createStudioView({ createView, request, onState, contentSize }) {
  let view = null;
  let origin = null;
  let generation = 0;
  let ready = false;
  let desiredVisible = false;
  let bounds = normalizeBounds(null);
  let pendingController = null;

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
  const fail = (token, message) => {
    if (token !== generation) return;
    generation += 1;
    origin = null;
    abortPending();
    dropView();
    emit({ state: "failed", message });
  };
  const markReady = (token, target) => {
    if (token !== generation || view !== target || !view) return;
    if (ready) return;
    ready = true;
    if (desiredVisible) {
      setBounds(bounds);
      view.setVisible?.(true);
    }
    emit({ state: "ready" });
  };

  async function open(addressText, nextBounds) {
    let nextOrigin;
    try {
      ({ origin: nextOrigin } = parseStudioAddress(addressText));
    } catch (error) {
      close();
      emit({ state: "failed", message: error.message });
      return;
    }
    setBounds(nextBounds);
    desiredVisible = true;
    if (origin === nextOrigin && (view || pendingController)) {
      view?.setBounds?.(bounds);
      if (view && ready) view.setVisible?.(true);
      return;
    }
    close();
    desiredVisible = true;
    const token = ++generation;
    origin = nextOrigin;
    ready = false;
    emit({ state: "opening" });

    const controller = new AbortController();
    pendingController = controller;
    const answer = await askStudio(nextOrigin, request, { controller });
    if (pendingController === controller) pendingController = null;
    if (token !== generation) return;
    if (!answer.ok) {
      origin = null;
      emit({ state: "failed", message: answer.message });
      return;
    }

    let nextView;
    try {
      nextView = createView(nextOrigin);
    } catch {
      if (token === generation) {
        origin = null;
        emit({ state: "failed", message: NO_ANSWER });
      }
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
    const onFinish = () => markReady(token, nextView);
    const onFail = (_event, errorCode, _description, _url, isMainFrame) => {
      if (token !== generation || view !== nextView) return;
      if (isMainFrame === false || errorCode === -3) return;
      fail(token, NO_ANSWER);
    };
    const onCrash = () => {
      if (token !== generation || view !== nextView) return;
      fail(token, STOPPED);
    };
    wc?.on?.("did-finish-load", onFinish);
    wc?.on?.("did-fail-load", onFail);
    wc?.on?.("render-process-gone", onCrash);
    let loading;
    try {
      loading = wc.loadURL(`${nextOrigin}/`);
    } catch {
      fail(token, NO_ANSWER);
      return;
    }
    if (loading?.then) {
      loading.then(
        () => markReady(token, nextView),
        () => { if (token === generation && view === nextView) fail(token, NO_ANSWER); },
      );
    }
  }

  function close() {
    generation += 1;
    origin = null;
    ready = false;
    desiredVisible = false;
    abortPending();
    dropView();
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
    reload() {
      if (!view || !origin) return;
      ready = false;
      view.setVisible?.(false);
      emit({ state: "opening" });
      try {
        const loading = view.webContents.reload();
        const token = generation;
        const target = view;
        if (loading?.then) {
          loading.then(
            () => markReady(token, target),
            () => { if (token === generation && view === target) fail(token, NO_ANSWER); },
          );
        }
      } catch {
        fail(generation, NO_ANSWER);
      }
    },
    close,
  };
}
