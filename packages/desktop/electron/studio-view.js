// The Studio view's lifecycle: check the address and its resolved Tailscale
// addresses, ask the API, then load its page in a WebContentsView that the
// shell builds and secures. Electron stays outside so order, failures, time
// limits and late answers can be tested.
import { isTailnetAddress, parseStudioAddress, readStudioInfo, studioRequestAllowed } from "./studio-address.js";

const NO_ANSWER = "Studio does not answer. Is Tailscale on, on this device and on the computer?";
export const STUDIO_OFF = "Tailscale is off on this computer.";
const STOPPED = "Studio stopped. Try again.";
const PROBE_TIMEOUT_MS = 8000;
const LOAD_TIMEOUT_MS = 20000;
const LEAVE_TIMEOUT_MS = 5000;
const MAX_RESPONSE_BYTES = 65536;

function whole(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.round(number)) : 0;
}

/** Studio's list shows small versions: the address of the whole file behind one, or the picture's own. */
export function studioWholeFile(url) {
  const whole = new URL(url);
  whole.pathname = whole.pathname.replace(/\/small\/([^/]+)$/, "/results/$1");
  return whole.href;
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

/** Whether a request of the Studio session may go out: to the view's origin, or without a page to /api of an
 * address under test, and only while Tailscale is up here and that name leads to a Tailscale address. Both
 * are asked again for each request: Tailscale may go off while the page is open. */
export async function studioRequestPasses(details, { origin, probes }, resolveHost, tailscaleUp) {
  const { url } = details;
  const tested = !details.webContentsId && probes.some((probe) => url === `${probe}/api`);
  if (!tested && !studioRequestAllowed(url, origin)) return false;
  const { protocol, hostname } = new URL(url);
  if (protocol !== "http:" && protocol !== "ws:") return true;
  return tailscaleUp() && hostIsTailnet(hostname, resolveHost);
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
  } catch (error) {
    // Electron's fetch rejects a redirect under `redirect: "manual"`.
    return { ok: false, message: /redirect/i.test(error?.message) ? readStudioInfo(302, "") : NO_ANSWER };
  }
}

/**
 * The one Studio view.
 *
 * `confirmLeave()` asks the person, at once and in the way of everything else, whether unsaved work in the
 * page may go, and `confirmHung()` whether a page that does not answer may be closed with what is in it.
 * `focusApp()` gives the keyboard to the app's own page.
 */
