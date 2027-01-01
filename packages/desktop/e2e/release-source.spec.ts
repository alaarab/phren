import { expect, test, type Page } from "@playwright/test";
import { chatRow, linkUi, openChat, overviewFrame, startHarness, type Harness } from "./helpers.js";

let h: Harness | undefined;
let unlinkUi: () => void;
test.beforeAll(() => { unlinkUi = linkUi(); });
test.afterAll(() => unlinkUi());
test.beforeEach(async ({ page }) => page.setViewportSize({ width: 1440, height: 900 }));
test.afterEach(async ({ page }) => { await page.close(); await h?.close(); h = undefined; });

const at = new Date().toISOString();
const repo = (name: string) => ({ name, project: name, directory: `/Users/you/${name}`, registered: true, lastSeen: at });
const agent = (id: string, title: string, project: string) => chatRow(id, title, "working", { label: project, project, cwd: `/Users/you/${project}`, lastChangedAt: at });
const frame = (rows: object[] = []) => { const one = overviewFrame(rows); Object.assign(one.phren.capabilities, { setLink: true }); return one; };
const pull = (owner: string, number: number, title: string, checks = "passing") => ({ number, title, head: `b${number}`, checks, updated: at, url: `https://github.com/${owner}/shop/pull/${number}` });
const git = (pulls: object[], more: object = {}) => ({ host: { kind: "github", name: "GitHub", webUrl: "https://github.com/you/shop" }, directory: "/Users/you/shop", branch: "pay", available: true, pulls, ...more });
const askFor = (...ask: string[]) => () => ({ json: { source: "file", projects: [{ project: "shop", go: [], ask }] } });
const confirmed = () => ({ json: { confirmation: { expiresAt: at } } });
const base = (pulls: object[] = [], more: object = {}) => ({
  "GET /v1/projects/repos": () => ({ json: { repos: [repo("shop")] } }),
  "GET /v1/projects/shop/git": () => ({ json: git(pulls, more) }),
  "GET /v1/authority": askFor("merge"),
  "POST /v1/authority/confirm": confirmed,
});
const calls = (side: "hook" | "peerHook", method: string, path: string) => h![side]!.calls.filter((call) => call.method === method && call.path.split("?")[0] === path);
const tab = (page: Page, name: string) => page.locator(".pj-tabs").getByRole("tab", { name });
async function openShop(page: Page, computer?: string) {
  await page.goto(`${h!.url}#/projects`, { waitUntil: "domcontentloaded" });
  await page.locator('.pj-card[data-project="shop"]').first().click();
  if (computer) await on(page, computer);
}
const on = (page: Page, computer: string) => page.locator(".pj-header .pj-host", { hasText: computer }).click();

function held(json: object) {
  let go = () => {};
  const open = new Promise<void>((resolve) => { go = resolve; });
  return { go, route: async () => {
    const deadline = AbortSignal.timeout(15_000);
    await Promise.race([open, new Promise<void>((_, reject) => deadline.addEventListener("abort", () => reject(deadline.reason)))]);
    return { json };
  } };
}
const receipt = (host: string, number: number) => ({ id: String(number), project: "shop", state: "done",
  returned: { state: "done", at, prs: [{ repo: "you/shop", branch: "pay", url: `https://${host}/you/shop/pull/${number}` }] } });
const dispatch = (...dispatches: object[]) => () => ({ json: { dispatches } });

test("a replacement source closes the open merge confirmation", async ({ page }) => {
  const local = held(git([pull("you", 7, "Local answer")]));
  h = await startHarness("source-change", { overviewFrames: [frame([agent("a", "Shop", "shop")])],
    routes: { ...base(), "POST /v1/git/pulls": local.route },
    peer: { name: "Peer", options: { overviewFrames: [frame()], routes: { ...base(), "GET /v1/dispatch": dispatch(receipt("github.com", 7)) } } } });
  await openShop(page, "This computer");
  await tab(page, "Pull requests").click();
  const row = page.locator(".pj-pane.pulls .trains-pr");
  await row.getByRole("button", { name: "Merge" }).click();
  await expect(row.locator(".trains-inline")).toContainText("on Peer");
  local.go();
  await expect(row).toContainText("Local answer");
  await expect(row.locator(".trains-inline")).toHaveCount(0);
  for (const side of ["hook", "peerHook"] as const) expect(calls(side, "POST", "/v1/authority/confirm")).toHaveLength(0);
});

