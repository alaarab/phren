import { afterEach, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { spawn } from "node-pty";
import { attachTerminal } from "./pty-bridge.js";
const live = vi.hoisted(() => ({ onData: vi.fn(), onExit: vi.fn(), write: vi.fn(), resize: vi.fn(), kill: vi.fn(), pause: vi.fn(), resume: vi.fn() }));
vi.mock("node-pty", () => ({ spawn: vi.fn(() => live) }));
vi.mock("node:child_process", async (original) => ({ ...await original<object>(), execFile: vi.fn() }));
vi.mock("node:fs", async (original) => ({ ...await original<object>(), existsSync: () => false }));
afterEach(() => vi.clearAllMocks());

/** The multiplexer's answer, given when `answer` is called: until then the pane is still being looked up. */
function holdLookup() {
  let answer!: (error: object | null, stdout?: string) => void;
  vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _options: object, done: typeof answer) => { answer = done; }) as never);
  return (error: object | null, stdout = "") => answer(error, stdout);
}
const DESK = { name: "Desk", local: true, server: "tmux" };

it.each(["tmux", "tmux-login"])("attaches the returned pane in its actual session/window on %s", async (server) => {
  const answer = holdLookup();
  attachTerminal(DESK, server, 100, 30, "p42");
  const socket = server === "tmux" ? [] : ["-L", "login"];
  expect(execFile).toHaveBeenCalledWith("tmux", [...socket, "display-message", "-p", "-t", "%42", "#{session_id}:#{window_id}.#{pane_id}"], expect.any(Object), expect.any(Function));
  answer(null, "$7:@19.%42\n");
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledWith("tmux", [...socket, "attach-session", "-t", "$7", ";", "select-window", "-t", "$7:@19", ";", "select-pane", "-t", "$7:@19.%42"], expect.objectContaining({ cols: 100, rows: 30 })));
});

it("refuses a stale pane rather than attaching another session", async () => {
  const answer = holdLookup();
  const session = attachTerminal(DESK, "tmux", 100, 30, "p42");
  const output: string[] = [], onExit = vi.fn();
  session.onData((data) => output.push(data));
  session.onExit(onExit);
  answer(null, "$0:@0.%1\n");
  await vi.waitFor(() => expect(onExit).toHaveBeenCalledWith(1));
  expect(output.join("")).toContain("That pane is not open anymore");
  expect(spawn).not.toHaveBeenCalled();
});

it("does not hold up the daemon while the pane is looked up, and keeps what is typed meanwhile", async () => {
  const answer = holdLookup();
  const session = attachTerminal(DESK, "default", 100, 30, "w5Y:p1");
  expect(spawn).not.toHaveBeenCalled();
  session.write("ls\r");
  session.resize(80, 20);
  answer(null, JSON.stringify({ result: { pane: { terminal_id: "term-1" } } }));
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledWith("herdr", ["--session", "default", "terminal", "attach", "term-1"], expect.objectContaining({ cols: 80, rows: 20 })));
  expect(live.write).toHaveBeenCalledWith("ls\r");
});

it("starts nothing for a pane closed during the lookup, and says why a lookup failed", async () => {
  const answer = holdLookup();
  const onExit = vi.fn();
  const closed = attachTerminal(DESK, "default", 100, 30, "p1");
  closed.onExit(onExit);
  closed.kill();
  expect((vi.mocked(execFile).mock.calls[0][2] as { signal: AbortSignal }).signal.aborted).toBe(true);
  answer(null, JSON.stringify({ result: { pane: { terminal_id: "term-1" } } }));
  const output: string[] = [];
  const slow = attachTerminal(DESK, "default", 100, 30, "p1");
  slow.onData((data) => output.push(data));
  answer({ killed: true });
  await vi.waitFor(() => expect(output.join("")).toContain("herdr did not answer in 5 s."));
  expect(onExit).toHaveBeenCalledTimes(1);
  expect(spawn).not.toHaveBeenCalled();
});