export function createStudioView({ createView, request, onState, contentSize, resolveHost, tailscaleUp, confirmLeave, confirmHung, focusApp }) {
  let view = null;
  let origin = null;
  // The address asked for last. The page of an older one stays while the person keeps its work.
  let wanted = null;
  let generation = 0;
  let openSeq = 0;
  let loadSeq = 0;
  let ready = false;
  // Told to load itself again, but still the old page, with what is in it.
  let unloading = false;
  // Why a whole page is hidden, when Tailscale is off.
  let held = null;
  // Something of the app covers the view, which had the keyboard.
  let coveredFocus = false;
  let desiredVisible = false;
  let active = false;
  let leaving = null;
  let stayed = null;
  let bounds = normalizeBounds(null);
  let pendingController = null;
  let loadCleanup = null;
  /** A time limit that can wait for the person to answer a question. */
  const timeLimit = (ms) => {
    let timer = null;
    let over = null;
    const stop = () => { clearTimeout(timer); timer = null; };
    const start = (fn) => { stop(); over = fn; timer = setTimeout(() => { timer = null; fn(); }, ms); };
    return { start, stop, pause: () => { const running = timer !== null; stop(); return () => { if (running) start(over); }; } };
  };
  const loadLimit = timeLimit(LOAD_TIMEOUT_MS);
  const leaveLimit = timeLimit(LEAVE_TIMEOUT_MS);
  /** Whether there is a page that may have work in it. */
  const hasPage = () => !!view && (ready || unloading);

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
  const noAnswer = () => (tailscaleUp() ? NO_ANSWER : STUDIO_OFF);
  /** Why `host` may not be asked, or null when it may. */
  const refusal = async (host, controller) => {
    if (!tailscaleUp()) return STUDIO_OFF;
    return (await hostIsTailnet(host, resolveHost, controller)) ? null : NO_ANSWER;
  };
  const setShown = (shown) => {
    // A hidden view would keep the keyboard, and typing would go nowhere.
    if (!shown && view?.webContents?.isFocused?.()) {
      coveredFocus = true;
      focusApp?.();
    }
    view?.setVisible?.(shown);
  };
  const closeView = (target) => {
    try { target?.remove?.(); } catch { /* the window is gone */ }
    try { target?.webContents?.close?.(); } catch { /* already gone */ }
  };
  const dropView = () => {
    const old = view;
    if (old) setShown(false);
    view = null;
    ready = false;
    unloading = false;
    held = null;
    coveredFocus = false;
    closeView(old);
  };
  const abortPending = () => {
    try { pendingController?.abort(); } catch { /* already settled */ }
    pendingController = null;
  };
  const stopLoad = () => {
    loadLimit.stop();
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
    unloading = false;
    ready = true;
    showReady();
  };
  const showReady = () => {
    if (desiredVisible) {
      setBounds(bounds);
      setShown(true);
    }
    emit({ state: "ready" });
  };
  /** The person keeps the page: what was going to replace it is off. */
  const stay = () => {
    stopLoad();
    loadSeq += 1;
    unloading = false;
    ready = true;
    if (held) emit({ state: "failed", message: held });
    else showReady();
  };

  function beginLoad(token, target, seq, start) {
    stopLoad();
    const wc = target.webContents;
    const stillActive = () => token === generation && view === target && seq === loadSeq;
    const finished = () => { if (stillActive()) markReady(token, target, seq); };
    const failed = (error) => {
      // A page that goes on to another while it loads aborts the first load. The next one ends it, or the time limit.
      if (stillActive() && error?.code !== "ERR_ABORTED") fail(token, noAnswer());
    };
    const begun = (details) => {
      if (stillActive() && details?.isMainFrame && !details.isSameDocument) unloading = false;
    };
    loadLimit.start(() => {
      if (stillActive() && unloading && !confirmHung?.()) stay();
      else failed();
    });
    addListener(wc, "did-finish-load", finished);
    addListener(wc, "did-start-navigation", begun);
    loadCleanup = () => {
      removeListener(wc, "did-finish-load", finished);
      removeListener(wc, "did-start-navigation", begun);
    };
    try {
      Promise.resolve(start()).catch(failed);
    } catch (error) {
      failed(error);
    }
  }

  async function open(addressText, nextBounds) {
    openSeq += 1;
    let nextOrigin;
    let host;
    try {
      ({ origin: nextOrigin } = parseStudioAddress(addressText));
      host = new URL(nextOrigin).hostname;
    } catch (error) {
      if (hasPage() && !(await leave())) return;
      resetViewState();
      active = false;
      emit({ state: "failed", message: error.message });
      return;
    }
    wanted = nextOrigin;
    setBounds(nextBounds);
    desiredVisible = true;
    if (origin === nextOrigin && (view || pendingController)) {
      if (held) await showHeld(host);
      else if (ready) showReady();
      else emit({ state: "opening" });
      return;
    }
    const opened = openSeq;
    if (hasPage()) {
      // The page goes for another one, which the section need not hear about.
      active = false;
      const left = await leave();
      if (view) active = true;
      if (!left) return;
      if (opened !== openSeq) return;
    }
    resetViewState();
    desiredVisible = true;
    const token = generation;
    origin = nextOrigin;
    active = true;
    emit({ state: "opening" });

    const controller = new AbortController();
    pendingController = controller;
    const refused = await refusal(host, controller);
    if (token !== generation) return;
    if (refused) { fail(token, refused); return; }
    const answer = await askStudio(nextOrigin, request, { controller });
    if (token !== generation) return;
    if (!answer.ok) { fail(token, answer.message); return; }
    const refusedSince = await refusal(host, controller);
    if (token !== generation) return;
    if (refusedSince) { fail(token, refusedSince); return; }
    pendingController = null;

    let nextView;
    try {
      nextView = createView(nextOrigin);
    } catch {
      fail(token, NO_ANSWER);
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
      unloading = false;
      held = null;
      coveredFocus = false;
      desiredVisible = false;
      abortPending();
      stopLoad();
      const old = view;
      view = null;
      try { old?.remove?.(); } catch { /* the window is gone */ }
      active = false;
      if (wasActive) emit({ state: "closed" });
    };
    // Also after the page is ready: it may follow a link, or load itself again, while nothing answers.
    const onFailLoad = (_event, errorCode, _description, _url, isMainFrame) => {
      if (token === generation && view === nextView && isMainFrame !== false && errorCode !== -3) fail(token, noAnswer());
    };
    const onPreventUnload = (event) => {
      const goOn = [loadLimit.pause(), leaveLimit.pause()];
      if (confirmLeave?.()) {
        event.preventDefault();
        for (const resume of goOn) resume();
        return;
      }
      if (token !== generation || view !== nextView) return;
      stay();
      stayed?.();
    };
    addListener(wc, "did-fail-load", onFailLoad);
    addListener(wc, "will-prevent-unload", onPreventUnload);
    addListener(wc, "render-process-gone", onCrash);
    addListener(wc, "destroyed", onDestroyed);
    const seq = ++loadSeq;
    beginLoad(token, nextView, seq, () => wc.loadURL(`${nextOrigin}/`));
  }

  /** Whether the whole page may be used now. If not, it is kept out of sight, with the work in it. */
  async function mayGoOn(host) {
    const [token, target, seq] = [generation, view, loadSeq];
    abortPending();
    const controller = new AbortController();
    pendingController = controller;
    const refused = await refusal(host, controller);
    if (pendingController === controller) pendingController = null;
    if (token !== generation || view !== target || seq !== loadSeq || controller.signal.aborted) return false;
    held = refused;
    if (refused) {
      setShown(false);
      emit({ state: "failed", message: refused });
    }
    return !refused;
  }

  async function showHeld(host) {
    emit({ state: "opening" });
    if (await mayGoOn(host)) showReady();
  }

  async function reload() {
    const target = view;
    if (!target || !origin) return;
    if (wanted && wanted !== origin) { await open(wanted, bounds); return; }
    const token = generation;
    const host = new URL(origin).hostname;
    if (hasPage()) {
      if (!(await mayGoOn(host))) return;
    } else {
      stopLoad();
      loadSeq += 1;
      const refused = await refusal(host);
      if (token !== generation || view !== target) return;
      if (refused) { fail(token, refused); return; }
    }
    unloading = hasPage();
    ready = false;
    setShown(false);
    const seq = ++loadSeq;
    emit({ state: "opening" });
    beginLoad(token, target, seq, () => target.webContents.reload());
  }

  /** Close the view for good, unless its page has unsaved work that the person keeps. Whether it is gone. */
  function leave() {
    if (!hasPage()) { close(); return Promise.resolve(true); }
    const target = view;
    if (leaving) return leaving;
    let over = false;
    const going = new Promise((resolve) => {
      const done = (left) => {
        leaveLimit.stop();
        over = true;
        stayed = null;
        leaving = null;
        removeListener(target.webContents, "destroyed", gone);
        resolve(left);
      };
      const gone = () => done(true);
      leaveLimit.start(() => {
        if (view === target) {
          if (!confirmHung?.()) { stay(); done(false); return; }
          close();
        }
        done(true);
      });
      stayed = () => done(false);
      addListener(target.webContents, "destroyed", gone);
      target.webContents.close({ waitForBeforeUnload: true });
    });
    // The page may have answered at once.
    if (!over) leaving = going;
    return going;
  }

  function close() {
    const wasActive = active;
    openSeq += 1;
    resetViewState();
    active = false;
    if (wasActive) emit({ state: "closed" });
  }

  return {
    open,
    setBounds(next) { setBounds(next); },
    /** `covered` when something of the app lies over the view for a while, and the keyboard is to come back. */
    hide(covered = false) {
      desiredVisible = false;
      setShown(false);
      if (!covered) coveredFocus = false;
    },
    /** `mayFocus` unless the person is typing in the app. */
    show(mayFocus = false) {
      desiredVisible = true;
      if (view && ready && !held) {
        setBounds(bounds);
        setShown(true);
        if (coveredFocus && mayFocus) view.webContents.focus();
        coveredFocus = false;
      }
    },
    reload,
    leave,
    close,
    /** The origin of the view, or of the one being opened. */
    origin: () => origin,
  };
}
