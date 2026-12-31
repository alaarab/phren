import { expect, test } from "@playwright/test";
import { linkUi, startHarness, type Harness } from "./helpers.js";

let h: Harness;
let unlinkUi: () => void;

test.beforeAll(async () => { unlinkUi = linkUi(); h = await startHarness("start-retry"); });
test.afterAll(async () => { await h?.close(); unlinkUi(); });

// What a network change does: the browser cancels the request, and the module is never asked for again.
for (const file of ["shell/drafts.js", "theme.css"]) {
  test(`the page starts although the browser cancelled ${file} once`, async ({ page }) => {
    let asked = 0;
    await page.route(`**/${file}`, (route) => (++asked === 1 ? route.abort("failed") : route.continue()));
    await page.goto(h.url, { waitUntil: "domcontentloaded" });
    await expect(page.locator('.section-pill[data-section="agents"]')).toBeVisible();
    await expect.poll(() => asked).toBe(2);
    await expect(page.locator(".titlebar")).toHaveCSS("display", "flex");
  });
}

test("a module that never comes stops after three more loads", async ({ page }) => {
  let asked = 0;
  await page.route("**/shell/drafts.js", (route) => { asked++; return route.abort("failed"); });
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  await expect.poll(() => asked).toBe(4);
  await page.waitForTimeout(1500);
  expect(asked).toBe(4);
});

test("a stylesheet that fails in a running app does not reload the window", async ({ page }) => {
  let loads = 0;
  page.on("framenavigated", (frame) => { if (frame === page.mainFrame() && !frame.url().includes("#")) loads++; });
  await page.route("**/late.css", (route) => route.abort("failed"));
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  await expect(page.locator('.section-pill[data-section="agents"]')).toBeVisible();
  const before = loads;
  const failed = await page.evaluate(() => new Promise((done) => {
    (window as unknown as { unsaved: string }).unsaved = "still here";
    const link = Object.assign(document.createElement("link"), { rel: "stylesheet", href: "/late.css" });
    link.addEventListener("error", () => done(true));
    document.head.append(link);
  }));
  expect(failed).toBe(true);
  await page.waitForTimeout(1000);
  expect(loads).toBe(before);
  expect(await page.evaluate(() => (window as unknown as { unsaved?: string }).unsaved)).toBe("still here");
});
