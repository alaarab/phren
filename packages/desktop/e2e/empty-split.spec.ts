import { expect, type Page, test } from "@playwright/test";
import { chatRow, linkUi, overviewFrame, showDone, startHarness, type Harness } from "./helpers.js";

let h: Harness | undefined;
let unlinkUi: () => void;

test.beforeAll(() => { unlinkUi = linkUi(); });
test.afterAll(() => { unlinkUi(); });
test.beforeEach(async () => { h = await startHarness("empty-split", { overviewFrames: [overviewFrame([chatRow("alpha", "Alpha chat", "idle")])] }); });
test.afterEach(async ({ page }) => { await page.close(); await h?.close(); h = undefined; });

const tiles = (page: Page) => page.locator(".tiles-root .tile");
const close = (page: Page) => page.getByRole("button", { name: "Close split" });
const split = async (page: Page) => { await page.locator(".layout-more").click(); await page.locator('[data-act="split-right"]').click(); };

async function openAgents(page: Page) {
  await page.goto(h!.url, { waitUntil: "domcontentloaded" });
  await page.locator('.section-pill[data-section="agents"]').click();
  await showDone(page);
  await expect(page.locator(".sb-row")).toHaveCount(1);
}
async function openChat(page: Page) {
  await openAgents(page);
  await page.locator(".sb-row").click();
  await expect(page.locator(".doc-tab")).toHaveCount(1);
}

test("the \u00d7 closes an empty split and the chat beside it stays open", async ({ page }) => {
  await openChat(page);
  await expect(close(page)).toBeHidden(); // a tile with a tab has the tab's own \u00d7
  await split(page);
  await expect(tiles(page)).toHaveCount(2);
  await expect(close(page)).toHaveCount(1);
  await close(page).click();
  await expect(tiles(page)).toHaveCount(1);
  await expect(page.locator(".doc-tab.selected")).toContainText("Alpha chat");
  // It is gone from the saved layout too.
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator('.section-pill[data-section="agents"]').click();
  await expect(page.locator(".doc-tab")).toHaveCount(1);
  await expect(tiles(page)).toHaveCount(1);
});

test("Close split in the right-click menu closes it", async ({ page }) => {
  await openChat(page);
  await split(page);
  await page.locator(".tile-empty-title:visible").click({ button: "right" });
  await page.locator(".tab-menu").getByRole("menuitem", { name: "Close split" }).click();
  await expect(tiles(page)).toHaveCount(1);
  await expect(page.locator(".doc-tab")).toHaveCount(1);
});

test("the close_pane key closes the empty split first, then the tab", async ({ page }) => {
  await openChat(page);
  await split(page);
  await page.keyboard.press("Control+b");
  await page.keyboard.press("x");
  await expect(tiles(page)).toHaveCount(1);
  await expect(page.locator(".doc-tab")).toHaveCount(1);
  await page.keyboard.press("Control+b");
  await page.keyboard.press("x");
  await expect(page.locator(".doc-tab")).toHaveCount(0);
});

test("the last empty tile cannot be closed and has no \u00d7", async ({ page }) => {
  await openAgents(page);
  await expect(page.locator(".tile-empty-title")).toBeVisible();
  await expect(close(page)).toBeHidden();
  await split(page);
  await expect(close(page)).toHaveCount(2);
  await close(page).first().click();
  await expect(tiles(page)).toHaveCount(1);
  await expect(close(page)).toBeHidden();
});

test("closing a zoomed empty split does not leave the next split zoomed", async ({ page }) => {
  await openChat(page);
  await split(page);
  await page.locator(".layout-more").click();
  await page.locator('[data-act="zoom"]').click();
  await close(page).click();
  await expect(tiles(page)).toHaveCount(1);
  await split(page);
  await expect(tiles(page).filter({ visible: true })).toHaveCount(2);
});
