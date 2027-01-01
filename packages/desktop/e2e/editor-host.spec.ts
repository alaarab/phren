import { expect, test } from "@playwright/test";
import { linkUi, openApp, startHarness, type Harness } from "./helpers.js";

// The app falls back to plain Monaco without a word when VS Code's editor
// cannot start, so this asks the bundle itself.
let h: Harness;
let unlink: () => void;
test.beforeAll(async () => { unlink = linkUi(); h = await startHarness("editor-host"); });
test.afterAll(async () => { await h?.close(); unlink(); });

test("VS Code's editor starts with its theme, colours TypeScript and takes typing", async ({ page }, info) => {
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));
  await openApp(page, h.url);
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
  await page.evaluate(async () => (await import("/shell/theme.js" as string)).applyTheme("daylight"));
  await expect.poll(() => page.evaluate(() => (window as any).PhrenEditorHost.currentTheme())).toBe("Phren Daylight");
  await line.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" // typed");
  await expect(page.locator("#editor-check .view-line", { hasText: "// typed" })).toBeVisible();
  await page.screenshot({ path: info.outputPath("editor.png") });
  expect(problems).toEqual([]);
});

test("editor theme changes preserve settings and show the active list selection", async ({ page }) => {
  await openApp(page, h.url);
  await page.evaluate(async () => {
    await import("/editor-host/editor-host.js" as string);
    const host = (window as any).PhrenEditorHost;
    await host.ready;
    document.addEventListener("phren:editor-theme", () => { host.themeChanged = true; }, { once: true });
    await (await import("/shell/theme.js" as string)).applyTheme("daylight");
  });
  await expect.poll(() => page.evaluate(() => (window as any).PhrenEditorHost.currentTheme())).toBe("Phren Daylight");
  await expect.poll(() => page.evaluate(() => (window as any).PhrenEditorHost.themeChanged), { timeout: 5000 }).toBe(true);
  const settings = () => page.evaluate(() => {
    const editor = (window as any).PhrenEditorHost.vscode.workspace.getConfiguration("editor");
    return [editor.get("fontSize"), editor.get("minimap.enabled"), editor.get("scrollBeyondLastLine")];
  });
  expect.soft(await settings()).toEqual([13, false, false]);
  await page.evaluate(() => {
    const { monaco } = (window as any).PhrenEditorHost;
    const el = document.createElement("div");
    el.style.cssText = "position:fixed;inset:0;z-index:999";
    document.body.append(el);
    monaco.languages.registerCompletionItemProvider("plaintext", {
      provideCompletionItems: () => ({ suggestions: [{
        label: "sampleWord", kind: monaco.languages.CompletionItemKind.Text,
        insertText: "sampleWord", range: new monaco.Range(2, 1, 2, 4),
      }] }),
    });
    el.id = "suggest-check";
    monaco.editor.create(el, { value: "sampleWord\nsam", language: "plaintext" });
  });
  // The workbench can dismiss suggestions as it finishes configuring the new
  // editor. Reopen if needed and sample both colours on the same visible row.
  const row = page.locator("#suggest-check .suggest-widget .monaco-list-row.focused").first();
  await expect(async () => {
    if (!await row.isVisible()) {
      await page.locator("#suggest-check .view-line").last().click();
      await page.keyboard.press("End");
      await page.keyboard.press("Control+Space");
    }
    await expect(row).toBeVisible({ timeout: 1000 });
    const colours = await row.evaluate(el => {
      const style = getComputedStyle(el);
      return [style.backgroundColor, style.color];
    }, undefined, { timeout: 1000 });
    expect(colours).toEqual(["rgb(227, 222, 236)", "rgb(52, 48, 61)"]);
  }).toPass({ timeout: 8000 });
});

test("the editor picker tracks the app, resets an override and drops a missing theme", async ({ page }) => {
  await openApp(page, h.url);
  await page.evaluate(() => localStorage.setItem("phren.desktop.colorTheme", "Removed theme"));
  await page.reload();
  await page.locator('.section-pill[data-section="settings"]').click();
  await page.getByRole("radio", { name: "Daylight" }).click();
  const picker = page.locator(".ext-theme-select");
  const current = () => page.evaluate(() => (window as any).PhrenEditorHost?.currentTheme());
  await expect.poll(current, { timeout: 15_000 }).toBe("Phren Daylight");
  await expect(picker.locator("option:checked")).toContainText("Phren Daylight");
  await expect(picker.locator("option:checked")).toContainText("Same as the app");
  await picker.selectOption("Phren Charcoal");
  await expect.poll(current).toBe("Phren Charcoal");
  await picker.selectOption("");
  await expect.poll(current).toBe("Phren Daylight");
  await page.getByRole("radio", { name: "Slate" }).click();
  await expect(picker.locator("option:checked")).toContainText("Phren Charcoal");
  expect(await page.evaluate(() => localStorage.getItem("phren.desktop.colorTheme"))).toBeNull();
});
