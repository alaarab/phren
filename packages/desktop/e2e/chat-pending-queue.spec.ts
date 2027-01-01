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
  await sendAfterTurn(page);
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

  await input.fill("Cancel this follow-up");
  await sendAfterTurn(page);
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
    if (later) await sendAfterTurn(page); else await input.press("Enter");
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
  await expect.poll(() => harness!.hook.calls.find(c => c.path === "/v1/prompt")?.body).toMatchObject({ text: item.text });
  await close();
  await reopen();
  await expect(page.locator(".ct-column")).toContainText("Start here");
  await expect(input).toHaveValue("");
  await expect(page.locator(".pc-pending-row")).toHaveCount(0);
});

/** A chat whose Claude lists the queued rows the test pushes; every send is accepted as queued. */
async function openAgentQueue(page: Page) {
  const overview = overviewFrame([chatRow("queue", "Review", "working")]);
  overview.phren.capabilities = { ...overview.phren.capabilities, ...{ queuedMessageActions: ["claude"] } };
  harness = await startHarness("agent-queue", {
    overviewFrames: [overview],
    transcriptFrames: [{ raw: { type: "user", uuid: "start", message: { role: "user", content: "Start here" } } }],
    routes: {
      "POST /v1/prompt": () => ({ json: { state: "queued" } }),
      "POST /v1/prompt/status": () => ({ json: { state: "queued" } }),
      "POST /v1/prompt/queue": () => ({ json: { messages: ["Look at this\n\nAttached files on this computer:\n/tmp/shot.png"] } }),
      "POST /v1/upload": () => ({ json: { path: "/tmp/shot.png" } }),
    },
  });
  await openChat(page, harness.url, "Review", "Start here");
  const sends = () => harness!.hook.calls.filter(call => call.path === "/v1/prompt").map(call => call.body as { text: string; deliveryId: string });
  const row = (line: number, content: string, extra = {}) => harness!.hook.pushTranscript(undefined, {
    type: "append", totalLines: line + 1, entries: [{ line, raw: { type: "user", message: { role: "user", content }, ...extra } }],
  });
  return { input: page.locator(".pc-input"), queue: page.locator(".pc-held-queue"), sends, row };
}

/** Right-click on Send, and the choice that holds the message until the turn ends. */
test("a double click on Send sends once and does not stop the agent; one click on Stop does", async ({ page }) => {
  const sent: string[] = [], keys: unknown[] = [];
  harness = await startHarness("double-send", {
    overviewFrames: [overviewFrame([chatRow("queue-chat", "Queue parity", "working")])],
    transcriptFrames: [{ raw: { type: "user", uuid: "ds-u1", message: { role: "user", content: "Fix the login flow" } } }],
    routes: {
      "POST /v1/prompt": (_req, body) => { sent.push((body as { text: string }).text); return { json: { delivered: true, state: "delivered" } }; },
      "POST /v1/keys": (_req, body) => { keys.push((body as { keys: unknown }).keys); return { json: {} }; },
    },
  });
  await openChat(page, harness.url, "Queue parity", "Fix the login flow");
  await page.locator(".pc-input").fill("Also the tests");
  await page.locator(".pc-primary").dblclick();
  await expect.poll(() => sent).toHaveLength(1);
  await page.waitForTimeout(300);
  expect(keys).toEqual([]);
  await page.waitForTimeout(500); // past the double click's time
  await page.locator(".pc-primary").click();
  await expect.poll(() => keys).toEqual([["Escape"]]);
  expect(sent).toHaveLength(1);
});

async function sendAfterTurn(page: Page) {
  await page.locator(".pc-primary").click({ button: "right" });
  await page.getByRole("menuitem", { name: "After this turn", exact: true }).click();
}

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

