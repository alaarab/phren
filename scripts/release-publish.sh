#!/usr/bin/env bash
# Publishes and verifies one package for release.yml.
# Usage: release-publish.sh <name> <directory-or-tarball> [independent-version].
# INPUT_VERSION, GITHUB_SHA and GITHUB_STEP_SUMMARY come from the workflow.
#
# A version already on npm is never published again (npm refuses, and the step
# would fail though the release shipped): when npm says it came from this
# commit, or records no commit (a tarball from pnpm pack carries none), the
# step notes it and succeeds; when npm names another commit it fails, since the
# version on npm is not the one this run built. Independently versioned
# packages reuse an existing npm version across CLI release commits.
set -euo pipefail

name="$1"
target="$2"
independent_version="${3:-}"
version="${independent_version:-${INPUT_VERSION:?INPUT_VERSION is not set}}"
spec="$name@$version"

lookup_release() {
  local found
  if ! found=$(npm view "$spec" version gitHead --json --prefer-online 2>/dev/null) && [ -z "$found" ]; then
    echo "::error::npm view failed for $spec without a registry response." >&2
    return 1
  fi
  # One lookup for both fields, so a registry error can't pass for missing gitHead.
  FOUND="$found" PACKAGE_VERSION="$version" node -e '
  const text = process.env.FOUND.trim();
  const found = text ? JSON.parse(text) : undefined;
  const entry = typeof found === "string" ? { version: found } : found;
  if (entry && typeof entry === "object" && !Array.isArray(entry) && entry.error) {
    if (entry.error.code === "E404") { console.log("absent"); process.exit(0); }
    require("node:fs").writeSync(2, "npm view failed: " + text + "\n"); process.exit(1);
  }
  if (entry === undefined || entry === null || Array.isArray(entry) && !entry.length || typeof entry === "object" && !Array.isArray(entry) && !Object.keys(entry).length) { console.log("absent"); process.exit(0); }
  if (Array.isArray(entry) || entry.version !== process.env.PACKAGE_VERSION) { require("node:fs").writeSync(2, "npm answered for another version: " + text + "\n"); process.exit(1); }
  console.log("present " + (typeof entry.gitHead === "string" ? entry.gitHead : ""));
'
}

check_existing_release() {
  local head="${1#present }"
  if [ "$1" = "absent" ]; then
    echo "::error::Could not confirm published metadata for $spec."
    exit 1
  fi
  if [ -n "$head" ] && [ "$head" != "$GITHUB_SHA" ] && [ -z "$independent_version" ]; then
    echo "::error::$spec is already on npm, published from $head, not this commit ($GITHUB_SHA). Bump the version to publish this commit."
    exit 1
  fi
}

# Keep credentials out of registry reads, installs and the first publish.
fallback_token=${NODE_AUTH_TOKEN:-}
unset NODE_AUTH_TOKEN
publish_package() (
  if output=$(npm publish "$target" --access public --provenance 2>&1); then
    printf '%s\n' "$output"
    return 0
  fi
  printf '%s\n' "$output" >&2
  # npm reports ENEEDAUTH when the trusted publisher exchange yielded no token.
  if [ -z "$fallback_token" ] || ! grep -Eq 'code ENEEDAUTH([[:space:]]|$)' <<< "$output"; then
    return 1
  fi
  echo "::notice::Using NPM_TOKEN fallback for $spec."
  config=$(mktemp)
  trap 'rm -f "$config"' EXIT
  printf '%s\n' '//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}' > "$config"
  NODE_AUTH_TOKEN="$fallback_token" NPM_CONFIG_USERCONFIG="$config" npm publish "$target" --access public --provenance
)

answer=$(lookup_release)
publish_conflict=false
if [ "$answer" = "absent" ]; then
  if publish_output=$(publish_package 2>&1); then
    printf '%s\n' "$publish_output"
    publication="Publish completed for $spec."
  else
    printf '%s\n' "$publish_output" >&2
    if ! grep -Fiq 'cannot publish over ' <<< "$publish_output"; then
      exit 1
    fi
    echo "::notice::npm refused to republish $spec. Checking when the version becomes available."
    publish_conflict=true
    publication="npm reported that $spec was already published."
  fi
else
  check_existing_release "$answer"
  publication="Reused $spec from npm."
  echo "::notice::$publication"
fi

# Verify with public reads, without the publishing credential. Revalidate npm's
# cached metadata on every attempt so it can see a version that just went live.
wait_seconds=${NPM_VERIFY_TIMEOUT_SECONDS:-1800}
interval_seconds=${NPM_VERIFY_INTERVAL_SECONDS:-15}
deadline=$((SECONDS + wait_seconds))
remaining=$wait_seconds
wait_for_retry() {
  remaining=$((deadline - SECONDS))
  if (( remaining <= 0 )); then
    echo "::error::$1"
    exit 1
  fi
  sleep "$((remaining < interval_seconds ? remaining : interval_seconds))"
  remaining=$((deadline - SECONDS))
}

while true; do
  if resolved=$(npm view "$spec" version --prefer-online --fetch-retries=0 \
    --fetch-timeout="$((remaining > 0 ? remaining * 1000 : 1000))" 2>/dev/null) && [ "$resolved" = "$version" ]; then
    break
  fi
  wait_for_retry "$spec did not resolve on npm within ${wait_seconds}s. The publish may be staged for 2FA approval."
done

if "$publish_conflict"; then
  answer=$(lookup_release)
  check_existing_release "$answer"
fi

install_dir=$(mktemp -d "${TMPDIR:-/tmp}/phren-npm-verify.XXXXXXXX")
trap 'rm -rf "$install_dir"' EXIT
# Metadata can reach the registry before the tarball. Never reuse a partial install.
while true; do
  attempt=$(mktemp -d "$install_dir/attempt.XXXXXXXX")
  printf '{"private":true}\n' > "$attempt/package.json"
  if (
    cd "$attempt" && npm install --no-save --ignore-scripts --no-audit --no-fund \
      --prefer-online --fetch-retries=0 --cache "$attempt/cache" "$spec"
  ); then
    break
  fi
  rm -rf "$attempt"
  wait_for_retry "Clean npm install of $spec failed."
done
node -e '
const [manifest, expected] = process.argv.slice(1);
try {
  const { version } = JSON.parse(require("node:fs").readFileSync(manifest, "utf8"));
  if (version !== expected) throw new Error("expected " + expected + ", found " + version);
} catch (error) {
  require("node:fs").writeSync(2, "::error::Could not verify the installed package version: " + error.message + "\n");
  process.exitCode = 1;
}
' "$attempt/node_modules/$name/package.json" "$version"
echo "$publication Verified that $spec resolves and installs from npm." >> "$GITHUB_STEP_SUMMARY"
