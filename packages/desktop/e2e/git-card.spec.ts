import { expect, test, type Page } from "@playwright/test";
import { chatRow, linkUi, overviewFrame, startHarness, type Harness } from "./helpers.js";
import { createFakeGit, type FakeGit } from "../src/testing/fake-git.js";

let h: Harness | undefined, git: FakeGit, unlink: () => void;
test.beforeAll(() => { unlink = linkUi(); });
test.afterAll(() => unlink());
test.afterEach(async ({ page }) => { await page.close(); await h?.close(); h = undefined; });

const shot = async (page: Page, name: string) => {
  if (process.env.CARD_SHOTS) await page.screenshot({ path: `${process.env.CARD_SHOTS}/${name}.png`, animations: "disabled" });
};
const card = (page: Page) => page.locator(".chg-card");
const next = (page: Page) => page.locator(".chg-card-go");
const routes = () => git.calls.map(c => c.route);
async function menu(page: Page, act: string) {
  await page.getByRole("button", { name: "More Git actions" }).click();
  await page.locator(`.chg-card-menu [data-act="${act}"]`).click();
}
async function open(page: Page, { go = [] as string[], branch = "" } = {}) {
  git = createFakeGit();
  const at = new Date().toISOString();
  h = await startHarness("git-card", {
    overviewFrames: [overviewFrame([chatRow("tides", "Keep midnight tides", "done", { label: "tide-notes", project: "tide-notes", cwd: "/Users/you/phren", lastChangedAt: at, lastReply: "Midnight now stays in the list." })])],
    routes: { ...git.routes, "POST /v1/git/pulls": (req, body) => {
      const answer = git.routes["POST /v1/git/pulls"]!(req, body) as { json: object };
      return { ...answer, json: { ...answer.json, ...((body as { mergeRule?: boolean })?.mergeRule ? { mergeAllowed: go.includes("merge") } : {}) } };
    } },
  });
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  await page.locator('.section-pill[data-section="agents"]').click();
  await page.locator(".sb-row", { hasText: "Keep midnight tides" }).click();
  if (!await page.locator("#side").isVisible()) await page.locator('.layout-btn[data-act="panel"]').click();
  await expect(card(page)).toBeVisible();
  if (branch) {
    await menu(page, "new-branch");
    await page.locator(".chg-sheet input[data-key=name]").fill(branch);
    await page.getByRole("button", { name: "Create and switch" }).click();
    await expect(card(page)).toContainText(branch);
    await expect(page.locator(".chg-sheet")).toHaveCount(0);
  }
}

test("the card walks from commit to push to a request, one button at a time", async ({ page }) => {
  await open(page, { branch: "fix/tides" });
  await expect(card(page)).toContainText("+28");
  await expect(card(page)).toContainText("vs main");
  await expect(card(page)).toContainText("No checks yet");
  await expect(next(page)).toHaveText("Commit");
  await shot(page, "card-commit");
  await next(page).click();
  const sheet = page.locator(".chg-commit-sheet");
  await expect(sheet.getByRole("textbox", { name: "Commit message" })).toHaveValue("Keep midnight tides");
  await expect(sheet.getByRole("checkbox")).toHaveCount(2);
  await shot(page, "card-commit-window");
  await sheet.getByRole("checkbox").nth(1).uncheck();
  await sheet.getByRole("button", { name: "Commit 1 file" }).click();
  await expect(sheet).toHaveCount(0);
  expect(git.calls.find(c => c.route === "stage")?.body).toMatchObject({ paths: ["src/app.ts"], expectedRepository: "/Users/you/phren" });
  expect(git.calls.find(c => c.route === "commit")?.body).toMatchObject({ message: "Keep midnight tides", expectedRepository: "/Users/you/phren" });
});

test("a file that changed behind the commit window is shown again before anything is committed", async ({ page }) => {
  await open(page);
  let additions = 3;
  await page.route("**/v1/git/status", async route => {
    const response = await route.fetch(), status = await response.json();
    status.files[0].additions = additions;
    await route.fulfill({ response, json: status });
  });
  await next(page).click();
  additions = 9;
  await page.getByRole("button", { name: "Commit 2 files" }).click();
  await expect(page.locator(".chg-commit-sheet [role=alert]")).toContainText("The files changed");
  await expect(page.locator(".chg-commit-sheet")).toContainText("+9");
  expect(routes()).not.toContain("commit");
  expect(routes()).not.toContain("stage");
  await page.getByRole("button", { name: "Commit 2 files" }).click();
  await expect.poll(routes).toContain("commit");
});

test("the main branch still asks before a push", async ({ page }) => {
  await open(page);
  await menu(page, "push");
  await expect(card(page)).toContainText("Push to main, the default branch?");
  await card(page).getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "More Git actions" }).click();
  await expect(page.locator('.chg-card-menu [data-act="all"]')).toHaveCount(0);
});

