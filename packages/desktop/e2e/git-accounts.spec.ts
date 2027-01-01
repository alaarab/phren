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
const phone = { paired: true, say: "yes", presses: [] as string[] };
async function start(page: Page, kinds: Kind[], mode = "") {
  const names = ["tide-notes", "drift-log", "boy-guide"].slice(0, kinds.length);
  const at = new Date().toISOString();
  const repos = names.map(name => ({ name, project: name, directory: "/Users/you/" + name, registered: true, lastSeen: at }));
  const frame = overviewFrame(repos.map(({ name, directory }, i) => chatRow(name,
    ["Keep offline notes", "Restore saved routes", "Fix joystick tools"][i],
    kinds.length === 1 ? "idle" : ["waiting", "working", "done"][i], {
      label: name, project: name, cwd: directory, lastChangedAt: at,
      lastReply: ["Which map scale should open first?", "Checking the route list", "Tests passed"][i],
    })));
  if (mode !== "old") Object.assign(frame.phren.capabilities, { gitAccounts: 1, issues: 1 });
  const accounts = [...kinds, kinds[0]].map((kind, i) => ({ kind, domain: domains[kind], address: domains[kind], id: "a" + i, user: ["sam", "lee", "river", "north"][i], state: i === 3 ? "sign-in-again" : "connected", source: "saved" }));
  const writes: unknown[] = [];
  let later = false, unknown = mode === "unknown", ask = unknown, connected = !unknown && !/device|token/.test(mode), active = 0;
  // What the phone says: "" while it is asked. Kept yes, so that only its own tests wait.
  Object.assign(phone, { paired: true, say: "yes", presses: [] });
  const answer = (body: unknown, done: object, title: string) => {
    phone.presses.push((body as { press: string }).press);
    if (!phone.say) return { json: { ok: false, reason: "confirm", confirm: { title } } };
    if (phone.say !== "yes") return { json: { ok: false, reason: phone.say, message: "You said no on your phone. Nothing was done." } };
    const { press: _, ...rest } = body as { press: string };
    writes.push(rest); connected = true;
    return { json: done };
  };
  const byProject = new Map<string, () => { json: object }>();
  const routes: Record<string, FakeHookHandler> = {
    ...createFakeGit({ host: "github" }).routes,
    "GET /v1/projects/repos": () => ({ json: { repos } }),
    "POST /v1/git/pulls": (_, body) => byProject.get((body as { target: { session: string } }).target.session)!(),
    "GET /v1/issues": () => ({ json: { issues: kinds.length === 1 ? [] : kinds.map((kind, i) => ({
      repo: domains[kind] + "/team/" + names[i], number: 17 + i, title: ["Sort notes by date", "Keep the last route", "Fix joystick tools"][i],
      url: "https://" + domains[kind] + "/team/" + names[i] + "/issues/" + (17 + i), updatedAt: at, state: "open",
    })) } }),
    "POST /v1/git/accounts/check": () => ({ json: { account: accounts[0] } }),
    "POST /v1/git/accounts/list": () => ({ json: { accounts, gitlabDevice: mode === "device", phone: phone.paired } }),
    "POST /v1/git/accounts/host": (_, body) => { writes.push(body); ask = false; if ((body as { shown?: boolean }).shown) return { json: { ok: true } }; later = (body as {kind:string}).kind === "later"; unknown = false; return { json: { ok: true } }; },
    "POST /v1/git/accounts/phone": () => ({ json: { phone: phone.paired } }),
    "POST /v1/git/accounts/cancel": () => { phone.say = "cancelled"; return { json: { ok: true, cancelled: true } }; },
    "POST /v1/git/accounts/remove": (_, body) => answer(body, { ok: true }, "Remove the GitHub account @sam for github.com"),
    "POST /v1/git/accounts/add": (_, body) => answer(body, { ok: true, account: accounts[0] }, "Add the GitLab account @sam for gitlab.example"),
    "POST /v1/git/accounts/device": () => ({ json: { url: "https://gitlab.com/oauth/device", id: "flow", userCode: "ABC123", expires: Date.now() + 60000, interval: 1 } }),
    "POST /v1/git/accounts/poll": () => { connected = true; return { json: { state: "connected", account: accounts[0] } }; },
    "POST /v1/git/pr/merge": (_, body) => { writes.push(body); active = 1; return { status: 409, json: { code: "git-account-changed" } }; },
  };
  if (mode.includes("create")) {
    routes["POST /v1/git/status"] = () => ({ json: {
      repository: "/Users/you/phren", files: [], branch: "new-route", defaultBranch: "main", upstream: "origin/new-route", ahead: 0,
    } });
    routes["POST /v1/git/pr"] = (_, body) => {
      writes.push(body);
      return { json: { ok: true, host: { kind: "gitlab", name: "GitLab" }, url: "https://gitlab.com/team/tide-notes/-/merge_requests/75" } };
    };
  }
  for (const [i, kind] of kinds.entries()) {
    const domain = mode === "unknown" ? "gitlab.example" : domains[kind];
    const webUrl = "https://" + domain + "/team/" + names[i];
    const host = { kind, domain, name: { github: "GitHub", gitlab: "GitLab", gitboy: "gitboy" }[kind], webUrl };
    const pulls = ["Keep offline notes", "Show tide heights", "Group runs by date", "Add a wind direction key", "Restore stored routes"].slice(0, kinds.length > 1 ? 1 : 5).map((title, j) => ({
      number: 74 - j, title: i ? ["", "Restore saved routes", "Keep offline notes"][i] : title, head: ["fix/sync", "tide-chart", "group-days", "wind-key", "saved-routes"][j], author: "river", state: "OPEN", base: "main", headSha: "a".repeat(40), draft: j === 4, checks: j < 2 ? "passing" : "pending", updated: at, url: webUrl + (kind === "gitlab" ? "/-/merge_requests/" : "/pull/") + (74 - j),
    }));
    const read = () => ({ json: { ...repos[i], branch: "fix/sync", repository: "/Users/you/phren", host: unknown || later ? { domain, kind: null } : host, available: connected, reason: unknown || later ? "unknown-host" : connected ? undefined : "auth", ...(ask || unknown ? { suggested: "gitlab" } : {}), ask, pulls: connected ? pulls : [], current: connected ? pulls[0] : null, account: mode === "lookup" ? { id: "a0", source: "environment" } : connected ? accounts[i || active] : undefined } });
    routes["GET /v1/projects/" + names[i] + "/git"] = read;
    byProject.set(names[i], read);
  }
  h = await startHarness("git-accts", { overviewFrames: [frame], routes });
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  return writes;
}
async function project(page: Page) {
  await page.locator('.section-pill[data-section="projects"]').click();
  await page.locator('.pj-card[data-project="tide-notes"]').click();
  await page.locator('.segment[data-tab="pulls"]').click();
}
test("Settings lists every account and adds one on a server of your own", async ({ page }) => {
  await start(page, ["github", "gitlab", "gitboy"]);
  await page.locator('.section-pill[data-section="settings"]').click();
  await page.locator('.settings-tab[data-page="accounts"]').click();
  await expect(page.locator(".account-row")).toHaveCount(4);
  await expect(page.locator(".settings-tab.selected")).toHaveText("Accounts");
  await page.mouse.move(0, 0);
  await shot(page, "accounts");
  await page.getByRole("button", { name: "Add account" }).click();
  await page.getByRole("button", { name: "Self-hosted" }).click();
  await expect(page.getByPlaceholder("Server address")).toBeVisible();
  await shot(page, "self-hosted");
  await page.setViewportSize({ width: 960, height: 760 });
  await page.getByPlaceholder("Server address").fill("gitlab.example:8443");
  await page.getByPlaceholder("Server address").press("Enter");
  await expect(page.locator(".settings-page-accounts [role=status]")).toHaveText("Choose what runs on this server.");
  await page.locator(".git-kinds").getByRole("button", { name: "GitLab" }).click();
  await page.getByRole("button", { name: "Continue", exact: true }).press("Enter");
  await expect(page.locator(".git-signin a")).toHaveAttribute("href", /^https:\/\/gitlab.example:8443\//);
});
test("unknown server then inline token sign-in resumes", async ({ page }) => {
  const writes = await start(page, ["gitlab"], "unknown");
  await project(page);
  const card = page.locator(".git-signin:visible");
  await expect(card).toContainText("gitlab.example");
  await expect(card).toContainText("on this computer.");
  await expect(card).toContainText("It looks like GitLab.");
  await expect(page.locator('.segment[data-tab="pulls"]')).toHaveText("Requests");
  await expect.poll(() => writes).toEqual([{ domain: "gitlab.example", shown: true }]);
  // The next read no longer asks. The open question stays until it is answered.
  const reads = () => h!.hook.calls.filter(c => c.path === "/v1/projects/tide-notes/git").length;
  const before = reads();
  await page.locator(".pj-header").getByRole("button", { name: "Projects" }).click();
  await project(page);
  await expect.poll(reads).toBeGreaterThan(before);
  await expect(card).toContainText("gitlab.example");
  await shot(page, "unknown");
  await card.getByRole("button", { name: "GitLab" }).click();
  await expect(card.locator("a")).toHaveAttribute("href", /^https:\/\/gitlab.example\/-\/user_settings/);
  await shot(page, "sign-in");
  await card.locator("input").fill("test-value");
  await card.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.locator(".trains-pr-number").first()).toHaveText("!74");
  expect(writes).toEqual([{ domain: "gitlab.example", shown: true }, { domain: "gitlab.example", kind: "gitlab" }, { domain: "gitlab.example", kind: "gitlab", token: "test-value" }]);
});
test("device sign-in returns to the request list", async ({ page }) => {
  await page.context().route("https://gitlab.com/**", route => route.abort());
  await start(page, ["gitlab"], "device");
  await project(page);
  await page.getByRole("button", { name: /Continue with GitLab/ }).click();
  await expect(page.locator(".git-signin:visible")).toContainText("ABC123");
  await expect(page.locator(".trains-pr-number").first()).toHaveText("!74");
});
test("two accounts, merge pins the reviewed one and a conflict needs a new decision", async ({ page }) => {
  const writes = await start(page, ["github"]);
  await page.locator(".home-pull").first().click();
  await page.locator(".chg-merge .merge").click();
  await expect(page.locator(".chg-merge-ask")).toContainText("@sam");
  await page.getByRole("button", { name: "Confirm merge" }).click();
  await expect(page.locator(".chg-notice")).toContainText(/account changed.*@lee/i);
  await expect(page.getByRole("button", { name: "Confirm merge" })).toHaveCount(0);
  expect(writes).toMatchObject([{ expectedAccount: "a0" }]);
});
test("older computer keeps the original settings", async ({ page }) => {
  await start(page, ["github"], "old");
  await expect(page.locator(".home-pull").first()).toBeVisible();
  await page.locator('.section-pill[data-section="settings"]').click();
  await expect(page.locator('.settings-tab[data-page="appearance"]')).toBeVisible();
  await expect(page.locator('.settings-tab[data-page="accounts"]')).toHaveCount(0);
  expect(h?.hook.calls.some(c => c.path.includes("/git/accounts/"))).toBe(false);
});

