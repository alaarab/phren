import * as fs from "fs";
import * as path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { makeTempDir } from "../test-helpers.js";
import { linkProblem } from "./doctor.js";

describe("doctor's link problems", () => {
  let tmp: { path: string; cleanup: () => void } | undefined;
  afterEach(() => { tmp?.cleanup(); tmp = undefined; });

  it("tells a missing link, a link elsewhere and the repo's own file apart, and says what to do about each", () => {
    tmp = makeTempDir("phren-link-problem-");
    const dest = path.join(tmp.path, "AGENTS.md");
    expect(linkProblem(dest, "atlas")).toBe(`missing link at ${dest}; phren doctor --fix creates it`);

    const elsewhere = path.join(tmp.path, "other.md");
    fs.writeFileSync(elsewhere, "x");
    fs.symlinkSync(elsewhere, dest);
    expect(linkProblem(dest, "atlas")).toBe(`${dest} links to ${elsewhere}, not the store; phren doctor --fix repoints links phren made`);

    fs.unlinkSync(dest);
    fs.writeFileSync(dest, "# the repo's own instructions\n");
    expect(linkProblem(dest, "atlas")).toBe(`${dest} is the repo's own file, which phren leaves in place. Move it aside and run phren doctor --fix to link the store's copy, or stop this check with: phren projects configure atlas --ownership repo-managed`);
    // A global skill mirror has no project to configure.
    expect(linkProblem(dest)).not.toContain("projects configure");
  });
});
