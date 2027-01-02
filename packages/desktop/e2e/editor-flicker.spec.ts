import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { linkUi, openApp, startHarness, type Harness } from "./helpers.js";

// The Changes pane, diff and file tabs, search and terminal under repeated,
// slow and out-of-order answers. Each pane is mounted alone over the page, and
// its Hook routes answer from `git` so a test can delay or change one read.

let h: Harness;
let unlink: () => void;
let git: Record<string, (body: any) => unknown>;
let asked: string[];

test.beforeAll(() => { unlink = linkUi(); });
test.afterAll(() => unlink());
test.beforeEach(async ({ page }) => {
  h = await startHarness("editor");
  asked = [];
  const files = [{ path: "src/a.ts", status: "M", staged: true, additions: 1, deletions: 1 }, { path: "src/b.ts", status: "M", staged: false, additions: 1, deletions: 1 }];
  git = {
    "git/status": () => ({ repository: "/repo", branch: "feature", upstream: "origin/feature", ahead: 0, behind: 0, defaultBranch: "main", files }),
    diff: () => ({ root: "/repo", files: files.map((f) => ({ path: f.path, status: "M", sections: [{ kind: f.staged ? "staged" : "unstaged", patch: "@@ -1 +1 @@\n-old\n+new\n" }] })) }),
    "git/pulls": () => ({ available: true, repository: "/repo", host: { kind: "github", name: "GitHub" }, pulls: [] }),
    "git/log": () => ({ commits: [{ sha: "a".repeat(40), short: "aaaaaaa", subject: "First", author: "Ada", date: new Date().toISOString() }, { sha: "b".repeat(40), short: "bbbbbbb", subject: "Second", author: "Ada", date: new Date().toISOString() }] }),
    "git/branches": () => ({ repository: "/repo", current: "feature", local: [{ name: "feature" }], remote: [] }),
    "git/worktrees": () => ({ root: "/repo", worktrees: [{ id: "wt1", branch: "worker-branch", path: "/wt1" }] }),
  };
  await page.route(/\/hosts\/[^/]+\/v1\/(git\/|diff|files\/)/, async (route) => {
    const url = new URL(route.request().url());
    const name = url.pathname.replace(/^.*\/v1\//, "");
    if (!git[name]) return route.continue();
    asked.push(name);
    const answer = await git[name](route.request().postDataJSON?.() ?? Object.fromEntries(url.searchParams)) as any;
    await route.fulfill({ status: answer?.__status ?? 200, json: answer }).catch(() => {});
  });
  await openApp(page, h.url);
});
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: "ignoreErrors" }); await page.close(); await h?.close(); });

/** Mount one pane module over the page as window.pane, in #pane. */
async function mount(page: Page, file: string, fn: string, ctx: object = {}) {
  await page.evaluate(async ({ file, fn, ctx }) => {
    const el = document.createElement("div");
    el.id = "pane";
    el.style.cssText = "position:fixed;top:0;left:0;width:520px;height:700px;z-index:999;background:var(--bg)";
    document.body.append(el);
    const w = window as any;
    w.opened = [];
    w.pane = (await import(file))[fn](el, { computer: "This computer", child: { id: "x", target: { session: "s1", source: "claude" } }, openFile: (...a: unknown[]) => w.opened.push(a), ...ctx });
  }, { file, fn, ctx });
}
const watch = (page: Page) => page.evaluate(() => {
  const w = window as any;
  w.mutations = 0;
  w.observer?.disconnect();
  w.observer = new MutationObserver((list) => { w.mutations += list.length; });
  w.observer.observe(document.querySelector("#pane")!, { childList: true, subtree: true, attributes: true, characterData: true });
});
const mutations = (page: Page) => page.evaluate(() => (window as any).mutations as number);
const gate = () => { let open!: () => void; const wait = new Promise<void>((r) => { open = r; }); return { wait, open }; };

test("Changes keeps its rows when git answers the same", async ({ page }) => {
  await mount(page, "/changes.js", "openChanges");
  await expect(page.locator("#pane .chg-row")).toHaveCount(2);
  await page.waitForTimeout(400);
  await page.locator("#pane .chg-row").nth(1).hover();
  await page.locator("#pane").getByTitle("More actions").click();
  await expect(page.locator("#pane .chg-row-menu")).toBeVisible();
  await watch(page);
  for (let i = 0; i < 5; i++) await page.evaluate(() => (window as any).pane.refresh());
  expect(await mutations(page)).toBe(0);
  // Still current: a real change draws.
  const before = git["git/status"]!;
  git["git/status"] = (b) => ({ ...(before(b) as object), branch: "renamed" });
  await page.evaluate(() => (window as any).pane.refresh());
  await expect(page.locator("#pane .chg-branchbar")).toContainText("renamed");
});

test("Changes uses fresh data behind rows that look the same", async ({ page }) => {
  await mount(page, "/changes.js", "openChanges");
  await expect(page.locator("#pane .chg-row")).toHaveCount(2);
  const before = git["git/status"]!;
  git["git/status"] = (b) => ({ ...(before(b) as object), repository: "/moved" });
  await page.evaluate(() => (window as any).pane.refresh());
  let sent: any;
  git["git/unstage"] = (b) => { sent = b; return {}; };
  await page.locator("#pane .chg-row").first().hover();
  await page.locator("#pane").getByTitle("Unstage").click();
  await expect.poll(() => sent?.expectedRepository).toBe("/moved");
});

