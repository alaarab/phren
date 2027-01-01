import { expect, test } from "@playwright/test";
import { chatRow, linkUi, openChat, overviewFrame, startHarness, type Harness } from "./helpers.js";

let harness: Harness | undefined;
let unlink: () => void;
test.beforeAll(() => { unlink = linkUi(); });
test.afterAll(() => unlink());
test.afterEach(async () => { await harness?.close(); harness = undefined; });

test("rows, header, composer and files stand close together, and no text is cut or smaller for it", async ({ page }) => {
  harness = await startHarness("compact", {
    overviewFrames: [overviewFrame([chatRow("one", "Fix the jumpy login page", "working"), chatRow("two", "Tidy up", "idle")])],
    transcriptFrames: [{ raw: { type: "user", uuid: "u", message: { role: "user", content: "Start here" } } }],
    routes: { "POST /v1/git/tree": () => ({ json: { entries: [{ name: "jumpy.ts", path: "jumpy.ts", kind: "file" }] } }) },
  });
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto(harness.url, { waitUntil: "domcontentloaded" });
  // By project a row is one line; by status it has two.
  expect((await page.locator(".sb-row").first().boundingBox())!.height).toBeLessThanOrEqual(24);
  await page.evaluate(() => localStorage.setItem("phren.desktop.sidebar.group", "status"));
  await page.reload({ waitUntil: "domcontentloaded" });
  await openChat(page, harness.url, "Fix the jumpy login page", "Start here");
  await page.locator("#side .bench-bar .segment", { hasText: "Files" }).click();
  await expect(page.locator(".ed-node")).toBeVisible();
  const height = async (selector: string) => (await page.locator(selector).first().boundingBox())!.height;
  expect(await height(".sb-row")).toBeLessThanOrEqual(36);
  expect(await height(".chat-header")).toBeLessThanOrEqual(34);
  expect(await height(".chat-composer")).toBeLessThanOrEqual(96);
  expect(await height(".ed-node")).toBeLessThanOrEqual(21);
  for (const [selector, size] of [[".sb-title", "12px"], [".sb-project", "12.5px"], [".chat-title", "14px"], [".pc-input", "13px"], [".ed-name", "12.5px"]] as const) {
    const text = page.locator(selector).first();
    await expect(text).toHaveCSS("font-size", size);
    expect(await text.evaluate((el) => el.scrollHeight - el.clientHeight), `${selector} is cut`).toBeLessThanOrEqual(0);
  }
});
