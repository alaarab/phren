import { expect, test, type Page } from "@playwright/test";
import { linkUi, openApp, startHarness, type Harness } from "./helpers.js";

let h: Harness;
let unlink: () => void;
let statusCalls: number, reads: number, statusDone: boolean;
let writes: string[];
const text = Array.from({ length: 300 }, (_, i) => "const line" + i + " = '" + "a".repeat(200) + "';").join("\n");

test.beforeAll(() => { unlink = linkUi(); });
test.afterAll(() => unlink());
test.afterEach(async ({ page }) => { await page.close(); await h?.close(); });
test.beforeEach(async ({ page }) => {
  h = await startHarness("fast");
  statusCalls = reads = 0;
  statusDone = false;
  writes = [];
  await page.route(url => url.pathname === "/editor.js", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: await response.text() + `
      export { models, workspaces };
      export function holdEditor(gate) {
        const loading = loadMonaco();
        monacoPromise = Promise.all([loading, gate]).then(([monaco]) => monaco);
      }
    ` });
  });
  await page.route("**/hosts/peer/v1/**", async route => {
    const url = new URL(route.request().url());
    switch (url.pathname.split("/v1/")[1]) {
      case "git/status":
        statusCalls++;
        await new Promise(resolve => setTimeout(resolve, 5000));
        statusDone = true;
        return route.fulfill({ json: { repository: "/repo" } });
      case "projects/repos": return route.fulfill({ json: { repos: [{ directory: "/repo", name: "sample", registered: true }] } });
      case "code/status": return route.fulfill({ json: { available: true } });
      case "files/range": {
        reads++;
        const data = Buffer.from(text);
        return route.fulfill({ json: { data: data.toString("base64"), total: data.length, length: data.length, version: "v1", eof: true } });
      }
      case "files/write":
        writes.push(route.request().postDataJSON().version);
        return route.fulfill({ json: { version: "v2" } });
      default: return route.abort();
    }
  });
  await openApp(page, h.url);
  await page.evaluate(async () => {
    const w = window as any;
    const { store } = await import("/shell/store.js" as string);
    store.capabilities = async () => ({ code: true, fileWrite: true });
    store.can = () => true;
    w.mod = await import("/editor.js" as string);
    w.mount = (name: string) => {
      const el = document.createElement("div");
      el.id = name;
      el.style.cssText = "position:fixed;inset:80px;z-index:1000";
      document.body.append(el);
      w[name + "Doc"] = w.mod.openEditorDoc(el, {
        computer: "peer", child: { id: "session", target: { session: "session" } }, path: name + ".ts",
      });
    };
  });
});

test("remote text and a reopened file appear during one five-second status request", async ({ page }) => {
  await page.waitForFunction(() => !!(window as any).PhrenEditorHost, null, { timeout: 10000 });
  await page.evaluate(() => (window as any).mount("first"));
  await expect(page.locator("#first .view-lines")).toContainText("line0");
  expect(statusDone).toBe(false);
  await page.evaluate(() => {
    const w = window as any;
    w.firstDoc.close();
    w.mount("second");
  });
  await expect(page.locator("#second .view-lines")).toContainText("line0");
  expect(statusDone).toBe(false);
  expect(reads).toBe(2);
  await expect.poll(() => page.evaluate(async () => {
    const ws = await (window as any).mod.workspaces.values().next().value.ready;
    return !!ws.index;
  }), { timeout: 9000 }).toBe(true);
  await page.evaluate(() => {
    const w = window as any;
    w.secondDoc.close();
    w.mount("third");
  });
  await expect(page.locator("#third .view-lines")).toContainText("line0");
  expect(reads).toBe(3);
  expect(statusCalls).toBe(1);
});

async function holdEditor(page: Page) {
  await page.evaluate(() => {
    const w = window as any;
    w.mod.holdEditor(new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("editor gate timed out")), 15000);
      w.release = (fail = false) => { clearTimeout(timer); if (fail) reject(new Error("editor failed")); else resolve(null); };
    }));
    w.mount("first");
  });
}