test("an open diff keeps its nodes while another file changes", async ({ page }) => {
  const patch = "@@ -1,200 +1,200 @@\n" + Array.from({ length: 200 }, (_, i) => `-old ${i}\n+new ${i}`).join("\n") + "\n";
  let additions = 1;
  git["git/status"] = () => ({ repository: "/repo", branch: "feature", files: [{ path: "big.ts", status: "M", staged: false, additions: 200, deletions: 200 }, { path: "other.ts", status: "M", staged: false, additions, deletions: 0 }] });
  git.diff = () => ({ files: [{ path: "big.ts", status: "M", sections: [{ kind: "unstaged", patch }] }, { path: "other.ts", status: "M", sections: [{ kind: "unstaged", patch: `@@ -0,0 +1 @@\n+${additions}\n` }] }] });
  await mount(page, "/changes.js", "openChanges");
  await page.locator("#pane .chg-row", { hasText: "big.ts" }).hover();
  await page.locator("#pane .chg-row", { hasText: "big.ts" }).getByTitle("Preview diff and add comments").click();
  await expect(page.locator("#pane .chg-line")).toHaveCount(400);
  await page.waitForTimeout(300);
  await page.evaluate(() => { (window as any).line = document.querySelectorAll("#pane .chg-line")[150]; document.querySelector("#pane .chg-body")!.scrollTop = 1500; });
  additions = 7;
  await page.evaluate(() => (window as any).pane.refresh());
  await expect(page.locator("#pane .chg-row", { hasText: "other.ts" })).toContainText("+7");
  expect(await page.evaluate(() => (window as any).line === document.querySelectorAll("#pane .chg-line")[150])).toBe(true);
  expect(await page.locator("#pane .chg-body").evaluate((n) => n.scrollTop)).toBe(1500);
});

test("a commit message keeps its focus and caret when a read that was already running lands", async ({ page }) => {
  await mount(page, "/changes.js", "openChanges");
  const box = page.locator("#pane .chg-msg");
  await expect(page.locator("#pane .chg-row")).toHaveCount(2);
  await page.waitForTimeout(300);
  const g = gate(), before = git["git/status"]!;
  let held = false;
  git["git/status"] = async (b) => { held = true; await g.wait; return { ...(before(b) as object), ahead: 2 }; };
  await page.evaluate(() => { void (window as any).pane.refresh(); });
  await expect.poll(() => held).toBe(true);
  await page.locator("#pane .chg-card-go").click();
  await box.fill("");
  await box.pressSequentially("Fix login");
  await box.press("Home");
  g.open();
  await expect(page.locator("#pane .chg-bb-track")).toContainText("2");
  await expect(box).toBeFocused();
  await box.pressSequentially("Re: ");
  await expect(box).toHaveValue("Re: Fix login");
});

test("the pull request form keeps what was typed when a running read lands", async ({ page }) => {
  await mount(page, "/changes.js", "openChanges");
  await expect(page.locator("#pane .chg-row")).toHaveCount(2);
  await page.waitForTimeout(300);
  const g = gate(), before = git["git/status"]!;
  git["git/status"] = async (b) => { await g.wait; return { ...(before(b) as object), behind: 3 }; };
  await page.evaluate(() => { void (window as any).pane.refresh(); });
  await page.getByRole("button", { name: "More Git actions" }).click();
  await page.locator('#pane .chg-card-menu [data-act="open"]').click();
  const title = page.locator('#pane .chg-sheet [data-key="title"]');
  await title.pressSequentially("My request");
  g.open();
  await expect(page.locator("#pane .chg-bb-track")).toContainText("3");
  await expect(title).toHaveValue("My request");
  await expect(title).toBeFocused();
});

test("a Changes tab answers the click before a slow Hook does", async ({ page }) => {
  await mount(page, "/changes.js", "openChanges");
  await expect(page.locator("#pane .chg-row")).toHaveCount(2);
  await page.waitForTimeout(300);
  const g = gate(), before = git["git/status"]!;
  git["git/status"] = async (b) => { await g.wait; return before(b); };
  await page.evaluate(() => { void (window as any).pane.refresh(); });
  await page.evaluate(() => (window as any).pane.showGroup("history"));
  await expect(page.locator('#pane [data-view="history"]')).toHaveClass(/sel/, { timeout: 500 });
  // Nor does history wait for the status read the old tab started.
  await expect(page.locator("#pane .chg-log-row")).toHaveCount(2, { timeout: 2000 });
  g.open();
  await page.waitForTimeout(200);
  await expect(page.locator("#pane .chg-log-row")).toHaveCount(2);
});

test("an answer for the main checkout never lands in a worker's worktree", async ({ page }) => {
  const g = gate();
  const pull = (n: number, head: string) => ({ available: true, repository: "/repo", host: { kind: "github", name: "GitHub" }, pulls: [], current: { number: n, head, state: "OPEN", title: "x" } });
  let main = 0;
  git["git/pulls"] = async (b) => { if (b.worktree) return pull(22, "same"); if (b.target?.session === "s1") main++; await g.wait; return pull(11, "same"); };
  git["git/status"] = () => ({ repository: "/repo", branch: "same", files: [] });
  await mount(page, "/changes.js", "openChanges");
  await expect.poll(() => main).toBe(1);
  await page.evaluate(() => (window as any).pane.showGroup("history"));
  await page.locator('#pane [data-view="worktrees"]').click();
  await page.locator("#pane .chg-wt-row").click();
  await expect(page.locator("#pane .chg-bb-pr")).toContainText("#22");
  g.open();
  await page.waitForTimeout(300);
  await expect(page.locator("#pane .chg-bb-pr")).toContainText("#22");
});