test("a queued message is shown once, from sending it until its turn starts", async ({ page }) => {
  const { input, queue, sends, row } = await openAgentQueue(page);
  await input.fill("Then run the tests");
  await input.press("Enter");
  // One press sends: no question, a bubble in the chat with a clock, and the cursor stays in the box.
  const waiting = page.locator(".ct-waits", { hasText: "Then run the tests" });
  await expect(waiting.getByLabel("Waiting for the agent")).toBeVisible();
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(input).toBeFocused();
  await expect(page.getByText("Then run the tests")).toHaveCount(1);
  const [{ deliveryId }] = sends();
  row(20, "Then run the tests", { phrenQueued: true, phrenDeliveryId: deliveryId });
  await waiting.getByRole("button", { name: /^Waiting for the agent/ }).click();
  await expect(page.getByRole("menuitem")).toHaveText(["Send now", "Edit", "Cancel"]);
  await page.keyboard.press("Escape");
  await expect(queue).toBeHidden();
  await expect(page.getByText("Then run the tests")).toHaveCount(1);
  row(21, "Then run the tests", { phrenDeliveryId: deliveryId });
  await expect(page.locator(".ct-waits")).toHaveCount(0);
  await expect(page.locator(".ct-user-bubble", { hasText: "Then run the tests" })).toBeVisible();
  await expect(queue).toBeHidden();
  await expect(page.getByText("Then run the tests")).toHaveCount(1);
  expect(sends()).toHaveLength(1);
});

test("a queued picture is named once, and Edit brings the picture itself back", async ({ page }) => {
  const { input, queue, sends, row } = await openAgentQueue(page);
  await page.locator('input[type="file"]').first().setInputFiles({ name: "shot.png", mimeType: "image/png", buffer: PNG });
  await input.fill("Look at this");
  await expect(page.locator(".pc-primary")).toBeEnabled();
  await input.press("Enter");
  await expect.poll(sends).toHaveLength(1);
  row(20, "[Image #1] Look at this\n\nAttached files on this computer:\n/tmp/shot.png", { phrenQueued: true });
  const waiting = page.locator(".ct-waits");
  await expect(waiting.locator(".ct-user-bubble")).toContainText("Look at this");
  await expect(waiting.locator(".ct-waiting-files")).toHaveText("Attached: shot.png");
  await expect(page.getByText("Look at this")).toHaveCount(1);
  await expect(queue).toBeHidden();
  await waiting.getByRole("button", { name: /^Waiting for the agent/ }).click();
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
  await expect(waiting).toHaveCount(0);
  await expect(input).toHaveValue("Look at this");
  await expect(page.locator(".pc-attach")).toHaveCount(1);
  await expect(page.locator(".pc-pending-row")).toHaveCount(0);
  await expect(page.getByText("Look at this")).toHaveCount(0);
  expect(sends()).toHaveLength(1);
});

for (const from of ["sending", "unknown"]) {
  test(`Send now on a message that is ${from} by then does not send it again`, async ({ page }) => {
    const item = { id: "held", text: "Only once", state: "queued" };
    const { input, queue } = await openQueue(page, item);
    await expect(queue).toContainText(item.text);
    if (from === "sending") item.state = from;
    // It got lost between the last look and the cancel: the Hook says what it was.
    else await page.route("**/v1/prompt/after-turn/cancel", route => route.fulfill({ json: { item: { ...item, state: "cancelled" }, from } }));
    await queue.getByRole("button", { name: "Send now" }).click();
    if (from === "sending") await expect(queue).toContainText("already on its way");
    else await expect(input).toHaveValue("Only once");
    expect(harness!.hook.calls.filter(call => call.path === "/v1/prompt")).toHaveLength(0);
  });
}

test("Send now after a queue request without an answer takes the queued one back first", async ({ page }) => {
  const { input, queue, items } = await openQueue(page);
  let id = "", late: { id: string; text: string; state: string };
  await page.route("**/v1/prompt/after-turn", route => {
    late = { ...route.request().postDataJSON(), state: "queued" };
    id = late.id;
    return route.fulfill({ status: 504, json: { error: "No answer" } });
  });
  await input.fill("Only once");
  await sendAfterTurn(page);
  // It reached the Hook after all, too late for the list the app has seen.
  await page.route("**/v1/prompt/after-turn/cancel", route => { items.push(late); return route.fallback(); });
  await expect(input).toHaveValue("Only once");
  await expect.poll(() => id).not.toBe("");
  await expect(page.locator(".pc-primary")).toBeEnabled();
  await input.press("Enter");
  await expect.poll(() => harness!.hook.calls.filter(call => call.path === "/v1/prompt").length).toBe(1);
  // The same id, so the Hook refuses the queue request should it still arrive.
  expect(harness!.hook.calls.find(call => call.path === "/v1/prompt")!.body).toMatchObject({ text: "Only once", deliveryId: id });
  expect(items).toHaveLength(0);
  await expect(queue).toBeHidden();
});
