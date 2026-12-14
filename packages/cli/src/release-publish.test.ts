import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const script = path.resolve("scripts/release-publish.sh");
const scratch = path.resolve(".scratch");
const dirs: string[] = [];

function run(
  viewOutput: string,
  viewExit = 0,
  args = ["@phren/cli", "."],
  options: { publishError?: string; visibility?: "delayed" | "staged"; install?: "delayed" | "failed"; installedVersion?: string } = {},
) {
  const version = args[2] ?? "1.2.3";
  mkdirSync(scratch, { recursive: true });
  const dir = realpathSync(mkdtempSync(path.join(scratch, "release-publish-")));
  dirs.push(dir);
  writeFileSync(path.join(dir, "view.json"), viewOutput);
  writeFileSync(path.join(dir, "npm"), `#!/usr/bin/env bash
if [ "$1" != publish ] && [ -n "$NODE_AUTH_TOKEN" ]; then exit 2; fi
case "$1" in
  view)
    test "$2" = "$PACKAGE_NAME@$PACKAGE_VERSION" || exit 2
    if [ "$4" = gitHead ]; then
      if [ -f "$FAKE_NPM_DIR/visible" ]; then
        printf '{"version":"%s","gitHead":"abc"}\n' "$PACKAGE_VERSION"
        exit 0
      fi
      cat "$FAKE_NPM_DIR/view.json"
      exit "${viewExit}"
    fi
    case "$VISIBILITY" in
      staged) exit 1 ;;
      delayed)
        if [ ! -f "$FAKE_NPM_DIR/waited" ]; then
          touch "$FAKE_NPM_DIR/waited"
          echo 0.0.0
          exit 0
        fi
        ;;
    esac
    touch "$FAKE_NPM_DIR/visible"
    echo "$PACKAGE_VERSION"
    ;;
  publish)
    echo "$*" > "$FAKE_NPM_DIR/published"
    if [ -n "$NODE_AUTH_TOKEN" ]; then
      test -f "$NPM_CONFIG_USERCONFIG" && test "$PUBLISH_ERROR" = "npm error code ENEEDAUTH" || exit 2
      exit 0
    fi
    if [ -n "$PUBLISH_ERROR" ]; then
      echo "$PUBLISH_ERROR" >&2
      exit 1
    fi
    ;;
  install)
    test -f "$FAKE_NPM_DIR/visible" || exit 2
    case "$PWD" in "$FAKE_NPM_DIR"/*) ;; *) exit 2 ;; esac
    for spec in "$@"; do :; done
    test "$spec" = "$PACKAGE_NAME@$PACKAGE_VERSION" || exit 2
    if [ "$INSTALL" = failed ]; then exit 1; fi
    if [ "$INSTALL" = delayed ]; then
      if [ ! -f "$FAKE_NPM_DIR/first" ]; then
        echo "$PWD" > "$FAKE_NPM_DIR/first"
        exit 1
      fi
      test "$PWD" != "$(cat "$FAKE_NPM_DIR/first")" || exit 2
    fi
    mkdir -p "node_modules/$PACKAGE_NAME"
    printf '{"version":"%s"}\n' "$INSTALLED_VERSION" > "node_modules/$PACKAGE_NAME/package.json"
    ;;
  *) exit 2 ;;
esac
`);
  chmodSync(path.join(dir, "npm"), 0o755);
  const result = spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${dir}${path.delimiter}${process.env.PATH}`,
      TMPDIR: dir,
      FAKE_NPM_DIR: dir,
      NODE_AUTH_TOKEN: "test-only",
      INPUT_VERSION: "1.2.3",
      GITHUB_SHA: "abc",
      GITHUB_STEP_SUMMARY: path.join(dir, "summary"),
      PACKAGE_NAME: args[0],
      PACKAGE_VERSION: version,
      NPM_VERIFY_TIMEOUT_SECONDS: options.visibility === "delayed" || options.install === "delayed" ? "2" : "0",
      NPM_VERIFY_INTERVAL_SECONDS: "0",
      VISIBILITY: options.visibility ?? "",
      PUBLISH_ERROR: options.publishError ?? "",
      INSTALL: options.install ?? "",
      INSTALLED_VERSION: options.installedVersion ?? version,
    },
  });
  let published: string | undefined;
  try { published = readFileSync(path.join(dir, "published"), "utf8"); } catch { published = undefined; }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, published };
}

afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe.skipIf(process.platform === "win32")("release-publish.sh", () => {
  it("publishes a version npm answers E404 for", () => {
    const answer = JSON.stringify({ error: { code: "E404", summary: "No match found for version 1.2.3" } });
    const result = run(answer, 1);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.published).toContain("publish . --access public --provenance");
  });

  it("retries missing OIDC login with a publish-only token", () => {
    const result = run("", 0, undefined, { publishError: "npm error code ENEEDAUTH" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Using NPM_TOKEN fallback");
  });

  it("publishes when npm answers nothing", () => {
    expect(run("").published).toBeDefined();
  });

  it("stops before publishing if npm view fails without a response", () => {
    const result = run("", 1);
    expect(result.status).not.toBe(0);
    expect(result.published).toBeUndefined();
  });

  it("retries an unavailable agent tarball in a fresh directory", () => {
    const result = run("", 0, ["@phren/agent", "phren-agent-1.2.3.tgz"], { install: "delayed" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.published).toContain("publish phren-agent-1.2.3.tgz --access public --provenance");
  });

  it("blocks a resumed release if the existing CLI cannot install", () => {
    const result = run('{"version":"1.2.3","gitHead":"abc"}', 0, undefined, { install: "failed" });
    expect(result.published).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Clean npm install of @phren/cli@1.2.3 failed");
  });

  it("fails when npm accepts the publish but keeps the version staged", () => {
    const result = run("", 0, undefined, { visibility: "staged" });
    expect(result.published).toBeDefined();
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("The publish may be staged for 2FA approval");
  });

  it("resumes after a duplicate publish refusal once the exact version is visible", () => {
    const result = run("", 0, undefined, {
      publishError: "npm error 403 You cannot publish over the previously published versions: 1.2.3.",
      visibility: "delayed",
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });

  it("fails on another npm error without publishing", () => {
    const result = run(JSON.stringify({ error: { code: "E500", summary: "registry down" } }), 1);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("npm view failed");
    expect(result.published).toBeUndefined();
  });

  it("skips a version already published from this commit", () => {
    const result = run(JSON.stringify({ version: "1.2.3", gitHead: "abc" }));
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.published).toBeUndefined();
  });

  it("fails when an already published version installs with the wrong version", () => {
    const result = run('{"version":"1.2.3","gitHead":"abc"}', 0, undefined, { installedVersion: "1.2.4" });
    expect(result.published).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr, result.stdout + result.stderr).toContain("expected 1.2.3, found 1.2.4");
  });

  it("publishes an unpublished optional package at its own version", () => {
    const result = run('{"error":{"code":"E404"}}', 1, ["@phren/code", "phren-code-0.2.15.tgz", "0.2.15"]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.published).toContain("publish phren-code-0.2.15.tgz --access public --provenance");
  });

  it("reuses an independent version from an earlier CLI release", () => {
    const result = run('{"version":"0.2.15","gitHead":"def"}', 0, ["@phren/code", "phren-code-0.2.15.tgz", "0.2.15"]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.published).toBeUndefined();
  });

  it("fails on a version published from another commit", () => {
    const result = run(JSON.stringify({ version: "1.2.3", gitHead: "def" }));
    expect(result.status).not.toBe(0);
    expect(result.published).toBeUndefined();
  });
});
