#!/usr/bin/env bash
# Require the configured CodeQL languages on the exact release commit.
set -euo pipefail
repo=${1:?repository required}
sha=${2:?commit required}
[[ "$repo" =~ ^[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+$ && "$sha" =~ ^[0-9a-f]{40}$ ]] || exit 2
api="repos/$repo/code-scanning"
[[ "$(gh api "repos/$repo/branches/main" --jq .commit.sha)" == "$sha" ]] || {
  echo "Release commit is no longer main" >&2; exit 1;
}
gh api "$api/analyses?ref=refs/heads/main&tool_name=CodeQL&per_page=100" |
  jq -e --arg sha "$sha" '
    [.[] | select(.commit_sha == $sha and .tool.name == "CodeQL")]
    | group_by(.category) | map(max_by(.id))
    | all(.[]; (.error // "") == "") and
      (map(.category) | contains(["/language:actions","/language:javascript-typescript","/language:python"]))
  ' >/dev/null || { echo "Missing or failed CodeQL analysis" >&2; exit 1; }
gh api --paginate "$api/alerts?ref=refs/heads/main&state=open&per_page=100" |
  jq -se 'length > 0 and all(.[]; type == "array" and length == 0)' >/dev/null ||
  { echo "Unresolved code scanning alerts" >&2; exit 1; }