test("Not now leaves git available and sends a single answer", async ({ page }) => {
  const writes = await start(page, ["gitlab"], "unknown");
  await project(page);
  await expect.poll(() => writes.length).toBe(1);
  await page.getByRole("button", { name: "Not now" }).press("Enter");
  await expect(page.locator(".git-signin:visible")).toHaveCount(0);
  expect(writes).toEqual([{ domain: "gitlab.example", shown: true }, { domain: "gitlab.example", kind: "later" }]);
  await expect(page.locator('.pj-header button', { hasText: "Shell" })).toBeEnabled();
});

test("Changes accepts a token in the narrow pane and continues", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 800 });
  const writes = await start(page, ["gitlab"], "token");
  await page.locator('.section-pill[data-section="agents"]').click();
  await page.locator(".sb-row").first().click();
  await page.locator('.layout-btn[data-act="panel"]').click();
  await page.locator('.chg-seg[data-view="pulls"]').click();
  const card = page.locator(".chg .git-signin");
  await expect(card.locator("a")).toHaveAttribute("href", /^https:\/\/gitlab.com\/-\/user_settings/);
  await card.locator("input").fill("test-value");
  await card.locator("input").press("Enter");
  await expect(page.locator(".chg-req-num")).toHaveText(["!74", "!73", "!72", "!71", "!70"]);
  expect(writes).toEqual([{ domain: "gitlab.com", kind: "gitlab", token: "test-value" }]);
});

