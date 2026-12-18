import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import path from "node:path";
import type { BrowserContext } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BrowserActions } from "./browser-actions.js";

type Chromium = { executablePath(): string; launchPersistentContext(dir: string, options: object): Promise<BrowserContext> };
const chromium = (() => {
  try { const found = (createRequire(import.meta.url)("@playwright/test") as { chromium: Chromium }).chromium; return existsSync(found.executablePath()) ? found : undefined; }
  catch { return undefined; }
})();

/** A small site: a home page with a login form, a shop whose order form takes a card, and a log of what reached it. */
function site(): { server: Server; seen: string[] } {
  const seen: string[] = [];
  const page = (body: string) => `<!doctype html><html><head><title>Fixture</title></head><body>${body}</body></html>`;
  const server = createServer((request, response) => {
    seen.push(`${request.method} ${request.headers.host?.split(":")[0]} ${request.url}`);
    response.setHeader("Content-Type", "text/html");
    const port = (server.address() as AddressInfo).port;
    if (request.url === "/shop") response.end(page(`<h1>Shop</h1><form action="/order" method="post"><input name="card" autocomplete="cc-number" aria-label="Card"><button>Place order</button></form>`));
    else if (request.url === "/order") response.end(page("<h1>Thanks</h1>"));
    else if (request.url === "/signin") response.end(page(`<h1>Sign in</h1><form action="/session" method="post"><input type="email" name="email" aria-label="Email"><input type="password" name="pw" aria-label="Password"><input name="code" autocomplete="one-time-code" aria-label="Code"><button>Sign in</button></form>`));
    else if (request.url === "/session") {
      let body = ""; request.on("data", chunk => { body += chunk; }); request.on("end", () => { seen.push(`BODY ${body}`); response.end(page("<h1>Signed in</h1>")); });
      return;
    }
    else response.end(page(`<h1>Home</h1><p>Welcome back.</p><a href="/shop">Shop</a> <a href="http://localhost:${port}/elsewhere">Elsewhere</a>
      <form action="/login" method="post"><input name="user" aria-label="User"><input type="password" name="pass" aria-label="Password" value="hunter2"><button>Sign in</button></form>`));
  });
  return { server, seen };
}