for (const slow of [true, false]) test(`no guessed repository with ${slow ? "a slow read" : "no checkout"}`, async ({ page }) => {
  const read = held(git([pull("you", 2, "Selected checkout")]));
  h = await startHarness(`source-missing-${slow}`, { overviewFrames: [frame()],
    routes: { ...base(), "GET /v1/dispatch": dispatch(receipt("github.com", 7)),
      "GET /v1/projects/shop/git": slow ? read.route : () => ({ status: 404, json: { code: "no-checkout" } }) },
    peer: { name: "Peer", options: { overviewFrames: [frame([agent("b", "Other", "shop")])], routes: { ...base(),
      "POST /v1/git/pulls": () => ({ json: git([pull("other", 8, "Unrelated")], { host: { webUrl: "https://github.com/other/shop" } }) }) } } } });
  await openShop(page, "This computer");
  await tab(page, "Pull requests").click();
  const pane = page.locator(".pj-pane.pulls");
  await expect.poll(() => calls("peerHook", "POST", "/v1/git/pulls").length).toBeGreaterThan(0);
  await expect(pane).toContainText(slow ? "Reading the checkout" : "No checkout");
  await expect(pane.locator(".trains-pr, button.trains-btn")).toHaveCount(0);
  read.go();
  if (slow) await expect(pane.locator(".trains-pr-number")).toHaveText(["#2", "#7"]);
});

test("a host that cannot be read says why and keeps the rows others know", async ({ page }) => {
  h = await startHarness("source-unread", { overviewFrames: [frame()], routes: { ...base(),
    "GET /v1/dispatch": dispatch(receipt("github.com", 7)),
    "GET /v1/projects/shop/git": () => ({ json: git([], { available: false, reason: "auth", message: "Sign in on this computer first.", remote: "github.com/you/shop" }) }) } });
  await openShop(page);
  await tab(page, "Pull requests").click();
  const pane = page.locator(".pj-pane.pulls");
  await expect(pane).toContainText("Sign in on this computer first.");
  await expect(pane.locator(".trains-pr-number")).toHaveText("#7");
  await expect(pane).not.toContainText("No open pull requests");
});