test("Accounts names the computer and only checks the chosen login", async ({ page }) => {
  const account = { id: "one", kind: "gitlab", domain: "gitlab.com", address: "gitlab.com", user: "sam", state: "unreachable" };
  const frame = overviewFrame([]);
  Object.assign(frame.phren.capabilities, { gitAccounts: 1 });
  const routes = {
    "POST /v1/git/accounts/list": () => ({ json: { accounts: [account], gitlabDevice: false } }),
    "POST /v1/git/accounts/check": () => ({ json: { account } }),
  };
  const options = { overviewFrames: [frame], routes };
  h = await startHarness("git-computers", { ...options, peer: { name: "Workstation", options } });
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  await page.locator('.section-pill[data-section="settings"]').click();
  await page.locator('.settings-tab[data-page="accounts"]').click();
  await expect(page.locator(".account-row")).toHaveCount(2);
  const row = page.locator(".account-row", { hasText: "Workstation" });
  await expect(row).toContainText("Cannot be reached");
  await row.press("Enter");
  await page.getByRole("button", { name: "Check again", exact: true }).press("Enter");
  await expect.poll(() => h?.peerHook?.calls.filter(c => c.path.endsWith("accounts/check")).length).toBe(1);
  expect(h.hook.calls.some(c => c.path.endsWith("accounts/check"))).toBe(false);
});

