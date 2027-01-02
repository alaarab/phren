import * as fs from "node:fs";
import type { ChildProcess } from "node:child_process";
import { execFileSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import { groupRemaining, processIdentity, superviseGroup } from "./process-group.js";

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

it("does not count a Windows process that names an earlier holder of the number as its parent", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32" });
  const since = Date.UTC(2027, 0, 2, 8, 15, 24), ticks = (ms: number) => String(BigInt(since + ms) * 10_000n + 621_355_968_000_000_000n);
  try {
    // One that came with the computer's start, whose parent's number the command got later.
    vi.mocked(execFileSync).mockReturnValue(`720 712 ${ticks(-668_000)}\r\n`);
    expect(groupRemaining(712, false, undefined, since)).toBe(false);
    vi.mocked(execFileSync).mockReturnValue(`720 712 ${ticks(-668_000)}\r\n5480 712 ${ticks(300)}\r\n`);
    expect(groupRemaining(712, false, undefined, since)).toBe(true);
    // The clock may have been set a little meanwhile.
    vi.mocked(execFileSync).mockReturnValue(`5480 712 ${ticks(-1_000)}\r\n`);
    expect(groupRemaining(712, false, undefined, since)).toBe(true);
  } finally { Object.defineProperty(process, "platform", platform); }
});

it("reads a Windows process and the boot in one call, keeps the boot, and asks again after no answer", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32" });
  const query = vi.mocked(execFileSync);
  query.mockReset();
  try {
    query.mockImplementationOnce(() => { throw Error("timed out"); });
    expect(processIdentity(42, 10_000)).toEqual({ boot: undefined, start: undefined });
    expect(query.mock.calls[0][2]).toMatchObject({ timeout: 10_000 });
    query.mockReturnValueOnce("boot 777\r\n42 41 12345\r\n43 42 12346\r\n");
    expect(processIdentity(42)).toEqual({ boot: "777", start: "12345" });
    expect(query).toHaveBeenCalledTimes(2);
    query.mockReturnValueOnce("");
    expect(processIdentity(44)).toEqual({ boot: "777", start: undefined });
    expect(query.mock.calls[2][1]!.join(" ")).not.toContain("LastBootUpTime");
  } finally { query.mockReset(); Object.defineProperty(process, "platform", platform); }
});
