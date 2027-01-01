import { EventEmitter } from "node:events";
import { execFile, spawn } from "child_process";
import { expect, it, vi } from "vitest";
import { createShellTool } from "../tools/shell.js";

vi.mock("child_process", async (original) => ({
  ...await original<typeof import("child_process")>(),
  spawn: vi.fn(),
  execFile: vi.fn((_exe, _args, _opts, callback) => callback(null)),
}));

it.each(["abort", "timeout"])("ends the Windows foreground tree on %s", async (reason) => {
  const platform = process.platform;
  const child = Object.assign(new EventEmitter(), { pid: 123, kill: vi.fn() });
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  const controller = new AbortController();
  vi.useFakeTimers();
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    const pending = createShellTool().execute({ command: "echo test", timeout: 100 }, controller.signal);
    if (reason === "abort") controller.abort();
    else vi.advanceTimersByTime(100);
    child.emit("close", 1, null);
    await pending;
    expect(execFile).toHaveBeenCalledWith("taskkill.exe", ["/PID", "123", "/T", "/F"], expect.anything(), expect.any(Function));
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
    vi.useRealTimers();
    vi.clearAllMocks();
  }
});
