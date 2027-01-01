import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { limitEnds, readTurnFault, turnFaultFromLines } from "./turn-fault.js";

// Shapes of real records (Claude Code, Codex and OpenCode, January 2027) with every id, address and word of the chats replaced.
const AT = "2027-01-01T08:28:36.825Z";
const claude = (text: string, fields: object) => JSON.stringify({ parentUuid: "a", isSidechain: false, type: "assistant", timestamp: AT, sessionId: "s", isApiErrorMessage: true, ...fields,
  message: { model: "<synthetic>", role: "assistant", stop_reason: "stop_sequence", content: [{ type: "text", text }] } });
const claudeUser = (text: string) => JSON.stringify({ type: "user", timestamp: AT, message: { role: "user", content: text } });
const claudeReply = JSON.stringify({ type: "assistant", timestamp: AT, message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] } });
const codex = (error?: object) => JSON.stringify({ timestamp: AT, type: "event_msg", payload: { type: "task_complete", turn_id: "t", last_agent_message: null, ...(error ? { error } : {}) } });
const codexEvent = (type: string) => JSON.stringify({ timestamp: AT, type: "event_msg", payload: { type } });
const opencode = (error?: object) => JSON.stringify({ time: AT, type: "assistant/message", data: { ...(error ? { error } : {}), stop_reason: "error", message: { role: "assistant", content: [] } } });
const reason = (source: string, ...lines: string[]) => turnFaultFromLines(lines, source)?.reason;

describe("why a turn broke off", () => {
  it.each([
    ["server", claude("API Error: Connection dropped (ECONNRESET). A VPN, firewall, or security software can cause this.", { apiError: "connection_failed", error: "server_error" })],
    ["server", claude("API Error: No response from API (waited 7m).", { apiError: "no_response", error: "server_error" })],
    ["server", claude("API Error: 408 Request timeout", { error: "unknown", apiErrorStatus: 408 })],
    ["server", claude("API Error: Request rejected (429)", { error: "rate_limit" })],
    ["usage-limit", claude("You've hit your session limit · resets 3pm", { error: "rate_limit" })],
    ["sign-in", claude("Please run /login", { error: "authentication_failed" })],
    ["other", claude("API Error: something new", { error: "unknown" })],
  ])("reads Claude's %s", (expected, line) => { expect(reason("claude", claudeUser("Go on"), line)).toBe(expected); });

  it.each([
    ["usage-limit", { codex_error_info: "usage_limit_exceeded", message: "You’ve hit your usage limit." }],
    ["server", { codex_error_info: "other", message: "stream disconnected before completion: error sending request for url (https://api.example/v1)" }],
    ["server", { codex_error_info: "other", message: "request timed out" }],
    ["server", { codex_error_info: { http_connection_failed: { http_status_code: 502 } }, message: "failed" }],
    ["sign-in", { codex_error_info: "unauthorized", message: "no" }],
    ["other", { codex_error_info: "other", message: "Error running remote compact task: restart from the parent checkpoint" }],
  ])("reads Codex's %s", (expected, error) => { expect(reason("codex", codexEvent("task_started"), codex(error))).toBe(expected); });

  it.each([
    ["other", { type: "provider.auth", status: 403, message: "This model is not available in your country" }],
    ["sign-in", { type: "provider.auth", status: 401, message: "no" }],
    ["other", { type: "provider.invalid-request", status: 400, message: "model 'example' not found" }],
    ["server", { type: "provider.unknown", status: 503, message: "no" }],
  ])("reads OpenCode's %s", (expected, error) => { expect(reason("opencode", opencode(error))).toBe(expected); });

  it("is none once the agent got over it, a person wrote or stopped it, or a helper had it", () => {
    const fault = claude("API Error: 408 Request timeout", { error: "unknown", apiErrorStatus: 408 });
    expect(reason("claude", fault, claudeReply)).toBeUndefined();
    expect(reason("claude", fault, claudeUser("Go on"))).toBeUndefined();
    expect(reason("claude", fault, JSON.stringify({ type: "system", subtype: "turn_duration" }))).toBe("server");
    expect(reason("claude", claudeReply, claude("API Error", { error: "server_error", isSidechain: true }))).toBeUndefined();
    const limit = codex({ codex_error_info: "usage_limit_exceeded", message: "" });
    for (const after of [codex(), codexEvent("task_started"), codexEvent("turn_aborted")]) expect(reason("codex", limit, after)).toBeUndefined();
    expect(reason("codex", codexEvent("turn_aborted"))).toBeUndefined();
    expect(reason("opencode", opencode({ type: "provider.unknown", status: 500, message: "no" }), opencode())).toBeUndefined();
    expect(reason("opencode", opencode({ type: "aborted", message: "no" }))).toBeUndefined();
  });

  it("never carries the error's own words", () => {
    const fault = turnFaultFromLines([codex({ codex_error_info: "usage_limit_exceeded", message: "You’ve hit your usage limit. Visit https://example.test/me or try again at Jan 7th, 2027 5:10 PM." })], "codex");
    expect(fault).toEqual({ reason: "usage-limit", at: AT, until: new Date(2027, 0, 7, 17, 10).toISOString() });
  });
});

describe("when a usage limit ends", () => {
  const from = new Date(2027, 0, 1, 14, 0).getTime(), at = (...parts: [number, number, number, number, number?]) => new Date(...parts).toISOString();
  it.each([
    ["resets 3pm", at(2027, 0, 1, 15)], ["resets 9:30am", at(2027, 0, 2, 9, 30)], ["resets 12am", at(2027, 0, 2, 0)],
    ["resets Jan 2, 12pm", at(2027, 0, 2, 12)], ["try again at 5:10 PM.", at(2027, 0, 1, 17, 10)],
    [`resets 3pm (${Intl.DateTimeFormat().resolvedOptions().timeZone})`, at(2027, 0, 1, 15)],
  ])("reads %s", (text, expected) => { expect(limitEnds(text, from)).toBe(expected); });
  it("says nothing rather than guess", () => {
    for (const text of ["resets soon", "resets 15pm", "resets 3pm (Antarctica/Troll)", "try again at Jan 7th, 2020 5:10 PM"]) expect(limitEnds(text, from)).toBeUndefined();
  });
});

describe("the fault of a conversation on this computer", () => {
  let root: string;
  afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });
  it("reads the end of its record, again only when that changed, and not one from before the last prompt", async () => {
    root = await mkdtemp(path.join(tmpdir(), "phren-turn-fault-"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", root);
    const session = "0a4d2f36-3c0e-4a8c-9a55-6f0f3b0f7e11", file = path.join(root, "projects/shop", `${session}.jsonl`);
    await mkdir(path.dirname(file), { recursive: true });
    const fault = claude("API Error: 408 Request timeout", { error: "unknown", apiErrorStatus: 408 });
    await writeFile(file, `${claudeUser("x".repeat(200_000))}\n${fault}\n`);
    expect(await readTurnFault("claude", session, "2027-01-01T08:00:00.000Z")).toEqual({ reason: "server", at: AT });
    expect(await readTurnFault("claude", session, "2027-01-01T09:00:00.000Z")).toBeUndefined();
    await writeFile(file, `${fault}\n${claudeReply}\n`);
    expect(await readTurnFault("claude", session)).toBeUndefined();
    expect(await readTurnFault("phren", session)).toBeUndefined();
  });
});
