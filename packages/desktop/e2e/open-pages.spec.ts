// Open web pages, browsers and helpers stand with the agent they belong to, and with the computer they run on.
import { expect, test, type Page } from "@playwright/test";
import { chatRow, linkUi, openChat, overviewFrame, startHarness, type Harness } from "./helpers.js";

let h: Harness | undefined;
let unlinkUi: () => void;
test.beforeAll(() => { unlinkUi = linkUi(); });
test.afterAll(() => unlinkUi());
test.afterEach(async ({ page }) => { await page.close(); await h?.close(); h = undefined; });

const browser = (id: string, session: string, title: string) => ({ id, live: true, session, startedAt: Date.now() - 60_000, pages: [{ id: `p-${id}`, live: true, title, url: "https://shop.example/cart", width: 400, height: 200 }] });
async function start(page: Page, name: string, agents: object[] = []) {
  const rows = [chatRow("lead", "Fix the login", "working"), chatRow("other", "Write docs", "idle")];
  const pane = (rows[0] as { target: { pane: string } }).target.pane;
  const frame = overviewFrame(rows);
  Object.assign(frame.phren.capabilities, { browsers: true });
  h = await startHarness(name, { overviewFrames: [frame], transcriptFrames: [{ raw: { type: "assistant", uuid: "a", message: { role: "assistant", content: [{ type: "text", text: "On it." }] } } }], routes: {
    "GET /v1/web-servers": () => ({ json: { servers: [{ name: "Shop", port: 5173, origin: "http://127.0.0.1:5173", process: "node" }] } }),
    "GET /v1/simulators": () => ({ json: { simulators: [] } }),
    "GET /v1/browsers": () => ({ json: { browsers: [browser("b1", pane, "Checkout"), browser("b2", "somebody-else", "News")] } }),
    "GET /v1/browsers/recordings": () => ({ json: { recordings: [] } }),
    "GET /v1/subagents": () => ({ json: { agents } }),
  } });
  await page.route("**/api/previews", (route) => route.fulfill({ json: { id: "v1", computer: "This computer", port: 5173, url: `${h!.url}favicon.ico` } }));
  await page.route("**/api/previews/v1", (route) => route.fulfill({ json: {} }));
}
const reads = (path: string) => h!.hook.calls.filter((call) => call.path.split("?")[0] === path).length;

test("an agent's Preview shows the pages open on its computer, as wide as a phone, and only its own browser", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await start(page, "open-pages-agent");
  await openChat(page, h!.url, "Fix the login", "On it.");
  const side = page.locator("#side");
  await expect(side.getByRole("button", { name: "Helpers", exact: true })).toBeHidden(); // it has none
  expect(reads("/v1/web-servers")).toBe(0);
  await side.getByRole("button", { name: "Preview", exact: true }).click();
  await side.locator(".pv-row", { hasText: "Shop" }).click();
  const frame = side.locator(".pv-frame");
  await expect(frame).toBeVisible();
  await side.getByRole("button", { name: "768", exact: true }).click();
  await expect(frame).toHaveCSS("width", "768px");
  // Wider than the panel it is drawn smaller, not cut.
  const fits = await side.evaluate((el) => { const a = el.querySelector(".pv-frame")!.getBoundingClientRect(), b = el.querySelector(".pv-frame-wrap")!.getBoundingClientRect(); return a.right <= b.right + 1 && a.bottom <= b.bottom + 1; });
  expect(fits).toBe(true);

  await side.getByRole("tab", { name: "Its browser" }).click();
  await expect(side.locator(".br-row strong")).toHaveText(["Checkout"]);
  // Out of sight it reads nothing more.
  await side.getByRole("button", { name: "Result", exact: true }).click();
  await page.waitForTimeout(300);
  const before = reads("/v1/browsers");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.waitForTimeout(500);
  expect(reads("/v1/browsers")).toBe(before);
});

test("an agent with helpers has a tab for them, and one opens from there", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await start(page, "open-pages-helpers", [{ id: "child-1", provider: "claude", path: "Read the session code", callId: "c", state: "running", startedAt: new Date().toISOString(), children: [] }]);
  await openChat(page, h!.url, "Fix the login", "On it.");
  const side = page.locator("#side");
  await side.getByRole("button", { name: "Helpers", exact: true }).click();
  await expect(side.locator(".chat-pop-title")).toHaveText("Subagents1");
  await side.locator(".chat-work-top", { hasText: "Read the session code" }).click();
  await expect(page.locator(".chat-child-title")).toHaveText("Read the session code");
});

test("a computer's open pages and browsers stand on its page, every agent's, and close with it", async ({ page }) => {
  await start(page, "open-pages-computer");
  await page.goto(`${h!.url}#/computers`, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Open pages and browsers" }).click();
  const pages = page.locator(".cm-pages");
  await expect(pages.locator(".pv-row")).toContainText("Shop");
  await expect(pages.locator(".pv-stage")).toBeHidden(); // nothing open yet: the list has the whole width
  await expect(page.locator(".cm-detail")).toBeHidden();
  await pages.getByRole("tab", { name: "Browsers" }).click();
  await expect(pages.locator(".br-row strong")).toHaveText(["Checkout", "News"]);
  await expect(pages.locator(".br-stage")).toBeHidden();
  await pages.locator(".br-row", { hasText: "News" }).click();
  await expect(pages.locator(".br-stage")).toBeVisible();
  await pages.getByRole("button", { name: "\u2039 This computer" }).click();
  await expect(page.locator(".cm-detail-name")).toHaveText("This computer");
  await expect(page.getByRole("button", { name: "Open pages and browsers" })).toBeFocused();
});

test("release rights that cannot be read are not called unrestricted", async ({ page }) => {
  h = await startHarness("open-pages-rights", { overviewFrames: [overviewFrame([])], routes: {
    "GET /v1/authority": () => ({ status: 404, json: { error: "unknown route" } }), "GET /v1/conductor/grants": () => ({ json: { grants: [{ scope: "project:shop", actions: ["dispatch"] }] } }) } });
  await page.goto(`${h.url}#/settings`, { waitUntil: "domcontentloaded" });
  await page.locator(".settings-tab", { hasText: "Release rights" }).click();
  await expect(page.locator(".settings-rights-authority")).toContainText("Release authority needs the conductor module");
  await expect(page.locator(".settings-rights-authority")).not.toContainText("Everything is go");
  await expect(page.locator(".settings-rights-grants .conductor-card-row")).toContainText("shop");
});
