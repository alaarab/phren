// Computers: a card per computer with its load and graphics cards, and the chosen one beside them.
import { expect, test, type Page } from "@playwright/test";
import { chatRow, linkUi, overviewFrame, startHarness, type Harness } from "./helpers.js";

let h: Harness | undefined;
let unlinkUi: () => void;
test.beforeAll(() => { unlinkUi = linkUi(); });
test.afterAll(() => unlinkUi());
test.afterEach(async ({ page }) => { await page.close(); await h?.close(); h = undefined; });

const GB = 1024 ** 3;
const resources = (busy = 0.61, extra = {}) => ({ collectedAt: new Date().toISOString(), platform: "linux", uptimeSeconds: 21 * 86_400, level: "ok", warnings: [], pressure: { cpu: busy, memory: 0.4, disk: 0.9, overall: 0.9 },
  cpu: { cores: 8, load1: 4, load5: 3, load15: 2, loadPerCore: 0.5, busy }, memory: { totalBytes: 32 * GB, availablePercent: 52 }, disk: { path: "/", totalBytes: 100 * GB, freeBytes: 12 * GB },
  gpus: [{ id: "0", name: "AMD Radeon RX 7900 XTX", busyPercent: 73, memoryUsedBytes: 18 * GB, memoryTotalBytes: 24 * GB }, { id: "1", name: "NVIDIA RTX 5090", state: "asleep" }],
  heavy: [{ pid: 7, name: "cargo", cpuPercent: 410, memoryBytes: GB, processes: 9 }], ...extra });
const start = (name: string, rows: object[], peerRows: object[] = []) => startHarness(name, { overviewFrames: [overviewFrame(rows), { type: "resources", resources: resources() }], peer: { name: "Devbox", options: { overviewFrames: [overviewFrame(peerRows)] } } });
const card = (page: Page, name: string) => page.locator(`.cm-card[data-computer="${name}"]`);

test("each computer shows its agents and how full it is, graphics cards too, and a click shows what runs there", async ({ page }) => {
  h = await start("computers-page", [chatRow("a", "Fix login", "working"), chatRow("b", "Pick a colour", "waiting")], [chatRow("c", "Check old links", "done")]);
  await page.goto(`${h.url}#/computers`, { waitUntil: "domcontentloaded" });
  const local = page.locator(".cm-card").first();
  await expect(local.locator(".cm-bar")).toHaveText(["CPU61%", "Memory48%", "Disk88%", "RX 7900 XTX73%", "RTX 5090asleep"]);
  await expect(local.locator('[data-bar="disk"]')).toHaveClass(/full/);
  await expect(page.locator(".cm-facts")).toContainText("Linux, on for 21 days");
  // Who needs you stands first.
  await expect(page.locator(".cm-agent-title")).toHaveText(["Pick a colour", "Fix login"]);
  await expect(page.locator(".cm-most .home-job")).toContainText("cargo");

  await local.focus();
  await page.keyboard.press("ArrowDown");
  await expect(card(page, "Devbox")).toBeFocused();
  await expect(page.locator(".cm-detail-name")).toHaveText("Devbox");
  await page.locator(".cm-agent", { hasText: "Check old links" }).click();
  await expect(page.locator(".chat-title")).toHaveText("Check old links");
});

test("a new reading moves the bars and leaves focus and the chosen computer alone", async ({ page }) => {
  h = await start("computers-steady", [chatRow("a", "Fix login", "working")]);
  await page.goto(`${h.url}#/computers`, { waitUntil: "domcontentloaded" });
  const agent = page.locator(".cm-agent", { hasText: "Fix login" });
  await agent.focus();
  h.hook.pushOverview({ type: "resources", resources: resources(0.2) } as never);
  await expect(page.locator('.cm-card').first().locator('[data-bar="cpu"]')).toContainText("20%");
  await expect(agent).toBeFocused();
});

