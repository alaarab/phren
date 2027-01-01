import { expect, type Page, test } from "@playwright/test";
import { chatRow, linkUi, openChat, overviewFrame, startHarness, type Harness } from "./helpers.js";
import { changes, holdOverview, mergedOf, push, pushStatus } from "./shell-frames.js";

// What an overview frame may touch: nothing when it says nothing new, and only the row it is about
// otherwise. Hover, focus, open menus, typed text and running spinners belong to the person.

let h: Harness;
let unlinkUi: () => void;
const reply = [{ line: 1, raw: { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Patched the login form." }] } } }];
test.beforeAll(async () => {
  unlinkUi = linkUi();
  h = await startHarness("shell-flicker", { transcriptFrames: reply, overviewFrames: [overviewFrame([chatRow("alpha", "Alpha chat", "idle"), chatRow("bravo", "Bravo chat", "idle")])] });
});
test.afterAll(async () => { await h.close(); unlinkUi(); });

const at = (minutes: number) => new Date(Date.UTC(2026, 11, 22, 9, 0) - minutes * 60_000).toISOString();
const NAME = "This computer";
const rows = (over: Record<string, object> = {}) => [
  chatRow("wait", "Pick a colour", "waiting", { lastReply: "Blue or green?", statusSince: at(20), lastChangedAt: at(20), ...over.wait }),
  chatRow("ask", "Deploy the site", "blocked", { approvalPending: true, statusSince: at(5), lastChangedAt: at(5), ...over.ask }),
  chatRow("build", "Build the app", "working", { branch: "feat/build", currentStep: "Compiling", lastChangedAt: at(3), ...over.build }),
  chatRow("tests", "Run the tests", "working", { lastChangedAt: at(4), ...over.tests }),
  chatRow("old", "Tidy the docs", "idle", { lastChangedAt: at(90), ...over.old }),
];
const frame = (over: Record<string, object> = {}, load = 1) => mergedOf([{
  name: NAME, children: rows(over),
  resources: { cpu: { cores: 8, load1: load }, disk: { freeBytes: 50 * 1_073_741_824 }, heavy: [{ pid: 1, name: "xcodebuild", cpuPercent: 80 }] },
}]);
const sidebarRow = (page: Page, title: string) => page.locator(".sb-row", { hasText: title });

async function openAt(page: Page, section: string, merged: object = frame()) {
  await holdOverview(page);
  // These rows are the detailed ones, grouped by status.
  await page.addInitScript(() => localStorage.setItem("phren.desktop.sidebar.group", "status"));
  await page.goto(`${h.url}#/${section}`, { waitUntil: "load" });
  await push(page, merged);
  await expect(page.locator(section === "home" ? '[data-block="working"] .home-row' : ".sb-row").first()).toBeVisible();
}

test("a frame that says nothing new leaves Home and the list untouched", async ({ page }) => {
  await openAt(page, "home");
  await page.waitForTimeout(500); // Home's own first reads land
  await push(page, frame());
  expect(await changes(page, frame(), ".home, #list")).toEqual([]);
  // A resource reading is news for the Computers page only.
  expect(await changes(page, frame({}, 4), ".home, #list")).toEqual([]);
  // One chat's news redraws that chat, not its neighbours.
  await page.evaluate(() => { for (const row of document.querySelectorAll('[data-block="working"] .home-row')) (row as unknown as { mine: boolean }).mine = true; });
  await push(page, frame({ build: { currentStep: "Linking" } }));
  await expect(page.locator('[data-block="working"]')).toContainText("Linking");
  expect(await page.evaluate(() => [...document.querySelectorAll('[data-block="working"] .home-row')].map((row) => (row as unknown as { mine?: boolean }).mine === true))).toEqual([false, true]);
});

test("on Computers a load reading shows, and redraws nothing outside that page", async ({ page }) => {
  await holdOverview(page);
  await page.goto(`${h.url}#/computers`, { waitUntil: "load" });
  await push(page, frame());
  await expect(page.locator(".cm-card")).toHaveCount(1);
  expect(await changes(page, frame({}, 2), "#list, .home")).toEqual([]);
  // On the page itself only the card with the new reading is drawn again.
  expect(await changes(page, frame({}, 4), ".computers-page")).toEqual(["sections: childList cm-card"]);
  await expect(page.locator('.cm-card [data-bar="cpu"] .cm-bar-value')).toHaveText("50%");
});

test("ages keep moving on rows nothing else has changed on", async ({ page }) => {
  await page.clock.install({ time: new Date(at(0)) });
  await openAt(page, "home");
  await expect(sidebarRow(page, "Tidy the docs").locator(".sb-age")).toHaveText("1h ago");
  await expect(sidebarRow(page, "Build the app").locator(".sb-age")).toHaveText("3m ago");
  const home = page.locator('[data-block="working"] .home-row', { hasText: "Build the app" }).locator(".home-age");
  await expect(home).toHaveText("3m");
  await page.clock.fastForward(10 * 60_000);
  await push(page, frame());
  await expect(sidebarRow(page, "Build the app").locator(".sb-age")).toHaveText("13m ago");
  await expect(home).toHaveText("13m");
});

test("focus on a Home row stays through frames, also when that row is redrawn", async ({ page }) => {
  await openAt(page, "home");
  const row = page.locator('[data-block="needs"] .home-row', { hasText: "Pick a colour" });
  await row.focus();
  await push(page, frame());
  await expect(row).toBeFocused();
  await push(page, frame({ wait: { title: "Pick a colour now" } }));
  await expect(page.locator('[data-block="needs"] .home-row', { hasText: "Pick a colour now" })).toBeFocused();
});

test("Home is not redrawn while another section is open, and is current when you come back", async ({ page }) => {
  await openAt(page, "home");
  await page.locator('.section-pill[data-section="agents"]').click();
  const news = frame({ build: { title: "Build the app again" }, old: { agentStatus: "waiting" } });
  expect(await changes(page, news, ".home")).toEqual([]);
  await page.locator('.section-pill[data-section="home"]').click();
  await expect(page.locator('[data-block="working"]')).toContainText("Build the app again");
  await expect(page.locator('[data-block="needs"] .count')).toHaveText("3");
});

test("an open row menu and a half-typed name survive the row's own updates", async ({ page }) => {
  await openAt(page, "agents");
  const row = sidebarRow(page, "Build the app");
  await row.hover();
  await row.locator(".sb-more").click();
  await push(page, frame({ build: { lastChangedAt: at(1), branch: "feat/other" } }));
  await expect(row.locator(".sb-branch")).toHaveText("feat/other");
  await expect(row.locator(".sb-menu")).toBeVisible();
  await row.locator(".sb-menu button", { hasText: "Rename" }).click();
  await row.locator(".sb-rename").fill("Release bui");
  // The turn ends: the row moves to another group with the field still open.
  await push(page, frame({ build: { agentStatus: "idle", lastChangedAt: at(0) } }));
  await expect(row.locator(".sb-rename")).toBeVisible();
  await expect(row.locator(".sb-rename")).toHaveValue("Release bui");
  await expect(row.locator(".sb-rename")).toBeFocused();
  // The menu acts on the row as it is now, and opens without the old field next time.
  await page.locator(".wordmark").first().click();
  await row.hover();
  await row.locator(".sb-more").click();
  await expect(row.locator(".sb-menu")).toBeVisible();
  await expect(row.locator(".sb-rename")).toBeHidden();
});

test("a chat changing group moves alone, and a spinner carries on through its row's updates", async ({ page }) => {
  const many = (first: string) => mergedOf([{ name: NAME, children: Array.from({ length: 30 }, (_, i) =>
    chatRow(`m${i}`, `Chat ${i}`, i === 0 ? first : i < 20 ? "working" : "idle", { lastChangedAt: at(i + 1) })) }]);
  await openAt(page, "agents", many("working"));
  const moved = await page.evaluate(() => {
    const seen: string[] = ((window as unknown as { moved: string[] }).moved = []);
    new MutationObserver((records) => { for (const r of records) for (const node of r.addedNodes) seen.push((node as HTMLElement).dataset?.session ?? "header"); })
      .observe(document.querySelector(".sb-scroll")!, { childList: true });
    return seen.length;
  });
  expect(moved).toBe(0);
  await push(page, many("idle"));
  await expect(page.locator(".sb-header", { hasText: "Working" }).locator(".sb-count")).toHaveText("19");
  expect(await page.evaluate(() => (window as unknown as { moved: string[] }).moved)).toEqual([`${NAME}/m0`]);

  const turn = () => page.evaluate(() => {
    const ring = [...document.querySelectorAll(".sb-row")].find((r) => r.textContent!.includes("Chat 5"))!.querySelector(".sb-ring")!;
    return Number(ring.getAnimations({ subtree: true })[0].currentTime);
  });
  await expect.poll(turn).toBeGreaterThan(400);
  const next = many("idle");
  Object.assign(next.computers[0].overview.groups[0].children[5], { lastChangedAt: at(0), branch: "next" });
  await push(page, next);
  await expect(sidebarRow(page, "Chat 5").locator(".sb-branch")).toHaveText("next");
  expect(await turn()).toBeGreaterThan(400);
});

test("a sidebar row answers the approval its status stream names", async ({ page }) => {
  const answers: object[] = [];
  await page.route("**/v1/approvals/answer", async (route) => { answers.push(route.request().postDataJSON()); await route.fulfill({ json: {} }); });
  await openAt(page, "agents");
  await pushStatus(page, { status: "waiting", pendingApproval: { actionId: "a1", command: "deploy.sh" } });
  const row = sidebarRow(page, "Deploy the site");
  await row.hover();
  await expect(row.locator(".sb-act.approve")).toHaveAttribute("title", /^Approve: ./);
  await row.locator(".sb-act.approve").click();
  await expect.poll(() => answers).toHaveLength(1);
  expect(answers[0]).toMatchObject({ actionId: "a1", decision: "approve" });
  await pushStatus(page, { status: "working", pendingApproval: null });
  await expect(row.locator(".sb-act.approve")).toHaveCount(0);
});

test("nothing is claimed empty before a computer has answered", async ({ page }) => {
  await holdOverview(page);
  await page.goto(h.url, { waitUntil: "load" });
  await push(page, { computers: [{ computer: NAME, state: "connecting" }] });
  await expect(page.locator('[data-block="needs"] .home-empty')).toHaveText("Reading your computers…");
  await push(page, mergedOf([{ name: NAME, children: [] }]));
  await expect(page.locator('[data-block="needs"] .home-empty')).toHaveText("Nothing needs you.");
});

test("a saved theme is on the page before the app's modules run", async ({ page }) => {
  await page.goto(h.url, { waitUntil: "load" });
  await expect.poll(() => page.evaluate(() => localStorage.getItem("phren.desktop.theme"))).toBe("midnight");
  const slate = await page.evaluate(async () => {
    const { applyTheme } = await import("/shell/theme.js" as string);
    await applyTheme("slate");
    return getComputedStyle(document.body).backgroundColor;
  });
  await page.route("**/app.js", () => {}); // the modules never arrive
  await page.goto(`${h.url}?again`, { waitUntil: "commit" });
  await expect(page.locator(".wordmark")).toBeVisible();
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(slate);
});

test("a usage poll keeps the focused ring", async ({ page }) => {
  let used = 40;
  await page.route("**/api/usage", (route) => route.fulfill({ json: { computers: [NAME], accounts: [{ id: "claude:me", harness: "claude", name: "Claude", account: "me@example.com", windows: [{ id: "five_hour", name: "5-hour", usedPercent: used }] }] } }));
  await page.clock.install();
  await openAt(page, "home");
  const ring = page.locator(".usage-ring");
  await ring.focus();
  used = 55;
  await page.clock.runFor(61_000);
  await expect(ring).toHaveAttribute("title", /55% used/);
  await expect(ring).toBeFocused();
});

test("pull request numbers are not read again while the sidebar is off screen", async ({ page }) => {
  let sidebarReads = 0;
  await page.clock.install({ time: new Date(at(0)) });
  await page.route("**/v1/git/pulls", async (route) => {
    // The sidebar's read names a session and no project; other readers have their own cadence.
    if (JSON.stringify(Object.keys(route.request().postDataJSON())) === '["target"]') sidebarReads++;
    await route.fulfill({ json: { pulls: [{ number: 7, head: "feat/build", state: "open" }] } });
  });
  const quiet = frame({ build: { agentStatus: "idle", lastChangedAt: at(6000) }, tests: { agentStatus: "idle", lastChangedAt: at(6000) }, wait: { lastChangedAt: at(6000) }, ask: { lastChangedAt: at(6000) }, old: { lastChangedAt: at(6000) } });
  await holdOverview(page);
  await page.addInitScript(() => localStorage.setItem("phren.desktop.sidebar.group", "status"));
  await page.goto(`${h.url}#/settings`, { waitUntil: "load" });
  await page.evaluate(() => { document.getElementById("list")!.style.display = "none"; });
  await push(page, quiet);
  await page.waitForTimeout(300);
  const first = sidebarReads;
  for (let i = 0; i < 3; i++) { await page.clock.fastForward(61_000); await push(page, quiet); await page.waitForTimeout(100); }
  expect(sidebarReads).toBe(first);
  await page.evaluate(() => { document.getElementById("list")!.style.display = ""; });
  await push(page, quiet);
  await expect.poll(() => sidebarReads).toBeGreaterThan(first);
  await expect(sidebarRow(page, "Build the app").locator(".sb-pr")).toHaveText("#7");
});

test("Home's polls wait while the window is hidden and catch up when it returns", async ({ page }) => {
  let reads = 0;
  await page.clock.install();
  await page.route("**/v1/dispatch?*", async (route) => { reads++; await route.fulfill({ json: { dispatches: [] } }); });
  await openAt(page, "home");
  await expect.poll(() => reads).toBeGreaterThan(0);
  const visibility = (state: string) => page.evaluate((s) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => s });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
  await visibility("hidden");
  const before = reads;
  await page.clock.runFor(95_000);
  expect(reads).toBe(before);
  await visibility("visible");
  await expect.poll(() => reads).toBeGreaterThan(before);
});

test("zooming a tile keeps the caret in its composer", async ({ page }) => {
  await openChat(page, h.url, "Alpha chat", "Patched the login form");
  await page.locator(".layout-more").click();
  await page.locator('[data-act="split-right"]').click();
  await page.locator(".sb-row", { hasText: "Bravo chat" }).click();
  const input = page.locator(".tile-focused .pc-input");
  await input.fill("half a thought");
  const kept = await page.evaluate(async () => {
    const { sectionHandle } = await import("/shell/sections.js" as string);
    const was = document.activeElement;
    const { tiles } = sectionHandle("agents");
    return [() => tiles.zoom(), () => tiles.zoom(), () => tiles.resize("left")].map((step) => { step(); return document.activeElement === was; });
  });
  expect(kept).toEqual([true, true, true]);
});

test("Home refuses a focused reply after the conversation changes", async ({ page }) => {
  await openAt(page, "home");
  const input = page.locator(".home-reply-input");
  await input.fill("Blue");
  await push(page, frame({ wait: { conversationId: "replacement" } }));
  await input.press("Enter");
  await expect(page.locator(".home-reply-note")).toContainText("session has changed");
  await input.blur();
  await expect(input).toHaveValue("");
});

test("a sidebar rename cannot follow a replacement conversation", async ({ page }) => {
  await openAt(page, "agents");
  const row = sidebarRow(page, "Build the app");
  await row.hover();
  await row.locator(".sb-more").click();
  await row.locator(".sb-menu button", { hasText: "Rename" }).click();
  const input = row.locator(".sb-rename");
  await input.fill("Release build");
  await push(page, frame({ build: { conversationId: "replacement", branch: "feat/new" } }));
  await expect(row.locator(".sb-branch")).toHaveText("feat/new");
  await input.press("Enter");
  await expect(page.getByText("That session has changed. Rename cancelled.")).toBeVisible();
});

test("Daylight is light from the first paint, and following the computer changes the theme with it", async ({ page }) => {
  const look = () => page.evaluate(() => [localStorage.getItem("phren.desktop.theme"), document.documentElement.dataset.scheme, getComputedStyle(document.body).backgroundColor]);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(h.url, { waitUntil: "load" });
  await page.locator('.section-pill[data-section="settings"]').click();
  await page.locator(".settings-theme", { hasText: "Slate" }).click();
  const slate = await expect.poll(async () => (await look())[0]).toBe("slate").then(look);
  // The switch itself is invisible over its track: press it as a person does, by its label.
  const follow = page.getByRole("checkbox", { name: /Follow the computer/ });
  await follow.check({ force: true });
  await page.emulateMedia({ colorScheme: "light" });
  await expect.poll(look).toEqual(["daylight", "light", "rgb(251, 250, 253)"]);
  await expect(page.locator(".settings-theme.selected")).toHaveText("Daylight");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect.poll(look).toEqual(slate); // back to the dark theme used last, not to Charcoal
  // A theme picked by hand stays, whatever the computer does.
  await page.locator(".settings-theme", { hasText: "Daylight" }).click();
  await expect(follow).not.toBeChecked();
  await expect.poll(async () => (await look())[0]).toBe("daylight");
  await page.route("**/app.js", () => {}); // the modules never arrive
  await page.goto(`${h.url}?again`, { waitUntil: "commit" });
  await expect(page.locator(".wordmark")).toBeVisible();
  expect(await look()).toEqual(["daylight", "light", "rgb(251, 250, 253)"]);
});
