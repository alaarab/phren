#!/usr/bin/env bash
# List the finished jobs of one CI run attempt that did not pass, one per line:
#   no-runner<TAB><job>   GitHub never gave the job a runner; no step ran
#   failed<TAB><job>      anything else: a failure, a timeout, a cancellation
#
# A job without a runner ends as `cancelled`, like one a person cancelled, so
# only GitHub's own annotation on it counts. A failed lookup exits non-zero.
set -euo pipefail

run_id="${1:?usage: ci-unpassed-jobs.sh <run-id> <attempt>}"
attempt="${2:?usage: ci-unpassed-jobs.sh <run-id> <attempt>}"
repo="repos/${GH_REPO:?GH_REPO is required}"

jobs="$(gh api --paginate "$repo/actions/runs/$run_id/attempts/$attempt/jobs?per_page=100" --jq '
  .jobs[]
  | select(.status == "completed")
  | select(.conclusion as $c | ["success", "skipped", "neutral"] | index($c) | not)
  | [(.id | tostring), .conclusion, (.steps | length | tostring), .name] | join("\t")')"
[ -n "$jobs" ] || exit 0

while IFS=$'\t' read -r id conclusion steps name; do
  kind=failed
  if [ "$conclusion" = cancelled ] && [ "$steps" = 0 ]; then
    messages="$(gh api "$repo/check-runs/$id/annotations" --jq '.[].message')"
    case "$messages" in
      *"was not acquired by Runner of type hosted"*) kind=no-runner ;;
    esac
  fi
  printf '%s\t%s\n' "$kind" "$name"
done <<<"$jobs"
