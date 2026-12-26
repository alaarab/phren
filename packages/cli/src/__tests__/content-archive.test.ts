import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { autoArchiveToReference } from "../content/archive.js";
import { addFindingToFile } from "../content/learning.js";
import { iterateProjectFindings, locateFinding } from "../finding/locate.js";
import { initTestPhrenRoot, makeTempDir, writeFile } from "../test-helpers.js";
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
      vi.unstubAllEnvs();
      tmpCleanup();
    });

    it.each([
      ["Flush DNS before setup", "Records consolidated: keep the audit trail"],
      ["Keep staging isolated", "Flush DNS before setup"],
    ])("keeps the IDs and citations when archiving %s under the cap", (older, newer) => {
      initTestPhrenRoot(tmpRoot);
      vi.stubEnv("PHREN_FINDINGS_CAP", "1");
      const dir = path.join(tmpRoot, "demo");
      const checklist = path.join(dir, "reference", "checklist.md");
      writeFile(checklist, "# Checklist\n\n- Keep staging isolated\n");
      expect(addFindingToFile(tmpRoot, "demo", older, { symbol: "setup" }).ok).toBe(true);
      const [original] = [...iterateProjectFindings(tmpRoot, "demo")];
      expect(original.fid).toBeTruthy();
      expect(original.citation?.symbol).toBe("setup");
      expect(addFindingToFile(tmpRoot, "demo", newer, { symbol: "record" }).ok).toBe(true);
      expect(locateFinding(tmpRoot, "demo", `fid:${original.fid}`)).toMatchObject({
        kind: "found", finding: { tier: "topic", line: original.line, citation: original.citation },
      });
      expect(locateFinding(tmpRoot, "demo", newer)).toMatchObject({
        kind: "found", finding: { tier: "active", fid: expect.any(String), citation: { symbol: "record" } },
      });
      expect(fs.readFileSync(checklist, "utf8")).toBe("# Checklist\n\n- Keep staging isolated\n");
    });

    it.each(["other ID", "other citation", "summary", "identical"])("checks the whole archived record (%s)", (variant) => {
      const dir = path.join(tmpRoot, "demo");
      const bullet = "- Keep staging isolated <!-- fid:aaaa1111 -->";
      const cite = '  <!-- phren:cite {"created_at":"2025-01-01T00:00:00.000Z","symbol":"setup"} -->';
      const existing = [
        "# Topic", variant === "summary" ? "## Now" : "## Archived 2025-01-02",
        variant === "other ID" ? bullet.replace("aaaa1111", "bbbb2222") : bullet,
        variant === "other citation" ? cite.replace("setup", "deploy") : cite, "",
      ].join("\n");
      writeFile(path.join(dir, "reference", "topics", "general.md"), existing);
      writeFile(path.join(dir, "FINDINGS.md"), `# Findings\n\n## 2025-01-01\n\n- Keep this one\n${bullet}\n${cite}\n`);
      expect(autoArchiveToReference(tmpRoot, "demo", 1)).toMatchObject({ ok: true, data: 1 });
      const archived = [...iterateProjectFindings(tmpRoot, "demo")].filter((finding) => finding.tier === "topic");
      expect(archived).toHaveLength(variant === "identical" ? 1 : 2);
      expect(archived).toContainEqual(expect.objectContaining({ fid: "aaaa1111", citation: expect.objectContaining({ symbol: "setup" }) }));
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
