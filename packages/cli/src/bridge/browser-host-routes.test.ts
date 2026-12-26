import { describe, expect, it } from "vitest";
import { browserActRoute, hostLiveView, type BrowserActDeps, type LiveView } from "./browser-host-routes.js";
import type { BrowserHost } from "./browser-host.js";
import { BridgeError } from "./protocol.js";

const TOKEN = "11111111-1111-4111-8111-111111111111";
const held = { held: { token: TOKEN, category: "payment", title: "Browser: click “Pay” on shop.example", detail: "Waiting because this looks like a payment." } };

/** A host whose first answer holds the action and whose redeemed answer completes it. */
function setup(options: { paired?: boolean; answer?: "approve" | "deny" | "timeout"; view?: LiveView } = {}) {
  const requests: unknown[] = [], audit: Record<string, unknown>[] = [], cards: string[] = [];
  const host = { start: async () => {}, request: async (_op: string, args: { confirm?: string }) => { requests.push(args); return args.confirm ? { tab: 1, url: "https://shop.example/done", title: "Done" } : held; } } as unknown as BrowserHost;
  const deps: BrowserActDeps = {
    host, audit: row => audit.push(row), ...(options.view ? { view: options.view } : {}),
    phonePaired: async () => options.paired ?? true,
    confirm: async title => {
      cards.push(title);
      if (options.answer === "deny") throw new BridgeError(403, "Not confirmed on the phone; nothing changed.");
      if (options.answer === "timeout") throw new BridgeError(408, "No answer from the phone in time; nothing changed.");
    },
  };
  return { requests, audit, cards, run: (data: Record<string, unknown>, headers: Record<string, string> = {}) => browserActRoute(deps, { headers }, data as never, new Promise(() => {})) };
}