test("a slow editor gets the preview scroll, language, text and save version and skips a closed tab", async ({ page }) => {
  await holdEditor(page);
  const preview = page.locator("#first .ed-preview");
  await expect(preview).toContainText("line0");
  await expect(preview.locator(".ed-preview-gutter")).toContainText("1\n2");
  expect(await page.evaluate(() => (window as any).firstDoc.save())).toBe(false);
  await page.evaluate(() => (window as any).mount("second"));
  await expect(page.locator("#second .ed-preview")).toBeVisible();
  expect(reads).toBe(2);
  const left = await preview.evaluate(async el => {
    await document.fonts.ready;
    const r = document.createRange();
    r.selectNodeContents(el.lastChild!);
    const x = r.getBoundingClientRect().left;
    el.scrollTo(40, 380);
    return x;
  });
  await page.evaluate(() => {
    const w = window as any;
    w.secondDoc.close();
    w.release();
  });
  await expect(page.locator("#first .view-lines")).toContainText("line20");
  await expect(preview).toHaveCount(0);
  const result = await page.evaluate(() => {
    const w = window as any;
    const editor = w.PhrenEditorHost.monaco.editor.getEditors().find((ed: any) => ed.getDomNode()?.closest("#first"));
    const model = editor.getModel();
    return [w.mod.models.size, model.getLanguageId(), editor.getScrollTop(), editor.getScrollLeft(), model.getValue()];
  });
  expect(result).toEqual([1, "typescript", 380, 40, text]);
  const x = await page.locator("#first .view-line").first().evaluate(async el => {
    await document.fonts.ready;
    return el.getBoundingClientRect().left;
  });
  expect(Math.abs(x + 40 - left)).toBeLessThan(2);
  await page.evaluate(() => (window as any).firstDoc.save());
  expect(writes).toEqual(["v1"]);
});

test("editor failure keeps the preview read-only", async ({ page }) => {
  await holdEditor(page);
  await expect(page.locator(".ed-preview")).toBeVisible();
  await page.evaluate(() => (window as any).release(true));
  await expect(page.locator(".ed-banner")).toContainText("Could not open the editor");
  expect(await page.evaluate(() => (window as any).firstDoc.save())).toBe(false);
  expect(writes).toEqual([]);
});

test("a failed read reports immediately and observes a later editor failure", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/files/range?*", route => route.fulfill({ status: 404, json: { error: "File missing" } }));
  await holdEditor(page);
  await expect(page.locator(".ed-banner")).toContainText("File missing");
  await page.evaluate(() => (window as any).release(true));
  await expect.poll(() => page.evaluate(() => (window as any).mod.workspaces.size)).toBe(0);
  expect(errors).toEqual([]);
});

test("a reused workspace stays read-only when write permission becomes unknown", async ({ page }) => {
  await page.evaluate(() => (window as any).mount("first"));
  await expect(page.locator("#first .view-lines")).toContainText("line0");
  await page.evaluate(async () => {
    const w = window as any;
    w.firstDoc.close();
    const { store } = await import("/shell/store.js" as string);
    store.can = () => undefined;
    store.capabilities = async () => ({});
    w.mount("second");
  });
  await expect(page.locator("#second .view-lines")).toContainText("line0");
  expect(await page.evaluate(() => {
    const m = (window as any).PhrenEditorHost.monaco;
    const ed = m.editor.getEditors().find((e: any) => e.getDomNode()?.closest("#second"));
    return ed.getOption(m.editor.EditorOption.readOnly);
  })).toBe(true);
  expect(await page.evaluate(() => (window as any).secondDoc.save())).toBe(false);
  expect(writes).toEqual([]);
});

test("Markdown, JSON, shell and YAML files from another computer open coloured", async ({ page }) => {
  await page.evaluate(() => {
    const el = document.createElement("div");
    el.id = "kinds";
    el.style.cssText = "position:fixed;inset:80px;z-index:1000";
    document.body.append(el);
  });
  for (const [path, language] of [["notes.md", "markdown"], ["data.json", "json"], ["run.sh", "shellscript"], ["list.yaml", "yaml"]]) {
    await page.evaluate((name) => {
      const w = window as any;
      w.kindDoc = w.mod.openEditorDoc(document.getElementById("kinds"), {
        computer: "peer", child: { id: "session", target: { session: "session" } }, path: name,
      });
    }, path);
    await expect(page.locator("#kinds .view-lines")).toContainText("line0");
    // The text of the fake file is the same each time; what matters is that no kind stays plain text.
    await expect.poll(() => page.evaluate((name) => (window as any).PhrenEditorHost.monaco.editor.getModels()
      .find((m: any) => m.uri.path.endsWith(name))?.getLanguageId(), path)).toBe(language);
    await page.evaluate(() => { (window as any).kindDoc.close(); document.getElementById("kinds")!.replaceChildren(); });
  }
});
