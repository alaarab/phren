import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "js-yaml";
import { makeTempDir } from "../test-helpers.js";
import { listProfiles } from "../profile-store.js";

vi.mock("js-yaml", async (original) => {
  const real = await original<typeof import("js-yaml")>();
  return { ...real, load: vi.fn(real.load) };
});

let tmp: ReturnType<typeof makeTempDir>;
let file: string;
beforeEach(() => {
  tmp = makeTempDir("profile-parse-");
  file = path.join(tmp.path, "profiles", "work.yaml");
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, "name: work\nprojects:\n  - one\ndefaults:\n  proactivity: low\n");
  vi.mocked(yaml.load).mockClear();
});
afterEach(() => tmp.cleanup());
const projects = () => { const result = listProfiles(tmp.path); return result.ok ? result.data[0].projects : undefined; };

it("parses an unchanged profile once", () => {
  for (let i = 0; i < 5; i++) expect(projects()).toEqual(["one"]);
  expect(vi.mocked(yaml.load)).toHaveBeenCalledTimes(1);
});

it("sees another process's edit even when size and mtime are the same", () => {
  expect(projects()).toEqual(["one"]);
  const { atime, mtime } = fs.statSync(file);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("one", "two"));
  fs.utimesSync(file, atime, mtime);
  expect(projects()).toEqual(["two"]);
  fs.writeFileSync(file, "name: [broken\n");
  expect(listProfiles(tmp.path).ok).toBe(false);
});

it("hands each caller its own copy", () => {
  const first = listProfiles(tmp.path);
  if (!first.ok) throw new Error("unreadable");
  first.data[0].projects.push("mine");
  first.data[0].defaults!.proactivity = "high";
  const second = listProfiles(tmp.path);
  expect(second.ok && second.data[0]).toMatchObject({ projects: ["one"], defaults: { proactivity: "low" } });
});