test("adding a computer starts here, from the list too, and a linked one can be revoked", async ({ page }) => {
  h = await start("computers-add", [chatRow("a", "Fix login", "working")]);
  const linked: unknown[] = [];
  const revoked: unknown[] = [];
  await page.route("**/api/computers", (route) => route.fulfill({ json: [{ name: "This computer", local: true }, { name: "Devbox", address: "192.0.2.7", username: "me" }] }));
  await page.route("**/api/computers/link", (route) => { linked.push(route.request().postDataJSON()); return route.fulfill({ json: { computer: { name: "Attic" } } }); });
  await page.route("**/api/computers/revoke", (route) => { revoked.push(route.request().postDataJSON()); return route.fulfill({ json: {} }); });
  await page.goto(`${h.url}#/computers`, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Add computer" }).click();
  await page.locator(".cm-form input").first().fill("me@attic");
  await page.locator(".cm-form").getByRole("button", { name: "Link a computer" }).click();
  await expect(page.locator(".cm-form")).toContainText("Linked Attic.");
  expect(linked).toEqual([{ host: "me@attic" }]);

  await expect(page.locator(".cm-more").getByRole("button", { name: "Revoke" })).toHaveCount(0); // this computer has no key
  await card(page, "Devbox").click();
  const more = page.locator(".cm-more");
  await more.getByRole("button", { name: "Revoke" }).click();
  await more.getByRole("button", { name: "Revoke" }).click();
  await expect.poll(() => revoked).toEqual([{ name: "Devbox" }]);
});

test("the page fits a narrow window", async ({ page }) => {
  await page.setViewportSize({ width: 620, height: 800 });
  h = await start("computers-narrow", [chatRow("a", "Fix login", "working")]);
  await page.goto(`${h.url}#/computers`, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".cm-bar").first()).toBeVisible();
  expect(await page.evaluate(() => [...document.querySelectorAll(".computers-page *")].filter((node) => { const box = node.getBoundingClientRect(); return box.width && box.right > innerWidth + 1; }).map((node) => node.className))).toEqual([]);
});

test("two computers with the same tab open their own agent, and the one left while it was read is read again", async ({ page }) => {
  const same = { cwd: "/Users/you/shop", lastReply: "Ready." };
  h = await start("computers-twins", [chatRow("a", "Fix login", "idle", same)], [chatRow("a", "Fix login", "idle", same)]);
  const asked: string[] = [];
  let hold = true;
  await page.route("**/v1/health/details", async (route) => {
    asked.push(route.request().url().includes("Devbox") ? "Devbox" : "local");
    if (hold && asked.at(-1) === "local") return; // never answers
    await route.continue();
  });
  await page.goto(`${h.url}#/computers`, { waitUntil: "domcontentloaded" });
  await expect.poll(() => asked).toContain("local");
  await card(page, "Devbox").click();
  await page.locator(".cm-agent").click();
  await expect(page.locator(".doc-tab.selected")).toHaveAttribute("title", /Devbox/);
  await page.locator('.section-pill[data-section="computers"]').click();
  hold = false;
  const before = asked.filter((one) => one === "local").length;
  await page.locator(".cm-card").first().click();
  await expect.poll(() => asked.filter((one) => one === "local").length).toBe(before + 1);
  // Shell starts a fresh one in the home folder, not the computer's agents' terminal.
  const shell = page.waitForEvent("websocket", (socket) => socket.url().includes("folder="));
  await page.locator(".cm-head ~ * .cm-detail").getByRole("button", { name: "Shell" }).click();
  expect(new URL((await shell).url()).searchParams.get("folder")).toBe("/Users/you");
  await expect(page.locator(".doc-tab.selected")).toContainText("Shell \u00b7 ~");
});

test("the arrows go on from the chosen card, and Tab stops at the list once", async ({ page }) => {
  h = await start("computers-keys", []);
  await page.goto(`${h.url}#/computers`, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".cm-card")).toHaveCount(2);
  await expect(page.locator('.cm-card:not([tabindex="-1"])')).toHaveCount(1);
  await page.locator('.cm-card:not([tabindex="-1"])').focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.locator('.cm-card:not([tabindex="-1"])')).toBeFocused();
  await expect(card(page, "Devbox")).toHaveAttribute("aria-selected", "true");
});

test("a recording for a bug report starts at the chosen computer, and others can join", async ({ page }) => {
  h = await start("computers-record", []);
  const started: unknown[] = [];
  await page.route("**/api/trace", (route) => route.fulfill({ json: { status: { recording: false }, traces: [] } }));
  await page.route("**/api/trace/start", (route) => { started.push(route.request().postDataJSON()); return route.fulfill({ json: { file: "/tmp/one.trace" } }); });
  await page.goto(`${h.url}#/computers`, { waitUntil: "domcontentloaded" });
  await card(page, "Devbox").click();
  await page.getByText("Record for a bug report").click();
  await page.getByRole("button", { name: "Start recording" }).click();
  await expect.poll(() => started).toEqual([{ computers: ["Devbox"] }]);
  // Choosing another computer while it is open starts from that one.
  await page.locator(".cm-card").first().click();
  await page.locator(".cm-record-body").getByText("Devbox").click();
  await page.getByRole("button", { name: "Start recording" }).click();
  await expect.poll(() => started.at(-1)).toEqual({ computers: ["This computer", "Devbox"] });
});
