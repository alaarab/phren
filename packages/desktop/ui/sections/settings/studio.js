// Settings › Studio: the Tailscale address of the computer running Phren Studio.
import { parseStudioAddress } from "../../studio-address.js";
import { readStudioAddress, writeStudioAddress } from "./prefs.js";
import { button, el, heading, noticeLine, showNotice } from "./ui.js";

const NO_ANSWER = "Studio does not answer. Is Tailscale on, on this device and on the computer?";

const PAUSE_MS = 1000;

export function buildStudio(page) {
  const [head] = heading("Studio");
  const intro = el("div", "settings-note", "Type the Tailscale address of the computer that runs Phren Studio.");
  const field = el("div", "settings-field");
  field.append(el("label", "settings-field-label", "Address"));
  const address = document.createElement("input");
  address.type = "text";
  address.className = "settings-input";
  address.placeholder = "my-mac.tailnet.ts.net";
  address.setAttribute("aria-label", "Address");
  address.value = readStudioAddress();
  const test = button("Test connection");
  field.append(address, test);
  const notice = noticeLine();
  const tailscale = el("div", "settings-note", "Studio is reached over Tailscale only, from devices signed in to your account.");
  page.append(head, intro, field, notice, tailscale);

  let testId = 0;
  let closed = false;

  function announce(value) {
    const event = typeof CustomEvent === "function"
      ? new CustomEvent("phren:studio-address", { detail: value })
      : { type: "phren:studio-address", detail: value };
    document.dispatchEvent?.(event);
  }

  let applied = address.value.trim();
  let pause = null;

  /** Whether the field holds something to use: an address, or nothing. Says what is wrong otherwise. */
  function usable(raw) {
    try {
      if (raw) parseStudioAddress(raw);
      showNotice(notice, "", false);
      return true;
    } catch (error) {
      showNotice(notice, error.message, true);
      return false;
    }
  }

  function use(raw) {
    clearTimeout(pause);
    if (raw === applied) return;
    applied = raw;
    writeStudioAddress(raw);
    if (!raw) window.phrenDesktop?.studioClose?.();
    announce(raw);
  }

  /** Take the address once it is whole. Half of one can be right as well, and another one closes the open page. */
  function commit() {
    clearTimeout(pause);
    const raw = address.value.trim();
    if (raw !== applied && usable(raw)) use(raw);
  }

  address.addEventListener("input", () => {
    testId += 1;
    clearTimeout(pause);
    if (usable(address.value.trim())) pause = setTimeout(commit, PAUSE_MS);
  });
  address.addEventListener("keydown", (event) => { if (event.key === "Enter") commit(); });
  address.addEventListener("blur", commit);

  test.addEventListener("click", async () => {
    const raw = address.value.trim();
    try {
      parseStudioAddress(raw);
    } catch (error) {
      showNotice(notice, error.message, true);
      return;
    }
    const id = ++testId;
    const shell = window.phrenDesktop;
    if (!shell?.studioTest) {
      showNotice(notice, "Studio opens in the Phren desktop app.", false);
      return;
    }
    showNotice(notice, "Testing\u2026", false);
    let result;
    try {
      result = await shell.studioTest(raw);
    } catch {
      result = { ok: false, message: NO_ANSWER };
    }
    if (closed || id !== testId || address.value.trim() !== raw) return;
    if (result?.ok) {
      use(raw);
      showNotice(notice, "Phren Studio answers.", false);
    } else {
      showNotice(notice, result?.message ?? NO_ANSWER, true);
    }
  });

  return { close() { commit(); closed = true; testId += 1; } };
}