test("equal repository paths on two hosts select their own requests", async ({ page }) => {
  h = await startHarness("source-hosts", { overviewFrames: [frame()], routes: { ...base(),
    "GET /v1/dispatch": dispatch(receipt("github.com", 7), receipt("gitlab.com", 8)) } });
  await page.goto(`${h.url}#/trains`);
  const rows = page.locator(".trains-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.last()).toContainText("gitlab.com");
  await rows.last().click();
  await expect(page.locator(".trains-pr-number")).toHaveText("#8");
  await page.locator(".trains-pr").getByRole("button", { name: "Merge" }).click();
  await expect(page.locator(".trains-inline")).toContainText("gitlab.com/you/shop");
  await rows.first().click();
  await expect(page.locator(".trains-pr-number")).toHaveText("#7");
  await expect(page.locator(".trains-inline")).toHaveCount(0);
});

test("Fix it follows a changed pipeline address", async ({ page }) => {
  let url = "https://github.com/you/shop/actions/1";
  h = await startHarness("source-pipeline", { overviewFrames: [frame()], routes: { ...base(),
    "GET /v1/projects/shop/git": () => ({ json: git([pull("you", 7, "Payment", "failing")],
      { current: { number: 7, title: "Payment", checks: "failing", pipeline: { url } } }) }) } });
  await openShop(page);
  await tab(page, "Checks").click();
  const fix = page.locator(".pj-checks-list .pj-fixit");
  await expect(fix).toBeVisible();
  await tab(page, "Overview").click();
  url = "https://github.com/you/shop/actions/2";
  const refresh = page.locator(".pj-forge").getByRole("button", { name: "Refresh" });
  await refresh.click();
  await expect(refresh).toBeEnabled();
  await tab(page, "Checks").click();
  await fix.click();
  await expect(page.locator(".launch-prompt")).toHaveValue(/actions\/2/);
});

async function helpers(page: Page, finished = false) {
  const send = held({ message: { status: "running" } });
  let agents = [{ id: "child", provider: "claude", kind: "worker", path: "Check payment", callId: "c",
    state: finished ? "completed" : "running", startedAt: at, children: [], fanout: { resumable: true } }];
  h = await startHarness("source-helper", { overviewFrames: [frame([chatRow("lead", "Fix login", "working")])],
    transcriptFrames: [{ raw: { type: "assistant", uuid: "a", message: { role: "assistant", content: [{ type: "text", text: "On it." }] } } }],
    routes: { "GET /v1/subagents": () => ({ json: { agents } }), "POST /v1/subagents/resume": send.route,
      "GET /v1/subagents/messages": () => ({ json: { messages: [] } }),
      "POST /v1/subagents/archive-finished": () => { agents = []; return { json: {} }; } } });
  await openChat(page, h.url, "Fix login", "On it.");
  await page.locator("#side").getByRole("button", { name: "Helpers", exact: true }).click();
  return send;
}

test("both helper boxes share sending and keep a newer edit", async ({ page }) => {
  const send = await helpers(page);
  const row = page.locator("#side .chat-work-row");
  await row.hover();
  const input = row.locator("input");
  await input.fill("One");
  await row.locator(".chat-work-top").click();
  const child = page.locator(".chat-child .chat-work-input");
  await child.press("Enter");
  await expect.poll(() => calls("hook", "POST", "/v1/subagents/resume").length).toBe(1);
  await row.hover();
  await expect(row.locator(".chat-work-send-btn")).toBeDisabled();
  await input.press("Enter");
  await input.fill("Two");
  send.go();
  await expect(child).toHaveValue("Two");
  await expect(row.locator(".chat-work-send-btn")).toBeEnabled();
  expect(calls("hook", "POST", "/v1/subagents/resume")).toHaveLength(1);
  await child.press("Enter");
  await expect(input).toHaveValue("");
  await expect(child).toHaveValue("");
});

test("clearing the last helper by keyboard focuses Result", async ({ page }) => {
  await helpers(page, true);
  const side = page.locator("#side");
  await side.getByRole("button", { name: "Clear finished" }).press("Enter");
  await side.getByRole("button", { name: "Clear", exact: true }).press("Enter");
  await expect(side.getByRole("button", { name: "Helpers", exact: true })).toBeHidden();
  await expect(side.getByRole("button", { name: "Result", exact: true })).toBeFocused();
});

test("a pending link stays on its initiating computer", async ({ page }) => {
  const link = held({ reachable: true });
  const sets = (name: string) => () => ({ json: { sets: [{ name, local: true, computers: [{ name: "Target", link: "one-way" }] }] } });
  h = await startHarness("source-link", { overviewFrames: [frame()], routes: { "GET /v1/sets": sets("First"), "POST /v1/sets/link": link.route },
    peer: { name: "Peer", options: { overviewFrames: [frame()], routes: { "GET /v1/sets": sets("Second") } } } });
  await page.goto(`${h.url}#/conductor`);
  await page.locator(".conductor-tab", { hasText: "Works across" }).click();
  const button = page.locator(".conductor-set").getByRole("button", { name: "Link", exact: true });
  await button.click();
  await button.click();
  await expect(page.locator(".conductor-set")).toContainText("Linking");
  await page.locator(".conductor-field select").first().selectOption("Peer");
  await expect(page.locator(".conductor-set")).toContainText("Second");
  await expect(page.locator(".conductor-set")).not.toContainText("Linking");
  await expect(button).toBeEnabled();
  link.go();
});

test("unvisited tabs have panels and loading selects the visible Overview", async ({ page }) => {
  const repos = held({ repos: [repo("tools")] });
  h = await startHarness("source-tabs", { overviewFrames: [frame()], routes: base(),
    peer: { name: "Peer", options: { overviewFrames: [frame()], routes: { "GET /v1/projects/repos": repos.route } } } });
  await openShop(page);
  const missing = (selector: string) => page.locator(selector).getByRole("tab").evaluateAll((tabs) =>
    tabs.filter((t) => !document.getElementById(t.getAttribute("aria-controls")!)).map((t) => t.textContent));
  expect.soft(await missing(".pj-tabs")).toEqual([]);
  await page.evaluate(async () => {
    const { sectionHandle } = await import(new URL("./shell/sections.js", document.baseURI).href);
    sectionHandle("projects").open({ computer: "Peer", name: "tools", tab: "pulls" });
  });
  await expect(page.locator(".pj-body")).toContainText("Reading");
  await expect.soft(tab(page, "Overview")).toHaveAttribute("aria-selected", "true");
  repos.go();
  await expect(tab(page, "Pull requests")).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".pj-pane.pulls")).toBeVisible();
  await page.evaluate(() => { location.hash = "#/computers"; });
  await page.getByRole("button", { name: "Open pages and browsers" }).first().click();
  await expect(page.locator(".cm-pages .pages-switch")).toBeVisible();
  expect(await missing(".cm-pages .pages-switch")).toEqual([]);
});

