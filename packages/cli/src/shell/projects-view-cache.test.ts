import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const reads = vi.hoisted(() => ({ findings: 0 }));
vi.mock("../data/access.js", async (original) => {
  const actual = await original<typeof import("../data/access.js")>();
  return { ...actual, readFindings: (...args: Parameters<typeof actual.readFindings>) => { reads.findings++; return actual.readFindings(...args); } };
});

import { writeRootManifest } from "../shared.js";
import { stripAnsi } from "./render.js";
import { PhrenShell } from "./shell.js";

let store: string;
const write = (rel: string, content: string) => {
  const file = path.join(store, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const badge = async (shell: PhrenShell) => stripAnsi(await shell.render()).match(/api\s+(\[F\d+ · R\d+\])/)?.[1];

describe("Projects view counts", () => {
  beforeEach(() => {
    store = fs.mkdtempSync(path.join(os.tmpdir(), "phren-projects-view-"));
    writeRootManifest(store, { version: 1, installMode: "shared", syncMode: "managed-git" });
    write("api/FINDINGS.md", "# api\n\n## 2026-09-01\n\n- first finding here\n- second finding here\n");
    write("api/review.md", "# api\n\n## Review\n\n- [2026-09-01] look at this\n");
    write("api/reference/topics/a.md", "# a\n\n- archived one\n");
    reads.findings = 0;
  });
  afterEach(() => fs.rmSync(store, { recursive: true, force: true }));

  it("does not parse findings again for repaints of an unchanged store", async () => {
    const shell = new PhrenShell(store, "");
    const first = await badge(shell);
    expect(first).toBe("[F3 · R1]");
    const parsed = reads.findings;
    for (let i = 0; i < 5; i++) expect(await badge(shell)).toBe(first);
    expect(reads.findings).toBe(parsed);
    shell.close();
  });

  it("shows another process's edits to findings, the queue, topics and a new journal", async () => {
    const shell = new PhrenShell(store, "");
    expect(await badge(shell)).toBe("[F3 · R1]");
    write("api/FINDINGS.md", "# api\n\n## 2026-09-01\n\n- first finding here\n");
    expect(await badge(shell)).toBe("[F2 · R1]");
    write("api/review.md", "# api\n\n## Review\n");
    expect(await badge(shell)).toBe("[F2 · R0]");
    write("api/reference/topics/a.md", "# a\n\n- archived one\n- archived two\n");
    expect(await badge(shell)).toBe("[F3 · R0]");
    write("api/journal/2026-09.md", "- journal one\n");
    expect(await badge(shell)).toBe("[F4 · R0]");
    shell.close();
  });
});
