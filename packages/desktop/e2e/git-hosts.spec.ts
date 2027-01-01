import { expect, test, type Page } from "@playwright/test";
import { chatRow, linkUi, overviewFrame, startHarness, type Harness } from "./helpers.js";
import { createFakeGit } from "../src/testing/fake-git.js";
import type { FakeHookHandler } from "../src/testing/fake-hook.js";

let h: Harness | undefined;
let unlink: () => void;
test.beforeAll(() => { unlink = linkUi(); });
test.afterAll(() => unlink());
test.afterEach(async ({ page }) => { await page.close(); await h?.close(); h = undefined; });

const shot = async (page: Page, name: string) => {
  if (process.env.HOST_SHOTS) await page.screenshot({ path: process.env.HOST_SHOTS + "/" + name + ".png", animations: "disabled" });
};
const domains = { github: "github.com", gitlab: "gitlab.com", gitboy: "gitboy.test" };
type Kind = keyof typeof domains;
async function start(page: Page, kinds: Kind[], mode = "") {
  const names = ["tide-notes", "drift-log", "boy-guide"].slice(0, kinds.length);
  const at = new Date().toISOString();
  const repos = names.map(name => ({ name, project: name, directory: "/Users/you/" + name, registered: true, lastSeen: at }));
  const frame = overviewFrame(repos.map(({ name, directory }, i) => chatRow(name,
    ["Keep offline notes", "Restore saved routes", "Fix joystick tools"][i],
    kinds.length === 1 ? (mode === "old" ? "idle" : "waiting") : ["waiting", "working", "done"][i], {
      label: name, project: name, cwd: directory, lastChangedAt: at,
      lastReply: ["Which map scale should open first?", "Checking the route list", "Tests passed"][i],
    })));
  if (mode !== "old") Object.assign(frame.phren.capabilities, { issues: 1 });
  const calls = { issues: 0, projects: 0, pulls: 0, failIssues: mode === "issues fail" };
  const byProject = new Map<string, () => { json: object }>();
  const routes: Record<string, FakeHookHandler> = {
    ...createFakeGit({ host: "github" }).routes,
    "GET /v1/projects/repos": () => ({ json: { repos } }),
    "POST /v1/git/pulls": (_, body) => byProject.get((body as { target: { session: string } }).target.session)!(),
    "GET /v1/issues": () => { calls.issues++; return calls.failIssues ? { status: 500, json: { error: "busy" } } : ({ json: { issues: kinds.length === 1 ? [] : kinds.map((kind, i) => ({
      repo: domains[kind] + "/team/" + names[i], number: 17 + i, title: ["Sort notes by date", "Keep the last route", "Fix joystick tools"][i],
      url: "https://" + domains[kind] + "/team/" + names[i] + "/issues/" + (17 + i), updatedAt: at, state: "open",
    })) } }); },
  };
  for (const [i, kind] of kinds.entries()) {
    const domain = domains[kind];
    const webUrl = "https://" + domain + "/team/" + names[i];
    const host = { kind, domain, name: { github: "GitHub", gitlab: "GitLab", gitboy: "gitboy" }[kind], webUrl };
    const pulls = ["Keep offline notes", "Show tide heights", "Group runs by date", "Add a wind direction key", "Restore stored routes"].slice(0, kinds.length > 1 ? 1 : 5).map((title, j) => ({
      number: 74 - j, title: i ? ["", "Restore saved routes", "Keep offline notes"][i] : title, head: ["fix/sync", "tide-chart", "group-days", "wind-key", "saved-routes"][j], author: "river", state: "OPEN", base: "main", headSha: "a".repeat(40), draft: j === 4, checks: i === 2 || j >= 2 ? "pending" : "passing", updated: at, url: webUrl + (kind === "gitlab" ? "/-/merge_requests/" : "/pull/") + (74 - j),
    }));
    const read = () => ({ json: { ...repos[i], branch: "fix/sync", repository: repos[i].directory, host, available: true, pulls, current: pulls[0] } });
    routes["GET /v1/projects/" + names[i] + "/git"] = () => { calls.projects++; return read(); };
    byProject.set(names[i], () => {
      calls.pulls++;
      const { json } = read();
      if (i === 1) json.current = { ...pulls[0], number: 80, checks: "failing", title: "Retry route import", url: webUrl + "/-/merge_requests/80" };
      return { json };
    });
  }
  h = await startHarness("git-hosts", { overviewFrames: [frame], routes });
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  return calls;
}
async function project(page: Page, name = "tide-notes") {
  await page.locator('.section-pill[data-section="projects"]').click();
  await page.locator('.pj-card[data-project="' + name + '"]').click();
  await page.locator('.segment[data-tab="pulls"]').click();
}
for (const kind of ["github", "gitlab"] as const) test(kind + " alone", async ({ page }) => {
  const calls = await start(page, [kind]);
  await expect(page.locator(".home-pull")).toHaveCount(5);
  await expect(page.locator(".home-pull .chg-mark, .host-filter")).toHaveCount(0);
  await expect.poll(() => calls.pulls).toBe(1);
  if (kind === "github") expect(calls).toMatchObject({ projects: 1, pulls: 1, issues: 0 });
  await shot(page, "words-home-" + kind);
  await project(page);
  await expect(page.locator(".trains-pr-number").first()).toHaveText(kind === "github" ? "#74" : "!74");
  await expect(page.locator('.segment[data-tab="pulls"]')).toContainText(kind === "github" ? "Pull requests" : "Merge requests");
  await expect(page.locator(".pj-header .chg-mark")).toHaveCount(0);
  if (kind === "gitlab") await shot(page, "words-project-gitlab");
});
test("one filter for requests, checks and issues", async ({ page }) => {
  await start(page, ["github", "gitlab", "gitboy"]);
  await expect(page.locator(".home-pull .chg-mark")).toHaveCount(3);
  await expect(page.locator(".home-check .chg-mark.gitlab")).toHaveCount(1);
  await expect(page.locator('[data-block="issues"] .chg-mark')).toHaveCount(3);
  await expect(page.locator(".home-check")).toHaveCount(1);
  await expect(page.locator(".home-git .section-label")).toHaveText([/Requests/, /Checks/, /Issues/]);
  await shot(page, "words-home-all-dark");
  await page.evaluate(async () => (await import("/shell/theme.js" as string)).applyTheme("daylight"));
  await shot(page, "words-home-all-light");
  await page.locator(".host-filter summary").click();
  await page.locator(".host-filter button", { hasText: "GitLab" }).click();
  await expect(page.locator(".home-pull")).toHaveCount(1);
  await expect(page.locator(".home-pull")).toContainText("!74");
  await expect(page.locator(".home-check")).toContainText("!80");
  await expect(page.locator('[data-block="issues"] .home-row')).toHaveCount(1);
  await page.setViewportSize({ width: 960, height: 850 });
  const filter = page.locator(".host-filter summary");
  await filter.press("Enter");
  await filter.press("Escape");
  await expect(filter).toBeFocused();
  await filter.press("Enter");
  await filter.press("Tab");
  await page.keyboard.press("Enter");
  await expect(page.locator(".home-pull")).toHaveCount(3);
  await expect(page.locator(".home-check")).toHaveCount(1);
  await expect(page.locator(".home")).toHaveJSProperty("scrollWidth", await page.locator(".home").evaluate(node => node.clientWidth));
});
test("quiet Home starts requests on the left on an older Hook", async ({ page }) => {
  await start(page, ["github"], "old");
  const first = page.locator(".home-pull").first();
  await expect(first).toBeVisible();
  expect((await first.boundingBox())!.x).toBeLessThan(600);
  await shot(page, "words-home-quiet");
});
test("a failed issue read keeps the list and is tried again soon", async ({ page }) => {
  await page.clock.install();
  const calls = await start(page, ["github", "gitlab"], "issues fail");
  const issues = page.locator('[data-block="issues"] .home-row');
  await expect.poll(() => calls.issues).toBeGreaterThan(0);
  calls.failIssues = false;
  await expect(async () => { await page.clock.fastForward(31_000); await expect(issues).toHaveCount(2, { timeout: 500 }); }).toPass({ timeout: 15_000 });
  expect(await page.evaluate(() => performance.now())).toBeLessThan(290_000);
  calls.failIssues = true;
  const before = calls.issues;
  await page.locator(".home-refresh").click();
  await expect.poll(() => calls.issues).toBeGreaterThan(before);
  await expect(page.locator(".home-refresh")).not.toHaveAttribute("aria-busy", "true");
  await expect(issues).toHaveCount(2);
});
test("a gitboy project says pipeline where Home does", async ({ page }) => {
  await start(page, ["github", "gitlab", "gitboy"]);
  await expect(page.locator(".home-pull", { hasText: "boy-guide" })).toContainText("Pipeline running");
  await page.locator('.section-pill[data-section="projects"]').click();
  await page.locator('.pj-card[data-project="boy-guide"]').click();
  await expect(page.locator(".pj-checks").first()).toHaveText("Pipeline running");
});
