import { expect, it, vi } from "vitest";
// @ts-expect-error plain browser module
import { dispatches, repositories, schedules } from "../ui/shell/resources.js";

it("shares pending and warm reads across six computers and keeps the last answer on failure", async () => {
  const replies = new Map<string, (response: Response) => void>();
  const fetch = vi.fn((url: string) => new Promise<Response>((resolve) => replies.set(url, resolve)));
  vi.stubGlobal("fetch", fetch);
  try {
    const computers = Array.from({ length: 6 }, (_, i) => String(i));
    const home = computers.map((c) => dispatches.read(c));
    for (const c of computers) {
      expect(dispatches.read(c)).toBe(home[Number(c)]);
      expect(schedules.read(c)).toBe(schedules.read(c));
      expect(repositories.read(c)).toBe(repositories.read(c));
    }
    expect(fetch).toHaveBeenCalledTimes(18);
    for (const [url, resolve] of [...replies].reverse()) resolve(Response.json({ url }));
    await Promise.all(home);
    for (const c of computers) {
      const firstFrame = dispatches.peek(c);
      expect(firstFrame.url).toContain(`/hosts/${c}/v1/dispatch?limit=200`);
      expect(await dispatches.read(c)).toBe(firstFrame);
      expect(await dispatches.read(c)).toBe(firstFrame);
    }
    expect(fetch).toHaveBeenCalledTimes(18);
    fetch.mockRejectedValueOnce(new Error("offline"));
    await expect(dispatches.read("0", { force: true })).rejects.toThrow("offline");
    expect(dispatches.peek("0")).toBe(await home[0]);
  } finally {
    vi.unstubAllGlobals();
    for (const cache of [dispatches, schedules, repositories]) cache.clear();
  }
});
