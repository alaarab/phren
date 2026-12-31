import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { prepareCommand, resolveExecCommand } from "./process-launch.js";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
const platform = process.platform;
beforeEach(() => { Object.defineProperty(process, "platform", { value: "win32" }); });
afterEach(() => { Object.defineProperty(process, "platform", { value: platform }); });

it("says so when the search for a command does not finish, and never starts the plain name instead", () => {
  const fail = (fields: object) => vi.mocked(execFileSync).mockImplementation(() => { throw Object.assign(new Error("spawnSync where.exe"), fields); });
  fail({ code: "ETIMEDOUT", status: null });
  expect(() => prepareCommand("pnpm", ["deploy"])).toThrow("Could not look up pnpm on PATH: where.exe gave no answer in 30 seconds.");
  expect(resolveExecCommand("herdr")).toEqual({ command: "herdr", shell: false });
  // where.exe exits with 1 when the command is not installed: the caller's own ENOENT handling stays.
  fail({ status: 1 });
  expect(prepareCommand("pnpm", ["deploy"])).toEqual({ command: "pnpm", args: ["deploy"], windowsVerbatimArguments: false });
});
