import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountRoute } from "./git-accounts.js";
import { changeHostAccount } from "./git-host-command.js";
import { gitHostsFile, writeHostToken } from "./git-host-auth.js";
import type { OwnerCard } from "./owner-confirm.js";
import { OwnerPresses } from "./owner-press.js";
import { BridgeError, type Json } from "./protocol.js";

const domain = "gitlab.example", kind = "gitlab";
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
let dir: string, phones: number, cards: OwnerCard[], answer: (yes: boolean) => void, presses: OwnerPresses, user: string;
const by = (n: number) => ({ signed: false, presses, press: id(n) });
const saved = () => readFile(gitHostsFile(), "utf8").catch(() => "");
/** Ask until there is an answer, as the desktop does. */
const settle = async (action: string, data: Json, n: number) => {
  for (;;) { const result = await accountRoute(action, data, by(n)); if (result.reason !== "confirm" && result.reason !== "working") return result; }
};

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "git-account-change-"));
  for (const key of ["PHREN_BRIDGE_HOME", "GH_CONFIG_DIR", "GLAB_CONFIG_DIR"]) vi.stubEnv(key, dir);
  for (const key of ["GITLAB_TOKEN", "GL_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "GITBOY_TOKEN"]) vi.stubEnv(key, "");
  phones = 1; cards = []; user = "sam";
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ username: user })));
  presses = new OwnerPresses({ phones: async () => phones, waitMs: 10_000, hold: (card, _route, closed) => {
    cards.push(card);
    return new Promise((resolve, reject) => {
      answer = yes => yes ? resolve() : reject(new BridgeError(403, "no", { code: "owner-confirm-denied" }));
      void closed.then(() => reject(new BridgeError(499, "closed")));
    });
  } });
});
afterEach(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); });

describe("an account is changed after the phone's yes", () => {
  const add = { domain, kind, token: "secret-key-one" };

  it("shows host, kind and name, never the key, and saves only after the yes", async () => {
    expect(await accountRoute("add", add, by(1))).toMatchObject({ ok: false, reason: "confirm" });
    expect(cards).toMatchObject([{ title: "Add the GitLab account @sam for gitlab.example" }]);
    expect(JSON.stringify(cards)).not.toContain("secret");
    expect(await saved()).not.toContain("secret-key-one");
    // A second press waits for the same card.
    await accountRoute("add", add, by(2));
    expect(cards).toHaveLength(1);
    answer(true);
    expect(await settle("add", add, 1)).toMatchObject({ ok: true, account: { user: "sam", state: "connected" } });
    expect(await saved()).toContain("secret-key-one");
    // The answer got lost: the same press hears it again and nothing is asked.
    expect(await settle("add", add, 1)).toMatchObject({ ok: true });
    expect(cards).toHaveLength(1);
  });

  it("does nothing after a no, a cancel, or without a phone", async () => {
    await accountRoute("add", add, by(1)); answer(false);
    expect(await settle("add", add, 1)).toMatchObject({ ok: false, reason: "denied" });
    await accountRoute("add", add, by(2));
    expect(await accountRoute("cancel", { press: id(2) }, by(3))).toMatchObject({ cancelled: true });
    expect(await settle("add", add, 2)).toMatchObject({ ok: false, reason: "cancelled" });
    phones = 0;
    expect(await settle("add", add, 4)).toMatchObject({ ok: false, reason: "no-phone" });
    expect(cards).toHaveLength(2);
    expect(await saved()).not.toContain("secret-key-one");
    await expect(accountRoute("add", add, { signed: false })).rejects.toMatchObject({ status: 403 });
  });

  it("never speaks of a yes while it still reads what would change", async () => {
    let read!: () => void;
    const slow = new Promise<void>(resolve => { read = resolve; });
    vi.stubGlobal("fetch", vi.fn(async () => { await slow; return Response.json({ username: user }); }));
    presses = new OwnerPresses({ phones: async () => 1, waitMs: 20, hold: async card => { cards.push(card); } });
    const early = await accountRoute("add", add, by(1));
    expect(early).toMatchObject({ ok: false, reason: "working" });
    expect(early.message).not.toMatch(/yes/);
    expect(cards).toEqual([]);
    read();
    expect(await settle("add", add, 1)).toMatchObject({ ok: true });
    expect(cards).toHaveLength(1);
  });

  it("counts a yes for nothing when the key names somebody else by then", async () => {
    await accountRoute("add", add, by(1));
    user = "lee"; answer(true);
    expect(await settle("add", add, 1)).toMatchObject({ ok: false, reason: "changed" });
    expect(await saved()).not.toContain("secret-key-one");
  });

  it("takes a waiting card back when another key is given for the same server", async () => {
    await accountRoute("add", add, by(1));
    const first = settle("add", add, 1), other = { ...add, token: "secret-key-two" };
    expect(await accountRoute("add", other, by(2))).toMatchObject({ reason: "confirm" });
    expect(await first).toMatchObject({ ok: false, reason: "changed" });
    answer(true);
    expect(await settle("add", other, 2)).toMatchObject({ ok: true });
    expect(await saved()).not.toContain("secret-key-one");
  });

  it("removes one, and still answers when the account is gone", async () => {
    const row = await writeHostToken(domain, kind, "secret-key-one", "sam");
    await accountRoute("remove", { id: row.id }, by(1));
    expect(cards[0].title).toBe("Remove the GitLab account @sam for gitlab.example");
    expect(await saved()).toContain("secret-key-one");
    answer(true);
    expect(await settle("remove", { id: row.id }, 1)).toEqual({ ok: true });
    expect(await settle("remove", { id: row.id }, 1)).toEqual({ ok: true });
    expect(await saved()).not.toContain("secret-key-one");
  });
});

