import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { liveCommands, openTaskOutputs } from "./background-commands.js";
import { setTerminalProvider, type TerminalProvider } from "./terminal.js";
import { nextTurn } from "./turn-records.js";

const session = "00000001-1111-4111-8111-111111111111";
const pane = { pane_id: "w1:p1", terminal_id: "term_a" };
const stopped = (terminal: string, tasks: { id: string; running: boolean; kind?: string }[]) => {
  const prompt = nextTurn(undefined, { event: "UserPromptSubmit", input: "owner", terminal, source: "claude", session })!;
  return nextTurn(prompt, { event: "Stop", terminal, source: "claude", session, background: tasks.length, backgroundTasks: tasks })!;
};

// Real processes and their open files, as Claude Code starts them; it does so only on macOS and Linux.
describe.skipIf(process.platform === "win32")("the background commands that still run", () => {
  let root: string;
  const children: ChildProcess[] = [];
  const command = (id: string) => {
    const file = openSync(path.join(root, "tasks", `${id}.output`), "w");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", file, file] });
    closeSync(file); children.push(child);
    return child;
  };
  beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "phren-commands-")); mkdirSync(path.join(root, "tasks")); });
  afterEach(async () => {
    vi.useRealTimers();
    for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) { const gone = once(child, "exit"); child.kill("SIGKILL"); await gone; }
    rmSync(root, { recursive: true, force: true });
  });

  it("are the ones with a process, and one that was killed without a word is not", async () => {
    command("build-1"); const killed = command("build-2");
    await vi.waitFor(async () => expect([...await openTaskOutputs([process.pid])].sort()).toEqual(["build-1", "build-2"]), { timeout: 8_000, interval: 200 });
    const gone = once(killed, "exit"); killed.kill("SIGKILL"); await gone;
    const restore = setTerminalProvider({ processes: async () => ({ foregroundPids: [process.pid] }) } as unknown as TerminalProvider);
    try {
      const tasks = ["build-1", "build-2"].map(id => ({ id, running: true, kind: "command" }));
      expect(await liveCommands("default", pane, stopped("term_a", tasks))).toBe(1);
      expect(await liveCommands("default", pane, stopped("term_b", []))).toBe(0);
    } finally { restore(); }
  });

  it("are unknown, never none, when nobody could look or the Stop named no kinds", async () => {
    const restore = setTerminalProvider({ processes: async () => { throw new Error("no answer"); } } as unknown as TerminalProvider);
    try {
      expect(await liveCommands("default", pane, stopped("term_c", [{ id: "build-1", running: true, kind: "command" }]))).toBeUndefined();
      expect(await liveCommands("default", pane, stopped("term_d", [{ id: "build-1", running: true }]))).toBeUndefined();
      expect(await liveCommands("default", pane, undefined)).toBeUndefined();
    } finally { restore(); }
  });
});