test("all steps in one go end before the merge unless the project says yes", async ({ page }) => {
  await open(page, { branch: "fix/tides" });
  await page.getByRole("button", { name: "More Git actions" }).click();
  await shot(page, "card-menu");
  await page.locator('.chg-card-menu [data-act="all"]').click();
  await expect(page.locator(".chg-run-plan")).toContainText("into main");
  await expect(page.locator(".chg-run-plan")).toContainText("stays with you");
  await shot(page, "card-plan");
  expect(routes()).not.toContain("commit");
  await page.getByRole("button", { name: "Do all steps with 2 files" }).click();
  const run = page.locator(".chg-run");
  await expect(run).toContainText("3 of 4 done");
  await expect(run).toContainText("Merging stays with you");
  await shot(page, "card-run-done");
  expect(routes().filter(r => ["stage", "commit", "push", "pr", "pr/merge"].includes(r))).toEqual(["stage", "commit", "push", "pr"]);
  await run.getByRole("button", { name: "Close" }).click();
});

test("with the project's yes the merge waits for the checks", async ({ page }) => {
  await open(page, { branch: "fix/tides", go: ["merge"] });
  await menu(page, "all");
  await page.getByRole("button", { name: "Do all steps with 2 files" }).click();
  await expect(page.locator(".chg-run-step.waiting")).toContainText("When checks pass");
  expect(routes()).not.toContain("pr/merge");
  await page.locator(".chg-run").getByRole("button", { name: "Close" }).click();
});

test("stopping keeps what is done", async ({ page }) => {
  await open(page, { branch: "fix/tides" });
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/v1/git/push", async route => { await held; await route.continue(); });
  await menu(page, "all");
  await page.getByRole("button", { name: "Do all steps with 2 files" }).click();
  await page.getByRole("button", { name: "Stop after the push" }).click();
  await shot(page, "card-run-stopping");
  release();
  await expect(page.locator(".chg-run")).toContainText("You stopped it here. The branch is pushed; nothing was opened or merged.");
  await expect(page.locator(".chg-run")).toContainText("2 of 4 done");
  expect(routes()).not.toContain("pr");
  await shot(page, "card-run-stopped");
  await page.locator(".chg-run").getByRole("button", { name: "Continue" }).click();
  await expect(page.locator(".chg-run")).toContainText("3 of 4 done");
  expect(routes().filter(r => r === "commit")).toHaveLength(1);
  expect(routes()).toContain("pr");
  await page.locator(".chg-run").getByRole("button", { name: "Close" }).click();
});

test("with nothing to commit the steps are listed and asked about once", async ({ page }) => {
  await open(page, { branch: "fix/tides" });
  await page.route("**/v1/git/status", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), files: [], totalFiles: 0 } });
  });
  await menu(page, "fetch");
  await expect(next(page)).toHaveText("Push");
  await menu(page, "all");
  await expect(page.locator(".chg-run-plan .chg-run-step")).toHaveCount(3);
  await shot(page, "card-plan-push");
  expect(routes()).not.toContain("push");
  await page.getByRole("button", { name: "Do all steps", exact: true }).click();
  await expect(page.locator(".chg-run")).toContainText("Merging stays with you");
  expect(routes()).not.toContain("commit");
});

test("the line about what just happened leaves by itself", async ({ page }) => {
  await open(page, { branch: "fix/tides" });
  await expect(page.locator(".chg-note")).toContainText("Created and switched to fix/tides");
  await expect(page.locator(".chg-note")).toHaveCount(0, { timeout: 9000 });
});

const GITLAB = { kind: "gitlab", name: "GitLab", term: "merge request" };
for (const [name, label, status, current, checks, host] of [
  ["push", "Push", { ahead: 1 }, null, "No checks yet"],
  ["open", "Open pull request", {}, null, "No checks yet"],
  ["running", "Merge when checks pass", {}, { checks: "pending", mergeState: "BLOCKED" }, "Checks running"],
  ["failed", "Fix it", {}, { checks: "failing", checkRuns: [{ name: "unit", state: "failing" }] }, "1 check failed"],
  ["merge", "Merge", {}, { checks: "passing", mergeState: "CLEAN", checkRuns: [{ name: "a", state: "passing" }, { name: "b", state: "passing" }, { name: "c", state: "passing" }] }, "3 checks passed"],
  ["merged", "", { base: { branch: "main", commits: 0, additions: 0, deletions: 0 } }, { state: "MERGED", checks: "passing" }, "Checks passed"],
  ["gitlab-open", "Open merge request", {}, null, "No pipeline yet", GITLAB],
] as const) test(`the card names its step: ${name}`, async ({ page }) => {
  await page.route("**/v1/git/status", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), branch: "fix/tides", upstream: "origin/fix/tides", ahead: 0, behind: 0, files: [], totalFiles: 0, ...status } });
  });
  await page.route("**/v1/git/pulls", route => route.fulfill({ json: { available: true, repository: "/Users/you/phren", remote: "r", host: host ?? { kind: "github", name: "GitHub" }, pulls: [],
    current: current && { number: 50, head: "fix/tides", base: "main", title: "Keep midnight tides", state: "OPEN", draft: false, headSha: "a".repeat(40), checkRuns: [], ...current } } }));
  await open(page);
  await expect(page.locator(".chg-card-checks")).toContainText(checks);
  if (label) await expect(next(page)).toHaveText(label);
  else await expect(page.locator(".chg-card-note")).toContainText("Merged · Nothing left to do");
  if (host) await expect(card(page)).not.toContainText(/pull request|GitHub/);
  if (process.env.CARD_SHOTS) await card(page).screenshot({ path: `${process.env.CARD_SHOTS}/state-${name}.png` });
  if (name === "merge") {
    await next(page).click();
    await expect(page.locator(".chg")).toContainText("Cancel");
    expect(routes()).not.toContain("pr/merge");
  }
});

