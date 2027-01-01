import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hookRequest } from "./client.js";
import { AppServerRpcError } from "./codex-app-server.js";
import { CodexServerUnavailable, codexServers } from "./codex-servers.js";
import { handOff } from "./hand-off.js";
import { HandOffQueue } from "./hand-off-queue.js";
import { paneIdentity, snapshot, validateStartingTarget, validateTarget } from "./herdr.js";
import { availablePaneEvidence } from "./session-evidence.js";
import { resolveEffectiveStatus } from "./session-activity.js";
import * as protocol from "./protocol.js";
import { BridgeError, type Json, type Target } from "./protocol.js";
import { PromptDeliveries } from "./prompt-deliveries.js";
import { paneRoute, paneRouteOnce, type PaneRouteContext } from "./server-pane-routes.js";
import { setTerminalProvider, type TerminalProvider } from "./terminal.js";
import { noteTurn } from "./turn-records.js";

vi.mock("./client.js", () => ({ hookRequest: vi.fn() }));
vi.mock("./grants.js", () => ({ findGrant: vi.fn(), grantLabel: vi.fn() }));
vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn().mockResolvedValue(undefined) }));
vi.mock("./herdr.js", async original => ({ ...await original<typeof import("./herdr.js")>(),
  validateTarget: vi.fn(), validateStartingTarget: vi.fn(), snapshot: vi.fn(), paneIdentity: vi.fn() }));

const target: Target = { server: "default", workspace: "w1", tab: "w1:t1", pane: "w1:p1", source: "codex",
  session: "aaaaaaaa-1111-4111-8111-111111111111" };
const text = "Review the parser";
let pane: Json, restore: () => void, sequence = 0, deliveryId: string;
const prompt = vi.fn(), sendKeys = vi.fn(), expectDelivery = vi.fn();
const deliveries = { requireReservation: vi.fn(), expect: expectDelivery, queue: vi.fn(), status: vi.fn(() => ({ state: "unknown" })), sameMessage: vi.fn(() => true),
  delivered: vi.fn(), fail: vi.fn(), pending: vi.fn(() => false), awaitLate: vi.fn(async () => "pending"), failUnlessTaken: vi.fn(async () => false) };
const held = { approval: vi.fn(), terminalPrompt: vi.fn(), servedQuestion: vi.fn() };
const readScreen = vi.fn(async () => "");
const context = { agentHooks: { deliveries, ...held }, modelSwitcher: { assertAvailable() {} },
  settingsSwitcher: { assertAvailable() {} }, permissionModeSwitcher: { assertAvailable() {} }, sideQuestions: { assertAvailable() {} } } as unknown as PaneRouteContext;
const hand = (where = target) => handOff({ target: where, text }, { deliveryId });

beforeEach(() => {
  deliveryId = `codex-delivery-${++sequence}`;
  pane = { workspace_id: target.workspace, tab_id: target.tab, pane_id: target.pane,
    terminal_id: "terminal-1", agent: "codex", agent_status: "idle" };
  vi.mocked(validateTarget).mockImplementation(async () => ({ ...pane }));
  vi.mocked(snapshot).mockImplementation(async () => ({ panes: [{ ...pane }] }));
  vi.mocked(paneIdentity).mockResolvedValue(target.session);
  vi.spyOn(codexServers, "forTarget").mockReturnValue(undefined);
  prompt.mockResolvedValue(undefined);
  expectDelivery.mockResolvedValue("pending");
  deliveries.status.mockReturnValue({ state: "unknown" }); deliveries.sameMessage.mockReturnValue(true);
  restore = setTerminalProvider({ prompt, sendKeys, readScreen } as unknown as TerminalProvider);
  vi.mocked(hookRequest).mockImplementation(async (route, body) => {
    if (route !== "/v1/hand-off") return {};
    const result = await paneRoute(context, new URL("http://phren.local/v1/prompt"), body!, {} as never) as Json;
    // The durable outbox treats a transport-only composer queue as uncertain.
    const { state: _, ...reply } = result;
    return reply.queued ? { ...reply, queued: false, deliveryUncertain: true } : reply;
  });
});
afterEach(() => { restore(); vi.restoreAllMocks(); vi.resetAllMocks(); });

