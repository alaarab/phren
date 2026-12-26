import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as yaml from "js-yaml";
import { makeTempDir, initTestPhrenRoot } from "./test-helpers.js";
import { getProjectDirs, listInvalidProjectDirs } from "./phren-paths.js";
import { migrateInvalidProjectNames } from "./project-migrate.js";

// Resolve the lowercase alias even on a case-sensitive runner.
const fault = vi.hoisted(() => ({ original: "", rollback: false }));
vi.mock("fs", async (load) => {
  const real = await load<typeof import("fs")>();
  const alias = (file: fs.PathLike) => fault.original && file === path.join(path.dirname(fault.original), "myproject") ? fault.original : file;
  return {
    ...real,
    existsSync: (file: fs.PathLike) => real.existsSync(alias(file)),
    statSync: (file: fs.PathLike, options?: fs.StatOptions) => real.statSync(alias(file), options),
    renameSync(from: fs.PathLike, to: fs.PathLike) {
      if (fault.original && String(from).startsWith(fault.original + ".phren-case-tmp-") && (to !== fault.original || fault.rollback)) {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      }
      real.renameSync(from, to);
    },
  };
});

describe("invalid project name handling", () => {
  let tmp: { path: string; cleanup: () => void };
  let phrenDir: string;

  beforeEach(() => {
    tmp = makeTempDir("phren-migrate-");
    phrenDir = path.join(tmp.path, ".phren");
    fs.mkdirSync(phrenDir, { recursive: true });
    initTestPhrenRoot(phrenDir);
    fs.mkdirSync(path.join(phrenDir, "profiles"), { recursive: true });
  });

  afterEach(() => {
    fault.original = "";
    tmp.cleanup();
  });

  function writeProfileYaml(name: string, projects: string[]): void {
    fs.writeFileSync(
      path.join(phrenDir, "profiles", `${name}.yaml`),
      yaml.dump({ name, projects }),
    );
  }

  describe("getProjectDirs", () => {
    it("excludes directories with uppercase names", () => {
      fs.mkdirSync(path.join(phrenDir, "goodproject"));
      fs.mkdirSync(path.join(phrenDir, "MYPROJECT"));
      fs.mkdirSync(path.join(phrenDir, "MixedCase"));
      const dirs = getProjectDirs(phrenDir).map((d) => path.basename(d));
      expect(dirs).toContain("goodproject");
      expect(dirs).not.toContain("MYPROJECT");
      expect(dirs).not.toContain("MixedCase");
    });

    it("excludes directories with spaces or special characters", () => {
      fs.mkdirSync(path.join(phrenDir, "valid-name"));
      fs.mkdirSync(path.join(phrenDir, "has space"));
      const dirs = getProjectDirs(phrenDir).map((d) => path.basename(d));
      expect(dirs).toContain("valid-name");
      expect(dirs).not.toContain("has space");
    });
  });

  describe("listInvalidProjectDirs", () => {
    it("returns only dirs that fail isValidProjectName", () => {
      fs.mkdirSync(path.join(phrenDir, "good"));
      fs.mkdirSync(path.join(phrenDir, "MYPROJECT"));
      fs.mkdirSync(path.join(phrenDir, "Bad Name"));
      fs.mkdirSync(path.join(phrenDir, "global"));
      const invalid = listInvalidProjectDirs(phrenDir).sort();
      expect(invalid).toEqual(["Bad Name", "MYPROJECT"].sort());
    });

    it("ignores hidden, reserved, and archived entries", () => {
      fs.mkdirSync(path.join(phrenDir, ".config"), { recursive: true });
      fs.mkdirSync(path.join(phrenDir, "something.archived"));
      fs.mkdirSync(path.join(phrenDir, "MYPROJECT"));
      const invalid = listInvalidProjectDirs(phrenDir);
      expect(invalid).toEqual(["MYPROJECT"]);
    });

    it("returns empty array on a clean store", () => {
      fs.mkdirSync(path.join(phrenDir, "good"));
      expect(listInvalidProjectDirs(phrenDir)).toEqual([]);
    });
  });

  describe("migrateInvalidProjectNames", () => {
    it.each([false, true])("recovers a failed second rename (rollback fails: %s)", (rollback) => {
      const original = path.join(phrenDir, "MYPROJECT");
      fs.mkdirSync(original);
      fs.writeFileSync(path.join(original, "summary.md"), "keep");
      writeProfileYaml("default", ["MYPROJECT"]);
      fault.original = original;
      fault.rollback = rollback;
      const [result] = migrateInvalidProjectNames(phrenDir).outcomes;
      expect(result).toMatchObject({ action: "error", reason: expect.stringContaining("EPERM") });
      const pending = original + ".phren-case-tmp-" + process.pid;
      if (rollback) expect(result).toMatchObject({ reason: expect.stringContaining(pending) });
      else expect(fs.existsSync(pending)).toBe(false);
      expect(fs.readFileSync(path.join(rollback ? pending : original, "summary.md"), "utf8")).toBe("keep");
      expect(yaml.load(fs.readFileSync(path.join(phrenDir, "profiles/default.yaml"), "utf8"))).toMatchObject({ projects: ["MYPROJECT"] });
    });

    it("renames an uppercase dir to lowercase and updates profile yaml", () => {
      fs.mkdirSync(path.join(phrenDir, "MYPROJECT"));
      fs.writeFileSync(path.join(phrenDir, "MYPROJECT", "summary.md"), "# test\n");
      writeProfileYaml("default", ["global", "MYPROJECT"]);

      const result = migrateInvalidProjectNames(phrenDir);

      expect(result.outcomes).toHaveLength(1);
      expect(result.outcomes[0]).toMatchObject({
        from: "MYPROJECT",
        to: "myproject",
        action: "renamed",
      });
      expect(fs.existsSync(path.join(phrenDir, "myproject"))).toBe(true);
      expect(fs.existsSync(path.join(phrenDir, "myproject", "summary.md"))).toBe(true);

      const profileRaw = fs.readFileSync(path.join(phrenDir, "profiles", "default.yaml"), "utf8");
      const profile = yaml.load(profileRaw) as { projects: string[] };
      expect(profile.projects).toContain("myproject");
      expect(profile.projects).not.toContain("MYPROJECT");
    });

    it("changes nothing when a profile cannot be updated, so a later run can finish the job", () => {
      fs.mkdirSync(path.join(phrenDir, "MYPROJECT"));
      writeProfileYaml("default", ["MYPROJECT"]);
      writeProfileYaml("work", ["MYPROJECT"]);
      const listed = (name: string) => (yaml.load(fs.readFileSync(path.join(phrenDir, "profiles", `${name}.yaml`), "utf8")) as { projects: string[] }).projects;
      const lock = path.join(phrenDir, "profiles", "work.yaml.lock");
      fs.writeFileSync(lock, `${process.pid}\n${Date.now()}`);
      process.env.PHREN_FILE_LOCK_MAX_WAIT_MS = "50";
      try {
        expect(migrateInvalidProjectNames(phrenDir).outcomes[0]).toMatchObject({ action: "error", reason: expect.stringContaining("work") });
      } finally { delete process.env.PHREN_FILE_LOCK_MAX_WAIT_MS; }
      expect(fs.readdirSync(phrenDir)).toContain("MYPROJECT");
      expect([listed("default"), listed("work")]).toEqual([["MYPROJECT"], ["MYPROJECT"]]);

      fs.unlinkSync(lock);
      expect(migrateInvalidProjectNames(phrenDir).outcomes[0]).toMatchObject({ action: "renamed" });
      expect([listed("default"), listed("work")]).toEqual([["myproject"], ["myproject"]]);
    });

    it("skips when the target lowercase dir already exists as a separate directory", () => {
      fs.mkdirSync(path.join(phrenDir, "myproject"));
      fs.writeFileSync(path.join(phrenDir, "myproject", "marker-lower"), "lower");
      // On case-insensitive filesystems these two mkdirs would alias; detect
      // that and skip the test because it can't meaningfully test collision.
      let distinct = true;
      try {
        fs.mkdirSync(path.join(phrenDir, "MYPROJECT"));
      } catch {
        distinct = false;
      }
      if (!distinct) return;
      const lowerStat = fs.statSync(path.join(phrenDir, "myproject"));
      const upperStat = fs.statSync(path.join(phrenDir, "MYPROJECT"));
      if (lowerStat.ino === upperStat.ino) return;

      fs.writeFileSync(path.join(phrenDir, "MYPROJECT", "marker-upper"), "upper");

      const result = migrateInvalidProjectNames(phrenDir);

      expect(result.outcomes).toHaveLength(1);
      expect(result.outcomes[0].action).toBe("skipped-collision");
      expect(fs.existsSync(path.join(phrenDir, "myproject", "marker-lower"))).toBe(true);
      expect(fs.existsSync(path.join(phrenDir, "MYPROJECT", "marker-upper"))).toBe(true);
    });

    it("reports skipped-invalid-slug for names lowercasing can't fix", () => {
      fs.mkdirSync(path.join(phrenDir, "Bad Name"));

      const result = migrateInvalidProjectNames(phrenDir);

      expect(result.outcomes).toHaveLength(1);
      expect(result.outcomes[0]).toMatchObject({
        from: "Bad Name",
        action: "skipped-invalid-slug",
      });
      expect(fs.existsSync(path.join(phrenDir, "Bad Name"))).toBe(true);
    });

    it("returns an empty result when everything is already valid", () => {
      fs.mkdirSync(path.join(phrenDir, "goodproject"));
      const result = migrateInvalidProjectNames(phrenDir);
      expect(result.outcomes).toEqual([]);
    });

    it("handles multiple invalid dirs in one pass", () => {
      fs.mkdirSync(path.join(phrenDir, "FOO"));
      fs.mkdirSync(path.join(phrenDir, "Bar"));
      fs.mkdirSync(path.join(phrenDir, "valid"));
      writeProfileYaml("default", ["FOO", "Bar", "valid"]);

      const result = migrateInvalidProjectNames(phrenDir);

      const renamed = result.outcomes.filter((o) => o.action === "renamed");
      expect(renamed.map((o) => `${o.from}->${o.to}`).sort()).toEqual([
        "Bar->bar",
        "FOO->foo",
      ]);

      const profile = yaml.load(
        fs.readFileSync(path.join(phrenDir, "profiles", "default.yaml"), "utf8"),
      ) as { projects: string[] };
      expect(profile.projects.sort()).toEqual(["bar", "foo", "valid"]);
    });
  });
});
