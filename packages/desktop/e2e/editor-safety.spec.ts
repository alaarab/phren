import { expect, test, type Page } from "@playwright/test";
import { linkUi, startHarness, type Harness } from "./helpers.js";

let h: Harness;
let unlink: () => void;
let files: Map<string, { text: string; version: string }>;
let writes: { path: string; content: string; version: string }[];

test.beforeAll(() => { unlink = linkUi(); });
test.afterAll(() => unlink());
test.afterEach(async ({ page }) => { await page.close(); await h?.close(); });
test.beforeEach(async ({ page }) => {
  h = await startHarness("editor-safe");
  files = new Map([["sample.txt", { text: "first", version: "v1" }]]);
  writes = [];
  await page.addInitScript(() => {
    const w = window as any;
    w.phrenDesktop = { setBadge() {}, notify() {}, onBeforeQuit(fn: unknown) { w.beforeQuit = fn; } };
  });
  // Inspect the page's own caches without adding a test API to the desktop.
  await page.route(url => url.pathname === "/editor.js", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, body: await response.text() + `
      export { loadMonaco, ensureProviders };
      export const counts = () => [workspaces.size, phrenRoots.size];
    ` });
  });
  await page.route(/\/hosts\/[^/]+\/v1\/(git\/status|files\/|code\/|projects\/repos)/, async (route) => {
    const url = new URL(route.request().url());
    const name = url.pathname.split("/v1/")[1];
    if (name === "git/status") return route.fulfill({ json: { repository: "/repo", files: [] } });
    if (name === "projects/repos") return route.fulfill({ json: { repos: [{ name: "sample", directory: "/repo", registered: true }] } });
    if (name === "code/status") return route.fulfill({ json: { available: true } });
    if (name === "code/file-references") return route.fulfill({ json: { references: [] } });
    if (name === "code/references") return route.fulfill({ json: { references: { groups: [
      { file: "other.txt", references: [{ line: 1 }] }, { file: "another.txt", references: [{ line: 2 }] },
    ] } } });
    if (name === "files/range") {
      const file = files.get(url.searchParams.get("path")!)!;
      const bytes = Buffer.from(file.text);
      return route.fulfill({ json: { version: file.version, data: bytes.toString("base64"), length: bytes.length, total: bytes.length, eof: true } });
    }
    if (name === "files/write") {
      const body = route.request().postDataJSON();
      writes.push(body);
      if (files.get(body.path)?.version !== body.version) return route.fulfill({ status: 409, json: { error: "Changed" } });
      const version = "saved-" + writes.length;
      files.set(body.path, { text: body.content, version });
      return route.fulfill({ json: { version } });
    }
    return route.continue();
  });
  await page.goto(h.url, { waitUntil: "domcontentloaded" });
  await page.evaluate(async () => {
    const w = window as any;
    const { store } = await import("/shell/store.js" as string);
    store.capabilities = async () => ({ code: true, fileWrite: true });
    store.can = () => true;
    w.module = await import("/editor.js" as string);
    w.m = await w.module.loadMonaco();
    w.docs = {};
    w.model = (id: string) => w.m.editor.getEditors().find((ed: any) => ed.getDomNode()?.closest("#" + id)).getModel();
    // Capture the actual provider, independent of the user's keymap or extension host.
    w.module.ensureProviders({ ...w.m, languages: {
      ...w.m.languages, registerReferenceProvider(_: unknown, provider: unknown) { w.provider = provider; },
    } });
  });
});

