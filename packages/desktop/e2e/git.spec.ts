import { existsSync, symlinkSync, unlinkSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import type { Computer, MergedOverview, OverviewHub } from "../src/contract.js";
import { hookRequest, hookWebSocket } from "../src/hook-client.js";
import { createOverviewHub } from "../src/overview.js";
import { startServer } from "../src/server.js";
import { createFakeGit, FAKE_GIT_WORKING_APP, type FakeGit } from "../src/testing/fake-git.js";
import { startFakeHook, type FakeHook } from "../src/testing/fake-hook.js";

// The git surfaces against a fake Hook with a small stateful repository: the
// Monaco diff tab with staging by hunk, the branch bar, commit detail, branch
// switching and creation, pull request checks, and one session's changes.

const LOCAL: Computer = { name: "This computer", local: true, server: "default" };
const TOKEN = "desktop-git-token";
const SPEC_DIR = path.dirname(fileURLToPath(import.meta.url));
const UI_SOURCE = path.resolve(SPEC_DIR, "../ui");
const UI_LINK = path.resolve(SPEC_DIR, "../../../packages/ui");
let linkedUi = false;

// Two findings cite src/app.ts and one cites a function the code index places
// in it; /memory/files answers only for the paths asked.
const FINDINGS = [
  { id: "fid:a1", text: "The login form must keep the signed-in user when the session store reloads, or the phone drops back to sign-in.", type: "pitfall", status: "active", created: "2026-10-01", citation: { file: "src/app.ts", line: 12, commit: null, name: null }, match: "file" },
  { id: "fid:a2", text: "Export `ready` only after the store has loaded.", type: "decision", status: "active", created: "2026-09-20", citation: { file: "./src/app.ts", line: null, commit: null, name: null }, match: "file" },
  { id: "fid:a3", text: "startApp() retries once before failing.", type: "pattern", status: "active", created: "2026-09-02", citation: { file: null, line: null, commit: null, name: "startApp" }, match: "symbol" },
];
let memoryPaths: string[][] = [];
let searches: string[] = [];
const MEMORY_ROUTES = {
  "GET /v1/projects/phren/memory/search": (_req: unknown, _body: unknown, url: URL) => {
    const q = url.searchParams.get("q") ?? "";
    searches.push(q);
    return { status: 200, json: { project: "phren", query: q, results: q.includes("unit (ubuntu)") ? [
      { kind: "finding", score: 0.82, matched: 3, text: "unit (ubuntu) fails when TZ is unset: the date tests assume UTC. Set TZ=UTC in the job.", finding: { ...FINDINGS[0], text: "unit (ubuntu) fails when TZ is unset: the date tests assume UTC. Set TZ=UTC in the job.", type: "pitfall", citation: { file: "test/dates.test.ts", line: 8, commit: null, name: null } } },
    ] : [] } };
  },
  "GET /v1/projects/phren/memory/files": (_req: unknown, _body: unknown, url: URL) => {
    const paths = url.searchParams.getAll("path");
    memoryPaths.push(paths);
    return { status: 200, json: { project: "phren", store_id: null, symbols: "indexed", truncated: false, findings: paths.includes("src/app.ts") ? FINDINGS : [] } };
  },
};

let dir: string;
let hook: FakeHook;
let git: FakeGit;
let hub: OverviewHub;
let closeServer: (() => Promise<void>) | undefined;
let url: string;

test.beforeEach(async ({}, info) => {
  if (!existsSync(UI_LINK)) { symlinkSync(UI_SOURCE, UI_LINK, "dir"); linkedUi = true; }
  dir = await mkdtemp(path.join(tmpdir(), "desktop-git-"));
  memoryPaths = [];
  searches = [];
  process.env.PHREN_BRIDGE_HOME = dir;
  // A test titled "on GitLab" runs against a GitLab remote, not yet connected.
  git = createFakeGit({ host: /on GitLab/.test(info.title) ? "gitlab" : "github", directory: /remote branch checks out/.test(info.title) });
  hook = await startFakeHook({ dir, routes: { ...git.routes, ...MEMORY_ROUTES }, files: { "src/app.ts": FAKE_GIT_WORKING_APP, "README.md": "# phren\n\nNotes.\n" } });
  hub = createOverviewHub([LOCAL], hookWebSocket);
  const ready = new Promise<void>((resolve) => { hub.on("change", (merged: MergedOverview) => { if (merged.computers[0]?.overview) resolve(); }); });
  hub.start();
  await ready;
  const server = await startServer({
    port: 0, token: TOKEN, computers: [LOCAL], hub, hookRequest, hookWebSocket,
    attachTerminal: () => ({ write() {}, resize() {}, onData() {}, onExit() {}, kill() {} }),
  });
  url = server.url;
  closeServer = server.close;
});

test.afterEach(async ({ page }) => {
  // The page keeps polling git status; a route that fetches from the daemon
  // must be gone before the daemon closes, or the poll's fetch fails the test.
  await page.unrouteAll({ behavior: "ignoreErrors" });
  hub?.stop();
  await closeServer?.();
  await hook?.close();
  await rm(dir, { recursive: true, force: true });
  delete process.env.PHREN_BRIDGE_HOME;
});

test.afterAll(() => {
  if (linkedUi) { try { unlinkSync(UI_LINK); } catch { /* already gone */ } }
});

/** Open the one fixture session with its Changes pane, collecting page errors. */
async function openSession(page: Page): Promise<string[]> {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.evaluate(() => localStorage.clear());
  await page.locator('.section-pill[data-section="agents"]').click();
  await page.locator(".sb-row", { hasText: "Fix login" }).click();
  await expect(page.locator(".chg-branchbar")).toBeVisible();
  return errors;
}

/** One of the Git card's further actions. */
async function gitMenu(page: Page, act: string) {
  await page.getByRole("button", { name: "More Git actions" }).click();
  return page.locator(`.chg-card-menu [data-act="${act}"]`);
}

const shot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(name) });