test("a login without a local name is identified before confirming", async ({ page }) => {
  await start(page, ["github"], "lookup");
  await page.locator(".home-pull").first().click();
  await page.locator(".chg-merge .merge").click();
  await expect(page.locator(".chg-merge-ask")).toContainText("@sam");
  expect(h?.hook.calls.some(c => c.path === "/v1/git/accounts/check")).toBe(true);
});

test("creating a draft uses the displayed login", async ({ page }) => {
  const writes = await start(page, ["gitlab"], "create");
  await page.locator('.section-pill[data-section="agents"]').click();
  await page.locator(".sb-row").first().click();
  await page.getByRole("button", { name: "Open merge request", exact: true }).click();
  await expect(page.locator(".chg-sheet-card")).toContainText("@sam on This computer");
  await page.getByRole("button", { name: "Open as draft", exact: true }).click();
  await expect(page.locator(".chg-notice")).toContainText("Merge request opened");
  expect(writes).toMatchObject([{ draft: true, expectedAccount: "a0", expectedBranch: "new-route" }]);
});

test("the Git card offers the sign-in and leads to it", async ({ page }) => {
  await start(page, ["gitlab"], "token create");
  await page.locator('.section-pill[data-section="agents"]').click();
  await page.locator(".sb-row").first().click();
  await page.getByRole("button", { name: "Sign in to GitLab", exact: true }).click();
  await expect(page.locator(".chg .git-signin h2")).toHaveText("Sign in to GitLab");
});

test("an account is added only after the phone said yes, and a no can be tried again", async ({ page }) => {
  const writes = await start(page, ["gitlab"], "unknown");
  await project(page);
  const card = page.locator(".git-signin:visible");
  // What the server says it is comes first.
  await expect(card.locator(".git-options .git-control")).toHaveText(["GitLab", "GitHub Enterprise", "gitboy"]);
  await card.getByRole("button", { name: "GitLab" }).click();
  phone.say = "";
  await card.getByLabel("Token").fill("test-value");
  await card.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(card.locator(".git-ask")).toContainText("Confirm on your phone");
  await expect(card.locator(".git-ask")).toContainText("Add the GitLab account @sam for gitlab.example");
  await expect(card).not.toContainText("test-value");
  await shot(page, "phone-waits");
  phone.say = "denied";
  await expect(card.getByRole("status").last()).toContainText("You said no on your phone.");
  await expect(card.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  await shot(page, "phone-no");
  expect(new Set(phone.presses).size).toBe(1);
  expect(writes.filter(w => (w as { token?: string }).token)).toEqual([]);
  // Cancel takes the question back and says nothing more.
  phone.say = "";
  await card.getByLabel("Token").fill("test-value");
  await card.getByRole("button", { name: "Sign in", exact: true }).click();
  await card.locator(".git-ask").getByRole("button", { name: "Cancel" }).click();
  await expect(card.getByLabel("Token")).toBeVisible();
  await expect(card).not.toContainText("You said no");
  phone.say = "yes";
  await card.getByLabel("Token").fill("test-value");
  await card.getByLabel("Token").press("Enter");
  await expect(page.locator(".trains-pr-number").first()).toHaveText("!74");
  expect(writes.at(-1)).toEqual({ domain: "gitlab.example", kind: "gitlab", token: "test-value" });
});

test("Settings removes an account after the phone's yes, and not without a phone", async ({ page }) => {
  const writes = await start(page, ["github", "gitlab"]);
  const open = async () => {
    await page.locator('.section-pill[data-section="settings"]').click();
    await page.locator('.settings-tab[data-page="accounts"]').click();
    await page.locator(".account-row").first().click();
  };
  phone.say = "";
  await open();
  await page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await page.getByRole("button", { name: /^Disconnect @sam on/ }).click();
  const ask = page.locator(".settings-page-accounts .git-ask");
  await expect(ask).toContainText("Remove the GitHub account @sam for github.com");
  await expect(ask).toContainText("The account stays until you say yes there.");
  await shot(page, "phone-remove");
  phone.say = "yes";
  await expect(ask).toHaveCount(0);
  expect(writes).toEqual([{ id: "a0" }]);
  phone.paired = false;
  await page.reload({ waitUntil: "domcontentloaded" });
  await open();
  await expect(page.getByRole("button", { name: "Disconnect", exact: true })).toBeDisabled();
  await expect(page.locator(".settings-page-accounts")).toContainText("Pair a phone with");
  await shot(page, "no-phone");
});

test("without a paired phone the sign-in says what to do first", async ({ page }) => {
  await start(page, ["gitlab"], "token");
  phone.paired = false;
  await project(page);
  const card = page.locator(".git-signin:visible");
  await expect(card.getByRole("status").last()).toHaveText(/^Pair a phone with this computer/);
  await expect(card.getByRole("button", { name: "Sign in", exact: true })).toBeDisabled();
  await shot(page, "no-phone-signin");
});
