import { afterEach, expect, it, vi } from "vitest";
// @ts-expect-error browser module
import { createPaint, stableOrder } from "../ui/sections/refresh.js";

afterEach(() => { vi.useRealTimers(); });

it("paints mixed replies from six computers and 45 projects in two batches without shifting rows", async () => {
  vi.useFakeTimers();
  const order = stableOrder();
  const replies: number[] = [];
  const frames: number[][] = [];
  const paint = createPaint(() => frames.push(order([...replies].sort((a, b) => a - b))));
  for (let i = 0; i < 51; i++) {
    // A reproducible permutation, with the first alphabetical row arriving last.
    setTimeout(() => { replies.push(i); paint.schedule(); }, i === 0 ? 5000 : (i * 71) % 181);
  }
  await vi.advanceTimersByTimeAsync(199);
  expect(frames).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(10);
  expect(frames[0]).toHaveLength(50);
  await vi.advanceTimersByTimeAsync(5000);
  expect(frames).toEqual([frames[0], [...frames[0], 0]]);
});

it("flushes a complete read once and cancels pending work on teardown", () => {
  vi.useFakeTimers();
  const render = vi.fn();
  const paint = createPaint(render);
  paint.schedule();
  paint.flush();
  paint.schedule();
  paint.cancel();
  vi.advanceTimersByTime(500);
  expect(render).toHaveBeenCalledOnce();
});
