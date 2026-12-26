import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { hookRequest } from "../bridge/client.js";
import { hookPeers, peerRequest } from "../bridge/peers.js";
import { lookupCommand } from "../cli-registry.js";
import { createToolGate, type BuiltTool, type ToolHandler } from "../mcp/profile.js";
import { register } from "./dispatch.js";

vi.mock("../bridge/client.js", () => ({ hookRequest: vi.fn() }));
vi.mock("../bridge/peers.js", () => ({ hookPeers: vi.fn(), peerRequest: vi.fn() }));
const brief = { computer: "Desk", project: "phren", harness: "codex", label: "Checks", prompt: "Run checks" };
const session = "aaaaaaaa-1111-4111-8111-111111111111";
const target = { server: "default", workspace: "w1", tab: "t1", pane: "p1", source: "codex", session };
const overview = { groups: [{ id: "w1", children: [{ id: "t1", target }] }] };

describe("dispatch entry points", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); });
  it.each(["core", "full"] as const)("stops a session through the %s MCP profile", async profile => {
    const exposed = new Map<string, ToolHandler>();
    const gate = createToolGate({ profile, register: (name, _config, handler) => exposed.set(name, handler) });
    register({ registerTool: gate.registerTool } as unknown as McpServer); gate.finish();
    vi.mocked(hookRequest).mockResolvedValue({ closed: true });
    const tool = exposed.get(profile === "full" ? "stop_session" : "phren_admin")!;
    await tool({ session, ...(profile === "core" ? { action: "stop_session" } : {}) });
    expect(hookRequest).toHaveBeenCalledWith("/v1/sessions/stop", { session }, undefined, 30_000);
  });

  it("does not treat an unconfirmed dispatch stop as success", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.mocked(hookRequest).mockResolvedValue({ pending: true });
    const context = { phrenPath: () => "unused", profile: () => "unused" };
    expect(await lookupCommand("dispatch")!.run(["stop", "--dispatch", session], context)).toBe(1);
    expect(hookRequest).toHaveBeenCalledWith("/v1/sessions/stop", { dispatch: session }, undefined, 30_000);
  });

  it.each(["core", "full"] as const)("dispatches an issue through the %s MCP profile", async profile => {
    const exposed = new Map<string, BuiltTool>();
    const gate = createToolGate({ profile, register: (name, config, handler) => exposed.set(name, { name, config, handler }) });
    register({ registerTool: gate.registerTool } as unknown as McpServer); gate.finish();
    vi.mocked(hookRequest).mockResolvedValue({ ok: true, computer: "Desk", state: "accepted" });
    const tool = exposed.get(profile === "full" ? "dispatch" : "phren_admin")!;
    const issue = { repo: "github.com/example/widgets", number: 42 };
    const input = { ...brief, issue: "github.com/example/widgets#42", ...(profile === "core" ? { action: "dispatch" } : {}) };
    const result = await tool.handler((tool.config.inputSchema as z.ZodObject).parse(input));
    expect(JSON.parse((result as { content: { text: string }[] }).content[0].text).ok).toBe(true);
    expect(hookRequest).toHaveBeenCalledWith("/v1/dispatch", { ...brief, issue }, undefined, 180_000);
  });

  it.each(["core", "full"] as const)("always identifies move_session as an agent call in the %s profile", async profile => {
    const exposed = new Map<string, ToolHandler>();
    const gate = createToolGate({ profile, register: (name, _config, handler) => exposed.set(name, handler) });
    register({ registerTool: gate.registerTool } as unknown as McpServer); gate.finish();
    vi.mocked(hookRequest).mockRejectedValue(new Error("Only the owner can move the conductor."));
    const input = { target, harness: "claude", wait: false, ...(profile === "core" ? { action: "move_session" } : {}) };
    const result = await exposed.get(profile === "full" ? "move_session" : "phren_admin")!(input);
    expect(hookRequest).toHaveBeenCalledWith("/v1/sessions/move", { target, to: { harness: "claude" }, origin: "agent" });
    expect(JSON.parse((result as { content: { text: string }[] }).content[0].text)).toMatchObject({ ok: false, error: "Only the owner can move the conductor." });
  });

  it.each(["core", "full"] as const)("adds and resolves owner work through the %s MCP profile", async profile => {
    const exposed = new Map<string, ToolHandler>();
    const gate = createToolGate({ profile, register: (name, _config, handler) => exposed.set(name, handler) });
    register({ registerTool: gate.registerTool } as unknown as McpServer); gate.finish();
    vi.mocked(hookRequest).mockResolvedValue({ ok: true });
    const call = (operation: string, rest: object) => exposed.get(profile === "full" ? "owner_inbox" : "phren_admin")!({ operation, ...rest, ...(profile === "core" ? { action: "owner_inbox" } : {}) });
    const refused = await call("add", { title: "Restart the router" });
    expect(JSON.parse((refused as { content: { text: string }[] }).content[0].text)).toMatchObject({ ok: false, error: expect.stringContaining("one-tap action") });
    expect(hookRequest).not.toHaveBeenCalled();
    const advice = { recommendation: "Restart it: nothing uses it now.", suggest: { kind: "reply", label: "Restart", text: "Yes, restart it.", session } };
    await call("add", { title: "Restart the router", ...advice });
    expect(hookRequest).toHaveBeenLastCalledWith("/v1/owner-inbox?issues=1&rules=1", { action: "add", title: "Restart the router", ...advice });
    await call("add", { title: "Rotate the deploy key", issue: "github.com/alaarab/phren#42", ...advice });
    expect(hookRequest).toHaveBeenLastCalledWith("/v1/owner-inbox?issues=1&rules=1", { action: "add", title: "Rotate the deploy key", issue: "github.com/alaarab/phren#42", ...advice });
    await call("resolve", { id: session });
    expect(hookRequest).toHaveBeenLastCalledWith("/v1/owner-inbox?issues=1&rules=1", { action: "resolve", id: session });
    // The reader flag is a query parameter: a Hook from before the field
    // existed parses every one of these bodies with a strict schema.
    for (const [, body] of vi.mocked(hookRequest).mock.calls.filter(([route]) => route.startsWith("/v1/owner-inbox"))) {
      expect("issues" in (body as object)).toBe(false);
    }
  });

  it("routes the inbox CLI and preserves dispatch's keep-open option", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.mocked(hookRequest).mockResolvedValue({ ok: true });
    const context = { phrenPath: () => "unused", profile: () => "unused" };
    // An item without advice or a button is taken, with a warning: a script may be sending an alarm.
    const warned = vi.spyOn(console, "error").mockImplementation(() => {});
    await lookupCommand("owner-inbox")!.run(["add", "Rotate the deploy key"], context);
    expect(hookRequest).toHaveBeenLastCalledWith("/v1/owner-inbox?issues=1&rules=1", { action: "add", title: "Rotate the deploy key" });
    expect(warned).toHaveBeenCalledWith(expect.stringMatching(/incomplete/));
    warned.mockRestore();
    await lookupCommand("owner-inbox")!.run(["add", "Rotate the deploy key", "--issue", "github.com/alaarab/phren#42", "--recommend", "Rotate it now.", "--action", "open", "--label", "Open keys", "--url", "https://example.com/keys", "--confirm"], context);
    expect(hookRequest).toHaveBeenLastCalledWith("/v1/owner-inbox?issues=1&rules=1", { action: "add", title: "Rotate the deploy key", issue: "github.com/alaarab/phren#42",
      recommendation: "Rotate it now.", suggest: { kind: "open", label: "Open keys", url: "https://example.com/keys", confirm: true } });
    await lookupCommand("owner-inbox")!.run(["resolve", session, "--computer", "Desk", "--resolution", "Approved"], context);
    expect(hookRequest).toHaveBeenLastCalledWith("/v1/owner-inbox?issues=1&rules=1", { action: "resolve", id: session, computer: "Desk", resolution: "Approved" });
    const updatedAt = "2026-11-26T10:00:00.000Z";
    await lookupCommand("owner-inbox")!.run(["resolve", session, "--computer", "Desk", "--resolution", "done", "--if-updated-at", updatedAt], context);
    expect(hookRequest).toHaveBeenLastCalledWith("/v1/owner-inbox?issues=1&rules=1", { action: "resolve", id: session, computer: "Desk", resolution: "done", ifUpdatedAt: updatedAt });
    await lookupCommand("owner-inbox")!.run(["list", "--all"], context);
    expect(hookRequest).toHaveBeenLastCalledWith("/v1/owner-inbox?issues=1&rules=1", { action: "list", includeResolved: true });
    await lookupCommand("dispatch")!.run(["Desk", "phren", "--label", "Checks", "--prompt", "Run checks", "--keep-open", "--no-notify"], context);
    expect(hookRequest).toHaveBeenLastCalledWith("/v1/dispatch", { ...brief, closeOnFinish: false, notify: false }, undefined, 180_000);
  });

  it("routes CLI dispatch and status and returns failure for uncertain delivery", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const command = lookupCommand("dispatch")!;
    const context = { phrenPath: () => "unused", profile: () => "unused" };
    vi.mocked(hookRequest).mockResolvedValue({ ok: false, state: "uncertain" });
    expect(await command.run(["Desk", "phren", "--label", "Checks", "--prompt", "Run checks"], context)).toBe(1);
    expect(hookRequest).toHaveBeenCalledWith("/v1/dispatch", brief, undefined, 180_000);
    vi.mocked(hookRequest).mockResolvedValue({ dispatches: [] });
    expect(await command.run(["status"], context)).toBe(0);
    expect(hookRequest).toHaveBeenLastCalledWith("/v1/dispatch?limit=100");
  });

  it.each(["core", "full"] as const)("hands off locally through the %s MCP profile", async profile => {
    const exposed = new Map<string, ToolHandler>();
    const gate = createToolGate({ profile, register: (name, _config, handler) => exposed.set(name, handler) });
    register({ registerTool: gate.registerTool } as unknown as McpServer); gate.finish();
    vi.mocked(hookRequest).mockImplementation(async route => route === "/v1/workspaces" ? overview : { ok: true, delivered: true });
    const input = { session, mode: "now", replaceQueued: true, text: "Please take this next step" };
    const result = await exposed.get(profile === "full" ? "hand_off" : "phren_admin")!({ ...input, ...(profile === "core" ? { action: "hand_off" } : {}) });
    expect(JSON.parse((result as { content: { text: string }[] }).content[0].text).data).toMatchObject({ ok: true, delivered: true, target });
    expect(hookRequest).toHaveBeenLastCalledWith("/v1/hand-off", { target, mode: "now", replaceQueued: true, senderId: expect.any(String), text: input.text, deliveryId: expect.any(String) });
  });

  it("hands off through a named peer and resolves its session from that peer's overview", async () => {
    const exposed = new Map<string, ToolHandler>();
    const gate = createToolGate({ profile: "full", register: (name, _config, handler) => exposed.set(name, handler) });
    register({ registerTool: gate.registerTool } as unknown as McpServer); gate.finish();
    const peer = { name: "Desk", server: "default" } as Awaited<ReturnType<typeof hookPeers>>[number];
    vi.mocked(hookPeers).mockResolvedValue([peer]);
    vi.mocked(peerRequest).mockImplementation(async (_peer, route) => route.startsWith("/v1/workspaces") ? overview : { ok: true, delivered: true });
    const result = await exposed.get("hand_off")!({ computer: "Desk", session, text: "Review the current work" });
    expect(JSON.parse((result as { content: { text: string }[] }).content[0].text).data).toMatchObject({ delivered: true, target });
    expect(peerRequest).toHaveBeenLastCalledWith(peer, "/v1/hand-off", { target, senderId: expect.any(String), text: "Review the current work", deliveryId: expect.any(String) });
    expect(hookRequest).not.toHaveBeenCalled();
  });

  it("routes the hand-off CLI command to a local session", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.mocked(hookRequest).mockImplementation(async route => route === "/v1/workspaces" ? overview : { ok: true, delivered: true });
    const command = lookupCommand("hand-off")!;
    const context = { phrenPath: () => "unused", profile: () => "unused" };
    expect(await command.run(["local", "--session", session, "--text", "Continue here", "--mode", "now", "--replace-queued"], context)).toBe(0);
    expect(hookRequest).toHaveBeenLastCalledWith("/v1/hand-off", { target, mode: "now", replaceQueued: true, senderId: expect.any(String), text: "Continue here", deliveryId: expect.any(String) });
  });
});

vi.mock("../bridge/terminal.js", async original => ({ ...await original<object>(), terminalPaneFromEnv: async () => undefined }));
