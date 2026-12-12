import { expect, it } from "vitest";
import { Activity, idleWindow, treeTimes } from "./idle.js";
import { makeTempDir } from "../test-helpers.js";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

it("requires a full quiet window below one percent across the tree", () => {
  const activity = new Activity(1_200_000);
  const tree = (seconds: number) => treeTimes(`1 0 00:00:00
  2 1 00:00:00
  3 2 00:00:${seconds}
  4 0 1-00:00:00`, 1);
  expect(tree(0).size).toBe(3);
  expect(activity.sample(0, tree(0))).toBe(false);
  expect(activity.sample(1_200_000, tree(12))).toBe(false);
  expect(activity.sample(2_400_000, tree(23))).toBe(true);
  activity.output();
  expect(activity.sample(2_401_000, tree(23))).toBe(false);
  expect(activity.sample(3_600_000, tree(23))).toBe(false);
  expect(activity.sample(3_601_000, tree(23))).toBe(true);
});

it("accepts a positive idleMinutes setting", () => {
  const dir = makeTempDir("idle-window-");
  try {
    const file = join(dir.path, "budget.yaml");
    expect(idleWindow(file)).toBe(1_200_000);
    writeFileSync(file, "idleMinutes: 3");
    expect(idleWindow(file)).toBe(180_000);
  } finally { dir.cleanup(); }
});