describe("browser act route", () => {
  it("redeems a held action only after the phone approves", async () => {
    const t = setup();
    expect(await t.run({ op: "type", args: { ref: "e3", text: "a secret note", submit: true } })).toMatchObject({ ok: true, approved: true, result: { url: "https://shop.example/done" } });
    expect(t.cards).toEqual(["Browser: click “Pay” on shop.example"]);
    expect(t.requests).toEqual([{ op: "type", args: { ref: "e3", text: "a secret note", submit: true } }, { op: "type", args: { ref: "e3", text: "a secret note", submit: true }, confirm: TOKEN }]);
    expect(t.audit).toEqual([expect.objectContaining({ op: "type", ref: "e3", chars: 13, held: "payment", decision: "approved" })]);
    expect(JSON.stringify(t.audit)).not.toContain("secret note");
  });

  it.each([["deny", "denied"], ["timeout", "timeout"]] as const)("does nothing when the phone answers %s", async (answer, decision) => {
    const t = setup({ answer });
    await expect(t.run({ op: "click", args: { ref: "e3" } })).rejects.toThrow("nothing changed");
    expect(t.requests).toHaveLength(1);
    expect(t.audit).toEqual([expect.objectContaining({ decision })]);
  });

  it("refuses at once when no phone can approve", async () => {
    const t = setup({ paired: false });
    await expect(t.run({ op: "click", args: { ref: "e3" } })).rejects.toMatchObject({ status: 403, details: { code: "browser-needs-phone" } });
    expect(t.cards).toEqual([]);
    expect(t.requests).toHaveLength(1);
  });

  it("will not take a token from the caller or answer another computer", async () => {
    const t = setup();
    await expect(t.run({ op: "click", args: { ref: "e3" }, confirm: TOKEN })).rejects.toThrow();
    await expect(t.run({ op: "click", args: { ref: "e3" } }, { "x-phren-origin": "peer" })).rejects.toMatchObject({ status: 403 });
    expect(t.requests).toEqual([]);
  });

  it("looks a login up for the page's own host and returns only which fields were filled", async () => {
    const requests: Record<string, unknown>[] = [], lookups: unknown[] = [], audit: Record<string, unknown>[] = [];
    const host = { request: async (_op: string, args: Record<string, unknown>) => {
      requests.push(args);
      return args.secret ? { tab: 1, url: "https://shop.example/account", title: "Account", filled: ["username", "password"] } : { needsCredential: { host: "shop.example", url: "https://shop.example/login" } };
    } } as unknown as BrowserHost;
    const deps: BrowserActDeps = { host, audit: row => audit.push(row), phonePaired: async () => true, confirm: async () => {},
      credentials: () => async request => { lookups.push(request); return { username: "sam", password: "hunter2" }; } };
    const answer = await browserActRoute(deps, { headers: {} }, { op: "login", args: { account: "work" } } as never, new Promise(() => {}));
    expect(lookups).toEqual([{ host: "shop.example", url: "https://shop.example/login", account: "work" }]);
    expect(requests[1]).toEqual({ op: "login", args: { account: "work" }, secret: { username: "sam", password: "hunter2" } });
    expect(JSON.stringify(answer)).not.toContain("hunter2");
    expect(JSON.stringify(audit)).not.toContain("hunter2");
    expect(audit).toEqual([expect.objectContaining({ op: "login", host: "shop.example", decision: "done" })]);
  });

  it("says when no password manager is set up", async () => {
    const host = { request: async () => ({ needsCredential: { host: "shop.example", url: "https://shop.example/login" } }) } as unknown as BrowserHost;
    await expect(browserActRoute({ host, phonePaired: async () => true, confirm: async () => {} }, { headers: {} }, { op: "login" } as never, new Promise(() => {})))
      .rejects.toMatchObject({ status: 400, details: { code: "browser-no-credentials" } });
  });

  it("keeps only the site in the audit once the owner entered text from the phone", async () => {
    const view = (entered: boolean): LiveView => ({ controlled: () => false, siteOnly: () => entered, ask: async () => "done" });
    for (const [entered, url] of [[false, "https://shop.example/done"], [true, "https://shop.example"]] as const) {
      const t = setup({ view: view(entered) });
      await t.run({ op: "click", args: { ref: "e3" } });
      expect(t.audit.at(-1)).toMatchObject({ decision: "approved", url });
    }
  });

  it("does nothing for the agent while the owner has taken over the browser", async () => {
    const t = setup({ view: { controlled: () => true, siteOnly: () => false, ask: async () => "done" } });
    await expect(t.run({ op: "click", args: { ref: "e3" } })).rejects.toMatchObject({ status: 409, details: { code: "browser-owner-control" } });
    expect(t.requests).toEqual([]);
    expect(t.audit).toEqual([expect.objectContaining({ op: "click", decision: "refused", reason: "owner-control" })]);
  });

  it("hands the browser to the owner and reports how it came back", async () => {
    const reasons: string[] = [];
    const view: LiveView = { controlled: () => false, siteOnly: () => false, ask: async (reason, timeout) => { reasons.push(`${reason} (${timeout})`); return "done"; } };
    const t = setup({ view });
    expect(await t.run({ op: "ask", args: { reason: "Type the code sent to your phone" } })).toEqual({ ok: true, op: "ask", result: { outcome: "done", message: expect.stringContaining("handed the browser back") } });
    expect(reasons).toEqual(["Type the code sent to your phone (600)"]);
    expect(t.audit).toEqual([expect.objectContaining({ op: "ask", decision: "done" })]);
    expect(JSON.stringify(t.audit)).not.toContain("code sent");
    await expect(setup({ view, paired: false }).run({ op: "ask", args: { reason: "x" } })).rejects.toMatchObject({ status: 403, details: { code: "browser-needs-phone" } });
    await expect(setup().run({ op: "ask", args: { reason: "x" } })).rejects.toMatchObject({ status: 503, details: { code: "browser-no-live-view" } });
  });

  it("finds the host's browser in the registry once it has announced itself", async () => {
    let live: { id: string } | undefined;
    setTimeout(() => { live = { id: "b1" }; }, 300);
    const registry = { liveSession: () => live as never, liveSessions: () => (live ? [{ id: "same-name" }, live] : []) as never, siteOnly: (id: string) => id === "b1", controlled: (id: string) => id === "b1", askOwner: async (id: string) => id === "b1" ? "done" as const : "no-browser" as const };
    const view = hostLiveView(registry);
    expect(view.controlled()).toBe(false);
    expect(await view.ask("x", 60, new AbortController().signal)).toBe("done");
    // A newer browser under the same name does not hide the one the owner drives.
    expect(view.controlled()).toBe(true);
    expect(view.siteOnly()).toBe(true);
  });
});
