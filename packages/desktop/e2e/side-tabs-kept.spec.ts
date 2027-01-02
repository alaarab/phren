import { expect, test } from "@playwright/test";
import { openApp, startHarness, type Harness } from "./helpers.js";

let h: Harness;
test.afterEach(async () => { await h?.close(); });

test("Result opened again shows what it had at once, then the new state", async ({ page }) => {
  let file = "first.ts", wait: Promise<void> | undefined;
  h = await startHarness("side-kept", { routes: {
    "POST /v1/git/status": async () => { await wait; return { json: { repository: "/repo", branch: "feature", files: [{ path: file, status: "M", staged: false, additions: 1, deletions: 1 }] } }; },
    "POST /v1/diff": async () => { await wait; return { json: { root: "/repo", files: [{ path: file, status: "M", sections: [{ kind: "unstaged", patch: "@@ -1 +1 @@\n-old\n+new\n" }] }] } }; },
  } });
  await openApp(page, h.url);
  const open = () => page.evaluate(async () => {
    const w = window as any;
    w.probe?.pane.close();
    const el = document.createElement("div");
    el.id = "probe";
    document.querySelector("#probe")?.remove();
    document.body.append(el);
    const { openChanges } = await import("/changes.js" as string);
    w.probe = { pane: openChanges(el, { computer: "This computer", child: { target: { server: "default", pane: "p", source: "claude", session: "s" } }, openFile() {} }) };
  });
  const probe = page.locator("#probe");
  await open();
  await expect(probe).toContainText("first.ts");
  let release = () => {};
  wait = new Promise<void>((resolve) => { release = resolve; });
  file = "second.ts";
  await open();
  await expect(probe).toContainText("first.ts", { timeout: 2000 });
  release();
  await expect(probe).toContainText("second.ts");
  await expect(probe).not.toContainText("first.ts");
});

for (const [first, second] of [["Result", "History"], ["History", "Result"]] as const) test(`${second} is there at once after ${first}, also from a Hook that answers slowly`, async ({ page }) => {
  let hold: Promise<void> | undefined;
  const asked: string[] = [];
  const answer = (name: string, body: object) => async () => { asked.push(name); await hold; return { json: body }; };
  h = await startHarness("side-ahead", { routes: {
    "POST /v1/git/status": answer("status", { repository: "/repo", branch: "feature", files: [{ path: "ahead.ts", status: "M", staged: false, additions: 1, deletions: 1 }] }),
    "POST /v1/diff": answer("diff", { root: "/repo", files: [{ path: "ahead.ts", status: "M", sections: [{ kind: "unstaged", patch: "@@ -1 +1 @@\n-old\n+new\n" }] }] }),
    "POST /v1/git/log": answer("log", { commits: [{ sha: "a".repeat(40), short: "aaaaaaa", subject: "The first commit", author: "Ada", date: "2026-12-30T10:00:00Z", refs: [], parents: [] }] }),
  } });
  await openApp(page, h.url);
  await page.evaluate(async (group) => {
    const el = document.createElement("div");
    el.id = "probe";
    document.body.append(el);
    const { openChanges } = await import("/changes.js" as string);
    const pane = (window as any).pane = openChanges(el, { computer: "This computer", child: { target: { server: "default", pane: "p", source: "claude", session: "s" } }, openFile() {} });
    pane.showGroup(group);
  }, first.toLowerCase());
  const text = { Result: "ahead.ts", History: "The first commit" };
  const probe = page.locator("#probe");
  await expect(probe).toContainText(text[first]);
  const needed = second === "History" ? ["log"] : ["status", "diff"];
  await expect.poll(() => needed.every((name) => asked.includes(name))).toBe(true);
  await page.waitForTimeout(200); // the answers reach the page
  hold = new Promise(() => {}); // from here on the Hook says nothing more
  await page.evaluate((group) => (window as any).pane.showGroup(group), second.toLowerCase());
  await expect(probe).toContainText(text[second], { timeout: 1500 });
});
