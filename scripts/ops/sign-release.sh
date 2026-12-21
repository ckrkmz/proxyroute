#!/usr/bin/env bash
# Sign and publish a draft release. Run on the maintainer's machine, never
# in CI: the signing key must not be reachable from GitHub.
#
#   scripts/ops/sign-release.sh 0.5.22
#   bash scripts/ops/sign-release.sh 0.5.22 --check  # read-only preflight
#
# The "Release" workflow creates the release as a draft, which hosts do not
# see (releases/latest skips drafts). Use pack-release.sh and upload its assets to
# the draft before signing. This verifies the draft against the local build.
set -euo pipefail
export LC_ALL=C

ver="${1:?usage: sign-release.sh <version> [--check]}"
if [[ $# -gt 2 || ( $# -eq 2 && "${2:-}" != --check ) ]]; then
  echo "usage: sign-release.sh <version> [--check]" >&2
  exit 2
fi
ver="${ver#v}"
[[ "$ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Not a release version: $ver" >&2; exit 2; }
repo="${PROXYROUTE_UPDATE_REPO:-ckrkmz/proxyroute}"
key="${RELEASE_SIGNING_KEY:-$HOME/.ssh/proxyroute-release-signing}"
here="$(cd "$(dirname "$0")" && pwd)"
root="$(git -C "$here" rev-parse --show-toplevel)"
signers="$here/release-signers"
name="proxyroute-$ver.tgz"
manifest="${XDG_STATE_HOME:-$HOME/.local/state}/proxyroute-release/$ver"
[[ -f "$manifest" && ! -L "$manifest" && -r "$manifest" ]] ||
  { echo "Local manifest missing; run pack-release.sh $ver first." >&2; exit 1; }
record="$(< "$manifest")"
[[ "$record" =~ ^([0-9a-f]{40})[[:space:]]([0-9a-f]{64})$ ]] ||
  { echo "Malformed local release manifest for $ver." >&2; exit 1; }
packed_sha=${BASH_REMATCH[1]} packed_digest=${BASH_REMATCH[2]}

[[ "${2:-}" == --check || -r "$key" ]] || { echo "Signing key not found: $key" >&2; exit 1; }
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT

sha="$packed_sha"
checks="$(bash "$here/require-checks.sh" "$repo" "$sha")"
bash "$here/require-codeql.sh" "$repo" "$sha"
id="$(gh api "repos/$repo/releases" --paginate \
  -q ".[] | select(.tag_name == \"v$ver\" and .draft == true and .target_commitish == \"$sha\") | .id")"
[[ "$id" =~ ^[1-9][0-9]*$ ]] || { echo 'Expected one draft targeting the locally packed commit.' >&2; exit 1; }
git -C "$here" cat-file -e "$sha^{commit}" 2>/dev/null \
  && git -C "$here" merge-base --is-ancestor "$sha" HEAD \
  || { echo "Release commit $sha is not on the local branch; review it before signing" >&2; exit 1; }

gh release download "v$ver" --repo "$repo" --dir "$work" --pattern "$name" --pattern "$name.sha256" --pattern proxyroute-install.pyz
mkdir "$work/source"
git -C "$root" archive --format=tar "$sha" -- scripts/ops README.md README.tr.md \
  package.json package-lock.json cli/package.json cli/package-lock.json \
  tests/package.json tests/package-lock.json gitbook/package.json gitbook/package-lock.json > "$work/source.tar"
tar -xf "$work/source.tar" -C "$work/source"
python3 -I "$work/source/scripts/ops/build-installer.py" "$work/expected.pyz" --check
cmp "$work/expected.pyz" "$work/proxyroute-install.pyz" || { echo "Unexpected installer contents" >&2; exit 1; }
printf '%s  %s\n' "$packed_digest" "$name" | cmp - "$work/$name.sha256" ||
  { echo "Unexpected checksum file" >&2; exit 1; }
actual="$(sha256sum "$work/$name")"
[[ "${actual%% *}" == "$packed_digest" ]] ||
  { echo 'Draft tarball differs from the local build; upload the assets from pack-release.sh.' >&2; exit 1; }
if [[ -f "$work/source/scripts/ops/release-evidence.py" ]]; then
  evidence="$manifest-$sha-$packed_digest"
  node "$work/source/scripts/ops/lock-sbom.mjs" verify "$evidence"
  python3 -I - "$work/source/scripts/ops/release-evidence.py" "$evidence/recovery.json" "$packed_digest" "$ver" <<'PY'
import json, pathlib, runpy, sys
expected = runpy.run_path(sys.argv[1])["recovery_record"](sys.argv[3], sys.argv[4])
if json.loads(pathlib.Path(sys.argv[2]).read_bytes()) != expected:
    sys.exit("Local recovery record does not match the draft. Repack the reviewed commit.")
PY
fi
pkg_ver="$(tar -xzOf "$work/$name" package/package.json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).version))')"
[[ "$pkg_ver" == "$ver" ]] || { echo "Tarball version $pkg_ver differs from $ver" >&2; exit 1; }

if [[ "${2:-}" == --check ]]; then
  echo "Verified v$ver draft against local build ($sha). No signing or publishing."
  exit 0
fi

ssh-keygen -q -Y sign -f "$key" -n proxyroute-release "$work/$name.sha256"
ssh-keygen -Y verify -f "$signers" -I proxyroute-release -n proxyroute-release \
  -s "$work/$name.sha256.sig" < "$work/$name.sha256" >/dev/null

gh release upload "v$ver" "$work/$name.sha256.sig" --repo "$repo" --clobber
[[ "$(bash "$here/require-checks.sh" "$repo" "$sha")" == "$checks" ]] ||
  { echo 'Gateway checks changed while signing; review the new run.' >&2; exit 1; }
gh api "repos/$repo/releases/$id" | bash "$here/verify-draft.sh" "$ver" "$sha" "$work"
bash "$here/require-codeql.sh" "$repo" "$sha"
gh api --silent --method PATCH "repos/$repo/releases/$id" -F draft=false -f make_latest=true
echo "Signed and published v$ver (commit $sha)."
