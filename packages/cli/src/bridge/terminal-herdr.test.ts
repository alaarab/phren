import { describe, expect, it } from "vitest";
import { foregroundIsAgent } from "./terminal-herdr.js";

const base = { foreground_process_group_id: 2000, shell_pid: 1000 };

describe("foregroundIsAgent", () => {
  it("accepts a foreground agent matched by cmdline", () => {
    expect(foregroundIsAgent({ ...base, foreground_processes: [{ pid: 2000, cmdline: "claude --resume" }] }, "claude")).toBe(true);
  });

  it("accepts a bare-command agent by name when Herdr omits cmdline (Linux 0.9.3)", () => {
    // Only name and pid, no cmdline — the case that left PJ's hand-offs queued.
    expect(foregroundIsAgent({ ...base, foreground_processes: [{ pid: 2000, name: "claude" }] }, "claude")).toBe(true);
    expect(foregroundIsAgent({ ...base, foreground_processes: [{ pid: 2000, name: "codex" }] }, "codex")).toBe(true);
  });

  it("refuses a bare shell in the foreground", () => {
    expect(foregroundIsAgent({ foreground_process_group_id: 1000, shell_pid: 1000, foreground_processes: [{ pid: 1000, name: "bash" }] }, "claude")).toBe(false);
  });

  it("refuses when there is no real foreground process group", () => {
    expect(foregroundIsAgent({ shell_pid: 1000, foreground_processes: [{ pid: 2000, name: "claude" }] }, "claude")).toBe(false);
  });

  it("refuses another program running in the foreground", () => {
    expect(foregroundIsAgent({ ...base, foreground_processes: [{ pid: 2000, name: "vim" }] }, "claude")).toBe(false);
  });

  it("refuses a foreground agent that is not the one Herdr named", () => {
    expect(foregroundIsAgent({ ...base, foreground_processes: [{ pid: 2000, name: "claude" }] }, "codex")).toBe(false);
  });
});