// Exercise the provider that builds non-current rows. The fake gh only emits fields selected by --json.
async function githubList(dir: string, oid: string) {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const { PROVIDERS, hostInfo } = await import("../../cli/src/bridge/git-hosts.js");
  await mkdir(dir, { recursive: true });
  const row = { number: 7, title: "Payment", headRefName: "pay", headRefOid: oid, baseRefName: "main",
    url: "https://github.com/you/shop/pull/7", state: "OPEN", isDraft: false, author: { login: "team" }, updatedAt: at };
  await writeFile(dir + "/gh", [
    "#!/usr/bin/env node",
    "const fields = process.argv[process.argv.indexOf('--json') + 1].split(',');",
    `const row = ${JSON.stringify(row)};`,
    "console.log(JSON.stringify([Object.fromEntries(fields.map(key => [key, row[key]]))]));",
  ].join("\n"), { mode: 0o755 });
  const previous = process.env.PATH;
  try {
    process.env.PATH = dir + ":" + previous;
    const host = hostInfo("github", { domain: "github.com", webUrl: "https://github.com/you/shop", remote: "origin", source: "url" });
    const result = await PROVIDERS.github.list(dir, "", host);
    expect(result.available).toBe(true);
    return result.pulls;
  } finally { process.env.PATH = previous; }
}

for (const older of [false, true]) test(older ? "a refresh without a head asks again" : "a new GitHub list head on the same branch closes the confirmation", async ({ page }, info) => {
  test.skip(!older && process.platform === "win32", "The executable gh fixture uses a POSIX shebang");
  const list = (digit: string) => older ? [pull("you", 7, "Payment")] : githubList(info.outputPath("bin"), digit.repeat(40));
  let rows = await list("a");
  h = await startHarness("source-head", { overviewFrames: [frame()], routes: { ...base(),
    "GET /v1/projects/shop/git": () => ({ json: git(rows) }) } });
  await openShop(page);
  await tab(page, "Pull requests").click();
  await page.locator(".trains-pr").getByRole("button", { name: "Merge" }).click();
  await expect(page.locator(".trains-inline")).toBeVisible();
  await tab(page, "Overview").click();
  rows = await list("b");
  const refresh = page.locator(".pj-forge").getByRole("button", { name: "Refresh" });
  await refresh.click();
  await expect(refresh).toBeEnabled();
  await tab(page, "Pull requests").click();
  await expect(page.locator(".trains-pr")).toContainText("Payment");
  await expect(page.locator(".trains-inline")).toHaveCount(0);
  if (!older) expect(rows[0]).toMatchObject({ headSha: "b".repeat(40) });
});

for (const scoped of [false, true]) test(`Windows checkout keeps ask-first policy in ${scoped ? "Projects" : "Trains"}`, async ({ page }) => {
  const cwd = "C:\\Projects\\shop\\";
  h = await startHarness("source-win", { overviewFrames: [frame([chatRow("a", "Checkout", "working", { cwd, label: "shell" })])],
    routes: { ...base(), "GET /v1/projects/repos": () => ({ json: { repos: [{ ...repo("shop"), directory: "C:/Projects/shop", sessionProjects: { [cwd]: "shop" } }] } }),
      "POST /v1/git/pulls": () => ({ json: git([pull("you", 7, "Payment")]) }) } });
  if (scoped) { await openShop(page); await tab(page, "Pull requests").click(); }
  else await page.goto(`${h.url}#/trains`);
  const row = page.locator(".trains-pr");
  await expect(row.getByRole("button")).toHaveText(["Merge"]);
  await row.getByRole("button", { name: "Merge" }).click();
  await expect(row.locator(".trains-inline")).toContainText("in shop on This computer");
});