describe("phren bridge git-host set and remove", () => {
  const ways = (hook: (action: string, data: Json) => Promise<Json>) => ({ phones: async () => phones, hook, notice: vi.fn(), here: (action: string, data: Json) => accountRoute(action, data, { signed: true }) });

  it("asks the paired phone through the Hook with one press, and tells once", async () => {
    const replies: Json[] = [{ ok: false, reason: "confirm" }, { ok: false, reason: "confirm" }, { ok: false, reason: "working" }, { ok: true, account: { user: "sam" } }];
    const hook = vi.fn(async (_action: string, _data: Json) => replies.shift()!), way = ways(hook);
    expect(await changeHostAccount("add", { domain }, way)).toMatchObject({ asked: true, account: { user: "sam" } });
    expect(new Set(hook.mock.calls.map(([, data]) => data.press)).size).toBe(1);
    expect(way.notice).toHaveBeenCalledTimes(1);
    await expect(changeHostAccount("add", { domain }, ways(async () => ({ ok: false, reason: "denied", message: "You said no on your phone. Nothing was done." })))).rejects.toThrow("You said no");
  });

  it("never goes round the phone when the Hook is away", async () => {
    await expect(changeHostAccount("add", { domain, kind, token: "secret-key-one" }, ways(async () => { throw new Error("Phren Hook is not running."); }))).rejects.toThrow("not running");
    expect(await saved()).not.toContain("secret-key-one");
  });

  it("works here without a paired phone and says that nobody was asked", async () => {
    phones = 0;
    const hook = vi.fn();
    expect(await changeHostAccount("add", { domain, kind, token: "secret-key-one" }, ways(hook))).toMatchObject({ asked: false, account: { user: "sam" } });
    expect(await saved()).toContain("secret-key-one");
    expect(await changeHostAccount("forget", { domain }, ways(hook))).toMatchObject({ asked: false });
    expect(await saved()).not.toContain("secret-key-one");
    expect(hook).not.toHaveBeenCalled();
  });
});
