import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { blockedUrl, browserPolicySchema, readBrowserPolicy, sensitiveAction, type TargetInfo } from "./browser-guard.js";

const button = (name: string, extra: Partial<TargetInfo> = {}): TargetInfo => ({ tag: "button", name, submits: false, formFields: [], ...extra });

describe("sensitiveAction", () => {
  it.each([
    ["Place order", button("Place order"), "payment"],
    ["Buy now link", { tag: "a", name: "Buy now", submits: false, formFields: [] }, "payment"],
    ["Continue in a card form", button("Continue", { submits: true, formFields: ["input cc-number cardnumber", "input cc-csc"] }), "payment"],
    ["Delete account", button("Delete account"), "delete"],
    ["Cancel my subscription", button("Cancel my subscription"), "delete"],
    ["Sign document", button("Sign document"), "sign"],
    ["I agree", { tag: "input", type: "submit", name: "I agree", submits: true, formFields: [] }, "sign"],
    ["Send", button("Send"), "send"],
    ["Submit on a message form", button("Submit", { submits: true, formFields: ["input email to", "textarea message"] }), "send"],
    ["Save on an always-ask site", button("Save", { submits: true }), "site", true],
    ["Enter in a message box", { tag: "button", name: "", submits: false, enterSends: true, formFields: [] }, "send"],
  ] as const)("holds %s", (_label, target, category, site = false) => {
    expect(sensitiveAction(target as TargetInfo, site)).toBe(category);
  });

  it.each([
    ["Sign in", button("Sign in", { submits: true, formFields: ["input username", "input password current-password"] })],
    ["Accept all cookies", button("Accept all cookies")],
    ["Send me a code", button("Send me a code")],
    ["Next", button("Next", { submits: true, formFields: ["input email"] })],
    ["a text field", { tag: "input", type: "text", name: "Delete me", submits: false, formFields: [] }],
    ["Save on an ordinary site", button("Save", { submits: true })],
  ] as const)("lets %s through", (_label, target) => {
    expect(sensitiveAction(target as TargetInfo, false)).toBeUndefined();
  });
});

describe("site policy", () => {
  const policy = browserPolicySchema.parse({ allow: ["example.com", "*.shop.test"], deny: ["admin.example.com"] });
  it.each([
    ["https://example.com/a", undefined],
    ["https://www.example.com/", undefined],
    ["https://admin.example.com/", "admin.example.com is on the browser deny list."],
    ["https://store.shop.test/", undefined],
    ["https://shop.test/", "shop.test is not on the browser allow list."],
    ["https://elsewhere.test/", "elsewhere.test is not on the browser allow list."],
    ["file:///etc/passwd", "file: pages are not opened by the browser agent."],
    ["about:blank", undefined],
  ])("%s", (url, reason) => { expect(blockedUrl(url, policy)).toBe(reason); });

  it("blocks everything when the policy file is broken, rather than nothing", () => {
    mkdirSync(".scratch", { recursive: true });
    const dir = mkdtempSync(path.resolve(".scratch/browser-policy-"));
    try {
      expect(blockedUrl("https://example.com/", readBrowserPolicy(dir))).toBeUndefined();
      writeFileSync(path.join(dir, "policy.json"), "{ not json");
      expect(blockedUrl("https://example.com/", readBrowserPolicy(dir))).toBe("example.com is on the browser deny list.");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
