import * as fs from "node:fs";
import type { ChildProcess } from "node:child_process";
import { execFileSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import { groupRemaining, superviseGroup } from "./process-group.js";

vi.mock("node:fs", async original => ({ ...await original<typeof fs>(), readFileSync: vi.fn(), readdirSync: vi.fn() }));
vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));

it("counts live descendants but ignores a Linux group of only zombies", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "linux" });
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  try {
    vi.mocked(execFileSync).mockReturnValue("42 42 Z\n43 42 S\n");
    expect(groupRemaining(42)).toBe(true);
    vi.mocked(execFileSync).mockReturnValue("42 42 Z\n43 42 Z\n");
    expect(groupRemaining(42)).toBe(false);
    vi.mocked(execFileSync).mockReturnValue("42 42 S\n");
    expect(groupRemaining(42)).toBe(false);
  } finally { kill.mockRestore(); Object.defineProperty(process, "platform", platform); }
});

it("reads Linux group state from procfs when ps is unavailable", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "linux" });
  const kill = vi.spyOn(process, "kill").mockReturnValue(true);
  vi.mocked(execFileSync).mockImplementation(() => { throw Error("unsupported"); });
  try {
    vi.mocked(fs.readdirSync).mockReturnValue(["42", "43"] as never);
    vi.mocked(fs.readFileSync).mockImplementation(file => String(file).includes("/42/") ? "42 (a ) b) Z 1 42" : "43 (c) S 1 42");
    expect(groupRemaining(42)).toBe(true);
    vi.mocked(fs.readFileSync).mockReturnValue("42 (a) Z 1 42");
    expect(groupRemaining(42, true)).toBe(false);
  } finally { kill.mockRestore(); Object.defineProperty(process, "platform", platform); }
});

it("records the Windows command pid and counts a surviving child by parent pid", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    const record = vi.fn();
    superviseGroup({ pid: 42 } as ChildProcess, 0, record);
    expect(record).toHaveBeenCalledWith(42);
    vi.mocked(execFileSync).mockReturnValue("43 42 12345\n");
    expect(groupRemaining(42)).toBe(true);
    expect(groupRemaining(42, false, "12346")).toBe(false);
    vi.mocked(execFileSync).mockReturnValue("42 41 12345\n");
    expect(groupRemaining(42, true, "12345")).toBe(true);
    expect(groupRemaining(42, true, "12344")).toBe(false);
    vi.mocked(execFileSync).mockReturnValue("44 41 12345\n");
    expect(groupRemaining(42)).toBe(false);
  } finally { Object.defineProperty(process, "platform", platform); }
});