describe("first prompt across Hook restarts", () => {
  const { session: _session, ...place } = target;
  const starting = { ...place, starting: true, startingToken: "a".repeat(64) };
  let root: string, file: string;
  const restart = () => new PromptDeliveries(file, Date.now, async () => []);
  const send = (store: PromptDeliveries, destination: Json = starting, message = text) =>
    paneRoute({ ...context, agentHooks: { ...held, deliveries: store } as unknown as PaneRouteContext["agentHooks"] },
      new URL("http://phren.local/v1/prompt"), { target: destination, text: message, deliveryId }, {} as never);
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "first-prompt-"));
    file = path.join(root, "deliveries.json");
    vi.mocked(validateStartingTarget).mockResolvedValue({ ...pane });
    vi.mocked(snapshot).mockResolvedValue({ panes: [] });
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("recovers a write before session start and settles one submission under the new session", async () => {
    const initial = restart();
    let recovered!: PromptDeliveries;
    prompt.mockImplementationOnce(async () => {
      recovered = restart(); // Only the pre-write snapshot survives.
      throw new BridgeError(504, "reply lost");
    });
    await expect(send(initial)).rejects.toThrow("reply lost");
    expect(readFileSync(file, "utf8")).not.toContain(text);
    await expect(send(recovered)).resolves.toMatchObject({ replayed: true, state: "queued" });
    await expect(send(recovered, target, text + " ")).rejects.toMatchObject({ status: 409 });
    recovered.bindStarting(target, pane.terminal_id);
    await expect(send(recovered, target)).resolves.toMatchObject({ replayed: true, state: "queued" });
    await recovered.submitted(target, text);
    await recovered.flush();
    const settled = restart();
    expect(settled.status(deliveryId, target)).toEqual({ state: "delivered", session: target.session });
    await expect(send(settled)).resolves.toMatchObject({ replayed: true, delivered: true });
    await expect(send(settled, target)).resolves.toMatchObject({ replayed: true, delivered: true });
    expect(prompt).toHaveBeenCalledTimes(1);
  });

  it("rejects a changed captioned attachment before and after restart", async () => {
    const store = restart();
    const original = "Review this\n/tmp/a.png";
    void store.expect(target, original, 0, undefined, deliveryId);
    await store.submitted(target, "[Image #1] Review this");
    await store.flush();
    for (const current of [store, restart()]) {
      await expect(send(current, target, original)).resolves.toMatchObject({ delivered: true, replayed: true });
      await expect(send(current, target, "Review this\n/tmp/b.png")).rejects.toMatchObject({ status: 409 });
    }
    expect(prompt).not.toHaveBeenCalled();
  });

  it("sends once across a full disk and an established session restart", async () => {
    const store = restart();
    const write = vi.spyOn(protocol, "atomicInPrivateDir").mockRejectedValue(Object.assign(new Error("full"), { code: "ENOSPC" }));
    const failure = await send(store, target).catch(error => error);
    await store.flush();
    write.mockRestore();
    const retry = restart();
    prompt.mockImplementationOnce(() => retry.submitted(target, text));
    await send(retry, target);
    await retry.flush();
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(failure).toMatchObject({ status: 503, details: { promptNotSent: true } });
    expect(store.status(deliveryId, target).state).toBe("unknown");
  });

  it("does not promise a safe retry when the primary reservation lands after timeout", async () => {
    const store = restart(), atomic = protocol.atomicInPrivateDir;
    let release!: () => void, recovered: PromptDeliveries | undefined;
    const stall = new Promise<void>(resolve => { release = resolve; });
    const deadline = setTimeout(release, 6000);
    const write = vi.spyOn(protocol, "atomicInPrivateDir").mockImplementation(async (name, ...args) => {
      if (name === file) await stall;
      await atomic(name, ...args);
      if (name === file) recovered ??= restart();
    });
    let failure;
    try { failure = await send(store).catch(error => error); }
    finally { clearTimeout(deadline); release(); await store.flush(); write.mockRestore(); }
    expect(recovered!.status(deliveryId, target).state).toBe("queued");
    expect(prompt).not.toHaveBeenCalled();
    expect(failure).toMatchObject({ status: 503, message: expect.stringMatching(/unknown whether/i) });
    expect(failure.details?.promptNotSent).toBeUndefined();
  });

  it("can retry after a restart during a stalled auxiliary reservation write", async () => {
    const store = restart(), atomic = protocol.atomicInPrivateDir;
    let release!: () => void;
    const stall = new Promise<void>(resolve => { release = resolve; });
    let recovered!: PromptDeliveries;
    const deadline = setTimeout(release, 6000);
    const write = vi.spyOn(protocol, "atomicInPrivateDir").mockImplementation(async (name, ...args) => {
      if (name !== file) await stall;
      await atomic(name, ...args);
    });
    try {
      await expect(send(store)).rejects.toMatchObject({ status: 503, details: { promptNotSent: true } });
      expect(prompt).not.toHaveBeenCalled();
      recovered = restart();
      expect(recovered.status(deliveryId, target).state).toBe("unknown");
    } finally {
      clearTimeout(deadline);
      release();
      await store.flush();
      write.mockRestore();
    }
    await send(recovered);
    await recovered.flush();
    expect(prompt).toHaveBeenCalledTimes(1);
  });

  it("refuses to type when the reservation cannot be saved", async () => {
    const store = restart();
    await mkdir(file);
    await expect(send(store)).rejects.toMatchObject({ status: 503, details: { promptNotSent: true } });
    expect(prompt).not.toHaveBeenCalled();
    expect(store.status(deliveryId, target).state).toBe("unknown");
  });

  it("returns a definite refusal even when saving the cancellation stalls", async () => {
    const store = restart();
    let release!: () => void;
    const stalled = new Promise<void>(resolve => { release = resolve; });
    prompt.mockImplementationOnce(async () => {
      vi.spyOn(store, "flush").mockReturnValue(stalled);
      throw new BridgeError(409, "refused", { promptNotSent: true });
    });
    const fallback = vi.fn(release);
    const deadline = setTimeout(fallback, 5000);
    try {
      await expect(send(store)).rejects.toThrow("refused");
      expect(fallback).not.toHaveBeenCalled();
    } finally {
      clearTimeout(deadline);
      release();
      vi.restoreAllMocks();
      await store.flush();
    }
  });

  it("allows one retry after a definite refusal and one after a recorded failure", async () => {
    prompt.mockRejectedValueOnce(new BridgeError(409, "refused", { promptNotSent: true }));
    await expect(send(restart())).rejects.toThrow("refused");
    const store = restart();
    await Promise.all([send(store), send(store)]);
    expect(prompt).toHaveBeenCalledTimes(2);
    await store.observe(target.server, []);
    await store.flush();
    const retry = restart();
    expect(retry.status(deliveryId, target).state).toBe("failed");
    await Promise.all([send(retry), send(retry)]);
    await retry.flush();
    expect(prompt).toHaveBeenCalledTimes(3);
    expect(restart().status(deliveryId, target).state).toBe("queued");
  });
});

