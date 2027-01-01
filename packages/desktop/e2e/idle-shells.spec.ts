// "End idle shells": the list comes first, only what is ticked is ended, and a shell that works stays.
import { expect, test } from "@playwright/test";
import { chatRow, linkUi, openApp, overviewFrame, startHarness, type Harness } from "./helpers.js";

let h: Harness;
let undoUi: () => void = () => {};
const closes: unknown[] = [];
const asked: string[] = [];

const tab = (id: string, paneCount: number, agentPaneCount: number) => ({ id, label: id, paneCount, agentPaneCount });
const frame = (children: object[], shellJobs = true) => {
  const value = overviewFrame(children);
  Object.assign(value, { mux: { kind: "tmux", session: "tmux-work" } });
  Object.assign(value.phren.capabilities, { shellClose: 1 }, shellJobs ? { shellJobs: 1 } : {});
  return value;
};

test.beforeAll(async () => {
  undoUi = linkUi();
  const panes: Record<string, object[]> = {
    t1: [{ id: "%1", cwd: "/Users/you/shop" }, { id: "%2", cwd: "/Users/you/shop", agent: "claude" }],
    t2: [{ id: "%3", cwd: "/Users/you/docs" }], t3: [{ id: "%4", cwd: "/Users/you/api" }],
  };
  h = await startHarness("idle-shells", {
    overviewFrames: [frame([chatRow("a", "Fix login", "working", { paneCount: 1, agentPaneCount: 1 }), tab("t1", 2, 1), tab("t2", 1, 0), tab("t3", 1, 0)])],
    routes: {
      "GET /v1/workspaces/panes": (_req: unknown, _body: unknown, url: URL) => { asked.push(url.searchParams.get("childId")!); return { json: { panes: panes[url.searchParams.get("childId")!] } }; },
      "POST /v1/workspaces/close": (_req: unknown, body: unknown, url: URL) => {
        closes.push({ server: url.searchParams.get("server"), ...(body as object) });
        return (body as { paneId: string }).paneId === "%3" ? { status: 409, json: { error: "This shell has a job that is paused or runs in the background.", code: "shell-busy" } } : { json: { ok: true } };
      },
    },
    peer: { name: "Laptop", options: { overviewFrames: [frame([tab("old", 1, 0)], false)] } },
  });
});
test.afterAll(async () => { await h?.close(); undoUi(); });

test("the shells are listed first, and only ticked ones at their prompt end", async ({ page }, info) => {
  await openApp(page, h.url);
  const open = async () => {
    await page.locator("#list-search").click();
    await page.keyboard.type("idle shells");
    await page.keyboard.press("Enter");
  };
  const dialog = page.getByRole("dialog", { name: "End idle shells" });
  await open();
  await expect(dialog.locator(".idle-shells-name")).toHaveText(["api", "docs", "shop"]);
  await expect(dialog).toContainText("Needs a newer Phren: Laptop.");
  expect(asked.sort()).toEqual(["t1", "t2", "t3"]); // never a tab that holds only agents
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.screenshot({ path: info.outputPath("list.png") });
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(closes).toEqual([]);

  await open();
  await dialog.getByLabel("api").uncheck();
  await dialog.getByRole("button", { name: "End 2 shells" }).click();
  await expect(dialog).toContainText("Ended 1 shell. 1 is not idle and stays.");
  await expect(dialog).toContainText("docs on This computer: This shell has a job that is paused or runs in the background.");
  await page.screenshot({ path: info.outputPath("result.png") });
  expect(closes).toEqual([{ server: "tmux-work", paneId: "%3", shell: "idle" }, { server: "tmux-work", paneId: "%1", shell: "idle" }]);
});
