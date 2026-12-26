import { expect, test, type Page, type Route } from "@playwright/test";
import { chatRow, linkUi, openChat, overviewFrame, startHarness, type Harness } from "./helpers.js";

let harness: Harness | undefined;
let unlink: () => void;
test.beforeAll(() => { unlink = linkUi(); });
test.afterAll(() => unlink());
test.afterEach(async () => { await harness?.close(); harness = undefined; });

test("Hook-held messages survive re-opening, edit, cancel and send now through the proxy", async ({ page }) => {
  type Item = { id: string; text: string; state: string; target: unknown };
  const items: Item[] = [];
  const overview = overviewFrame([chatRow("queue-chat", "Queue parity", "working")]);
  overview.phren.capabilities = { ...overview.phren.capabilities, ...{ afterTurnQueue: true, queuedMessageActions: ["claude"] } };
  harness = await startHarness("pending-queue", {
    overviewFrames: [overview],
    transcriptFrames: [
      { raw: { type: "user", uuid: "pq-u1", message: { role: "user", content: "Fix the login flow" } } },
      { raw: { type: "assistant", uuid: "pq-a1", message: { role: "assistant", content: [{ type: "text", text: "On it. The session token is dropped before the guard runs." }] } } },
    ],
    routes: {
      "POST /v1/prompt/after-turn/list": () => ({ json: { items } }),
      "POST /v1/prompt/after-turn": (_req, body) => {
        const input = body as Item;
        const item = { ...input, state: "queued" };
        items.push(item); return { json: { item } };
      },
      "POST /v1/prompt/after-turn/edit": (_req, body) => {
        const input = body as Item;
        const item = items.find(item => item.id === input.id)!;
        item.text = input.text; return { json: { item } };
      },
      "POST /v1/prompt/after-turn/cancel": (_req, body) => {
        const item = items.find(item => item.id === (body as Item).id)!;
        item.state = "cancelled"; return { json: { item } };
      },
      "POST /v1/prompt": () => ({ json: { delivered: true, state: "delivered" } }),
      "POST /v1/prompt/status": () => ({ json: { state: "delivered" } }),
    },
  });
  await openChat(page, harness.url, "Queue parity", "The session token is dropped");
  const input = page.locator(".pc-input");
  await input.fill("Review after this turn");
  await input.press("Enter");
  await page.getByRole("button", { name: "After this turn", exact: true }).click();
  const queue = page.locator(".pc-held-queue");
  await expect(queue).toContainText("Waiting for this turn to end");
  await expect(input).toHaveValue("");
  expect(harness.hook.calls.filter(call => call.path === "/v1/prompt")).toHaveLength(0);

  await page.reload();
  await expect(queue).toContainText("Review after this turn");
  await queue.getByRole("button", { name: "Edit", exact: true }).click();
  await queue.getByRole("textbox", { name: "Edit queued message" }).fill("Review the updated draft");
  await queue.getByRole("button", { name: "Save", exact: true }).click();
  await expect(queue).toContainText("Review the updated draft");
  await queue.getByRole("button", { name: "Send now", exact: true }).click();
  await expect(queue).toBeHidden();
  await expect.poll(() => harness!.hook.calls.filter(call => call.path === "/v1/prompt").length).toBe(1);
  const sent = harness.hook.calls.find(call => call.path === "/v1/prompt")!.body as { text: string; deliveryId: string; target: { session: string } };
  expect(sent.text).toBe("Review the updated draft");
  expect(sent.target.session).toBe("queue-chat");
  expect(sent.deliveryId).not.toBe(items[0].id);

  await input.fill("Cancel this follow-up"); await input.press("Enter");
  await page.getByRole("button", { name: "After this turn", exact: true }).click();
  await expect(queue).toContainText("Cancel this follow-up");
  await queue.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(queue).toBeHidden();
  expect(harness.hook.calls.filter(call => call.path === "/v1/prompt")).toHaveLength(1);
});

test("Send now completes once when cancellation returns after closing the chat", async ({ page }) => {
  const overview = overviewFrame([chatRow("queue", "Queued chat", "working")]);
  overview.phren.capabilities = { ...overview.phren.capabilities, ...{ afterTurnQueue: true } };
  const item = { id: "held", state: "queued", text: "Check the result" };
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  harness = await startHarness("send-now", {
    overviewFrames: [overview],
    transcriptFrames: [{ raw: { type: "user", uuid: "start", message: { role: "user", content: "Start here" } } }],
    routes: {
      "POST /v1/prompt/after-turn/list": () => ({ json: { items: [item] } }),
      "POST /v1/prompt/after-turn/cancel": async () => {
        await gate;
        item.state = "cancelled";
        return { json: { item } };
      },
      "POST /v1/prompt": () => ({ json: { delivered: true } }),
    },
  });
  const sends = () => harness!.hook.calls.filter(c => c.path === "/v1/prompt");
  try {
    await openChat(page, harness.url, "Queued chat", "Start here");
    await page.locator(".pc-input").fill("A different draft");
    await page.locator(".pc-held-queue").getByRole("button", { name: "Send now" }).click();
    await expect.poll(() => harness!.hook.calls.some(c => c.path.endsWith("/after-turn/cancel"))).toBe(true);
    await page.locator(".doc-tab.selected .doc-tab-close").click();
    await expect(page.locator(".pc-input")).toHaveCount(0);
    expect(sends()).toHaveLength(0);
  } finally { release(); }
  await expect.poll(sends).toHaveLength(1);
  await page.locator(".sb-row", { hasText: "Queued chat" }).first().click();
  await expect(page.locator(".pc-input")).toHaveValue("A different draft");
  await expect(page.locator(".pc-held-queue")).toBeHidden();
  expect(sends()).toHaveLength(1);
  expect(sends()[0].body).toMatchObject({ target: { session: "queue" }, text: item.text, deliveryId: expect.any(String) });
});

