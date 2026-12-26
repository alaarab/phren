import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { load } from "js-yaml";
import { expect, it } from "vitest";
import { makeTempDir } from "./test-helpers.js";

const file = new URL("../../../.github/workflows/release-desktop.yml", import.meta.url);
const workflow = load(readFileSync(file, "utf8")) as {
  jobs: { publish: { steps: { run?: string }[] } };
};
const publish = workflow.jobs.publish.steps.map(step => step.run).filter(Boolean).join("\n");
const sha = "a".repeat(40);
const other = "b".repeat(40);
const rc = { head_sha: sha, event: "workflow_dispatch", display_title: "RC validation", status: "completed", conclusion: "success" };

function dispatch(runs: typeof rc[], tag: string, released = true) {
  const { path: cwd, cleanup } = makeTempDir("desktop-publish-");
  try {
    mkdirSync(path.join(cwd, "packages/desktop"), { recursive: true });
    writeFileSync(path.join(cwd, "packages/desktop/CHANGELOG.md"), "## [1.2.3]\n- Example\n");
    mkdirSync(path.join(cwd, "release"));
    writeFileSync(path.join(cwd, "release/latest.yml"), "fixture");
    writeFileSync(path.join(cwd, "writes"), "");
    const result = spawnSync("bash", ["-eo", "pipefail", "-c", `
gh() {
  case "$1 $2" in
    "api repos/sample/project/actions/workflows/ci.yml/runs?head_sha=$GITHUB_SHA&event=workflow_dispatch&per_page=100") echo "$RUNS" ;;
    "release view") test "$RELEASED" = true ;;
    "release create"|"release upload"|"api repos/sample/project/git/refs") echo "$*" >> writes ;;
    *) return 2 ;;
  esac
}
git() {
  test "$1" = ls-remote || return 2
  printf '%s' "$REFS"
}
${publish}`], {
      cwd, timeout: 5000, encoding: "utf8",
      env: {
        HOME: cwd, PATH: process.env.PATH, GH_REPO: "sample/project", GITHUB_SHA: sha,
        EVENT_NAME: "workflow_dispatch", INPUT_VERSION: "1.2.3", RELEASED: String(released),
        RUNS: JSON.stringify({ workflow_runs: runs }), REFS: tag,
      },
    });
    if (result.error) throw result.error;
    return { status: result.status, writes: readFileSync(path.join(cwd, "writes"), "utf8") };
  } finally { cleanup(); }
}

const ref = (target: string) => `${target}\trefs/tags/desktop-v1.2.3\n`;
it.each([
  { reason: "missing RC", runs: [], tag: ref(sha) },
  { reason: "failed RC", runs: [{ ...rc, conclusion: "failure" }], tag: ref(sha) },
  { reason: "nightly", runs: [{ ...rc, event: "schedule" }], tag: ref(sha) },
  { reason: "ordinary CI", runs: [{ ...rc, display_title: "CI checks" }], tag: ref(sha) },
  { reason: "another commit", runs: [{ ...rc, head_sha: other }], tag: ref(sha) },
  { reason: "mismatched tag", runs: [rc], tag: ref(other) },
  { reason: "mismatched annotated tag", runs: [rc], tag: ref(sha) + `${other}\trefs/tags/desktop-v1.2.3^{}\n` },
])("blocks creation and upload for $reason", ({ runs, tag }) => {
  for (const released of [true, false]) {
    const result = dispatch(runs, tag, released);
    expect(result.writes).toBe("");
    expect(result.status).toBe(1);
  }
});

it("publishes a validated commit with a new, lightweight or annotated tag", () => {
  const fresh = dispatch([rc], "", false);
  expect(fresh.status).toBe(0);
  expect(fresh.writes).toContain(`ref=refs/tags/desktop-v1.2.3 -f sha=${sha}`);
  expect(fresh.writes).toContain("release create desktop-v1.2.3");
  for (const tag of [ref(sha), ref(other) + `${sha}\trefs/tags/desktop-v1.2.3^{}\n`]) {
    const result = dispatch([rc], tag);
    expect(result.status).toBe(0);
    expect(result.writes).toContain("release upload desktop-v1.2.3");
  }
});