test("the diff tab compares whole files in Monaco, steps through changes and stages one hunk", async ({ page }) => {
  const errors = await openSession(page);
  // The name, not the row centre: the row also holds the Phren-findings badge, which opens its card.
  await page.locator(".chg-row", { hasText: "app.ts" }).first().locator(".chg-name").click();
  const doc = page.locator(".dd-doc");
  await expect(doc.locator(".monaco-diff-editor")).toBeVisible({ timeout: 20_000 });
  await expect(doc.locator(".dd-pos")).toHaveText(/1\/2/, { timeout: 15_000 });
  await expect(doc.locator(".dd-counts")).toContainText("+3");
  await expect(doc.locator(".dd-counts")).toContainText("−2");
  // Both sides came from /v1/git/file: the index against the working file.
  expect(git.calls.filter((c) => c.route === "file").map((c) => c.body.ref)).toContain("INDEX");
  await shot(page, "diff-unstaged.png");

  await doc.locator('[data-act="next"]').click();
  await expect(doc.locator(".dd-pos")).toHaveText("2/2");
  await doc.locator('[data-act="prev"]').click();
  await expect(doc.locator(".dd-pos")).toHaveText("1/2");

  // Stage the first hunk only: the file now has staged and unstaged sides.
  await doc.locator('[data-act="hunk"]').click();
  await expect.poll(() => git.staged()).toBe(1);
  const apply = git.calls.find((c) => c.route === "apply");
  expect(String(apply?.body.patch)).toContain("+export const ready = true;");
  expect(String(apply?.body.patch)).not.toContain("toUpperCase");
  await expect(doc.locator('.dd-seg[data-mode="staged"]')).toBeVisible();
  await expect(doc.locator(".dd-pos")).toHaveText(/\/1/);
  // The Changes pane heard about it and shows the file under Staged.
  await expect(page.locator(".chg-sec", { hasText: "STAGED" })).toContainText("app.ts");

  await doc.locator('.dd-seg[data-mode="staged"]').click();
  await expect(doc.locator('[data-act="hunk"]')).toHaveText("Unstage hunk");
  await shot(page, "diff-staged-mode.png");
  await doc.locator('[data-act="hunk"]').click();
  await expect.poll(() => git.staged()).toBe(0);
  expect(git.calls.filter((c) => c.route === "apply").at(-1)?.body.reverse).toBe(true);

  // Inline view and the folded-regions toggle stick across tabs.
  await doc.locator(".dd-toggle", { hasText: "Split" }).click();
  expect(await page.evaluate(() => localStorage.getItem("phren.desktop.diff.sideBySide"))).toBe("0");
  await shot(page, "diff-inline.png");
  expect(errors).toEqual([]);
});

test("switching diff sides cannot stage or unstage while the new side loads", async ({ page }) => {
  await openSession(page);
  await page.locator(".chg-row", { hasText: "app.ts" }).first().locator(".chg-name").click();
  const doc = page.locator(".dd-doc");
  await expect(doc.locator(".dd-pos")).toHaveText("1/2", { timeout: 20_000 });
  const hunk = doc.locator('[data-act="hunk"]');
  const file = doc.locator('[data-act="file"]');
  await hunk.click();
  await expect.poll(() => git.staged()).toBe(1);
  await expect(doc.locator('[data-mode="staged"]')).toBeVisible();
  for (const mode of ["staged", "unstaged"]) {
    await expect(file).toBeEnabled();
    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const held: Promise<void>[] = [];
    await page.route("**/v1/git/file", route => {
      const sent = gate.then(() => route.continue());
      held.push(sent);
      return sent;
    });
    try {
      await Promise.all([
        page.waitForRequest("**/v1/git/file", { timeout: 5000 }),
        doc.locator(`[data-mode="${mode}"]`).click(),
      ]);
      await file.evaluate(button => (button as HTMLButtonElement).click());
      await expect(file).toBeDisabled();
      await expect(hunk).toBeDisabled();
      await doc.locator(".modified .monaco-editor").click();
      await page.keyboard.press("ControlOrMeta+Alt+s");
    } finally {
      release();
      await Promise.all(held);
      await page.unroute("**/v1/git/file");
    }
    await expect(file).toHaveText(mode === "staged" ? "Unstage file" : "Stage file");
    await expect(file).toBeEnabled();
    expect(git.staged()).toBe(1);
    expect(git.calls.filter(c => ["apply", "stage", "unstage"].includes(c.route))).toHaveLength(1);
  }
});

