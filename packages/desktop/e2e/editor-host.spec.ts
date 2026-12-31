import { expect, test } from "@playwright/test";
import { linkUi, startHarness, type Harness } from "./helpers.js";

// The app falls back to plain Monaco without a word when VS Code's editor
// cannot start, so this asks the bundle itself.
let h: Harness;
let unlink: () => void;
test.beforeAll(async () => { unlink = linkUi(); h = await startHarness("editor-host"); });
test.afterAll(async () => { await h?.close(); unlink(); });

test("VS Code's editor starts with its theme, colours TypeScript and takes typing", async ({ page }, info) => {
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  await page.evaluate(async () => {
    const w = window as any;
    await import("/editor-host/editor-host.js" as string);
    await w.PhrenEditorHost.ready;
    const el = document.createElement("div");
    el.id = "editor-check";
    el.style.cssText = "position:fixed;inset:0;z-index:999";
    document.body.append(el);
    w.checked = w.PhrenEditorHost.monaco.editor.create(el, {
      model: w.PhrenEditorHost.monaco.editor.createModel("// a note\nexport const answer: number = 42;\nconst name = \"phren\";\n", "typescript"),
    });
  });
  const line = page.locator("#editor-check .view-line", { hasText: "export const answer" });
  await expect(line).toBeVisible();
  const colours = () => line.locator("span > span").evaluateAll((spans) => new Set(spans.map((span) => getComputedStyle(span).color)).size);
  await expect.poll(colours, { timeout: 15_000 }).toBeGreaterThan(2);
  expect(await page.evaluate(() => (window as any).PhrenEditorHost.currentTheme())).toContain("Phren");
  await line.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" // typed");
  await expect(page.locator("#editor-check .view-line", { hasText: "// typed" })).toBeVisible();
  await page.screenshot({ path: info.outputPath("editor.png") });
  expect(problems).toEqual([]);
});
