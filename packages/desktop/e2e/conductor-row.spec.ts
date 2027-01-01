import { expect, test } from "@playwright/test";
import { chatRow, openApp, overviewFrame, startHarness, type Harness } from "./helpers.js";

const children = [
  chatRow("builder", "Build the site", "working"),
  chatRow("lead", "A long task title", "working", { role: "conductor", currentStep: "Reading three returns" }),
];
let h: Harness;
test.beforeEach(async () => { h = await startHarness("conductor-row", { overviewFrames: [overviewFrame(children)] }); });
test.afterEach(async () => { await h.close(); });

for (const mode of ["project", "computer", "state"]) {
  test(`the conductor stands above every group and says what it does, by ${mode}`, async ({ page }) => {
    await page.addInitScript((m) => { localStorage.setItem("phren.desktop.sidebar.group", m); }, mode);
    await openApp(page, h.url);
    const row = page.locator(".sb-conductor");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("Conductor");
    await expect(row).toContainText("Reading three returns");
    await expect(row).not.toContainText("A long task title");
    await expect(page.locator(".sb-row")).toHaveCount(2);
    const top = (await row.boundingBox())!;
    const other = (await page.locator(".sb-row:not(.sb-conductor)").boundingBox())!;
    expect(top.y + top.height).toBeLessThan(other.y);
  });
}