async function openQueue(page: Page, initial?: { id: string; text: string; state: string }) {
  const overview = overviewFrame([chatRow("queue", "Review", "working")]);
  overview.phren.capabilities = { ...overview.phren.capabilities, ...{ afterTurnQueue: true } };
  const items = initial ? [initial] : [];
  harness = await startHarness("draft-delivery", {
    overviewFrames: [overview],
    transcriptFrames: [{ raw: { type: "user", uuid: "start", message: { role: "user", content: "Start here" } } }],
    routes: {
      "POST /v1/prompt/after-turn/list": () => ({ json: { items } }),
      "POST /v1/prompt/after-turn/cancel": () => ({ json: { item: { ...items.shift(), state: "cancelled" } } }),
      "POST /v1/upload": () => ({ json: { path: "/project/pasted-text.txt" } }),
      "POST /v1/prompt": () => ({ json: { delivered: true } }),
    },
  });
  await openChat(page, harness.url, "Review", "Start here");
  const input = page.locator(".pc-input");
  const queue = page.locator(".pc-held-queue");
  const close = async () => {
    await page.locator(".doc-tab.selected .doc-tab-close").click();
    await expect(input).toHaveCount(0);
  };
  const reopen = async () => {
    await page.locator(".sb-row", { hasText: "Review" }).first().click();
    await expect(input).toBeVisible();
  };
  return { input, queue, items, close, reopen };
}

for (const scenario of ["confirmed enqueue", "failed upload", "failed upload with another draft"]) {
  test(`${scenario} after close preserves only unsent content`, async ({ page }) => {
    const later = scenario === "confirmed enqueue";
    const otherDraft = scenario === "failed upload with another draft";
    const { input, queue, items, close, reopen } = await openQueue(page);
    const path = later ? "**/v1/prompt/after-turn" : "**/v1/upload";
    let pending: Route | undefined;
    await page.route(path, route => { pending = route; });
    const text = "x".repeat(32768);
    await input.fill("Review this");
    await input.evaluate((el, value) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", value);
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
    }, text);
    await expect(page.locator(".pc-primary")).toBeEnabled();
    await input.press("Enter");
    await page.getByRole("button", { name: later ? "After this turn" : "Send now", exact: true }).click();
    await expect.poll(() => !!pending).toBe(true);
    await close();
    if (otherDraft) {
      await reopen();
      await input.fill("Unrelated draft");
    }
    const response = page.waitForResponse(path, { timeout: 5000 });
    if (later) {
      const item = { ...pending!.request().postDataJSON(), state: "queued" };
      items.push(item);
      await pending!.fulfill({ json: { item } });
    } else await pending!.fulfill({ status: 413, json: { error: "Upload refused" } });
    await response;
    if (otherDraft) {
      await expect(page.locator(".pc-pending-state.failed")).toBeVisible();
      await expect(input).toHaveValue("Unrelated draft");
      await expect(page.locator(".pc-attach-document")).toHaveCount(0);
      await input.fill("");
      await close();
    }
    await reopen();
    if (later) {
      await expect(queue).toContainText("Review this");
      await expect(input).toHaveValue("");
      await expect(page.locator(".pc-attach-document")).toHaveCount(0);
    } else {
      await expect(input).toHaveValue("Review this");
      await page.getByRole("button", { name: "Keep pasted-text.txt inline" }).click();
      await expect(input).toHaveValue("Review this\n\n" + text);
    }
    expect(harness!.hook.calls.filter(call => call.path === "/v1/prompt")).toHaveLength(0);
  });
}

test("Send now uses the text confirmed at cancellation, including edits by another client", async ({ page }) => {
  const item = { id: "held", text: "First version", state: "queued" };
  const { queue } = await openQueue(page, item);
  await expect(queue).toContainText(item.text);
  item.text = "Edited elsewhere";
  await queue.getByRole("button", { name: "Send now" }).click();
  await expect.poll(() => harness!.hook.calls.find(c => c.path === "/v1/prompt")?.body).toMatchObject({ text: item.text });
});

test("a rejected replacement recovered and sent once stays out of the draft on reopen", async ({ page }) => {
  const item = { id: "held", text: "Try again", state: "queued" };
  const { input, queue, close, reopen } = await openQueue(page, item);
  await page.route("**/v1/prompt", route => route.fulfill({ status: 409, json: { error: "Not ready" } }), { times: 1 });
  await queue.getByRole("button", { name: "Send now" }).click();
  await expect(input).toHaveValue(item.text);
  await expect(queue).toBeHidden();
  await input.press("Enter");
  await page.locator(".pc-send-choice", { hasText: "Send now" }).click();
  await expect.poll(() => harness!.hook.calls.find(c => c.path === "/v1/prompt")?.body).toMatchObject({ text: item.text });
  await close();
  await reopen();
  await expect(page.locator(".ct-column")).toContainText("Start here");
  await expect(input).toHaveValue("");
  await expect(page.locator(".pc-pending-row")).toHaveCount(0);
});