test("the branch bar fetches, then pulls what arrived", async ({ page }) => {
  const errors = await openSession(page);
  const bar = page.locator(".chg-branchbar");
  await expect(bar).toContainText("main");
  await expect(bar).toContainText("↑1");
  await (await gitMenu(page, "fetch")).click();
  await expect(bar).toContainText("↓2");
  await shot(page, "branchbar-behind.png");
  const pull = await gitMenu(page, "pull");
  await expect(pull).toHaveText("Pull 2");
  await pull.click();
  await expect(page.locator(".chg-note")).toHaveText("Pulled 2 commits");
  await expect(bar).not.toContainText("↓");
  expect(errors).toEqual([]);
});

test("history opens a commit with its message and files, and a file opens its diff at that commit", async ({ page }) => {
  const errors = await openSession(page);
  await page.locator("#side .bench-bar .segment", { hasText: "History" }).click();
  await page.locator(".chg-log-row", { hasText: "Wire the login form" }).click();
  await expect(page.locator(".chg-commit-subject")).toHaveText("Wire the login form to the session store");
  await expect(page.locator(".chg-commit-body")).toContainText("keeps the signed-in user");
  await expect(page.locator(".chg-commit-meta")).toContainText("3 files");
  await expect(page.locator(".chg-row", { hasText: "logo.png" })).toContainText("binary");
  await shot(page, "commit-detail.png");
  await page.locator(".chg-row", { hasText: "login.ts" }).click();
  await expect(page.locator(".doc-tab", { hasText: "login.ts @ a1b2c3d" })).toBeVisible();
  const doc = page.locator(".dd-doc");
  await expect(doc.locator(".monaco-diff-editor")).toBeVisible({ timeout: 20_000 });
  await expect(doc.locator(".dd-sha")).toHaveText("a1b2c3d");
  await expect(doc.locator('[data-act="hunk"]')).toHaveCount(0);
  await expect(doc.locator(".dd-counts")).toContainText("+5");
  const refs = git.calls.filter((c) => c.route === "file").map((c) => c.body.ref);
  expect(refs).toEqual(expect.arrayContaining(["a1b2c3d4e5f60718293a4b5c6d7e8f9012345678", "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432"]));
  await shot(page, "commit-diff.png");
  await page.locator(".chg-back").click();
  // Three commits under the uncommitted summary row.
  await expect(page.locator(".chg-log-row .chg-sha")).toHaveCount(3);
  expect(errors).toEqual([]);
});

test("branches switch with a confirmation, carry edits only when told, and a new branch is checked by name", async ({ page }) => {
  const errors = await openSession(page);
  await page.locator("#side .bench-bar .segment", { hasText: "History" }).click();
  await page.locator(".chg-seg", { hasText: "Branches" }).click();
  await page.locator('.chg-branch-row[data-branch="feat/login"]').click();
  await page.locator(".chg-confirm").getByRole("button", { name: "Switch" }).click();
  // The working tree has edits: the Hook asks before carrying them.
  await expect(page.locator(".chg-confirm")).toContainText("uncommitted changes that would move to feat/login");
  await shot(page, "branch-carry.png");
  await page.locator(".chg-confirm").getByRole("button", { name: "Switch with changes" }).click();
  await expect(page.locator(".chg-branchbar")).toContainText("feat/login");
  expect(git.branch()).toBe("feat/login");
  expect(git.calls.filter((c) => c.route === "checkout").at(-1)?.body.carryChanges).toBe(true);

  // The branch's pull request with its checks, failing first.
  await expect(page.locator(".chg-bb-pr.failing")).toHaveText("#42");
  await page.locator(".chg-bb-pr").click();
  const card = page.locator(".chg-req");
  await expect(card.locator(".chg-pill.bad")).toHaveText("Changes requested");
  await expect(card.locator(".chg-merge-banner")).toContainText("Merge blocked");
  await expect(card).toContainText("1 failing · 1 pending · 1 passing · 1 skipped");
  await expect(card.locator(".chg-check").first()).toContainText("unit (ubuntu)");
  await expect(page.locator(".chg-host")).toContainText("via gh");
  await shot(page, "pr-checks.png");

  // A new branch: Git's naming rules are checked while typing.
  await (await gitMenu(page, "new-branch")).click();
  const input = page.locator(".chg-sheet input[data-key=name]");
  await input.fill("bad name");
  await expect(page.locator(".chg-sheet .chg-error")).toHaveText("A branch name cannot contain spaces.");
  await expect(page.getByRole("button", { name: "Create and switch" })).toBeDisabled();
  await input.fill("feat/review");
  await shot(page, "new-branch.png");
  await page.getByRole("button", { name: "Create and switch" }).click();
  await expect(page.locator(".chg-branchbar")).toContainText("feat/review");
  await expect(page.locator(".chg-branchbar")).toContainText("not pushed");
  expect(errors).toEqual([]);
});

