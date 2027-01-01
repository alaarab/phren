// This desktop with Hook 0.4.18, which knows nothing of the Git card's counts, the last turn, the whole branch, Watch or
// a request's own title and base: those are left out quietly, and what it does know still works.
import { expect, test } from "@playwright/test";
import { createFakeGit } from "../src/testing/fake-git.js";
import { chatRow, linkUi, overviewFrame, startHarness, type Harness } from "./helpers.js";

const NEWER = ["gitDiffChoice", "gitPinnedPublish", "gitRequestFields", "launchStore", "pullWatch", "shellClose", "requestReview"];
let h: Harness | undefined, unlink: () => void;
test.beforeAll(() => { unlink = linkUi(); });
test.afterAll(() => unlink());
test.afterEach(async ({ page }) => { await page.close(); await h?.close(); h = undefined; });

test("an older Hook hides what it cannot do and never shows an error", async ({ page }) => {
  const git = createFakeGit(), errors: string[] = [], unknown: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const frame = overviewFrame([chatRow("tides", "Keep midnight tides", "done", { label: "tide-notes", project: "tide-notes", cwd: "/Users/you/phren", lastChangedAt: new Date().toISOString(), lastReply: "Midnight now stays in the list." })]);
  const capabilities = Object.fromEntries(Object.entries(frame.phren.capabilities).filter(([name]) => !NEWER.includes(name)));
  Object.assign(frame.phren, { version: "0.4.18", capabilities });
  const missing = (name: string) => () => { unknown.push(name); return { status: 404, json: { error: "Not found", code: "route-not-found" } }; };
  h = await startHarness("older-hook", { overviewFrames: [frame], routes: { ...git.routes,
    "GET /v1/health": () => ({ json: { ok: true, product: "phren-hook", protocol: 1, version: "0.4.18", computer: { id: "test-computer", name: "This computer" }, capabilities } }),
    // The status of 0.4.18 has no `base`, its list of requests no `watch` and no `mergeAllowed`.
    "POST /v1/git/status": async (req, body, url) => { const answer = await git.routes["POST /v1/git/status"]!(req, body, url) as { json: Record<string, unknown> }; const { base: _base, ...json } = answer.json; return { ...answer, json }; },
    "POST /v1/git/pulls": async (req, body, url) => { const answer = await git.routes["POST /v1/git/pulls"]!(req, body, url) as { json: Record<string, unknown> }; const { watch: _watch, mergeAllowed: _may, ...json } = answer.json; return { ...answer, json }; },
    "POST /v1/git/branch-diff": missing("branch-diff"), "POST /v1/git/pr/watch": missing("watch"),
  } });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  await page.locator('.section-pill[data-section="agents"]').click();
  await page.locator(".sb-row", { hasText: "Keep midnight tides" }).click();
  if (!await page.locator("#side").isVisible()) await page.locator('.layout-btn[data-act="panel"]').click();
  await expect(page.locator(".chg-card")).toContainText("not committed");
  await expect(page.locator(".chg-card-go")).toHaveText("Commit");
  await page.locator(".chg-choice").click();
  await expect(page.locator(".chg-choice-menu [data-choice]")).toHaveText(["Not committed✓", "One commit"]);
  if (process.env.OLD_SHOTS) await page.screenshot({ path: `${process.env.OLD_SHOTS}/older-hook-card.png`, animations: "disabled" });
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "More Git actions" }).click();
  await expect(page.locator('.chg-card-menu [data-act="all"]')).toHaveCount(0);
  await expect(page.locator(".chg-card-hint")).toHaveText("Update Phren on this computer for more");
  if (process.env.OLD_SHOTS) await page.screenshot({ path: `${process.env.OLD_SHOTS}/older-hook-menu.png`, animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(page.locator(".chg-error, .chg-notice, [role=alert]")).toHaveCount(0);
  await expect(page.getByText("Watch", { exact: true })).toHaveCount(0);
  expect(unknown).toEqual([]);
  expect(errors).toEqual([]);
});
