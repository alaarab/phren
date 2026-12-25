import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { makeTempDir } from "../test-helpers.js";
import { mergeTwoFindings, removeOneFinding, undoFindingChange } from "./changes.js";

const CITED = [
  '- [decision] Use one queue per device <!-- fid:aaaa1111 --> <!-- source: machine=desk --> <!-- scope:builder -->',
  '  <!-- phren:cite {"created_at":"2026-03-01T00:00:00Z","file":"src/queue.ts","line":4} -->',
].join("\n");
const SECOND = "- [decision] Flush the queue before sleep <!-- fid:bbbb2222 --> <!-- scope:builder -->";
const THIRD = "- Retry twice, then give up <!-- fid:cccc3333 -->";
const FILE = `# app Findings

## 2026-03-01

${CITED}
${SECOND}

## 2026-02-15

${THIRD}
`;

describe("finding changes with undo", () => {
  let tmp: { path: string; cleanup: () => void };
  let dir: string;
  let file: string;
  const read = () => fs.readFileSync(file, "utf8");

  beforeEach(() => {
    tmp = makeTempDir("finding-changes-");
    dir = path.join(tmp.path, "app");
    file = path.join(dir, "FINDINGS.md");
    fs.mkdirSync(dir);
    fs.writeFileSync(file, FILE);
  });
  afterEach(() => tmp.cleanup());

  it("merges into one bullet that keeps the first finding's id and citation", () => {
    const result = mergeTwoFindings(dir, { fid: "aaaa1111", text: "" }, { fid: "bbbb2222", text: "" });
    expect(result.ok).toBe(true);
    const bullets = read().split("\n").filter((line) => line.startsWith("- "));
    expect(bullets).toHaveLength(2);
    expect(bullets[0]).toContain("- [decision] Use one queue per device. Flush the queue before sleep <!-- fid:aaaa1111 -->");
    expect(read()).toContain('"file":"src/queue.ts"');
  });

  it("changes nothing when the merged text would be too long", () => {
    const long = `# app Findings\n\n## 2026-03-01\n\n- ${"a".repeat(1100)} <!-- fid:aaaa1111 -->\n- ${"b".repeat(1100)} <!-- fid:bbbb2222 -->\n`;
    fs.writeFileSync(file, long);
    const result = mergeTwoFindings(dir, { fid: "aaaa1111", text: "" }, { fid: "bbbb2222", text: "" });
    expect(result.ok).toBe(false);
    expect(read()).toBe(long);
  });

  it("undoes merges and removals to the original bytes, newest first", () => {
    const merge = mergeTwoFindings(dir, { fid: "bbbb2222", text: "" }, { fid: "aaaa1111", text: "" });
    const removal = removeOneFinding(dir, { fid: "cccc3333", text: "" });
    if (!merge.ok || !removal.ok) throw new Error("setup failed");
    expect(undoFindingChange(dir, removal.data.undo).ok).toBe(true);
    expect(undoFindingChange(dir, merge.data.undo).ok).toBe(true);
    expect(read()).toBe(FILE);
    expect(undoFindingChange(dir, merge.data.undo).ok).toBe(false);
  });

  it("keeps what others wrote after the removal", () => {
    const removal = removeOneFinding(dir, { fid: "cccc3333", text: "" });
    if (!removal.ok) throw new Error(removal.error);
    fs.writeFileSync(file, `# app Findings\n\n## 2026-03-02\n\n- Written by another agent <!-- fid:dddd4444 -->\n\n## 2026-01-01\n\n- Old one <!-- fid:eeee5555 -->\n`);
    expect(undoFindingChange(dir, removal.data.undo).ok).toBe(true);
    expect(read()).toBe(`# app Findings\n\n## 2026-03-02\n\n- Written by another agent <!-- fid:dddd4444 -->\n\n## 2026-02-15\n\n${THIRD}\n\n## 2026-01-01\n\n- Old one <!-- fid:eeee5555 -->\n`);
  });

  it("leaves a merge alone when the merged finding was edited since", () => {
    const merge = mergeTwoFindings(dir, { fid: "aaaa1111", text: "" }, { fid: "bbbb2222", text: "" });
    if (!merge.ok) throw new Error(merge.error);
    fs.writeFileSync(file, read().replace("before sleep", "before standby"));
    const edited = read();
    expect(undoFindingChange(dir, merge.data.undo).ok).toBe(false);
    expect(read()).toBe(edited);
  });
});
