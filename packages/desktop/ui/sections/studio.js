// Studio: the web page of Phren Studio from one of the person's computers, in
// a native WebContentsView that lies above this section. The page here is only
// its frame and states; the shell owns the view's bounds and visibility.
import { el } from "../dom.js";
import { areaOnTop, watchAreaTop } from "../shell/layers.js";
import { sectionHandle, showSection } from "../shell/sections.js";
import { readStudioAddress } from "./settings/prefs.js";

const CSS_HREF = "./sections/studio.css";
const EMPTY_TEXT = "Make pictures, materials and 3D shapes with Phren Studio on your own computer.";
const BROWSER_TEXT = "Studio opens in the Phren desktop app.";
const OPENING_TEXT = "Opening Studio";

function ensureCss() {
  if (document.querySelector("link[data-studio-css]")) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS_HREF;
  link.dataset.studioCss = "1";
  document.head.append(link);
}

export function mountStudio(root) {
  ensureCss();
  const doc = root.ownerDocument ?? document;
  const win = doc.defaultView ?? window;
  const shell = win.phrenDesktop ?? null;
  const hasShell = !!(shell && typeof shell.studioOpen === "function");

  const wrap = el("div", "studio");
  const head = el("div", "studio-head");
  const title = el("h1", "studio-title", "Studio");
  const spacer = el("span", "studio-spacer");
  const reloadBtn = el("button", "studio-btn", "Reload");
  reloadBtn.type = "button";
  const settingsBtn = el("button", "studio-btn", "Settings");
  settingsBtn.type = "button";
  head.append(title, spacer, reloadBtn, settingsBtn);

  const stage = el("div", "studio-stage");
  const area = el("div", "studio-area");
  const empty = el("div", "studio-empty");
  const emptyText = el("p", "studio-empty-text", EMPTY_TEXT);
  const emptySettingsBtn = el("button", "studio-btn accent", "Open Settings");
  emptySettingsBtn.type = "button";
  empty.append(emptyText, emptySettingsBtn);

  const opening = el("div", "studio-empty studio-opening", OPENING_TEXT);
  opening.hidden = true;

  const failed = el("div", "studio-empty studio-failed");
  const failedText = el("p", "studio-failed-text", "");
  const tryAgainBtn = el("button", "studio-btn accent", "Try again");
  tryAgainBtn.type = "button";
  const failedSettingsBtn = el("button", "studio-btn", "Open Settings");
  failedSettingsBtn.type = "button";
  const failedActions = el("div", "studio-actions");
  failedActions.append(tryAgainBtn, failedSettingsBtn);
  failed.append(failedText, failedActions);
  failed.hidden = true;

  stage.append(area, empty, opening, failed);
  wrap.append(head, stage);
  root.append(wrap);

  let address = readStudioAddress();
  let screen = hasShell ? "empty" : "browser";
  let failMessage = "";
  let openedAddress = null;
  let visible = false;
  let covered = false;

  let coverage = null;

  function startCoverage() {
    if (!hasShell || coverage || !visible) return;
    coverage = watchAreaTop(area, (onTop) => {
      covered = !onTop;
      syncView();
    }, doc);
  }

  function stopCoverage() {
    coverage?.stop?.();
    coverage = null;
  }

  function refreshCoverage() {
    if (!visible || !hasShell) return;
    if (coverage) coverage.check();
    else covered = !areaOnTop(area, doc);
  }

  function openSettings() {
    showSection("settings");
    sectionHandle("settings")?.open?.("studio");
  }

  function boundsNow() {
    const rect = area.getBoundingClientRect?.() ?? { left: 0, top: 0, width: 0, height: 0 };
    const x = Math.max(0, Math.round(Number(rect.left ?? rect.x ?? 0)));
    const y = Math.max(0, Math.round(Number(rect.top ?? rect.y ?? 0)));
    const width = Math.max(0, Math.round(Number(rect.width ?? 0)));
    const height = Math.max(0, Math.round(Number(rect.height ?? 0)));
    return { x, y, width, height };
  }

  function sendBounds() {
    if (!hasShell || !visible) return;
    shell.studioBounds?.(boundsNow());
  }

  /** Whether the keyboard is in a field of the app that can be seen. */
  function typing() {
    const at = doc.activeElement;
    return !!at && (/^(?:INPUT|TEXTAREA|SELECT)$/.test(at.tagName) || at.isContentEditable === true) &&
      (at.getClientRects?.().length ?? 0) > 0;
  }

  function syncView() {
    if (!hasShell) return;
    const want = visible && !covered && screen === "ready" && !!address;
    if (want) {
      sendBounds();
      shell.studioShow?.(!typing());
    } else {
      shell.studioHide?.(visible && covered);
    }
  }

  function render() {
    empty.hidden = !(screen === "empty" || screen === "browser");
    opening.hidden = screen !== "opening";
    failed.hidden = screen !== "failed";
    emptyText.textContent = hasShell ? EMPTY_TEXT : BROWSER_TEXT;
    emptySettingsBtn.hidden = !hasShell;
    failedText.textContent = failMessage;
    reloadBtn.disabled = !hasShell || !address;
  }

  function openAddress(text) {
    const next = String(text ?? "").trim();
    if (!next) {
      screen = hasShell ? "empty" : "browser";
      openedAddress = null;
      render();
      syncView();
      return;
    }
    if (!hasShell) {
      screen = "browser";
      render();
      return;
    }
    openedAddress = next;
    failMessage = "";
    screen = "opening";
    render();
    refreshCoverage();
    shell.studioOpen(next, boundsNow());
    syncView();
  }

  function onState(next) {
    if (!hasShell) return;
    if (next?.state === "closed") {
      const failed = screen === "failed";
      openedAddress = null;
      failMessage = "";
      if (visible && address && !failed) {
        openAddress(address);
        return;
      }
      if (!failed || !visible) screen = hasShell ? "empty" : "browser";
      render();
      if (visible) refreshCoverage();
      syncView();
      return;
    }
    if (next?.state === "opening") {
      screen = "opening";
      failMessage = "";
    } else if (next?.state === "ready") {
      screen = "ready";
      failMessage = "";
    } else if (next?.state === "failed") {
      screen = "failed";
      failMessage = String(next.message ?? "");
    } else {
      return;
    }
    render();
    if (visible) refreshCoverage();
    syncView();
  }

  function addressChanged(event) {
    const next = typeof event?.detail === "string" ? event.detail : readStudioAddress();
    if (next === address) return;
    address = next;
    openedAddress = null;
    failMessage = "";
    if (!hasShell) {
      screen = "browser";
      render();
      return;
    }
    if (!address) {
      shell.studioClose?.();
      screen = "empty";
      render();
      syncView();
      return;
    }
    // The old page stays until Studio is looked at: only then is it asked about.
    screen = "empty";
    render();
    if (visible) openAddress(address);
    else syncView();
  }

  function onReload() {
    if (!hasShell || !address) return;
    if (screen === "failed") openAddress(address);
    else if (screen === "ready" || screen === "opening") shell.studioReload?.();
  }

  reloadBtn.addEventListener("click", onReload);
  settingsBtn.addEventListener("click", openSettings);
  emptySettingsBtn.addEventListener("click", openSettings);
  failedSettingsBtn.addEventListener("click", openSettings);
  tryAgainBtn.addEventListener("click", () => {
    if (address) openAddress(address);
  });

  const onStateEvent = shell?.onStudioState?.((state) => onState(state));
  doc.addEventListener("phren:studio-address", addressChanged);
  const onResize = () => { if (visible && screen === "ready") sendBounds(); };
  const onScroll = () => { if (visible && screen === "ready") sendBounds(); };
  win.addEventListener?.("resize", onResize);
  win.addEventListener?.("scroll", onScroll, true);

  let observer = null;
  const Observer = win.ResizeObserver ?? globalThis.ResizeObserver;
  if (Observer) {
    observer = new Observer(() => {
      if (!visible) return;
      refreshCoverage();
      if (screen === "ready") sendBounds();
      syncView();
    });
    observer.observe?.(area);
  }

  render();

  return {
    show() {
      visible = true;
      if (!hasShell) {
        screen = "browser";
        render();
        return;
      }
      startCoverage();
      refreshCoverage();
      if (!address) {
        screen = "empty";
        render();
        syncView();
        return;
      }
      if (openedAddress === address && (screen === "ready" || screen === "opening" || screen === "failed")) {
        render();
        syncView();
        return;
      }
      openAddress(address);
    },
    hide() {
      visible = false;
      stopCoverage();
      if (hasShell) shell.studioHide?.(false);
    },
    destroy() {
      stopCoverage();
      onStateEvent?.();
      doc.removeEventListener("phren:studio-address", addressChanged);
      win.removeEventListener?.("resize", onResize);
      win.removeEventListener?.("scroll", onScroll, true);
      observer?.disconnect?.();
    },
  };
}
