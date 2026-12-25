import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWriteQueue, WriteTimeoutError } from "./write-queue.js";

describe("the MCP write queue", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("reports a slow write as timed out but starts the next one only after it finished", async () => {
    const events: string[] = [];
    const queue = createWriteQueue({ timeoutMs: 30_000, onError: () => {} });
    const slow = queue.write(async () => {
      await new Promise(resolve => setTimeout(resolve, 45_000));
      events.push("slow saved");
    });
    const next = queue.write(async () => { events.push("next saved"); return "ok"; });
    const refused = expect(slow).rejects.toBeInstanceOf(WriteTimeoutError);

    await vi.advanceTimersByTimeAsync(31_000);
    await refused;
    expect(events).toEqual([]);

    await vi.advanceTimersByTimeAsync(15_000);
    await expect(next).resolves.toBe("ok");
    expect(events).toEqual(["slow saved", "next saved"]);
    expect(queue.depth()).toBe(0);
  });

  it("keeps going after a write that failed", async () => {
    const failures: unknown[] = [];
    const queue = createWriteQueue({ timeoutMs: 30_000, onError: error => failures.push(error) });
    await expect(queue.write(async () => { throw new Error("disk full"); })).rejects.toThrow("disk full");
    await expect(queue.write(async () => 1)).resolves.toBe(1);
    expect(failures).toHaveLength(1);
  });
});