async function open(page: Page, id: string, path = "sample.txt", session = id) {
  await page.evaluate(({ id, path, session }) => {
    const w = window as any;
    const el = document.createElement("div");
    el.id = id;
    el.style.cssText = "position:fixed;inset:60px;z-index:999;background:var(--bg)";
    document.body.append(el);
    w.docs[id] = w.module.openEditorDoc(el, { computer: "This computer", child: { id: session, target: { session } }, path });
  }, { id, path, session });
  await expect(page.locator("#" + id + " .ed-crumbs")).toContainText(path);
}
const edit = (page: Page, id: string, text: string) => page.evaluate(({ id, text }) => (window as any).model(id).setValue(text), { id, text });
const save = (page: Page, id: string) => page.evaluate((id) => (window as any).docs[id].save(), id);
const remote = (page: Page) => page.evaluate(() => {
  const w = window as any;
  w.PhrenEditorHost ??= {};
  w.PhrenEditorHost.remote = { authority: "local" };
  w.PhrenEditorHost.remoteUri = (path: string) => "vscode-remote://local" + path;
});

for (const scheme of ["phren", "vscode-remote"]) {
  test(scheme + " keeps percent escapes and spaces in separate files", async ({ page }) => {
    if (scheme === "vscode-remote") await remote(page);
    files.set("a%20b.txt", { text: "first", version: "one" });
    files.set("a b.txt", { text: "second", version: "two" });
    await open(page, "one", "a%20b.txt", "same");
    await open(page, "two", "a b.txt", "same");
    expect(await page.evaluate(() => ["one", "two"].map(id => (window as any).model(id).getValue()))).toEqual(["first", "second"]);
    await edit(page, "one", "first edit");
    await edit(page, "two", "second edit");
    await save(page, "two");
    await save(page, "one");
    expect(files.get("a%20b.txt")?.text).toBe("first edit");
    expect(files.get("a b.txt")?.text).toBe("second edit");
  });
}

test("a second session refreshes a clean shared model and saves the displayed version", async ({ page }) => {
  await remote(page);
  await open(page, "one");
  files.set("sample.txt", { text: "external", version: "v2" });
  await open(page, "two");
  expect(await page.evaluate(() => (window as any).model("two").getValue())).toBe("external");
  await edit(page, "two", "external edit");
  await save(page, "two");
  expect(writes).toMatchObject([{ path: "sample.txt", content: "external edit", version: "v2" }]);
  expect(await page.evaluate(() => (window as any).docs.one.isDirty())).toBe(false);
  await edit(page, "one", "next");
  await save(page, "one");
  expect(files.get("sample.txt")?.text).toBe("next");
});

test("a dirty shared model never borrows a newer disk version", async ({ page }) => {
  await remote(page);
  await open(page, "one");
  await edit(page, "one", "unsaved");
  files.set("sample.txt", { text: "external", version: "v2" });
  await open(page, "two");
  await save(page, "two");
  expect(files.get("sample.txt")?.text).toBe("external");
  expect(await page.evaluate(() => (window as any).model("two").getValue())).toBe("unsaved");
  await expect(page.locator("#two .ed-banner")).toContainText("Reload");
});

test("a late conflict reload preserves intervening edits and the original version", async ({ page }) => {
  await open(page, "one");
  await edit(page, "one", "unsaved");
  files.set("sample.txt", { text: "external", version: "v2" });
  await save(page, "one");
  // Hold the read in the page until the new edit has landed.
  await page.evaluate(() => {
    const w = window as any;
    const fetch = window.fetch;
    window.fetch = (...args) => {
      if (!String(args[0]).includes("files/range")) return fetch(...args);
      window.fetch = fetch;
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Reload timed out")), 5000);
        w.finishRead = () => { clearTimeout(timer); resolve(fetch(...args)); };
      });
    };
  });
  await page.locator("#one").getByRole("button", { name: "Reload", exact: true }).click();
  await edit(page, "one", "still typing");
  const done = page.waitForResponse(/files\/range/, { timeout: 5000 });
  await page.evaluate(() => (window as any).finishRead());
  await (await done).finished();
  await save(page, "one");
  expect(writes[1]).toMatchObject({ content: "still typing", version: "v1" });
  expect(await page.evaluate(() => (window as any).model("one").getValue())).toBe("still typing");
  expect(await page.evaluate(() => (window as any).docs.one.isDirty())).toBe(true);
});

