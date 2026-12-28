import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { makeTempDir } from "../test-helpers.js";
import { initializeModules, setModuleEnabled } from "./config.js";
import { reconcileStarterSkills } from "./provision.js";
import { syncScopeSkillsToDir } from "../skill/files.js";

let tmp: ReturnType<typeof makeTempDir>;
const starter = fileURLToPath(new URL("../../starter/", import.meta.url));
beforeEach(() => { tmp = makeTempDir("module-starters-"); });
afterEach(() => tmp.cleanup());

it("removes only generated optional skills and their mirrors, then restores them", () => {
  const store = path.join(tmp.path, "store"), mirrors = path.join(tmp.path, "agent", "skills");
  initializeModules(store);
  setModuleEnabled(store, "hook", true);
  setModuleEnabled(store, "conductor", true);
  reconcileStarterSkills(store, starter);
  const skill = path.join(store, "global", "skills", "conductor", "SKILL.md");
  expect(fs.existsSync(skill)).toBe(true);
  syncScopeSkillsToDir(store, "global", mirrors);
  expect(fs.lstatSync(path.join(mirrors, "conductor")).isSymbolicLink()).toBe(true);
  fs.writeFileSync(path.join(mirrors, "personal.md"), "My own skill\n");
  setModuleEnabled(store, "conductor", false);
  reconcileStarterSkills(store, starter);
  syncScopeSkillsToDir(store, "global", mirrors);
  expect(fs.existsSync(skill)).toBe(false);
  expect(fs.existsSync(path.join(mirrors, "conductor"))).toBe(false);
  expect(fs.readFileSync(path.join(mirrors, "personal.md"), "utf8")).toBe("My own skill\n");
  setModuleEnabled(store, "conductor", true);
  reconcileStarterSkills(store, starter);
  syncScopeSkillsToDir(store, "global", mirrors);
  expect(fs.existsSync(skill)).toBe(true);
});

it("preserves edited starter files while suppressing their disabled owner's mirror", () => {
  initializeModules(tmp.path);
  setModuleEnabled(tmp.path, "hook", true);
  setModuleEnabled(tmp.path, "conductor", true);
  reconcileStarterSkills(tmp.path, starter);
  const skill = path.join(tmp.path, "global", "skills", "conductor", "SKILL.md");
  fs.appendFileSync(skill, "\nMy own workflow.\n");
  setModuleEnabled(tmp.path, "conductor", false);
  reconcileStarterSkills(tmp.path, starter);
  expect(fs.readFileSync(skill, "utf8")).toContain("My own workflow.");
  expect(fs.readFileSync(path.join(tmp.path, "global", "AGENTS.md"), "utf8")).not.toContain("get_tasks");
});

it("leaves an unchanged store alone, so a session start does not invalidate the index", () => {
  initializeModules(tmp.path);
  reconcileStarterSkills(tmp.path, starter);
  const files = ["global/AGENTS.md", ".runtime/module-starters.json"].map(file => path.join(tmp.path, file));
  for (const file of files) fs.utimesSync(file, 1_000, 1_000);
  const directory = path.join(tmp.path, "global");
  fs.utimesSync(directory, 1_000, 1_000);
  reconcileStarterSkills(tmp.path, starter);
  for (const file of [...files, directory]) expect(fs.statSync(file).mtimeMs, file).toBe(1_000_000);
});

it("still updates the starter instructions it wrote when a new version ships", () => {
  const next = path.join(tmp.path, "starter"), store = path.join(tmp.path, "store"), dest = path.join(store, "global", "AGENTS.md");
  fs.mkdirSync(path.join(next, "global"), { recursive: true });
  initializeModules(store);
  for (const text of ["one\n", "two\n"]) {
    fs.writeFileSync(path.join(next, "global", "AGENTS.md"), text);
    reconcileStarterSkills(store, next);
    expect(fs.readFileSync(dest, "utf8")).toBe(text);
  }
});

it("the shared starter teaches discovery without assuming hidden tools are directly callable", () => {
  const instructions = fs.readFileSync(path.join(starter, "global", "AGENTS.md"), "utf8");
  expect(instructions).toContain("list_actions");
  expect(instructions).toContain("describe");
  expect(instructions).not.toContain("get_project_summary(project)");
});
