// Settings › Studio: the Tailscale address of the computer running Phren Studio.
import { parseStudioAddress } from "../../studio-address.js";
import { readStudioAddress, writeStudioAddress } from "./prefs.js";
import { button, el, heading, noticeLine, showNotice } from "./ui.js";

const NO_ANSWER = "Studio does not answer. Is Tailscale on, on this device and on the computer?";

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

  address.addEventListener("input", () => {
    testId += 1;
    const raw = address.value.trim();
    if (!raw) {
      writeStudioAddress("");
      showNotice(notice, "", false);
      window.phrenDesktop?.studioClose?.();
      announce("");
      return;
    }
    try {
      parseStudioAddress(raw);
      writeStudioAddress(raw);
      showNotice(notice, "", false);
      announce(raw);
    } catch (error) {
      showNotice(notice, error.message, true);
    }
  });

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
      writeStudioAddress(raw);
      showNotice(notice, "Phren Studio answers.", false);
      announce(raw);
    } else {
      showNotice(notice, result?.message ?? NO_ANSWER, true);
    }
  });

  return { close() { closed = true; testId += 1; } };
}
