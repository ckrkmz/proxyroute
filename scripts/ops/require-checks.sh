#!/usr/bin/env bash
# Only accept the latest main push checks for this exact commit.
set -euo pipefail
repo=${1:?repository required}
sha=${2:?commit required}
[[ "$repo" =~ ^[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+$ && "$sha" =~ ^[0-9a-f]{40}$ ]] || exit 2
runs="$(gh api "repos/$repo/actions/workflows/check.yml/runs?event=push&branch=main&head_sha=$sha&per_page=1")"
identity="$(jq -er --arg sha "$sha" --arg repo "$repo" '
  .workflow_runs[0] | select(.head_sha == $sha and .head_repository.full_name == $repo
  and .head_branch == "main" and .event == "push"
  and .status == "completed" and .conclusion == "success")
  | [.id,.run_attempt] | select(all(.[]; type == "number")) | join(":")' <<< "$runs")" ||
  { echo "Missing successful Gateway checks for $sha" >&2; exit 1; }
[[ "$identity" =~ ^([1-9][0-9]*):([1-9][0-9]*)$ ]] || exit 1
run=${BASH_REMATCH[1]} attempt=${BASH_REMATCH[2]}
# A partial rerun must not borrow green jobs from a different attempt.
gh api "repos/$repo/actions/runs/$run/attempts/$attempt/jobs?per_page=100" |
  jq -e --arg sha "$sha" --argjson run "$run" --argjson attempt "$attempt" '
    ([.jobs[].name] | sort) == ["docker","gateway","security","systemd"] and
    .total_count == (.jobs | length) and
    all(.jobs[]; .run_id == $run and .run_attempt == $attempt and .head_sha == $sha
        and .status == "completed" and .conclusion == "success")' >/dev/null ||
  { echo "Missing or unsuccessful gateway/security/docker/systemd jobs for $sha" >&2; exit 1; }
printf '%s\n' "$identity"