test("an unknown project asks while a registered unlisted project keeps the default", async ({ page }) => {
  const rows = [agent("a", "Known", "shop"), agent("b", "Unknown", "scratch")];
  h = await startHarness("source-unknown", { overviewFrames: [frame(rows)], routes: { ...base(),
    "GET /v1/projects/repos": () => ({ json: { repos: [{ ...repo("shop"), sessionProjects: { "/Users/you/shop": "shop" } }] } }),
    "GET /v1/authority": () => ({ json: { projects: [] } }),
    "POST /v1/git/pulls": () => ({ json: git([pull("you", 7, "Payment")]) }) } });
  await page.goto(`${h.url}#/trains`);
  const list = page.locator(".trains-row");
  await expect(list).toHaveCount(2);
  await list.filter({ hasText: "scratch" }).click();
  await expect(page.locator(".trains-pr").getByRole("button")).toHaveText(["Merge", "Publish"]);
  await list.filter({ hasText: "shop" }).last().click();
  await expect(page.locator(".trains-pr")).toContainText("The integrator merges this");
});

for (const older of [false, true]) test(`a registered package asks inside an autonomous parent${older ? " with an older Hook" : ""}`, async ({ page }) => {
  const cwd = "/repo/packages/shop/src";
  const parent = { ...repo("parent"), directory: "/repo", ...(older ? {} : { sessionProjects: { [cwd]: "shop" } }) };
  h = await startHarness("nested-policy", { overviewFrames: [frame([chatRow("a", "Payment", "working", { cwd })])],
    routes: { ...base(), "GET /v1/projects/repos": () => ({ json: { repos: [parent] } }),
      "POST /v1/git/pulls": () => ({ json: git([pull("you", 7, "Payment")]) }) } });
  await page.goto(`${h.url}#/trains`);
  const row = page.locator(".trains-pr");
  await expect(row.getByRole("button", { name: "Merge" })).toBeVisible();
  if (!older) {
    await row.getByRole("button", { name: "Merge" }).click();
    await expect(row.locator(".trains-inline")).toContainText("in shop on This computer");
  }
});

for (const scoped of [false, true]) for (const changed of ["a", "b"]) {
  test(`conflicting listings drop the confirmation in ${scoped ? "Projects" : "Trains"} when ${changed} changes`, async ({ page }) => {
    let conflict = false;
    const rows = ["a", "b"].map(id => chatRow(id, id, "working", { cwd: "/Users/you/shop/" + id }));
    const listing = (id: string) => ({ ...pull("you", 7, "Payment"), headSha: (conflict && id === changed ? "b" : "a").repeat(40) });
    h = await startHarness("head-conflict", { overviewFrames: [frame(rows)], routes: {
      ...base([listing("own")]), "GET /v1/projects/repos": () => ({ json: { repos: [{ ...repo("shop"),
        sessionProjects: { "/Users/you/shop/a": "shop", "/Users/you/shop/b": "shop" } }] } }),
      "POST /v1/git/pulls": (_req, body) => ({ json: git([listing((body as { target: { session: string } }).target.session)]) }),
    } });
    await page.clock.install();
    if (scoped) { await openShop(page); await tab(page, "Pull requests").click(); }
    else await page.goto(`${h.url}#/trains`);
    const merge = page.locator(".trains-pr").getByRole("button", { name: "Merge", exact: true });
    const inline = page.locator(".trains-inline");
    const count = () => calls("hook", "POST", "/v1/git/pulls").length;
    await expect.poll(count).toBe(2);
    await merge.click();
    await expect(inline).toBeVisible();
    conflict = true;
    for (const expected of [4, 6]) {
      await page.clock.fastForward(15_500);
      await expect.poll(count).toBe(expected);
      await expect(inline).toHaveCount(0);
      if (expected === 4) await merge.click();
    }
  });
}