test("single-file Stage works while its Discard confirmation is open", async ({ page }) => {
  const errors = await openSession(page);
  const row = page.locator(".chg-row", { hasText: "app.ts" }).first();
  await row.hover();
  await row.locator('.chg-icon[title="More actions"]').click();
  await row.getByRole("button", { name: "Discard", exact: true }).click();
  await expect(page.locator(".chg-confirm")).toContainText("Discard changes to app.ts?");
  await row.hover();
  await row.locator('.chg-icon[title="Stage"]').click();
  await expect.poll(() => git.staged()).toBe(2);
  await expect(page.locator(".chg-confirm")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("Stage all refuses a truncated 501-file listing", async ({ page }) => {
  await page.route("**/v1/git/status", async (route) => {
    const response = await route.fetch();
    const status = await response.json();
    const files = Array.from({ length: 500 }, (_, i) => ({ path: `file-${i}.txt`, status: "M", staged: false, countsComplete: true }));
    await route.fulfill({ response, json: { ...status, files, truncated: true, totalFiles: 501, staged: 0, unstaged: 501, untracked: 0 } });
  });
  const errors = await openSession(page);
  await (await gitMenu(page, "stage-all")).click();
  await expect(page.locator(".chg")).toContainText("1 more file exists");
  await expect(page.locator(".chg-stage-confirm")).toHaveCount(0);
  expect(git.calls.filter((call) => call.route === "stage")).toHaveLength(0);
  expect(errors).toEqual([]);
});

test("stale Stage all review names a replacement directory before authorizing it", async ({ page }) => {
  let replaced = false;
  await page.route("**/v1/git/status", async (route) => {
    const response = await route.fetch();
    const status = await response.json();
    const files: Record<string, unknown>[] = Array.from({ length: 101 }, (_, i) => ({
      path: i === 0 ? "config.txt" : `file-${i}.txt`, status: "M", staged: false, binary: false, countsComplete: true,
    }));
    if (replaced) {
      files[0] = { ...files[0], status: "D" };
      files.push({ path: "config.txt/", status: "?", staged: false, directory: true, countsComplete: false });
    }
    await route.fulfill({ response, json: { ...status, files, truncated: false, totalFiles: files.length, staged: 0, unstaged: 101, untracked: replaced ? 1 : 0 } });
  });
  const errors = await openSession(page);
  await (await gitMenu(page, "stage-all")).click();
  const confirmation = page.locator(".chg-stage-confirm");
  await expect(confirmation).toContainText("Stage 101 paths?");
  await expect(confirmation).not.toContainText("Folders and their contents");
  replaced = true;
  await confirmation.getByRole("button", { name: "Stage", exact: true }).click();
  await expect(confirmation).toContainText("The selection changed. Review the new listing");
  await expect(confirmation).toContainText("Stage 102 paths?");
  await expect(confirmation).toContainText("Folders and their contents: config.txt/");
  expect(git.calls.filter((call) => call.route === "stage")).toHaveLength(0);
  await confirmation.getByRole("button", { name: "Stage", exact: true }).click();
  await expect.poll(() => git.calls.filter((call) => call.route === "stage").length).toBe(1);
  expect(git.calls.find((call) => call.route === "stage")?.body).toMatchObject({ confirmBulk: true, expectedRepository: "/Users/you/phren" });
  expect(errors).toEqual([]);
});

test("a remote branch checks out as a tracking local branch", async ({ page }) => {
  await openSession(page);
  // Stage everything first so nothing has to travel.
  await page.locator(".chg-row", { hasText: "app.ts" }).first().hover();
  await page.locator(".chg-row", { hasText: "app.ts" }).first().locator('.chg-icon[title="Stage"]').click();
  await expect.poll(() => git.staged()).toBe(2);
  expect(git.calls.find((call) => call.route === "stage")?.body).not.toHaveProperty("confirmBulk");
  const staged = page.locator(".chg-sec", { hasText: "STAGED" }).locator(".chg-row", { hasText: "app.ts" });
  await staged.hover();
  await staged.locator('.chg-icon[title="Unstage"]').click();
  await expect.poll(() => git.staged()).toBe(0);
  await (await gitMenu(page, "stage-all")).click();
  const confirmation = page.locator(".chg-stage-confirm");
  await expect(confirmation).toContainText("Stage 3 paths?");
  await expect(confirmation).toContainText("Folders and their contents: assets/");
  await expect(confirmation.locator(".chg-stage-paths")).toHaveText("src/app.tsREADME.mdassets/");
  expect(git.calls.filter((call) => call.route === "stage")).toHaveLength(1);
  await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(confirmation).toHaveCount(0);
  expect(git.calls.filter((call) => call.route === "stage")).toHaveLength(1);
  await (await gitMenu(page, "stage-all")).click();
  await confirmation.getByRole("button", { name: "Stage", exact: true }).click();
  await expect(confirmation).toHaveCount(0);
  await expect.poll(() => git.staged()).toBe(2);
  expect(git.calls.filter((call) => call.route === "stage").at(-1)?.body).toMatchObject({
    paths: ["src/app.ts", "README.md", "assets/"], confirmBulk: true, expectedRepository: "/Users/you/phren",
  });
  await expect(page.locator(".chg-sec", { hasText: "STAGED" })).toContainText("icon.svg");
  await page.locator("#side .bench-bar .segment", { hasText: "History" }).click();
  await page.locator(".chg-seg", { hasText: "Branches" }).click();
  await page.locator('.chg-branch-row[data-branch="origin/agent/parser"]').click();
  await expect(page.locator(".chg-confirm")).toContainText("Check out origin/agent/parser as agent/parser");
  await page.locator(".chg-confirm").getByRole("button", { name: "Check out" }).click();
  await expect(page.locator(".chg-branchbar")).toContainText("agent/parser");
  expect(git.calls.filter((c) => c.route === "checkout").at(-1)?.body).toMatchObject({
    branch: "agent/parser", create: true, startPoint: "origin/agent/parser", expectedRepository: "/Users/you/phren",
  });

  await page.locator("#side .bench-bar .segment", { hasText: "Result" }).click();
  await (await gitMenu(page, "open")).click();
  const form = page.locator(".chg-sheet");
  await form.locator('[data-key="title"]').fill("Read the parser's own words");
  await form.locator('[data-key="body"]').fill("Two lines.");
  await form.locator('[data-key="base"]').fill("release/1");
  await page.route("**/v1/git/pr", route => route.fulfill({ json: { ok: false, reason: "failed", message: "release/1 is not on GitHub." } }), { times: 1 });
  await page.getByRole("button", { name: "Open as draft", exact: true }).click();
  // Refused: the reason stands in the form and nothing typed is lost.
  await expect(form.getByRole("alert")).toContainText("release/1 is not on GitHub.");
  await expect(form.locator('[data-key="title"]')).toHaveValue("Read the parser's own words");
  await page.getByRole("button", { name: "Open as draft", exact: true }).click();
  await expect(page.locator(".chg-notice")).toContainText("Pull request opened");
  expect(git.calls.find((c) => c.route === "pr")?.body).toMatchObject({
    draft: true, expectedRepository: "/Users/you/phren", expectedBranch: "agent/parser",
    title: "Read the parser's own words", body: "Two lines.", base: "release/1",
  });
});

test("one choice above the diff: last turn, not committed, whole branch or one commit", async ({ page }) => {
  const errors = await openSession(page);
  const choice = page.locator(".chg-choice"), menu = page.getByRole("menu", { name: "Changes to show" }), files = page.locator(".chg-file-name");
  await expect(choice).toContainText("Not committed");
  await expect(choice).toContainText("2 files");
  await choice.click();
  await expect(menu.getByRole("menuitemradio")).toHaveText(["Last turn", "Not committed✓", "Whole branch", "One commit"]);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(choice).toBeFocused();

  await choice.click(); await menu.getByText("Last turn").click();
  await expect(page.locator(".chg-choice-line")).toHaveText("Since your last message");
  await expect(files).toHaveText(["›src/app.ts"]);
  // Only the later of the two edits this agent made to the file.
  await expect(page.locator(".chg-line.add, .chg-line.del")).toHaveText([/return app;$/, /toUpperCase/]);

  await choice.click(); await menu.getByText("Whole branch").click();
  await expect(page.locator(".chg-choice-line")).toHaveText("Since main");
  await expect(files).toHaveText(["›src/app.ts", "›src/login.ts", "›README.md"]);
  // A new file nobody staged has no patch; its own text stands there.
  await expect(page.locator('.chg-file[data-path="README.md"] .chg-line')).not.toHaveCount(0);
  await files.first().click();
  await expect(page.locator('.chg-file[data-path="src/app.ts"] .chg-line')).toHaveCount(0);

  await choice.click(); await menu.getByText("One commit").click();
  const picker = page.getByRole("dialog", { name: "Choose a commit" });
  await expect(picker.getByRole("radio")).toHaveCount(3);
  await picker.getByText("Wire the login form to the session store").click();
  await expect(choice).toContainText("One commit");
  await expect(page.locator(".chg-choice-fact")).toHaveText(/^[0-9a-f]{7}$/);
  await expect(page.locator(".chg-choice-title")).toHaveText("Wire the login form to the session store");
  await expect(files).toHaveText(["›src/login.ts", "›src/session.ts", "›assets/logo.png"]);
  await shot(page, "one-commit.png");
  // Away to the requests and back: the choice stands.
  await page.locator('.chg-seg[data-view="pulls"]').click();
  await choice.click();
  await expect(page.locator(".chg-choice-title")).toHaveText("Wire the login form to the session store");
  expect(errors).toEqual([]);
});

test("a slow answer for the whole branch never lands under a commit, and an unchanged branch is read once", async ({ page }) => {
  const errors = await openSession(page);
  const choice = page.locator(".chg-choice"), title = page.locator(".chg-choice-title");
  const reads = () => hook.calls.filter((c) => c.path === "/v1/git/branch-diff").length;
  const refresh = () => page.evaluate(() => window.dispatchEvent(new CustomEvent("phren:git-changed", { detail: { computer: "This computer", session: "sess-fix-login" } })));
  const status = () => hook.calls.filter((c) => c.path === "/v1/git/status").length;
  await choice.click(); await page.locator('[data-choice="branch"]').click();
  await expect(title).toHaveText("Since main");
  const before = status();
  await refresh();
  await expect.poll(status).toBeGreaterThan(before);
  await page.waitForTimeout(300);
  expect(reads()).toBe(1);

  await choice.click(); await page.locator('[data-choice="open"]').click();
  await expect(page.locator(".chg-review-bar")).toBeVisible();
  // The new file's text is still on its way when a commit is chosen.
  let release = () => {}; const held = new Promise<void>((resolve) => { release = resolve; }); let asked = false;
  await page.route(/files(%2F|\/)range/, async (route) => { asked = true; await held; await route.continue(); });
  await choice.click(); await page.locator('[data-choice="branch"]').click();
  await expect.poll(() => asked).toBe(true);
  await choice.click(); await page.locator('[data-choice="commit"]').click();
  await page.locator(".chg-pick").first().click();
  await expect(title).toHaveText("Wire the login form to the session store");
  release();
  await page.waitForTimeout(500);
  await expect(title).toHaveText("Wire the login form to the session store");
  await expect(page.locator(".chg-file-name")).toHaveText(["›src/login.ts", "›src/session.ts", "›assets/logo.png"]);
  expect(errors).toEqual([]);
});

test("comments from two choices go to the agent as one message that names both", async ({ page }) => {
  const errors = await openSession(page);
  const choice = page.locator(".chg-choice"), dialog = page.getByRole("dialog", { name: "Comment on diff line" }), cards = page.locator(".chg-note-card"), tray = page.locator(".chg-notes-tray");
  const comment = async (line: string, text: string) => {
    await page.getByRole("button", { name: line, exact: true }).first().click();
    await dialog.getByRole("textbox").fill(text);
    await dialog.getByRole("button", { name: "Save comment" }).click();
  };
  await choice.click(); await page.locator('[data-choice="commit"]').click();
  await page.locator(".chg-pick").first().click();
  await comment("Add comment on src/login.ts:4 (new side)", "Is the user checked before this?");
  await comment("Add comment on src/login.ts:5 (new side)", "Return the session instead.");
  await expect(cards).toHaveCount(2);
  await expect(cards.first()).toContainText("Line 4");
  await expect(page.locator(".chg-line", { hasText: "session.set(user)" }).locator("xpath=following-sibling::*[1]")).toHaveText(/Is the user checked/);
  await expect(tray).toHaveText("2 commentsOne messageSend to the agent");
  // One filled button at a time: the comments come first, the card's step stands back.
  const filled = () => page.locator(".chg button").evaluateAll((all) => {
    const probe = document.body.appendChild(document.createElement("i")); probe.style.background = "var(--accent-solid)";
    const solid = getComputedStyle(probe).backgroundColor; probe.remove();
    return all.filter((b) => getComputedStyle(b).backgroundColor === solid).map((b) => b.textContent);
  });
  expect(await filled()).toEqual(["Send to the agent"]);
  await shot(page, "two-comments.png");
  // Change one, take one back.
  await cards.nth(1).getByRole("button", { name: "More for the comment on line 5" }).click();
  await cards.nth(1).getByRole("button", { name: "Edit comment" }).click();
  await dialog.getByRole("textbox").fill("Return the session here.");
  await dialog.getByRole("button", { name: "Save comment" }).click();
  await expect(cards.nth(1)).toContainText("Return the session here.");
  await cards.first().getByRole("button", { name: "More for the comment on line 4" }).click();
  await cards.first().getByRole("button", { name: "Remove comment" }).click();
  await expect(cards).toHaveCount(1);

  await choice.click(); await page.locator('[data-choice="branch"]').click();
  await expect(page.locator(".chg-choice-title")).toHaveText("Since main");
  // The commit's line looks the same here, but the comment belongs to the commit.
  await expect(cards).toHaveCount(0);
  await expect(tray).toContainText("src/login.ts:5 · One commit ·");
  await comment("Add comment on README.md:1 (new side)", "Name the project.");
  await page.reload();
  await expect(tray).toContainText("2 comments");
  await page.getByRole("button", { name: "Send to the agent" }).click();
  await expect(tray).toBeEmpty();
  expect(await filled()).toEqual(["Commit"]);
  const prompts = hook.calls.filter((c) => c.path === "/v1/prompt");
  expect(prompts).toHaveLength(1);
  const text = (prompts[0].body as { text: string }).text;
  expect(text).toMatch(/^Notes on the code:\n\nOne commit · [0-9a-f]{7}\n\n1\. `src\/login\.ts:5 \(new side\)`[\s\S]*Return the session here\.\n\nWhole branch\n\n2\. `README\.md:1 \(new side\)`[\s\S]*Name the project\.$/);
  expect(errors).toEqual([]);
});

test("\"This agent\" lists what this agent changed, edit by edit", async ({ page }) => {
  const errors = await openSession(page);
  await page.locator("#side .bench-bar .segment", { hasText: "History" }).click();
  await page.locator(".chg-seg", { hasText: "This agent" }).click();
  await expect(page.locator(".chg-session-sum")).toHaveText("3 tool calls changed 2 files · +6 −2");
  const row = page.locator(".chg-row", { hasText: "app.ts" });
  await expect(row).toContainText("2 edits · uncommitted");
  await row.click();
  await expect(page.locator(".chg-edit-label")).toHaveCount(2);
  await expect(page.locator(".chg-diff")).toContainText("toUpperCase");
  await shot(page, "session-changes.png");
  await row.hover();
  await row.locator('.chg-icon[title="Open the file\'s uncommitted diff"]').click();
  await expect(page.locator(".dd-doc .monaco-diff-editor")).toBeVisible({ timeout: 20_000 });
  expect(errors).toEqual([]);
});

test("on GitLab, Connect checks the token, then the merge request shows its pipeline by stage and merges at the head it showed", async ({ page }) => {
  const errors = await openSession(page);
  await expect(page.locator('.chg-seg[data-view="pulls"]')).toHaveText("MRs");
  await page.locator('.chg-seg[data-view="pulls"]').click();

  // No token yet: the pane offers Connect, and a token GitLab refuses is not kept.
  const connect = page.locator(".chg-connect");
  await expect(connect).toContainText("Connect GitLab");
  await connect.locator("input").fill("glpat-wrong");
  await connect.getByRole("button", { name: "Connect" }).click();
  await expect(connect.locator(".chg-error")).toContainText("GitLab refused that token.");
  await shot(page, "gitlab-connect.png");
  await connect.locator("input").fill("glpat-good");
  await connect.getByRole("button", { name: "Connect" }).click();

  const card = page.locator(".chg-req");
  await expect(card.locator(".chg-req-num")).toHaveText("!12");
  await expect(page.locator(".chg-host")).toContainText("@sam · connected here");
  await expect(card.locator(".chg-pipe-word")).toHaveText("Pipeline running");
  await expect(card.locator(".chg-check-group")).toHaveText(["test", "build", "deploy"]);
  await expect(card.locator(".chg-pill.wait")).toHaveText("Review required · 0/1");
  await expect(card.locator(".chg-merge-banner")).toContainText("Waiting for the pipeline to pass");
  await shot(page, "gitlab-mr.png");

  // Merge asks first, naming the head commit, and sends it as the guard.
  await card.locator(".chg-merge-method").selectOption("squash");
  await card.getByRole("button", { name: "Merge…" }).click();
  await expect(card.locator(".chg-merge-ask")).toHaveText("Squash and merge !12 at 9f3c2a1 into main?");
  await card.getByRole("button", { name: "Confirm merge" }).click();
  await expect(page.locator(".chg-req-state")).toHaveText("Merged");
  const merge = git.calls.filter((c) => c.route === "pr/merge").at(-1)?.body;
  expect(merge).toMatchObject({ number: 12, method: "squash", expectedHeadSha: "9f3c2a1b7e" });
  expect(errors).toEqual([]);
});

test("on GitLab, When the pipeline passes arms the merge request while its pipeline runs, and Cancel disarms it", async ({ page }) => {
  const errors = await openSession(page);
  await page.locator('.chg-seg[data-view="pulls"]').click();
  const connect = page.locator(".chg-connect");
  await connect.locator("input").fill("glpat-good");
  await connect.getByRole("button", { name: "Connect" }).click();

  const card = page.locator(".chg-req");
  await expect(card.locator(".chg-pipe-word")).toHaveText("Pipeline running");
  await shot(page, "merge-when-green-before.png");
  await card.locator(".chg-merge-method").selectOption("squash");
  await card.getByRole("button", { name: "Merge when the pipeline passes" }).click();
  await expect(card.locator(".chg-merge-armed")).toHaveText("Squash and merge when the pipeline passes");
  await shot(page, "merge-when-green-armed.png");
  // Running checks wait; nothing is merged yet.
  expect(git.calls.some((c) => c.route === "pr/merge")).toBe(false);

  await card.getByRole("button", { name: "Cancel" }).click();
  await expect(card.getByRole("button", { name: "Merge when the pipeline passes" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("the composer recalls what Phren knows about the prompt, and a chip adds it", async ({ page }) => {
  const errors = await openSession(page);
  const input = page.locator(".pc-input");
  await input.fill("why does unit (ubuntu) keep failing");
  const chip = page.locator(".pc-recall-chip");
  await expect(chip).toHaveCount(1);
  await expect(chip).toContainText("fails when TZ is unset");
  await shot(page, "composer-recall.png");
  await chip.click();
  await expect(input).toHaveValue(/Phren remembers: unit \(ubuntu\) fails when TZ is unset/);
  await expect(page.locator(".pc-recall")).toBeHidden();
  expect(searches[0]).toBe("why does unit (ubuntu) keep failing");
  expect(errors).toEqual([]);
});

test("on GitHub the pull request chip and links name the host's own terms", async ({ page }) => {
  await openSession(page);
  await expect(page.locator('.chg-seg[data-view="pulls"]')).toHaveText("PRs");
});

test("Phren remembers lists the findings about the changed files, and a file's badge narrows it to that file", async ({ page }) => {
  const errors = await openSession(page);
  const card = page.locator(".chg-knows");
  await expect(card).toContainText("3 findings about these files");
  expect(memoryPaths[0]).toEqual(["README.md", "src/app.ts"]);
  // Only findings citing the file itself count on its row.
  const badge = page.locator(".chg-row", { hasText: "app.ts" }).first().locator(".chg-knows-badge");
  await expect(badge).toHaveText("◆ 2");
  await expect(page.locator(".chg-row", { hasText: "README.md" }).locator(".chg-knows-badge")).toHaveCount(0);
  await shot(page, "knows-collapsed.png");
  await card.locator(".chg-knows-h").click();
  await expect(card.locator(".chg-knows-item")).toHaveCount(3);
  await expect(card.locator(".chg-knows-cite", { hasText: "startApp" })).toBeVisible();
  await shot(page, "knows-open.png");
  await badge.click();
  await expect(card.locator(".chg-knows-item")).toHaveCount(2);
  await expect(card.locator(".chg-knows-filter")).toContainText("app.ts");
  await card.locator(".chg-knows-cite", { hasText: "app.ts:12" }).click();
  await expect(page.locator(".doc-tab.selected")).toContainText("app.ts");
  // Opening and filtering the card never asks the Hook again.
  expect(memoryPaths).toHaveLength(1);
  expect(errors).toEqual([]);
});

test("a failing check shows what Phren has seen before, and Ask the agent puts it in the chat", async ({ page }) => {
  const errors = await openSession(page);
  await page.locator("#side .bench-bar .segment", { hasText: "History" }).click();
  await page.locator(".chg-seg", { hasText: "Branches" }).click();
  await page.locator('.chg-branch-row[data-branch="feat/login"]').click();
  await page.locator(".chg-confirm").getByRole("button", { name: "Switch" }).click();
  await page.locator(".chg-confirm").getByRole("button", { name: "Switch with changes" }).click();
  await page.locator(".chg-bb-pr").click();
  const seen = page.locator(".chg-req .chg-seen");
  await expect(seen).toContainText("Seen this before");
  await expect(seen.locator(".chg-seen-item")).toHaveCount(1);
  await expect(seen).toContainText("dates.test.ts:8");
  // Only the failing check is asked about, once.
  expect(searches).toEqual(["unit (ubuntu)"]);
  await shot(page, "seen-before.png");
  // Fix it opens the launch sheet with the failure and what Phren remembers as the first prompt.
  await page.locator(".chg-req .chg-fixit").getByRole("button", { name: "Fix it" }).click();
  await expect(page.locator(".launch-title")).toHaveText("Fix #42");
  const prompt = page.getByRole("textbox", { name: "First prompt" });
  await expect(prompt).toHaveValue(/CI is failing on #42 .*branch feat\/login/);
  await expect(prompt).toHaveValue(/- unit \(ubuntu\)/);
  await expect(prompt).toHaveValue(/Phren remembers:\n- unit \(ubuntu\) fails when TZ is unset/);
  await shot(page, "fix-it-sheet.png");
  await page.locator(".launch-close").click();
  await seen.getByRole("button", { name: "Ask the agent" }).click();
  const composer = page.locator(".pc-input").first();
  await expect(composer).toHaveValue(/CI is failing on this branch: unit \(ubuntu\)\./);
  await expect(composer).toHaveValue(/Phren remembers: unit \(ubuntu\) fails when TZ is unset/);
  expect(searches).toHaveLength(1);
  expect(errors).toEqual([]);
});

test("a file's diff asks for both versions without waiting for the patch", async ({ page }) => {
  await openSession(page);
  let patch: (() => Promise<void>) | undefined, files = 0;
  await page.route("**/v1/diff", (route) => {
    if (!route.request().postDataJSON()?.paths) return route.continue();
    patch = () => route.continue();
  }, { times: 1 });
  page.on("request", (request) => { if (/\/v1\/(git\/file|files\/range)/.test(request.url())) files++; });
  await page.locator(".chg-row", { hasText: "app.ts" }).first().locator(".chg-name").click();
  await expect.poll(() => files).toBe(2);
  await patch!();
  await expect(page.locator(".dd-doc .dd-pos")).toHaveText("1/2", { timeout: 20_000 });
  expect(files).toBe(2);
});

test("a same-side refresh cannot stage a patch before the matching file is displayed", async ({ page }) => {
  await openSession(page);
  await page.locator(".chg-row", { hasText: "app.ts" }).first().locator(".chg-name").click();
  const doc = page.locator(".dd-doc");
  await expect(doc.locator(".dd-pos")).toHaveText("1/2", { timeout: 20_000 });
  const target = git.calls.find(c => c.route === "file")!.body.target as { session: string };
  await page.route("**/v1/diff", async route => {
    const response = await route.fetch({ timeout: 5000 });
    const json = await response.json();
    const file = json.files.find((f: { path: string }) => f.path === "src/app.ts");
    if (file) file.sections = [{ kind: "unstaged", patch: "@@ -1 +1 @@\n-old\n+unseen\n" }];
    await route.fulfill({ response, json });
  });
  let release: (() => Promise<void>) | undefined;
  await page.route("**/v1/git/file", route => { release = () => route.continue(); }, { times: 1 });
  await page.evaluate(session => window.dispatchEvent(new CustomEvent("phren:git-changed", {
    detail: { computer: "This computer", session },
  })), target.session);
  await expect.poll(() => !!release).toBe(true);
  const hunk = doc.locator('[data-act="hunk"]');
  try {
    await expect(hunk).toBeDisabled();
    await expect(doc.locator('[data-act="file"]')).toBeDisabled();
    await hunk.evaluate(el => (el as HTMLButtonElement).click());
    await doc.locator(".modified .monaco-editor").click();
    await page.keyboard.press("ControlOrMeta+Alt+s");
  } finally { await release!(); }
  await expect(hunk).toBeEnabled();
  expect(git.calls.some(c => c.route === "apply")).toBe(false);
  expect(git.staged()).toBe(0);
});

for (const older of [false, true]) test(`Changes asks again after refreshing ${older ? "an unknown head" : "a changed head"}`, async ({ page }) => {
  let next = false;
  await page.route("**/v1/git/pulls", async (route) => {
    const response = await route.fetch({ timeout: 10_000 });
    const json = await response.json();
    json.current ??= { ...json.pulls[0], state: "OPEN", draft: false };
    json.current.headSha = older ? undefined : (next ? "b" : "a").repeat(40);
    json.current.title = next ? "Refreshed" : "Original";
    await route.fulfill({ response, json });
  });
  await openSession(page);
  const pulls = page.locator('.chg-seg[data-view="pulls"]');
  await pulls.click();
  await expect(page.locator(".chg-req")).toContainText("Original");
  await page.locator(".chg-merge .merge").click();
  await expect(page.locator(".chg-merge-ask")).toBeVisible();
  next = true;
  await page.locator('.chg-seg[data-view="changes"]').click();
  await pulls.click();
  await expect(page.locator(".chg-req")).toContainText("Refreshed");
  await expect(page.locator(".chg-merge-ask")).toHaveCount(0);
});
