import { expect, test } from "@playwright/test";
import { chatRow, linkUi, overviewFrame, startHarness, type Harness } from "./helpers.js";

let h: Harness;
let unlink: () => void;
test.beforeAll(async () => {
  unlink = linkUi();
  h = await startHarness("calm");
});
test.afterAll(async () => { await h?.close(); unlink(); });

const computers = Array.from({ length: 6 }, (_, i) => ({
  computer: String(i), state: "online", overview: overviewFrame([chatRow(`chat-${i}`, `Chat ${i}`, "idle", { label: `project-${i}`, project: `project-${i}`, cwd: `/Users/you/project-${i}`, lastChangedAt: new Date().toISOString() })]),
}));
test.beforeEach(async ({ page }) => {
  await page.routeWebSocket("**/api/overview", (ws) => {
    ws.send(JSON.stringify({ type: "overview", merged: { computers } }));
  });
  await page.route("**/hosts/*/v1/**", (route) => route.fulfill({ json: {} }));
});

test("Home, Finished work and Conductor share six reads, and the changes of the five returns Home shows are read once", async ({ page }) => {
  let reads = 0;
  let diffs = 0;
  const target = { server: "default", workspace: "1", tab: "1", pane: "1", source: "codex", session: "1" };
  await page.route("**/v1/dispatch?*", async (route) => {
    reads++;
    const last = route.request().url().includes("/5/");
    if (last) await new Promise((resolve) => setTimeout(resolve, 850));
    const dispatches = last ? Array.from({ length: 106 }, (_, i) => ({
      id: String(i), label: `Return ${i}`, target,
      returned: { state: i < 5 ? "needs-you" : "done", at: new Date(Date.now() - 1000 * i).toISOString() },
    })) : [];
    await route.fulfill({ json: { dispatches } });
  });
  await page.route("**/v1/diff", (route) => { diffs++; return route.fulfill({ json: { files: [] } }); });
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  await expect.poll(() => reads).toBe(6);
  const finished = page.locator('[data-block="finished"]');
  await page.waitForTimeout(300);
  await expect(finished).not.toContainText("Nothing finished yet");
  await expect(finished).toContainText("Return 0");
  const pill = (section: string) => page.locator(`.section-pill[data-section="${section}"]`);
  await page.evaluate(() => { location.hash = "#/review"; });
  await expect(page.locator(".review-row").first()).toBeVisible();
  await page.waitForTimeout(300);
  expect(diffs).toBe(5);
  await page.locator(".review-row").filter({ hasText: "Return 7" }).first().click();
  await expect.poll(() => diffs).toBe(6);
  await page.evaluate(() => { location.hash = "#/conductor"; });
  await expect(page.locator(".conductor-row").first()).toBeVisible();
  await pill("home").click();
  expect(await finished.textContent()).toContain("Return 0");
  expect(reads).toBe(6);
});

test("a late computer fills the grid without moving the focused card", async ({ page }) => {
  await page.route("**/v1/projects/repos", async (route) => {
    const host = Number(new URL(route.request().url()).pathname.split("/")[2]);
    await new Promise((resolve) => setTimeout(resolve, [54, 13, 82, 37, 5, 1600][host]));
    const repos = Array.from({ length: host < 3 ? 8 : 7 }, (_, i) => ({
      registered: true, name: `${5 - host}-project-${i}`,
    }));
    await route.fulfill({ json: { repos } });
  });
  await page.addInitScript(() => {
    const sizes = new Set<number>();
    new MutationObserver(() => {
      const count = document.querySelectorAll(".pj-card-name").length;
      if (count) sizes.add(count);
      document.documentElement.dataset.gridSizes = [...sizes].join(",");
    }).observe(document, { subtree: true, childList: true });
  });
  await page.goto(`${h.url}#/projects`, { waitUntil: "domcontentloaded" });
  const cards = page.locator(".pj-card-name");
  await expect(cards).toHaveCount(38);
  const card = page.locator("button.pj-card").filter({ hasText: "3-project-2" });
  await card.focus();
  const position = () => card.evaluate((node) => ({
    top: node.getBoundingClientRect().top, scroll: node.parentElement!.parentElement!.scrollTop,
  }));
  const before = await position();
  await expect(cards).toHaveCount(45);
  await expect(page.locator("html")).toHaveAttribute("data-grid-sizes", "38,45");
  await expect(card).toBeFocused();
  expect(await position()).toEqual(before);
});

test("a slow refresh keeps the pull request and its focus while project answers arrive", async ({ page }) => {
  let refreshing = false;
  let replies = 0;
  await page.route("**/v1/projects/repos", (route) => {
    const host = new URL(route.request().url()).pathname.split("/")[2];
    return route.fulfill({ json: { repos: [{ registered: true, name: `project-${host}` }] } });
  });
  await page.route("**/v1/projects/*/git", async (route) => {
    const host = Number(new URL(route.request().url()).pathname.split("/")[2]);
    if (refreshing) await new Promise((resolve) => setTimeout(resolve, host === 0 ? 1000 : 40));
    replies++;
    await route.fulfill({ json: { available: true, host: { kind: "github" },
      pulls: [{ number: host + 1, title: `Change ${host}`, url: `https://example.org/pull/${host + 1}` }] } });
  });
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  const card = page.locator('[data-block="pulls"]');
  await expect(card.locator(".home-pull")).toHaveCount(6);
  const row = card.locator(".home-pull").filter({ hasText: "Change 0" });
  await row.focus();
  const top = await row.evaluate((node) => node.getBoundingClientRect().top);
  refreshing = true;
  await card.locator(".home-pulls-refresh").evaluate((node: HTMLElement) => node.click());
  await expect.poll(() => replies).toBeGreaterThan(6);
  await expect(card).not.toContainText("Reading pull requests");
  await expect(row).toBeFocused();
  await expect.poll(() => replies).toBe(12);
  await expect(card.locator(".home-pulls-refresh")).toBeEnabled();
  await expect(row).toBeFocused();
  expect(await row.evaluate((node) => node.getBoundingClientRect().top)).toBe(top);
});

test("a queue of completed work reads no diffs until a return is opened", async ({ page }) => {
  let diffs = 0;
  await page.route("**/v1/dispatch?*", (route) => route.fulfill({ json: {
    dispatches: Array.from({ length: 100 }, (_, i) => ({
      id: String(i), label: `Finished ${i}`, target: { pane: String(i) },
      returned: { state: "done", at: new Date(Date.now() - 60000 * i).toISOString() },
    })),
  } }));
  await page.route("**/v1/diff", (route) => { diffs++; return route.fulfill({ json: { files: [] } }); });
  await page.goto(`${h.url}#/review`, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".review-row")).toHaveCount(100);
  await page.waitForTimeout(250);
  expect(diffs).toBe(0);
  await page.locator(".review-row").first().click();
  await expect.poll(() => diffs).toBe(1);
});