test("the card fits a narrow panel, in the light look too, and its menu works by keyboard", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 800 });
  await open(page, { branch: "fix/a-rather-long-branch-name-for-a-narrow-panel" });
  await page.evaluate(async () => (await import("/shell/theme.js" as string)).applyTheme("daylight"));
  await shot(page, "card-narrow-light");
  const box = await card(page).evaluate(n => [n.scrollWidth, n.clientWidth]);
  expect(box[0]).toBeLessThanOrEqual(box[1]);
  const more = page.getByRole("button", { name: "More Git actions" });
  await more.press("Enter");
  await expect(page.locator(".chg-card-item").first()).toBeFocused();
  await expect(page.locator(".chg-card-hint")).toHaveCount(0); // a current Hook asks for no update
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".chg-card-item").nth(1)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator(".chg-card-menu")).toHaveCount(0);
  await expect(more).toBeFocused();
  await next(page).click();
  await page.getByRole("textbox", { name: "Commit message" }).press("Escape");
  await expect(page.locator(".chg-sheet")).toHaveCount(0);
  await expect(card(page)).toBeVisible();
});

test("Worktrees: one window shows every checkout, and removes only what loses nothing", async ({ page }) => {
  await open(page);
  const row = (id: string, branch: string, over = {}) => ({ id, branch, path: `.claude/worktrees/${id}`, changed: 0, ahead: 0, behind: 0, ...over });
  let gone = false;
  const sent: { route: string; body: Record<string, unknown> }[] = [];
  await page.route("**/v1/git/worktrees", (route) => route.fulfill({ json: { root: "/Users/you/phren", worktrees: [row("main", "main", { main: true, path: "~/phren" }), row("open", "fix/half-done", { changed: 3 }), ...(gone ? [] : [row("old", "fix/old-tides")])] } }));
  await page.route("**/v1/git/worktrees/remove**", (route) => {
    const at = new URL(route.request().url()).pathname, body = route.request().postDataJSON();
    sent.push({ route: at, body });
    if (at.endsWith("/preview")) return route.fulfill({ json: { token: "a".repeat(64), repository: "/Users/you/phren/.claude/worktrees/old", path: ".claude/worktrees/old", branch: "fix/old-tides", dirty: [], untracked: 0, submodules: [], sessions: [], removable: true } });
    gone = true;
    return route.fulfill({ json: { removed: true } });
  });
  await menu(page, "worktrees");
  const window = page.getByRole("dialog", { name: "Worktrees" });
  await expect(window.locator(".chg-wts-row")).toHaveCount(3);
  await expect(window.locator(".chg-wts-row", { hasText: "Main checkout" }).getByRole("button", { name: "Remove" })).toHaveCount(0);
  await expect(window.locator(".chg-wts-row", { hasText: "3 unsaved" }).getByRole("button", { name: "Remove" })).toHaveCount(0);
  await window.getByRole("button", { name: "Remove\u2026" }).click();
  await expect(window).toContainText("The branch fix/old-tides stays.");
  await expect(window.getByRole("button", { name: "Cancel" })).toBeFocused();
  await shot(page, "worktrees");
  expect(sent).toHaveLength(1); // a look, nothing more
  await window.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(window.locator(".chg-wts-row")).toHaveCount(2);
  await expect(window.getByRole("status")).toContainText("The branch stays.");
  expect(sent.at(-1)!.body).toMatchObject({ worktree: "old", token: "a".repeat(64), expectedRepository: "/Users/you/phren/.claude/worktrees/old" });
  await window.getByRole("button", { name: "New worktree\u2026" }).click();
  await expect(page.getByRole("textbox", { name: "Worktree branch" })).toHaveValue("phren-agent");
});
