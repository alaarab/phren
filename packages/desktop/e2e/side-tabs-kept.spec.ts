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
