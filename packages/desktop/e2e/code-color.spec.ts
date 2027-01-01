import { expect, test } from "@playwright/test";
import { openApp, startHarness, type Harness } from "./helpers.js";

let h: Harness;
test.beforeEach(async () => { h = await startHarness("code-color"); });
test.afterEach(async () => { await h.close(); });

test("a command stands one step per line in colour, and its text stays what it was", async ({ page }) => {
  await openApp(page, h.url);
  const command = 'cd ~/site; grep -rn "start" src | head -5 && npm test # quick';
  const got = await page.evaluate(async (text) => {
    const { commandInto, colorInto } = await import("/chat/code-color.js" as string);
    const box = document.createElement("div");
    box.id = "probe"; box.className = "ct-tool-detail";
    box.style.cssText = "position:fixed;inset:0 auto auto 0;width:640px;z-index:999;padding:12px;background:var(--bg)";
    const pre = document.createElement("pre"), json = document.createElement("pre");
    pre.className = json.className = "ct-pre";
    commandInto(pre, text);
    colorInto(json, '{ "name": "phren", "count": 3, "ok": true }', "data");
    box.append(pre, json); document.body.append(box);
    return { steps: pre.querySelectorAll(".cc-step").length, text: pre.textContent!.replace(/\s+/g, ""), kinds: new Set([...box.querySelectorAll("[class^=cc-]")].map((e) => getComputedStyle(e).color)).size };
  }, command);
  expect(got.steps).toBeGreaterThan(1);
  expect(got.text).toBe(command.replace(/\s+/g, ""));
  expect(got.kinds).toBeGreaterThan(3);
});