test("a worktree just opened never waits behind the reads nobody looks at", async ({ page }) => {
  const g = gate();
  git["git/pulls"] = async (b) => { if (b.worktree) return { available: true, repository: "/repo", host: { kind: "github", name: "GitHub" }, pulls: [], current: { number: 22, head: "same", state: "OPEN", title: "x" } }; await g.wait; return { available: true, pulls: [] }; };
  git["git/status"] = () => ({ repository: "/repo", branch: "same", files: [] });
  // Two slow answers for other sessions, as many as one computer has places for.
  await page.evaluate(async () => {
    const { background } = await import(String("/shell/background-reads.js")), { hookPost } = await import(String("/api.js"));
    for (const session of ["s8", "s9"]) void background("This computer", () => hookPost("This computer", "/v1/git/pulls", { target: { session } })).catch(() => {});
  });
  await mount(page, "/changes.js", "openChanges");
  await page.evaluate(() => (window as any).pane.showGroup("history"));
  await page.locator('#pane [data-view="worktrees"]').click();
  await page.locator("#pane .chg-wt-row").click();
  await expect(page.locator("#pane .chg-bb-pr")).toContainText("#22");
  g.open();
});

test("the commit opened last is the one shown", async ({ page }) => {
  const g = gate();
  git["git/show"] = async (b) => { const first = b.sha.startsWith("a"); if (first) await g.wait; return { sha: b.sha, short: b.sha.slice(0, 7), subject: first ? "First" : "Second", files: [], totalFiles: 0, parents: [] }; };
  await mount(page, "/changes.js", "openChanges");
  await page.evaluate(() => (window as any).pane.showGroup("history"));
  await page.locator("#pane .chg-log-row").first().click();
  await expect(page.locator("#pane .chg-back")).toBeVisible({ timeout: 1000 });
  await page.locator("#pane .chg-back").click();
  await page.locator("#pane .chg-log-row").nth(1).click();
  await expect(page.locator("#pane .chg-commit-subject")).toHaveText("Second");
  g.open();
  await page.waitForTimeout(300);
  await expect(page.locator("#pane .chg-commit-subject")).toHaveText("Second");
});

/** Stand-in for the /pty socket: records frames, opens when told to. */
const fakePty = (page: Page) => page.evaluate(() => {
  const w = window as any;
  w.sent = [];
  class Socket extends EventTarget {
    static OPEN = 1; static CONNECTING = 0;
    readyState = 0;
    constructor(public url: string) { super(); w.pty = this; }
    send(data: unknown) { if (typeof data === "string") w.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
    accept() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
  }
  w.WebSocket = Socket;
});
async function mountTerminal(page: Page) {
  await fakePty(page);
  await page.evaluate(async () => {
    const el = document.createElement("div");
    el.id = "pane";
    el.style.cssText = "position:fixed;top:0;left:0;width:800px;height:500px;z-index:999;display:flex;flex-direction:column";
    document.body.append(el);
    (window as any).pane = (await import("/terminal.js" as string)).openTerminal(el, "This computer", "default");
  });
}

test("dragging a split sends the terminal's new size a few times, not once a frame", async ({ page }) => {
  await mountTerminal(page);
  await page.evaluate(() => (window as any).pty.accept());
  await page.waitForTimeout(300);
  await page.evaluate(async () => {
    (window as any).sent = [];
    const el = document.querySelector<HTMLElement>("#pane")!;
    for (let i = 1; i <= 60; i++) { el.style.width = `${800 - i * 5}px`; await new Promise(requestAnimationFrame); }
  });
  await page.waitForTimeout(400);
  const sent = await page.evaluate(() => (window as any).sent as Array<{ cols: number; rows: number }>);
  expect(sent.length).toBeGreaterThan(0);
  expect(sent.length).toBeLessThanOrEqual(15);
  // The last one is the size it settled at, and none repeats the one before.
  for (let i = 1; i < sent.length; i++) expect(sent[i]).not.toEqual(sent[i - 1]);
  await page.evaluate(() => window.dispatchEvent(new Event("resize")));
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => (window as any).sent.length)).toBe(sent.length);
});

test("a terminal resized while it connects reports its size once open", async ({ page }) => {
  await mountTerminal(page);
  const asked = await page.evaluate(() => Number(new URL((window as any).pty.url).searchParams.get("cols")));
  await page.evaluate(() => { document.querySelector<HTMLElement>("#pane")!.style.width = "400px"; });
  await page.waitForTimeout(300);
  await page.evaluate(() => (window as any).pty.accept());
  await page.waitForTimeout(100);
  const sent = await page.evaluate(() => (window as any).sent as Array<{ cols: number }>);
  expect(sent.length).toBe(1);
  expect(sent[0]!.cols).toBeLessThan(asked);
});

test("a terminal whose connection breaks comes back by itself", async ({ page }) => {
  await mountTerminal(page);
  await page.evaluate(() => { const w = window as any; w.first = w.pty; w.pty.accept(); w.pty.dispatchEvent(new MessageEvent("message", { data: "before" })); });
  await expect(page.locator(".term-notice")).toBeHidden();
  await page.evaluate(() => { const w = window as any; w.pty.readyState = 3; w.pty.dispatchEvent(new CloseEvent("close", { code: 4255 })); });
  await expect(page.locator(".term-notice")).toContainText("Connection lost");
  await expect.poll(() => page.evaluate(() => (window as any).pty !== (window as any).first)).toBe(true);
  await page.evaluate(() => { const w = window as any; w.pty.accept(); w.pty.dispatchEvent(new MessageEvent("message", { data: "after" })); });
  await expect(page.locator(".term-notice")).toBeHidden();
});