test("quit asks once for hidden and visible edits and respects cancel, failed save and discard", async ({ page }) => {
  files.set("other.txt", { text: "second", version: "v1" });
  await open(page, "one");
  await edit(page, "one", "unsaved");
  await page.locator("#one").evaluate(el => { el.style.display = "none"; });
  await open(page, "two", "other.txt");
  await edit(page, "two", "second edit");
  const decide = async (name: string) => {
    await page.evaluate(() => { const w = window as any; w.result = w.beforeQuit(); });
    const ask = page.locator(".ed-close-ask.open");
    await expect(ask).toHaveCount(1);
    await ask.getByRole("button", { name, exact: true }).click();
    return page.evaluate(() => (window as any).result);
  };
  expect(await decide("Cancel")).toBe(false);
  expect(writes).toHaveLength(0);
  files.set("sample.txt", { text: "external", version: "v2" });
  expect(await decide("Save")).toBe(false);
  expect(await page.evaluate(() => (window as any).docs.one.isDirty())).toBe(true);
  expect(files.get("sample.txt")?.text).toBe("external");
  expect(await decide("Don't save")).toBe(true);
});

test("quit waits for a successful save and then needs no further prompt", async ({ page }) => {
  await open(page, "one");
  await edit(page, "one", "saved on quit");
  await page.evaluate(() => { const w = window as any; w.result = w.beforeQuit(); });
  await page.locator(".ed-close-ask.open .ed-save").click();
  expect(await page.evaluate(() => (window as any).result)).toBe(true);
  expect(files.get("sample.txt")?.text).toBe("saved on quit");
  expect(await page.evaluate(() => (window as any).beforeQuit())).toBe(true);
});

test("closing indexed sessions releases their workspaces, roots and unopened references", async ({ page }) => {
  for (let i = 0; i < 4; i++) {
    const id = "tab" + i;
    await open(page, id);
    await expect.poll(() => page.evaluate(async id => {
      const w = window as any;
      return (await w.provider.provideReferences(w.model(id), { lineNumber: 1, column: 1 }))?.length;
    }, id)).toBe(2);
    expect(await page.evaluate(id => {
      const w = window as any;
      const before = w.m.editor.getModels().length;
      w.docs[id].close();
      document.getElementById(id)?.remove();
      return [before, w.m.editor.getModels().length, ...w.module.counts()];
    }, id)).toEqual([3, 0, 0, 0]);
  }
});

test("opening a reference keeps that model alive when its referring tab closes", async ({ page }) => {
  files.set("other.txt", { text: "opened", version: "v1" });
  await open(page, "one");
  await expect.poll(() => page.evaluate(async () => {
    const w = window as any;
    return (await w.provider.provideReferences(w.model("one"), { lineNumber: 1, column: 1 }))?.length;
  })).toBe(2);
  await open(page, "two", "other.txt", "one");
  expect(await page.evaluate(() => {
    const w = window as any;
    w.docs.one.close();
    return [w.model("two").getValue(), w.m.editor.getModels().length, ...w.module.counts()];
  })).toEqual(["opened", 1, 1, 1]);
});

for (const action of ["close", "quit"]) {
  test(action + " waits for an in-flight save and protects an undo to the original text", async ({ page }) => {
    await open(page, "one");
    await edit(page, "one", "submitted");
    await page.evaluate(() => {
      const w = window as any;
      const fetch = window.fetch;
      window.fetch = (...args) => {
        if (!String(args[0]).includes("files/write")) return fetch(...args);
        window.fetch = fetch;
        return new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("Write timed out")), 5000);
          w.finishWrite = () => { clearTimeout(timer); resolve(fetch(...args)); };
        });
      };
      w.writing = w.docs.one.save();
      w.model("one").setValue("first");
    });
    expect(await page.evaluate(action => {
      const w = window as any;
      w.result = action === "close" ? w.docs.one.tryClose() : w.beforeQuit();
      return w.docs.one.isDirty();
    }, action)).toBe(true);
    await expect(page.locator(".ed-close-ask.open")).toHaveCount(0);
    await page.evaluate(() => { const w = window as any; w.finishWrite(); return w.writing; });
    const ask = page.locator(".ed-close-ask.open");
    await expect(ask).toBeVisible();
    await ask.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(() => files.get("sample.txt")?.text).toBe("first");
    if (action === "quit") expect(await page.evaluate(() => (window as any).result)).toBe(true);
  });
}

