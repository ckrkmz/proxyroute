#!/usr/bin/env bash
# Read GitHub's release metadata from stdin immediately before publishing by ID.
set -euo pipefail
version=${1:?version required}
sha=${2:?commit required}
cd "${3:?verified local assets required}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$sha" =~ ^[0-9a-f]{40}$ ]] || exit 2
name="proxyroute-$version.tgz"
expected="$(sha256sum "$name" "$name.sha256" "$name.sha256.sig" proxyroute-install.pyz |
  jq -Rs 'split("\n") | map(select(length>0) | split("  ") | {name:.[1], digest:("sha256:"+.[0])}) | sort_by(.name)')"
jq -e --arg tag "v$version" --arg sha "$sha" --argjson expected "$expected" '
  .draft == true and .prerelease == false and .tag_name == $tag and .target_commitish == $sha
  and (.assets | length) == 4 and all(.assets[]; .state == "uploaded")
  and (.assets | map({name,digest}) | sort_by(.name)) == $expected' >/dev/null ||
  { echo "Draft changed or remote asset digests do not match the verified local files." >&2; exit 1; }