test("a terminal to a computer that is off waits longer each time, also when ssh says why", async ({ page }) => {
  await mountTerminal(page);
  const tries = await page.evaluate(async () => {
    const w = window as any;
    const seen = new Set<unknown>();
    const end = performance.now() + 3_500;
    while (performance.now() < end) {
      if (!seen.has(w.pty)) {
        seen.add(w.pty);
        w.pty.accept();
        w.pty.dispatchEvent(new MessageEvent("message", { data: "ssh: connect to host box port 22: Connection refused\r\n" }));
        w.pty.readyState = 3;
        w.pty.dispatchEvent(new CloseEvent("close", { code: 4255 }));
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return seen.size;
  });
  // The first, one after half a second and one after two more.
  expect(tries).toBe(3);
  await expect(page.locator(".term-notice")).toContainText("Connection lost");
});

test("a terminal whose program ended says so and opens again on one press", async ({ page }) => {
  await mountTerminal(page);
  await page.evaluate(() => { const w = window as any; w.first = w.pty; w.pty.accept(); w.pty.dispatchEvent(new MessageEvent("message", { data: "bye" })); });
  await page.evaluate(() => { const w = window as any; w.pty.readyState = 3; w.pty.dispatchEvent(new CloseEvent("close", { code: 1000 })); });
  await expect(page.locator(".term-notice")).toContainText("has ended");
  expect(await page.evaluate(() => (window as any).pty === (window as any).first)).toBe(true);
  await page.locator(".term-notice button").click();
  await expect.poll(() => page.evaluate(() => (window as any).pty !== (window as any).first)).toBe(true);
});

test("a terminal that loses its WebGL context draws again without it", async ({ page }) => {
  await mountTerminal(page);
  const lost = await page.evaluate(() => {
    for (const c of document.querySelectorAll<HTMLCanvasElement>("#pane canvas")) {
      const gl = c.getContext("webgl2");
      if (gl) { gl.getExtension("WEBGL_lose_context")!.loseContext(); return true; }
    }
    return false;
  });
  test.skip(!lost, "no WebGL here");
  await page.evaluate(() => (window as any).pty.dispatchEvent(new MessageEvent("message", { data: "still here" })));
  await expect(page.locator("#pane .xterm-rows")).toContainText("still here", { timeout: 6000 });
});

const hits = (file: string, text: string) => ({ total: 1, files: 1, matches: [{ file, lines: [{ line: 1, column: 1, text }] }] });

test("clearing the search drops the answer still on its way", async ({ page }) => {
  const g = gate();
  let started = false;
  git["files/search"] = async () => { started = true; await g.wait; return hits("a.ts", "foo bar"); };
  await mount(page, "/search.js", "openSearch");
  await page.locator("#pane .search-query-input").fill("foo");
  await expect.poll(() => started).toBe(true);
  await page.locator("#pane .search-query-input").press("Escape");
  g.open();
  await page.waitForTimeout(300);
  await expect(page.locator("#pane .search-row")).toHaveCount(0);
});

test("a search replaced by the next one stops being asked for", async ({ page }) => {
  const g = gate();
  const dropped: string[] = [];
  page.on("requestfailed", (r) => { if (r.url().includes("files/search")) dropped.push(r.postDataJSON().query); });
  git["files/search"] = async (b) => { if (b.query !== "foobar") await g.wait; return hits("a.ts", "foobar"); };
  await mount(page, "/search.js", "openSearch");
  const query = page.locator("#pane .search-query-input");
  await query.fill("foo");
  await expect.poll(() => asked.filter((name) => name === "files/search").length).toBe(1);
  await query.fill("foobar");
  await expect(page.locator("#pane .search-row")).toHaveCount(1);
  expect(dropped).toEqual(["foo"]);
  g.open();
});

test("replace cancels an obsolete read and uses the fresh search for the next save", async ({ page }) => {
  git["files/search"] = ({ query }) => {
    const result = hits("a.ts", "foo bar");
    result.matches[0].lines[0].column = query === "bar" ? 5 : 1;
    return result;
  };
  const reads = gate();
  const writes: string[] = [];
  git["files/range"] = async () => { await reads.wait; return fileText("foo bar\n"); };
  git["files/write"] = (b) => { writes.push(b.content); return { version: "v2" }; };
  await mount(page, "/search.js", "openSearch");
  const query = page.locator("#pane .search-query-input");
  await query.fill("foo");
  await expect(page.locator("#pane .search-row")).toHaveCount(1);
  await page.locator("#pane .search-disc").click();
  await page.locator("#pane .search-replace-input").fill("baz");
  const file = page.locator("#pane .search-replace-file");
  try {
    await file.click();
    await expect.poll(() => asked).toContain("files/range");
    await query.fill("bar");
  } finally { reads.open(); }
  await expect(page.locator("#pane .search-hit")).toHaveText("bar");
  expect(writes).toEqual([]);
  await query.fill("foo");
  await expect(page.locator("#pane .search-hit")).toHaveText("foo");
  await file.click();
  await expect.poll(() => writes).toEqual(["baz bar\n"]);
});

for (const edit of ["query", "include", "case", "word", "regex"]) {
  test(`replace ignores an old file button while a new ${edit} search is pending`, async ({ page }) => {
    const pending = gate();
    git["files/search"] = () => hits("a.ts", "AAA");
    git["files/range"] = () => fileText("AAA");
    git["files/write"] = () => ({ version: "v2" });
    await mount(page, "/search.js", "openSearch");
    await page.locator("#pane .search-query-input").fill("AAA");
    await page.locator("#pane .search-disc").click();
    await page.locator("#pane .search-replace-input").fill("X");
    const old = page.locator("#pane .search-replace-file");
    await expect(old).toBeVisible();
    git["files/search"] = async () => { await pending.wait; return hits("b.ts", "BBB"); };
    try {
      if (edit === "query" || edit === "include") {
        await page.locator(`#pane .search-${edit}-input`).fill(edit === "query" ? "BBB" : "*.ts");
      } else await page.locator(`#pane .search-toggle.${edit}`).click();
      await expect(old).toBeHidden();
      await expect.poll(() => asked.filter(name => name === "files/search").length).toBe(2);
      await old.dispatchEvent("click");
      await expect(old).toBeDisabled();
      await expect(page.locator("#pane .search-replace-all")).toBeHidden();
    } finally { pending.open(); }
    await expect(page.locator("#pane .search-file-name")).toHaveText("b.ts");
    expect(asked).not.toContain("files/range");
    expect(asked).not.toContain("files/write");
  });
}

test("a cut-off result list offers no replace, a complete one does", async ({ page }) => {
  git["files/search"] = () => ({ ...hits("a.ts", "foo bar"), total: 500, files: 143, truncated: true });
  await mount(page, "/search.js", "openSearch");
  const query = page.locator("#pane .search-query-input");
  await query.fill("foo");
  await page.locator("#pane .search-disc").click();
  await page.locator("#pane .search-replace-input").fill("baz");
  await expect(page.locator("#pane")).toContainText("Showing 500 results. Narrow the search to replace matches.");
  await expect(page.locator("#pane .search-replace-all")).toBeHidden();
  await expect(page.locator("#pane .search-replace-file")).toBeHidden();
  git["files/search"] = () => hits("a.ts", "foo bar");
  await query.fill("foo b");
  await expect(page.locator("#pane .search-replace-all")).toBeVisible();
});

test("quick open shows the search opened last and keeps the chosen row in view", async ({ page }) => {
  let n = 0;
  const g = gate();
  git["git/tree"] = () => ({ entries: [] });
  git["files/list"] = async () => { if (!n++) { await g.wait; return { files: ["stale.ts"] }; } return { files: Array.from({ length: 60 }, (_, i) => `f${String(i).padStart(2, "0")}.ts`) }; };
  await mount(page, "/editor.js", "openFileTree");
  await page.waitForTimeout(200);
  await page.locator("#pane .ed-qp").click();
  await expect.poll(() => n).toBe(1);
  await page.locator("#pane .ed-quick-input").press("Escape");
  await page.locator("#pane .ed-qp").click();
  await expect(page.locator("#pane .ed-quick-item")).toHaveCount(62);
  g.open();
  await page.waitForTimeout(300);
  await expect(page.locator("#pane .ed-quick-item")).toHaveCount(62);
  const input = page.locator("#pane .ed-quick-input");
  for (let i = 0; i < 40; i++) await input.press("ArrowDown");
  await expect(page.locator("#pane .ed-quick-item.sel")).toBeInViewport({ ratio: 1 });
});

test("the file tree can expand, navigate, cancel Quick Open and open a file by keyboard", async ({ page }) => {
  git["git/tree"] = b => ({ entries: b.path
    ? [{ kind: "file", name: "a.ts", path: "src/a.ts" }]
    : [{ kind: "dir", name: "src", path: "src" }, { kind: "file", name: "b.ts", path: "b.ts" }] });
  await mount(page, "/editor.js", "openFileTree");
  const tree = page.getByRole("tree", { name: "Repository files" });
  const folder = tree.getByRole("treeitem", { name: "src" });
  const file = tree.getByRole("treeitem", { name: "a.ts" });
  await folder.focus();
  await page.keyboard.press("ArrowRight");
  await expect(folder).toHaveAttribute("aria-expanded", "true");
  await expect(file).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(file).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await expect(folder).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("ArrowDown");
  await expect(tree.getByRole("treeitem", { name: "b.ts" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  const quick = page.locator("#pane .ed-qp");
  await expect(quick).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await expect(quick).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  expect(await page.evaluate(() => (window as any).opened[0][0])).toBe("b.ts");
});

test("a folder that could not be read is read again when it is reopened", async ({ page }) => {
  let fail = true;
  git["git/tree"] = (b) => b.path ? (fail ? { __status: 503, error: "offline" } : { entries: [{ name: "a.ts", path: "src/a.ts", kind: "file" }] }) : { entries: [{ name: "src", path: "src", kind: "dir" }] };
  await mount(page, "/editor.js", "openFileTree");
  const folder = page.locator("#pane .ed-node", { hasText: "src" });
  await folder.click();
  await page.waitForTimeout(200);
  fail = false;
  await folder.click();
  await folder.click();
  await expect(page.locator('#pane [data-path="src/a.ts"]')).toBeVisible();
});

const fileText = (text: string) => { const b = Buffer.from(text); return { data: b.toString("base64"), length: b.length, total: b.length, eof: true, version: "v1" }; };

test("a file tab closed while its file loads leaves no editor behind", async ({ page }) => {
  const g = gate();
  let reading = false;
  git["files/range"] = async () => { reading = true; await g.wait; return fileText("const a = 1;\n"); };
  await mount(page, "/editor.js", "openEditorDoc", { path: "a.ts" });
  await expect.poll(() => reading, { timeout: 20_000 }).toBe(true);
  await page.evaluate(() => (window as any).pane.close());
  g.open();
  // The built VS Code editor, or the standalone one when that bundle is absent.
  await page.waitForFunction(() => !!((window as any).PhrenEditorHost?.monaco ?? (window as any).monaco)?.editor, undefined, { timeout: 20_000 });
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => {
    const { editor } = (window as any).PhrenEditorHost?.monaco ?? (window as any).monaco;
    return { editors: editor.getEditors().length, models: editor.getModels().length };
  })).toEqual({ editors: 0, models: 0 });
});

test("diff tabs opened and closed leave nothing of their editors in the page", async ({ page }) => {
  git.diff = () => ({ repository: "/repo", files: [{ path: "src/a.ts", status: "M", sections: [{ kind: "unstaged", patch: "@@ -1 +1 @@\n-old\n+new\n" }] }] });
  git["git/file"] = () => ({ text: "old\n" });
  git["files/range"] = () => fileText("new\n");
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const cycle = async (times: number) => {
    for (let i = 0; i < times; i++) {
      await mount(page, "/editor.js", "openEditorDoc", { path: "src/a.ts", diff: true });
      await expect(page.locator("#pane .dd-pos")).toHaveText("1/1", { timeout: 20_000 });
      await page.evaluate(() => { (window as any).pane.close(); (window as any).pane = null; document.getElementById("pane")!.remove(); });
    }
    await page.waitForTimeout(300);
    for (let i = 0; i < 3; i++) await cdp.send("HeapProfiler.collectGarbage");
    const { metrics } = await cdp.send("Performance.getMetrics");
    return metrics.find((m) => m.name === "JSEventListeners")!.value;
  };
  const before = await cycle(3);
  expect(await cycle(6) - before).toBeLessThan(20);
});

test("a diff tab leaves its toolbar alone when nothing changed, and clears a read error once it reads again", async ({ page }) => {
  await page.evaluate(async () => { const { store } = await import("/shell/store.js" as string); store.can = (_: string, c: string) => c === "gitReview"; store.capabilities = async () => ({ gitReview: true }); });
  let text = "new\n";
  git.diff = () => ({ repository: "/repo", files: [{ path: "src/a.ts", status: "M", sections: [{ kind: "unstaged", patch: "@@ -1 +1 @@\n-old\n+new\n" }] }] });
  git["git/file"] = () => ({ text: "old\n" });
  git["files/range"] = () => fileText(text);
  await mount(page, "/editor.js", "openEditorDoc", { path: "src/a.ts", diff: true });
  await expect(page.locator("#pane .dd-pos")).toHaveText("1/1", { timeout: 20_000 });
  await page.waitForTimeout(500);
  await page.locator('#pane [data-act="next"]').focus();
  await page.evaluate(() => {
    const w = window as any;
    w.mutations = 0;
    new MutationObserver((l) => { w.mutations += l.length; }).observe(document.querySelector("#pane .dd-bar")!, { childList: true, subtree: true });
  });
  for (let i = 0; i < 3; i++) await page.evaluate(() => (window as any).pane.refresh());
  expect(await mutations(page)).toBe(0);
  await expect(page.locator('#pane [data-act="next"]')).toBeFocused();
  const ok = git.diff;
  git.diff = () => ({ __status: 503, error: "The computer is offline." });
  await page.evaluate(() => (window as any).pane.refresh());
  await expect(page.locator("#pane .ed-banner")).toContainText("offline");
  git.diff = ok;
  await page.evaluate(() => (window as any).pane.refresh());
  await expect(page.locator("#pane .ed-banner")).toBeHidden();
});

test("replacement skips binary and missing matches and keeps the BOM on both paths", async ({ page }) => {
  let bytes = Buffer.from([255]);
  const writes: string[] = [];
  git["files/search"] = () => hits("a.ts", "foo");
  git["files/range"] = () => ({ data: bytes.toString("base64"), length: bytes.length, total: bytes.length, eof: true, version: "v1" });
  git["files/write"] = (body) => { writes.push(body.content); return { version: "v2" }; };
  await mount(page, "/search.js", "openSearch");
  await page.locator("#pane .search-query-input").fill("foo");
  await page.locator("#pane .search-disc").click();
  await page.locator("#pane .search-replace-input").fill("bar");
  const file = page.locator("#pane .search-replace-file");
  await file.click();
  await expect(page.locator("#pane .search-summary")).toContainText("binary");
  bytes = Buffer.from("gone");
  await file.click();
  await expect(page.locator("#pane .search-summary")).toContainText("a.ts changed");
  expect(writes).toEqual([]);
  bytes = Buffer.from("\uFEFFfoo");
  await file.click();
  await expect(page.locator("#pane .search-summary")).toContainText("Replaced");
  await page.locator("#pane .search-replace-all").click();
  await page.locator("#pane .search-confirm button").first().click();
  await expect.poll(() => writes).toEqual(["\uFEFFbar", "\uFEFFbar"]);
});

test("Replace all refuses a newer revision with identical matching text", async ({ page }) => {
  const writes: unknown[] = [];
  git["files/search"] = () => {
    const result = hits("a.ts", "old foo");
    return { ...result, matches: result.matches.map(group => ({ ...group, version: "searched" })) };
  };
  git["files/range"] = () => fileText("old foo");
  git["files/write"] = body => { writes.push(body); return {}; };
  await mount(page, "/search.js", "openSearch");
  await page.locator("#pane .search-query-input").fill("foo");
  await expect(page.locator("#pane .search-row")).toBeVisible();
  await page.locator("#pane .search-disc").click();
  await page.locator("#pane .search-replace-input").fill("bar");
  await page.locator("#pane .search-replace-all").click();
  await page.locator("#pane .search-confirm button").first().click();
  await expect(page.locator("#pane .search-summary")).toContainText("Skipped a.ts");
  expect(writes).toEqual([]);
});

test("Replace all drops confirmation on replacement and search edits", async ({ page }) => {
  git["files/search"] = () => hits("a.ts", "foo");
  await mount(page, "/search.js", "openSearch");
  const query = page.locator("#pane .search-query-input");
  await query.fill("foo");
  await expect(page.locator("#pane .search-row")).toBeVisible();
  await page.locator("#pane .search-disc").click();
  const replacement = page.locator("#pane .search-replace-input");
  await replacement.fill("bar");
  for (const input of [replacement, query]) {
    await page.locator("#pane .search-replace-all").click();
    const confirm = page.locator("#pane .search-confirm");
    await expect(confirm).toContainText("Replace all matches in 1 line in 1 file?");
    await input.fill("baz");
    await expect(confirm).toBeEmpty();
  }
});

test("Git's POSIX digit class stays searchable without a JavaScript replacement", async ({ page }) => {
  const { searchRepository } = await import("../../cli/src/bridge/file-search.js");
  const root = path.join(path.dirname(h.hook.socketPath), "repo"), file = path.join(root, "a.ts");
  execFileSync("git", ["init", "-q", root], { timeout: 5000 });
  const original = Buffer.from("foo 7 d]\n");
  await writeFile(file, original);
  const query = "foo|[[:digit:]]";
  const result = await searchRepository(root, { query, regex: true, caseSensitive: true, versions: true });
  expect(result.matches).toMatchObject([{ file: "a.ts", lines: [{ text: "foo 7 d]" }], version: expect.any(String) }]);
  git["files/search"] = () => result;
  git["files/range"] = () => ({ ...fileText(original.toString()), version: result.matches[0].version });
  git["files/write"] = async body => { await writeFile(file, body.content); return { version: "v2" }; };
  await mount(page, "/search.js", "openSearch");
  await page.locator("#pane .case").click();
  await page.locator("#pane .regex").click();
  await page.locator("#pane .search-query-input").fill(query);
  await page.locator("#pane .search-disc").click();
  await page.locator("#pane .search-replace-input").fill("X");
  await expect(page.locator("#pane .search-row")).toContainText("foo 7 d]");
  for (const selector of [".search-replace-file", ".search-replace-all"]) {
    const button = page.locator("#pane " + selector);
    await expect(button).toBeHidden();
    await button.dispatchEvent("click");
  }
  await expect(page.locator("#pane .search-confirm")).toBeEmpty();
  expect(asked).not.toContain("files/write");
  expect(await readFile(file)).toEqual(original);
});

test("collating symbols, equivalence classes and Git word anchors have no replace controls", async ({ page }) => {
  git["files/search"] = () => hits("a.ts", "foo");
  await mount(page, "/search.js", "openSearch");
  await page.locator("#pane .regex").click();
  await page.locator("#pane .search-disc").click();
  await page.locator("#pane .search-replace-input").fill("X");
  const query = page.locator("#pane .search-query-input");
  for (const pattern of ["foo|[[.x.]]", "foo|[[=x=]]", "\\<foo", "foo\\>"]) {
    await query.fill(pattern);
    await query.press("Enter");
    await expect(page.locator("#pane .search-summary")).toContainText("Replace is unavailable");
    await expect(page.locator("#pane .search-replace-file")).toBeHidden();
    await expect(page.locator("#pane .search-replace-all")).toBeHidden();
    await query.press("Escape");
  }
});

test("an older Hook's complete 50 lines still replace every visible occurrence", async ({ page }) => {
  const lines = Array.from({ length: 50 }, (_, i) => ({ line: i + 1, column: 1, text: "foo foo" }));
  git["files/search"] = () => ({ total: 50, files: 1, truncated: false, matches: [{ file: "a.ts", lines }] });
  git["files/range"] = () => fileText("foo foo\n".repeat(50));
  const writes: string[] = [];
  git["files/write"] = body => { writes.push(body.content); return { version: "v2" }; };
  await mount(page, "/search.js", "openSearch");
  await page.locator("#pane .search-query-input").fill("foo");
  await page.locator("#pane .search-disc").click();
  await page.locator("#pane .search-replace-input").fill("X");
  await page.locator("#pane .search-replace-all").click();
  await expect(page.locator("#pane .search-confirm")).toContainText("Replace all matches in 50 lines in 1 file?");
  await page.locator("#pane .search-confirm button").first().click();
  await expect(page.locator("#pane .search-summary")).toContainText("Replaced 100 matches");
  expect(writes).toEqual(["X X\n".repeat(50)]);
});

for (const { name, listed, text, legacy } of [
  { name: "an appended matching line with the same revision as the read", listed: [1], text: "foo\nfoo\n" },
  { name: "an older Hook's silent 50-line cap", listed: Array.from({ length: 50 }, (_, i) => i + 1), text: "foo\n".repeat(51), legacy: true },
  { name: "a missing matching line", listed: [1, 2], text: "foo\ngone\n" },
  { name: "a match moved to another line", listed: [1, 2], text: "foo\ngone\nfoo\n" },
  { name: "another occurrence after an older Hook's short preview", listed: [1], text: "foo foo\n", legacy: true },
]) {
  test("replacement skips " + name, async ({ page }) => {
    const lines = listed.map(line => ({ line, column: 1, text: "foo" }));
    git["files/search"] = () => ({ total: lines.length, files: 1, truncated: false,
      matches: [{ file: "a.ts", lines, ...(legacy ? {} : { version: "v1" }) }] });
    git["files/range"] = () => fileText(text);
    git["files/write"] = () => ({ version: "v2" });
    await mount(page, "/search.js", "openSearch");
    await page.locator("#pane .search-query-input").fill("foo");
    await page.locator("#pane .search-disc").click();
    await page.locator("#pane .search-replace-input").fill("X");
    await page.locator("#pane .search-replace-file").click();
    await expect(page.locator("#pane .search-summary")).toContainText("a.ts changed");
    await page.locator("#pane .search-replace-all").click();
    await page.locator("#pane .search-confirm button").first().click();
    await expect(page.locator("#pane .search-summary")).toContainText("Skipped a.ts");
    expect(asked).not.toContain("files/write");
  });
}

test("confirmation counts lines and replacement refuses an occurrence outside the preview", async ({ page }) => {
  const text = "foo" + " ".repeat(400) + "foo";
  git["files/search"] = () => hits("a.ts", text.slice(0, 300));
  git["files/range"] = () => fileText(text);
  git["files/write"] = () => ({ version: "v2" });
  await mount(page, "/search.js", "openSearch");
  await page.locator("#pane .search-query-input").fill("foo");
  await page.locator("#pane .search-disc").click();
  await page.locator("#pane .search-replace-input").fill("X");
  await page.locator("#pane .search-replace-all").click();
  await expect(page.locator("#pane .search-confirm")).toContainText("Replace all matches in 1 line in 1 file?");
  await page.locator("#pane .search-confirm button").first().click();
  await expect(page.locator("#pane .search-summary")).toContainText("Skipped a.ts");
  expect(asked).not.toContain("files/write");
});

test("whole-word regex replacement leaves embedded matches alone", async ({ page }) => {
  const text = "cat concatenate écat";
  git["files/search"] = () => hits("a.ts", text);
  git["files/range"] = () => ({ data: Buffer.from(text).toString("base64"), length: Buffer.byteLength(text), total: Buffer.byteLength(text), eof: true, version: "v1" });
  let written: string | undefined;
  git["files/write"] = (body) => { written = body.content; return { version: "v2" }; };
  await mount(page, "/search.js", "openSearch");
  await page.locator("#pane .regex").click();
  await page.locator("#pane .word").click();
  await page.locator("#pane .search-query-input").fill("cat");
  await page.locator("#pane .search-disc").click();
  await page.locator("#pane .search-replace-input").fill("dog");
  await page.locator("#pane .search-replace-file").click();
  await expect.poll(() => written).toBe("dog concatenate écat");
});

test("replace leaves a file alone when a matched line changed after the search", async ({ page }) => {
  let text = "foo one\n";
  const writes: string[] = [];
  git["files/search"] = () => hits("a.ts", "foo one");
  git["files/range"] = () => fileText(text);
  git["files/write"] = (body) => { writes.push(body.content); return { version: "v2" }; };
  await mount(page, "/search.js", "openSearch");
  await page.locator("#pane .search-query-input").fill("foo");
  await expect(page.locator("#pane .search-row")).toHaveCount(1);
  await page.locator("#pane .search-disc").click();
  await page.locator("#pane .search-replace-input").fill("bar");
  text = "keep this foo\n";
  await page.locator("#pane .search-replace-file").click();
  await expect(page.locator("#pane .search-summary")).toContainText("a.ts changed");
  await page.locator("#pane .search-replace-all").click();
  await page.locator("#pane .search-confirm button").first().click();
  await expect(page.locator("#pane .search-summary")).toContainText("Skipped a.ts");
  expect(writes).toEqual([]);
});

test("every way to open a changed file in a worktree opens the worktree's file", async ({ page }) => {
  await mount(page, "/changes.js", "openChanges");
  await page.evaluate(() => (window as any).pane.showGroup("history"));
  await page.locator('#pane [data-view="worktrees"]').click();
  await page.locator("#pane .chg-wt-row").click();
  const row = page.locator("#pane .chg-row", { hasText: "b.ts" });
  await row.hover();
  await row.getByLabel("Open file").or(row.getByTitle("Open file")).first().click();
  await row.getByTitle("Open side-by-side diff").first().click();
  expect(await page.evaluate(() => (window as any).opened)).toEqual([
    ["src/b.ts", { worktree: "wt1" }], ["src/b.ts", { diff: true, worktree: "wt1" }],
  ]);
});

test("a worktree's file is read from and saved to that worktree, apart from the session's own copy", async ({ page }) => {
  await page.evaluate(async () => {
    const { store } = await import("/shell/store.js" as string);
    store.can = () => true;
  });
  const writes: any[] = [];
  git["files/range"] = (q) => fileText(q.worktree ? "in the worktree\n" : "in the checkout\n");
  git["files/write"] = (body) => { writes.push(body); return { version: "v2" }; };
  await mount(page, "/editor.js", "openEditorDoc", { path: "a.ts" });
  await expect(page.locator("#pane .view-lines")).toContainText("checkout", { timeout: 20_000 });
  await page.evaluate(() => { document.querySelector("#pane")!.id = "first"; });
  await mount(page, "/editor.js", "openEditorDoc", { path: "a.ts", worktree: "wt1" });
  await expect(page.locator("#pane .view-lines")).toContainText("worktree", { timeout: 20_000 });
  await page.evaluate(() => (window as any).pane.save());
  expect(writes).toMatchObject([{ path: "a.ts", worktree: "wt1", content: "in the worktree\n" }]);
});

test("a file too large to save opens its first part read-only, without reading the rest", async ({ page }) => {
  const reads: string[] = [];
  git["files/range"] = (q) => {
    reads.push(q.offset);
    // The page ends inside a two-byte character.
    const part = Buffer.concat([Buffer.from("first part\n"), Buffer.from("é").subarray(0, 1)]);
    return { data: part.toString("base64"), length: 4 * 1024 * 1024, total: 200 * 1024 * 1024, eof: false, version: "v1" };
  };
  await mount(page, "/editor.js", "openEditorDoc", { path: "big.log" });
  await expect(page.locator("#pane .view-lines")).toContainText("first", { timeout: 20_000 });
  await expect(page.locator("#pane .ed-banner")).toContainText("over 4 MB");
  expect(reads).toEqual(["0"]);
});