describe.skipIf(!chromium)("BrowserActions in Chromium", () => {
  let root: string, context: BrowserContext, actions: BrowserActions, base: string, port: number;
  const fixture = site();
  const refOf = (text: string, label: string) => {
    const match = new RegExp(`\\[(e\\d+) [^\\]]+\\] ${label}`).exec(text);
    if (!match) throw new Error(`No ref for ${label} in:\n${text}`);
    return match[1];
  };
  const read = async () => (await actions.act({ op: "read" }) as { text: string }).text;

  beforeAll(async () => {
    mkdirSync(".scratch", { recursive: true });
    root = mkdtempSync(path.resolve(".scratch/browser-actions-"));
    await new Promise<void>(resolve => fixture.server.listen(0, "127.0.0.1", resolve));
    port = (fixture.server.address() as AddressInfo).port;
    base = `http://127.0.0.1:${port}`;
    context = await chromium!.launchPersistentContext(path.join(root, "profile"), { headless: true });
    actions = new BrowserActions(context, root);
  }, 60_000);
  afterAll(async () => {
    await context?.close();
    await new Promise(resolve => fixture.server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });

  it("reads the page as text with refs and never shows a password", async () => {
    await actions.act({ op: "open", args: { url: base } });
    const text = await read();
    expect(text).toContain("# Home");
    expect(text).toMatch(/\[e\d+ link\] Shop → http:\/\/127\.0\.0\.1:\d+\/shop/);
    expect(text).toMatch(/\[e\d+ input password\] Password = \(hidden\)/);
    expect(text).not.toContain("hunter2");
    await expect(actions.act({ op: "type", args: { ref: refOf(text, "Password"), text: "guess" } })).rejects.toThrow("Passwords are never typed by agents");
  });

  it("holds a payment until the Hook redeems the owner's approval, once", async () => {
    await actions.act({ op: "open", args: { url: base } });
    await actions.act({ op: "click", args: { ref: refOf(await read(), "Shop") } });
    const text = await read();
    const order = { op: "fill", args: { fields: [{ ref: refOf(text, "Card"), value: "4242 4242 4242 4242" }], submit: refOf(text, "Place order") } };
    const first = await actions.act(order) as { held: { token: string; category: string; title: string } };
    expect(first.held).toMatchObject({ category: "payment", title: `Browser: fill in the form and press “Place order” on 127.0.0.1:${port}` });
    expect(fixture.seen).not.toContain("POST 127.0.0.1 /order");
    // Nothing was typed while it waited.
    expect(await read()).not.toContain("4242");
    await expect(actions.act({ ...order, confirm: "00000000-0000-4000-8000-000000000000" })).rejects.toThrow("The page changed after this was approved");
    // A wrong token spent nothing: the real one still works, exactly once.
    expect(await actions.act({ ...order, confirm: first.held.token })).toMatchObject({ url: `${base}/order`, filled: 1 });
    expect(fixture.seen.filter(line => line === "POST 127.0.0.1 /order")).toHaveLength(1);
    await actions.act({ op: "open", args: { url: `${base}/shop` } });
    const again = await read();
    await expect(actions.act({ op: "fill", args: { fields: [{ ref: refOf(again, "Card"), value: "1" }], submit: refOf(again, "Place order") }, confirm: first.held.token }))
      .rejects.toThrow("The page changed after this was approved");
  });

  it("fills a login only when the Hook brings it, and keeps it out of what the agent reads", async () => {
    await actions.act({ op: "open", args: { url: `${base}/signin` } });
    expect(await actions.act({ op: "login" })).toEqual({ needsCredential: { host: "127.0.0.1", url: `${base}/signin` } });
    await expect(actions.act({ op: "login", secret: { password: "x" }, args: {} })).resolves.toMatchObject({ filled: ["password"] });
    const result = await actions.act({ op: "login", args: { submit: true }, secret: { username: "sam@example.com", password: "s3cret-pw", totp: "123456" } });
    expect(result).toMatchObject({ filled: ["username", "password", "one-time code"], url: `${base}/session` });
    expect(fixture.seen).toContain("BODY email=sam%40example.com&pw=s3cret-pw&code=123456");
    await actions.act({ op: "open", args: { url: `${base}/signin` } });
    await actions.act({ op: "login", args: {}, secret: { username: "sam@example.com", password: "s3cret-pw" } });
    const text = await read();
    expect(text).not.toContain("s3cret-pw");
    expect(text).not.toContain("sam@example.com");
    await actions.act({ op: "open", args: { url: `${base}/shop` } });
    await expect(actions.act({ op: "login" })).rejects.toThrow("No visible password field");
  });

  it("keeps denied hosts out, including through a link", async () => {
    // Without a policy the link does reach the other host.
    await actions.act({ op: "open", args: { url: base } });
    await actions.act({ op: "click", args: { ref: refOf(await read(), "Elsewhere") } });
    expect(fixture.seen.some(line => line.startsWith("GET localhost"))).toBe(true);
    fixture.seen.length = 0;
    writeFileSync(path.join(root, "policy.json"), JSON.stringify({ deny: ["localhost"] }));
    try {
      await expect(actions.act({ op: "open", args: { url: `http://localhost:${port}/` } })).rejects.toThrow("localhost is on the browser deny list.");
      await actions.act({ op: "open", args: { url: base } });
      await actions.act({ op: "click", args: { ref: refOf(await read(), "Elsewhere") } });
      expect(fixture.seen.some(line => line.startsWith("GET localhost"))).toBe(false);
    } finally { rmSync(path.join(root, "policy.json")); }
  });
});
