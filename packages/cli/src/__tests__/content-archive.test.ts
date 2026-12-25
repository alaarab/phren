import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { autoArchiveToReference } from "../content/archive.js";
import { makeTempDir, } from "../test-helpers.js";
import * as fs from "fs";
import * as path from "path";

describe("content-archive", () => {
  describe("autoArchiveToReference", () => {
    let tmpRoot: string;
    let tmpCleanup: () => void;

    beforeEach(() => {
      ({ path: tmpRoot, cleanup: tmpCleanup } = makeTempDir("phren-archive-test-"));
    });

    afterEach(() => {
      tmpCleanup();
    });

    it("returns ok(0) when FINDINGS.md does not exist", () => {
      const project = "no-findings";
      fs.mkdirSync(path.join(tmpRoot, project), { recursive: true });
      const result = autoArchiveToReference(tmpRoot, project, 10);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.data).toBe(0);
    });

    it("archives a finding again when its only archived copy was retracted", () => {
      const project = "readded";
      const dir = path.join(tmpRoot, project);
      const topics = path.join(dir, "reference", "topics");
      fs.mkdirSync(topics, { recursive: true });
      fs.writeFileSync(path.join(topics, "general.md"), '# readded - general\n\n## Archived 2025-01-01\n\n- Queue drains with four workers <!-- fid:aaaa1111 --> <!-- phren:status "retracted" -->\n');
      fs.writeFileSync(path.join(dir, "FINDINGS.md"), "# readded Findings\n\n## 2026-02-02\n\n- Newer finding\n\n## 2026-01-01\n\n- Queue drains with four workers <!-- fid:bbbb2222 -->\n");

      const result = autoArchiveToReference(tmpRoot, project, 1);
      expect(result.ok && result.data).toBe(1);
      const archived = fs.readdirSync(topics).map((name) => fs.readFileSync(path.join(topics, name), "utf8")).join("\n");
      expect(archived).toContain("fid:bbbb2222");
    });

    it("returns error for invalid or missing projects", () => {
      expect(autoArchiveToReference(tmpRoot, "../escape", 10).ok).toBe(false);
      expect(autoArchiveToReference(tmpRoot, "ghost-project", 10).ok).toBe(false);
    });
  });
});
