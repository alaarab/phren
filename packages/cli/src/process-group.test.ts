import { execFileSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import { groupRemaining } from "./process-group.js";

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