test("overwrite requires a new decision when the conflicting file is replaced", async ({ page }) => {
  await open(page, "one");
  await edit(page, "one", "mine");
  files.set("sample.txt", { text: "external", version: "v2" });
  await save(page, "one");
  const overwrite = page.locator("#one").getByRole("button", { name: "Overwrite" });
  await expect(overwrite).toBeVisible();
  files.set("sample.txt", { text: "replacement", version: "v3" });
  await overwrite.click();
  await expect.poll(() => writes.length).toBe(2);
  expect(writes[1]?.version).toBe("v2");
  expect(files.get("sample.txt")?.text).toBe("replacement");
  await expect(page.locator("#one .ed-banner")).toContainText("changed again");
  await overwrite.click();
  await expect.poll(() => files.get("sample.txt")?.text).toBe("mine");
  expect(writes[2]?.version).toBe("v3");
});

test("quit saves through the active live session sharing the model", async ({ page }) => {
  await remote(page);
  await open(page, "one");
  await open(page, "two");
  await page.evaluate(async () => {
    const { store } = await import("/shell/store.js" as string);
    store.find = (_: string, id: string) => id === "two" ? { child: { id, target: { session: id } } } : null;
    (window as any).docs.two.show();
  });
  await page.route(/files\/write$/, route => route.request().postDataJSON().target.session === "one"
    ? route.fulfill({ status: 404, json: { error: "Session ended" } }) : route.fallback());
  await edit(page, "two", "from two");
  await page.evaluate(() => { const w = window as any; w.result = w.beforeQuit(); });
  await page.locator(".ed-close-ask.open .ed-save").click();
  expect(await page.evaluate(() => (window as any).result)).toBe(true);
  expect(files.get("sample.txt")?.text).toBe("from two");
});

test("a hidden file's save failure is visible in the quit dialog", async ({ page }) => {
  await open(page, "one");
  await edit(page, "one", "unsaved");
  await page.locator("#one").evaluate(el => { el.style.display = "none"; });
  await page.route(/files\/write$/, route => route.fulfill({ status: 404, json: { error: "Session ended" } }));
  await page.evaluate(() => { const w = window as any; w.result = w.beforeQuit(); });
  await page.locator(".ed-close-ask.open .ed-save").click();
  expect(await page.evaluate(() => (window as any).result)).toBe(false);
  await expect(page.getByRole("dialog")).toContainText("sample.txt");
  await expect(page.getByRole("dialog")).toContainText("Session ended");
});

test("a worktree suffix in a filename stays distinct on open and layout restore", async ({ page }) => {
  files.set("report#wt1", { text: "main", version: "main" });
  files.set("report", { text: "worker", version: "worker" });
  await page.locator('.section-pill[data-section="agents"]').click();
  await page.locator(".sb-row", { hasText: "Fix login" }).click();
  await page.evaluate(async () => {
    const { store } = await import("/shell/store.js" as string);
    const { sectionHandle } = await import("/shell/sections.js" as string);
    const { computer, child } = store.sessions().find((row: any) => row.child.target?.session === "sess-fix-login");
    const agents = sectionHandle("agents");
    agents.openFileFor(computer, child, "report#wt1");
    agents.openFileFor(computer, child, "report", { worktree: "wt1" });
  });
  const titles = page.locator(".doc-tab-file .doc-tab-title");
  await expect(titles).toHaveText(["report#wt1", "report"]);
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(titles).toHaveText(["report#wt1", "report"]);
});
