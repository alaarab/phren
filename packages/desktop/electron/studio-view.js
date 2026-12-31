// The Studio view's lifecycle: check the address's API, then load its page in a
// WebContentsView that the shell builds and secures. Electron stays outside so
// the order, failures and late answers can be tested.
import { parseStudioAddress, readStudioInfo } from "./studio-address.js";

const NO_ANSWER = "Studio does not answer. Is Tailscale on, on this device and on the computer?";
const PROBE_TIMEOUT_MS = 8000;

function whole(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.round(number)) : 0;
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
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error("Timed out")); }, PROBE_TIMEOUT_MS);
    });
    let response;
    let text;
    try {
      const asking = (() => {
        try {
          return Promise.resolve(request(`${nextOrigin}/api`, {
            method: "GET",
            headers: { "X-Phren-Studio": "app" },
            redirect: "manual",
            signal: controller.signal,
          }));
        } catch (error) {
          return Promise.reject(error);
        }
      })();
      response = await Promise.race([asking, timeout]);
      text = await Promise.race([Promise.resolve().then(() => response.text()), timeout]);
    } catch {
      clearTimeout(timer);
      if (pendingController === controller) pendingController = null;
      if (token !== generation) return;
      origin = null;
      emit({ state: "failed", message: NO_ANSWER });
      return;
    }
    clearTimeout(timer);
    if (pendingController === controller) pendingController = null;
    if (token !== generation) return;
    const message = readStudioInfo(response.status, text);
    if (message) {
      origin = null;
      emit({ state: "failed", message });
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
    wc?.on?.("did-finish-load", onFinish);
    wc?.on?.("did-fail-load", onFail);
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
