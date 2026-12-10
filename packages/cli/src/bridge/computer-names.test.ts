import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const execFileSync = vi.hoisted(() => vi.fn((_command: string, args: string[]) => args[1] === "ComputerName" ? "Sam’s Mac mini\n" : "Sams-Mac-mini\n"));
vi.mock("node:child_process", () => ({ execFileSync }));
vi.mock("node:os", () => ({ hostname: () => "Mac.example.net" }));

import { localNames, MAC_NAME_TTL_MS, stableComputerName } from "./computer-names.js";

describe("localNames on a Mac", () => {
  const platform = process.platform;
  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    vi.useFakeTimers({ now: Date.parse("2026-12-10T00:00:00Z") });
    vi.advanceTimersByTime(MAC_NAME_TTL_MS * 10);
    execFileSync.mockClear();
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: platform });
    vi.useRealTimers();
  });

  it("asks scutil once a minute, not on every call", () => {
    // The Hook's cleanup asked for each of 378 receipts: 3.5 s of blocking spawns per pass.
    for (let call = 0; call < 378; call++) {
      expect(localNames()).toEqual(["Mac.example.net", "Mac", "Sams-Mac-mini", "Sam’s Mac mini"]);
    }
    expect(stableComputerName()).toBe("Sam’s Mac mini");
    expect(execFileSync).toHaveBeenCalledTimes(2);

    // A rename shows once the minute is up.
    execFileSync.mockImplementation((_command: string, args: string[]) => args[1] === "ComputerName" ? "Studio\n" : "Studio\n");
    vi.advanceTimersByTime(MAC_NAME_TTL_MS);
    expect(stableComputerName()).toBe("Studio");
    expect(localNames()).toEqual(["Mac.example.net", "Mac", "Studio"]);
    expect(execFileSync).toHaveBeenCalledTimes(4);
  });
});