describe("hand-off submission confirmation", () => {
  it.each(["idle", "working"])("does not call an accepted paste into a %s Codex pane delivered", async status => {
    pane.agent_status = status;
    expect(await hand()).toEqual({ ok: false, delivered: false, deliveryUncertain: true, target });
    // The same id replays the uncertain result, even if the turn is observed
    // later. No second paste, submit key or automatic retry is safe here.
    expectDelivery.mockResolvedValue("delivered");
    expect(await hand()).toMatchObject({ delivered: false, deliveryUncertain: true });
    expect(prompt).toHaveBeenCalledExactlyOnceWith(target.server, target.pane, text);
    expect(expectDelivery).toHaveBeenCalledExactlyOnceWith(target, text, status === "working" ? 300 : 1_500, expect.any(AbortSignal), deliveryId, "terminal-1");
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("confirms the receiving conversation's submission hook", async () => {
    expectDelivery.mockResolvedValue("delivered");
    expect(await hand()).toEqual({ ok: true, delivered: true, target });
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("confirms an owned Codex server's message by Codex's UserPromptSubmit, without typing", async () => {
    const owned = { threadId: target.session } as NonNullable<ReturnType<typeof codexServers.forTarget>>;
    vi.mocked(codexServers.forTarget).mockReturnValue(owned);
    vi.spyOn(codexServers, "send").mockResolvedValue({ turnId: "turn-1" });
    expectDelivery.mockResolvedValue("delivered");
    expect(await hand()).toEqual({ ok: true, delivered: true, target });
    expect(codexServers.send).toHaveBeenCalledExactlyOnceWith(owned, text);
    expect(expectDelivery).toHaveBeenCalledExactlyOnceWith(target, text, 4_000, expect.any(AbortSignal), deliveryId, "terminal-1");
    expect(prompt).not.toHaveBeenCalled();
  });

  it("answers an owned Codex server's message queued until its model takes it, not delivered on the turn id", async () => {
    // Codex 0.160 merges text sent during a turn into it and runs
    // UserPromptSubmit only at the model's next step, after the running tool call.
    const owned = { threadId: target.session, activeTurn: "turn-9" } as NonNullable<ReturnType<typeof codexServers.forTarget>>;
    vi.mocked(codexServers.forTarget).mockReturnValue(owned);
    vi.spyOn(codexServers, "send").mockResolvedValue({ turnId: "turn-9" });
    const send = () => paneRoute(context, new URL("http://phren.local/v1/prompt"), { target, text, deliveryId }, {} as never);
    expect(await send()).toEqual({ ok: true, queued: true, state: "queued", turnId: "turn-9" });
    expect(expectDelivery).toHaveBeenCalledExactlyOnceWith(target, text, 300, expect.any(AbortSignal), deliveryId, "terminal-1");
    expect(deliveries.queue).toHaveBeenCalledExactlyOnceWith(deliveryId, target);
  });

  it("keeps a lost app-server acknowledgement uncertain without a terminal fallback", async () => {
    vi.mocked(codexServers.forTarget).mockReturnValue({ threadId: target.session } as NonNullable<ReturnType<typeof codexServers.forTarget>>);
    vi.spyOn(codexServers, "prompt").mockRejectedValue(new Error("reply lost"));
    expect(await hand()).toMatchObject({ delivered: false, deliveryUncertain: true });
    await hand();
    expect(codexServers.prompt).toHaveBeenCalledTimes(1);
    expect(prompt).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("does not confirm the paste fallback when an owned server is unavailable", async () => {
    vi.mocked(codexServers.forTarget).mockReturnValue({ threadId: target.session } as NonNullable<ReturnType<typeof codexServers.forTarget>>);
    vi.spyOn(codexServers, "prompt").mockRejectedValue(new CodexServerUnavailable("offline"));
    expect(await hand()).toMatchObject({ delivered: false, deliveryUncertain: true });
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("keeps a failed post-paste identity check uncertain", async () => {
    vi.mocked(snapshot).mockRejectedValue(new Error("snapshot unavailable"));
    expect(await hand()).toMatchObject({ delivered: false, deliveryUncertain: true });
    expect(prompt).toHaveBeenCalledTimes(1);
  });

  it("does not retry a transport failure that may have written text", async () => {
    prompt.mockRejectedValue(new BridgeError(502, "reply lost"));
    await expect(hand()).rejects.toThrow("reply lost");
    await expect(hand()).rejects.toThrow("reply lost");
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(sendKeys).not.toHaveBeenCalled();
  });
});

describe("a prompt the terminal refused", () => {
  const send = () => paneRoute(context, new URL("http://phren.local/v1/prompt"), { target, text, deliveryId }, {} as never);
  it("drops its delivery record when Herdr refused it, so it holds nothing", async () => {
    prompt.mockRejectedValue(new BridgeError(409, "Herdr: pane w1:p1 is not an agent", { herdrCode: "agent_not_found" }));
    await expect(send()).rejects.toMatchObject({ status: 409 });
    expect(expectDelivery.mock.calls.map(call => (call[3] as AbortSignal).aborted)).toEqual([true]);
  });
});

describe("a Claude setup dialog hidden by the terminal status", () => {
  const claude = { ...target, source: "claude" as const };
  beforeEach(() => {
    pane.agent = "claude";
    readScreen.mockResolvedValue("Setup\nEnter to confirm · Esc to cancel");
  });
  it.each(["idle", "done"])("refuses phone and queued messages while %s and publishes the dialog immediately", async status => {
    pane.agent_status = status;
    const send = (hookQueued: boolean) => paneRouteOnce(context, new URL("http://localhost/v1/prompt"),
      { target: claude, text, deliveryId, hookQueued }, {} as never, () => {});
    await expect(send(false)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/dialog/i) });
    expect(resolveEffectiveStatus(availablePaneEvidence(target.server, pane, target.session))).toBe("blocked");
    await expect(send(true)).rejects.toMatchObject({ status: 409, details: { code: "hand-off-busy" } });
    expect(prompt).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
    expect(expectDelivery).not.toHaveBeenCalled();
    readScreen.mockResolvedValue("────\n❯ \n────");
    expectDelivery.mockResolvedValue("delivered");
    expect(await send(true)).toMatchObject({ delivered: true });
    expect(resolveEffectiveStatus(availablePaneEvidence(target.server, pane, target.session))).toBe(status);
  });

  it("sends Escape only while the dialog is still on screen", async () => {
    const agentHooks = { ...context.agentHooks, servedKeys: async () => false, menuOpen: () => false,
      cancelHeldQuestion: () => false, answerReleasedQuestion: async () => false, dialogAnswerKeys: () => ["Escape"],
      promptAnswered() {}, clearTerminalPrompt() {}, releaseChoice() {}, menuClosed() {} };
    const escape = () => paneRouteOnce({ ...context, agentHooks: agentHooks as never }, new URL("http://localhost/v1/keys"),
      { target: claude, keys: ["Escape"] }, {} as never, () => {});
    expect(await escape()).toEqual({ ok: true });
    readScreen.mockResolvedValue("────\n❯ \n────");
    await expect(escape()).rejects.toMatchObject({ status: 409 });
    expect(sendKeys).toHaveBeenCalledExactlyOnceWith(target.server, target.pane, ["esc"]);
  });
});

describe("an idle Claude pane that turned working after the paste", () => {
  it("waits for its hook instead of pressing Enter again, and answers delivered when it comes", async () => {
    const claude = { ...target, source: "claude" as const };
    pane.agent = "claude";
    vi.mocked(snapshot).mockImplementation(async () => ({ panes: [{ ...pane, agent_status: "working" }] }));
    deliveries.awaitLate.mockResolvedValue("delivered");
    expect(await paneRoute(context, new URL("http://phren.local/v1/prompt"), { target: claude, text, deliveryId }, {} as never))
      .toEqual({ ok: true, delivered: true, state: "delivered" });
    expect(sendKeys).not.toHaveBeenCalled();
  });
});

describe("a hand-off to a Claude lead waiting on its background agents", () => {
  // Live: in "Waiting for 1 background agent to finish" Herdr reads the lead working, and pasted text plus
  // Enter submits at once. The Hook answered every hand-off "busy" until the agents ended, over an hour.
  const claude = { ...target, source: "claude" as const }, turn = { terminal: "terminal-1", source: "claude" as const, session: target.session };
  const send = () => paneRoute(context, new URL("http://phren.local/v1/prompt"), { target: claude, text, deliveryId, hookQueued: true }, {} as never);
  let bridge: string;
  beforeEach(async () => { bridge = await mkdtemp(path.join(tmpdir(), "phren-background-")); vi.stubEnv("PHREN_BRIDGE_HOME", bridge); pane.agent = "claude"; pane.agent_status = "working";
    readScreen.mockResolvedValue("✻ Waiting for 1 background agent to finish\n❯ "); });
  afterEach(async () => { vi.unstubAllEnvs(); await rm(bridge, { recursive: true, force: true }); });

  it("is typed once its turn ended with background work, and confirmed by its hook", async () => {
    await noteTurn("default", target.pane, { event: "UserPromptSubmit", ...turn });
    await expect(send()).rejects.toMatchObject({ details: { code: "hand-off-busy" } });
    expect(prompt).not.toHaveBeenCalled();
    await noteTurn("default", target.pane, { event: "Stop", ...turn, background: 1 });
    expectDelivery.mockResolvedValue("delivered");
    expect(await send()).toEqual({ ok: true, delivered: true, state: "delivered" });
    expect(prompt).toHaveBeenCalledExactlyOnceWith(target.server, target.pane, text);
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("stays busy while that lead may have a dialog open: one the Hook holds, or one on its screen", async () => {
    // A background agent's finish starts a turn with no UserPromptSubmit; Enter would answer its dialog.
    await noteTurn("default", target.pane, { event: "UserPromptSubmit", ...turn });
    await noteTurn("default", target.pane, { event: "Stop", ...turn, background: 1 });
    held.approval.mockReturnValueOnce({ tool: "Bash" });
    await expect(send()).rejects.toMatchObject({ details: { code: "hand-off-busy" } });
    readScreen.mockResolvedValue(" Ready to code?\n ❯ 1. Yes, proceed\n   2. No, keep planning\n\n Esc to cancel");
    await expect(send()).rejects.toMatchObject({ details: { code: "hand-off-busy" } });
    expect(prompt).not.toHaveBeenCalled();
  });

  it("is typed into a working Claude's own queue as a hand-off, but not over a dialog", async () => {
    await noteTurn("default", target.pane, { event: "UserPromptSubmit", ...turn });
    const handOff = () => paneRouteOnce(context, new URL("http://phren.local/v1/prompt"), { target: claude, text, deliveryId, hookQueued: true }, {} as never, () => {}, {}, undefined, true);
    readScreen.mockResolvedValue(" Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel · Tab to amend");
    await expect(handOff()).rejects.toMatchObject({ details: { code: "hand-off-busy" } });
    expect(prompt).not.toHaveBeenCalled();
    readScreen.mockResolvedValue("✻ Working…\n────\n❯ \n────");
    await handOff();
    expect(prompt).toHaveBeenCalledExactlyOnceWith(target.server, target.pane, text, undefined, "Enter");
  });

  it("says at once that Enter was lost when the text stays in a working Claude's input box", async () => {
    await noteTurn("default", target.pane, { event: "UserPromptSubmit", ...turn });
    const handOff = () => paneRouteOnce(context, new URL("http://phren.local/v1/prompt"), { target: claude, text, deliveryId, hookQueued: true }, {} as never, () => {}, {}, undefined, true);
    readScreen.mockResolvedValue("✻ Working…\n────\n❯ \n────");
    prompt.mockImplementationOnce(async () => { readScreen.mockResolvedValue(`✻ Working…\n────\n❯ ${text}\n────`); });
    deliveries.failUnlessTaken.mockResolvedValueOnce(false);
    expect(await handOff()).toMatchObject({ unsubmitted: true });
    expect(deliveries.failUnlessTaken).toHaveBeenCalledExactlyOnceWith(deliveryId, claude, expect.stringMatching(/Enter did not submit/));
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("stays busy for a working lead whose last Stop left nothing running", async () => {
    await noteTurn("default", target.pane, { event: "UserPromptSubmit", ...turn });
    await noteTurn("default", target.pane, { event: "Stop", ...turn });
    await expect(send()).rejects.toMatchObject({ details: { code: "hand-off-busy" } });
    expect(prompt).not.toHaveBeenCalled();
  });
});

describe("a hand-off that repeats a Claude pane's own prompt suggestion", () => {
  // Live: Claude draws its guess at the owner's next message dim in the empty input box. Read as plain
  // text it looks like an unsent owner message (Enter does not submit it), and a conductor relayed
  // three such guesses to their panes by hand-off as the owner's words.
  const claude = { ...target, source: "claude" as const };
  const suggested = readFileSync(new URL("./fixtures/claude/2.1.284/next-suggestion-herdr.ansi", import.meta.url), "utf8");
  const send = (words: string, hookQueued = true) => paneRoute(context, new URL("http://phren.local/v1/prompt"), { target: claude, text: words, deliveryId: `${deliveryId}-${++sequence}`, ...(hookQueued ? { hookQueued } : {}) }, {} as never);
  beforeEach(() => { pane.agent = "claude"; readScreen.mockResolvedValue(suggested); expectDelivery.mockResolvedValue("delivered"); });

  it("is refused before anything is typed", async () => {
    await expect(send("merged 313 and 314")).rejects.toMatchObject({ status: 409, details: { code: "prompt-suggestion" } });
    await expect(send("  merged 313   and 314 ")).rejects.toMatchObject({ details: { code: "prompt-suggestion" } });
    await expect(send("[voice] merged 313 and 314")).rejects.toMatchObject({ details: { code: "prompt-suggestion" } });
    expect(prompt).not.toHaveBeenCalled();
    expect(expectDelivery).not.toHaveBeenCalled();
  });

  it("is refused for a narrow pane's cut suggestion, as a screen read shows it", async () => {
    readScreen.mockResolvedValue(readFileSync(new URL("./fixtures/claude/2.1.284/narrow-truncated-tmux.ansi", import.meta.url), "utf8"));
    await expect(send("no, skip …")).rejects.toMatchObject({ details: { code: "prompt-suggestion" } });
    await expect(send("no, skip")).rejects.toMatchObject({ details: { code: "prompt-suggestion" } });
    // Longer words that only start the same way are the sender's own.
    expect(await send("no, skip the release")).toMatchObject({ delivered: true });
  });

  it("does not stop other words, a phone message, or a pane whose screen cannot be read", async () => {
    expect(await send("check the release notes")).toMatchObject({ delivered: true });
    // Case can tell file and branch names apart, so other casing is other words.
    expect(await send("Merged 313 and 314")).toMatchObject({ delivered: true });
    // The owner choosing the suggestion on the phone sends it as their own message.
    expect(await send("merged 313 and 314", false)).toMatchObject({ delivered: true });
    readScreen.mockRejectedValue(new Error("unreadable"));
    expect(await send("merged 313 and 314")).toMatchObject({ delivered: true });
    expect(prompt).toHaveBeenCalledTimes(4);
  });
});

describe("a queued message its own hook takes during the identity probe", () => {
  const send = () => paneRoute(context, new URL("http://phren.local/v1/prompt"), { target, text, deliveryId }, {} as never);

  it("is answered delivered, by its delivery id", async () => {
    // Unknown when the send arrives; taken while the Hook probes the pane.
    deliveries.status.mockReturnValueOnce({ state: "unknown" }).mockReturnValue({ state: "delivered" });
    expect(await send()).toEqual({ ok: true, delivered: true, state: "delivered" });
    expect(deliveries.status).toHaveBeenCalledWith(deliveryId, target);
    expect(deliveries.queue).not.toHaveBeenCalled();
  });

  it("is otherwise queued under its id", async () => {
    expect(await send()).toEqual({ ok: true, queued: true, state: "queued" });
    expect(deliveries.queue).toHaveBeenCalledExactlyOnceWith(deliveryId, target);
  });

  it("is still queued, and marked uncertain for older phones, when the identity probe fails", async () => {
    vi.mocked(paneIdentity).mockResolvedValue(undefined);
    expect(await send()).toEqual({ ok: true, deliveryUncertain: true, state: "queued" });
    expect(deliveries.queue).toHaveBeenCalledExactlyOnceWith(deliveryId, target);
  });
});

describe("a retried phone message, by its delivery id", () => {
  const send = (extra: Json = {}) => paneRoute(context, new URL("http://phren.local/v1/prompt"), { target, text, deliveryId, ...extra }, {} as never);

  it("answers a queued or delivered one with its state now and types nothing, even after a Hook restart", async () => {
    deliveries.status.mockReturnValue({ state: "queued" });
    expect(await send()).toEqual({ ok: true, queued: true, state: "queued", replayed: true });
    deliveries.status.mockReturnValue({ state: "delivered" });
    expect(await send()).toEqual({ ok: true, delivered: true, state: "delivered", replayed: true });
    expect(prompt).not.toHaveBeenCalled();
  });

  it("types a failed one again under the same id", async () => {
    expect(await send()).toEqual({ ok: true, queued: true, state: "queued" });
    deliveries.status.mockReturnValueOnce({ state: "failed", reason: "The agent finished its turn without taking the message." });
    expect(await send()).toEqual({ ok: true, queued: true, state: "queued" });
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(expectDelivery.mock.calls.map(call => call[4])).toEqual([deliveryId, deliveryId]);
  });

  it("refuses the id for other words", async () => {
    deliveries.status.mockReturnValue({ state: "queued" });
    deliveries.sameMessage.mockReturnValue(false);
    await expect(send({ text: "Something else" })).rejects.toMatchObject({ status: 409 });
    expect(prompt).not.toHaveBeenCalled();
  });
});

describe("startup hand-off", () => {
  const notReady = () => new BridgeError(409, "Herdr: agent w1:p1 is not an active named agent", { herdrCode: "agent_not_ready" });

  it("waits for a fresh Claude session to become a named agent, then submits once", async () => {
    const claude = { ...target, source: "claude" as const };
    pane.agent = "claude";
    prompt.mockRejectedValueOnce(notReady()).mockRejectedValueOnce(notReady()).mockResolvedValue(undefined);
    expectDelivery.mockResolvedValue("delivered");
    expect(await hand(claude)).toEqual({ ok: true, delivered: true, target: claude });
    expect(prompt).toHaveBeenCalledTimes(3);
    expect(vi.mocked(validateTarget).mock.calls).toEqual([[claude, false, true], [claude, true, true], [claude, true, true]]);
    // Refused attempts must not consume the successful attempt's hook.
    expect(expectDelivery.mock.calls.map(call => (call[3] as AbortSignal).aborted)).toEqual([true, true, false]);
    await hand(claude);
    expect(prompt).toHaveBeenCalledTimes(3);
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("keeps an accepted but unconfirmed retry uncertain, with no more writes", async () => {
    prompt.mockRejectedValueOnce(notReady()).mockResolvedValue(undefined);
    expect(await hand()).toMatchObject({ delivered: false, deliveryUncertain: true });
    await hand();
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it.each(["conversation", "input screen", "terminal", "reservation"])("stops when the %s changes during startup", async change => {
    prompt.mockRejectedValueOnce(notReady());
    const refused = new BridgeError(409, `Changed ${change}`);
    if (change === "terminal") {
      vi.mocked(validateTarget).mockResolvedValueOnce({ ...pane }).mockResolvedValueOnce({ ...pane, terminal_id: "new-terminal" });
    } else if (change === "reservation") {
      const available = vi.spyOn(context.modelSwitcher, "assertAvailable");
      available.mockImplementationOnce(() => {}).mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw refused; });
    } else vi.mocked(validateTarget).mockResolvedValueOnce({ ...pane }).mockRejectedValueOnce(refused);
    await expect(hand()).rejects.toMatchObject({ status: 409 });
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("retains the delivery guard after an ambiguous write and never retries it", async () => {
    prompt.mockRejectedValueOnce(notReady()).mockRejectedValue(new BridgeError(504, "reply lost"));
    await expect(hand()).rejects.toThrow("reply lost");
    await expect(hand()).rejects.toThrow("reply lost");
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(expectDelivery.mock.calls.map(call => (call[3] as AbortSignal).aborted)).toEqual([true, false]);
  });

  it("also revalidates a transcript-less starting target before retrying", async () => {
    const { session: _session, ...place } = target;
    const starting = { ...place, starting: true, startingToken: "a".repeat(64) };
    vi.mocked(validateStartingTarget).mockResolvedValueOnce({ ...pane })
      .mockRejectedValueOnce(new BridgeError(409, "The starting agent changed"));
    prompt.mockRejectedValueOnce(notReady());
    await expect(paneRoute(context, new URL("http://phren.local/v1/prompt"), { target: starting, text }, {} as never))
      .rejects.toMatchObject({ status: 409 });
    expect(validateStartingTarget).toHaveBeenCalledTimes(2);
    expect(prompt).toHaveBeenCalledTimes(1);
  });
});

vi.mock("./terminal.js", async original => ({ ...await original<object>(), terminalPaneFromEnv: async () => undefined }));

describe("hand-offs during an active Codex turn", () => {
  const send = () => paneRouteOnce(context, new URL("http://phren.local/v1/prompt"),
    { target, text, deliveryId, hookQueued: true }, {} as never, () => {}, {}, undefined, true);
  beforeEach(() => { pane.agent_status = "working"; });

  const queueFor = (root: string) => new HandOffQueue({ root, validate: async () => pane, ready: async () => true,
    send: async (target, text, deliveryId, typing) => await paneRouteOnce(context, new URL("http://phren.local/v1/prompt"),
      { target, text, deliveryId, hookQueued: true }, {} as never, typing, {}, undefined, true) as Json });

  it.each(["refused steer", "final validation"])("retries an unsent automatic report after %s", async condition => {
    const root = await mkdtemp(path.join(tmpdir(), "report-queue-"));
    try {
      const queue = queueFor(root), id = `pr-${"a".repeat(40)}`;
      readScreen.mockResolvedValue("Working (esc to interrupt)\n›\nTab to queue message");
      const steer = vi.spyOn(codexServers, "steerActive").mockResolvedValue({ turnId: "working-2" });
      if (condition === "refused steer") {
        vi.mocked(codexServers.forTarget).mockReturnValue({ threadId: target.session, activeTurn: "working-1" } as never);
        steer.mockRejectedValueOnce(new AppServerRpcError(-32600, "turn ended", "turn/steer"));
      } else {
        vi.mocked(validateTarget).mockResolvedValueOnce({ ...pane }).mockRejectedValueOnce(new Error("temporary read failure"));
      }
      expectDelivery.mockResolvedValue("delivered");
      expect(await queue.enqueue({ deliveryId: id, target, text })).toMatchObject({ queued: true, state: "queued" });
      expect(expectDelivery.mock.calls[0][3].aborted).toBe(true);
      expect(prompt).not.toHaveBeenCalled();
      if (condition === "refused steer") {
        vi.mocked(codexServers.forTarget).mockReturnValue({ threadId: target.session, activeTurn: "working-2" } as never);
      }
      await queue.tick(); await queue.tick();
      expect(steer).toHaveBeenCalledTimes(condition === "refused steer" ? 2 : 0);
      expect(prompt).toHaveBeenCalledTimes(condition === "final validation" ? 1 : 0);
      expect(await queue.status(id, target)).toMatchObject({ delivered: true, state: "delivered" });
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it.each([
    ["notice draft", `handoff-notice-${"a".repeat(40)}`],
    ["dispatch draft", `notice-${"b".repeat(32)}`],
    ["report draft", `pr-${"c".repeat(40)}`],
    ["approval", "ordinary-approval"],
    ["notice approval", `handoff-notice-${"d".repeat(40)}`],
    ["screen read", "ordinary-screen"],
    ["turn id", "ordinary-turn"],
  ])("keeps a hand-off queued through a temporary obstruction (%s)", async (condition, id) => {
    const root = await mkdtemp(path.join(tmpdir(), "steer-queue-"));
    try {
      const queue = queueFor(root);
      const ready = "Working (esc to interrupt)\n›\nTab to queue message";
      readScreen.mockResolvedValue(ready);
      if (condition.endsWith("draft")) readScreen.mockResolvedValue(ready.replace("›", "› local draft"));
      if (condition.endsWith("approval")) held.approval.mockReturnValue({});
      if (condition === "screen read") readScreen.mockRejectedValue(new Error("transient"));
      if (condition === "turn id") vi.mocked(codexServers.forTarget).mockReturnValue({ threadId: target.session } as never);
      expect(await queue.enqueue({ deliveryId: id, target, text })).toMatchObject({ queued: true, state: "queued" });
      if (condition === "report draft") pane.agent_status = "idle";
      await queue.tick();
      expect(prompt).not.toHaveBeenCalled();
      expect(expectDelivery).not.toHaveBeenCalled();
      readScreen.mockResolvedValue(ready);
      held.approval.mockReturnValue(undefined);
      vi.mocked(codexServers.forTarget).mockReturnValue(undefined);
      expectDelivery.mockResolvedValue("delivered");
      await queue.tick(); await queue.tick();
      expect(prompt).toHaveBeenCalledExactlyOnceWith(target.server, target.pane, text);
      expect(await queue.status(id, target)).toMatchObject({ delivered: true, state: "delivered" });
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it("steers only the addressed thread and active turn, then waits for submission", async () => {
    const owned = { threadId: target.session, activeTurn: "working-1" } as never;
    vi.mocked(codexServers.forTarget).mockReturnValue(owned);
    const steer = vi.spyOn(codexServers, "steerActive").mockResolvedValue({ turnId: "working-1" });
    expect(await send()).toMatchObject({ queued: true, turnId: "working-1" });
    expect(steer).toHaveBeenCalledExactlyOnceWith(owned, target.session, "working-1", text);
    expect(prompt).not.toHaveBeenCalled();
  });
  it("reports a missing turn id without pasting", async () => {
    vi.mocked(codexServers.forTarget).mockReturnValue({ threadId: target.session } as never);
    await expect(send()).rejects.toThrow(/active turn id/i);
    expect(prompt).not.toHaveBeenCalled();
  });
  it("refuses to append a hand-off to a draft", async () => {
    readScreen.mockResolvedValue("Working (esc to interrupt)\n› unfinished text\nTab to queue message");
    await expect(send()).rejects.toMatchObject({ status: 409, details: { code: "terminal-draft" } });
    expect(prompt).not.toHaveBeenCalled();
  });
  it("checks the terminal again if its conversation changes during the screen read", async () => {
    readScreen.mockImplementationOnce(async () => {
      pane.terminal_id = "new-terminal";
      return "Working (esc to interrupt)\n›\nTab to queue message";
    });
    await expect(send()).rejects.toMatchObject({ status: 409 });
    expect(prompt).not.toHaveBeenCalled();
  });
  it("allows a dim placeholder and steers via Enter after the terminal check", async () => {
    readScreen.mockResolvedValue("Working (esc to interrupt)\n› \x1b[2mAsk Codex to do anything\x1b[0m\nTab to queue message");
    expectDelivery.mockResolvedValue("delivered");
    expect(await send()).toMatchObject({ delivered: true });
    expect(prompt).toHaveBeenCalledExactlyOnceWith(target.server, target.pane, text);
    expect(sendKeys).not.toHaveBeenCalled();
  });
  it("reports an unreadable composer without typing", async () => {
    readScreen.mockRejectedValue(new Error("unavailable"));
    await expect(send()).rejects.toThrow(/composer/i);
    expect(prompt).not.toHaveBeenCalled();
  });
});
