#!/usr/bin/env bash
# Sign and publish a draft release. Run on the maintainer's machine, never
# in CI: the signing key must not be reachable from GitHub.
#
#   scripts/ops/sign-release.sh 0.5.22
#
# The "Release" workflow creates the release as a draft, which hosts do not
# see (releases/latest skips drafts). Use pack-release.sh and upload its assets to
# the draft before signing. This verifies the draft against the local build.
set -euo pipefail
export LC_ALL=C

ver="${1:?usage: sign-release.sh <version>}"
ver="${ver#v}"
[[ "$ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Not a release version: $ver" >&2; exit 2; }
repo="${PROXYROUTE_UPDATE_REPO:-ckrkmz/proxyroute}"
key="${RELEASE_SIGNING_KEY:-$HOME/.ssh/proxyroute-release-signing}"
here="$(cd "$(dirname "$0")" && pwd)"
signers="$here/release-signers"
name="proxyroute-$ver.tgz"
manifest="${XDG_STATE_HOME:-$HOME/.local/state}/proxyroute-release/$ver"
[[ -f "$manifest" && ! -L "$manifest" && -r "$manifest" ]] ||
  { echo "Local manifest missing; run pack-release.sh $ver first." >&2; exit 1; }
record="$(< "$manifest")"
[[ "$record" =~ ^([0-9a-f]{40})[[:space:]]([0-9a-f]{64})$ ]] ||
  { echo "Malformed local release manifest for $ver." >&2; exit 1; }
packed_sha=${BASH_REMATCH[1]} packed_digest=${BASH_REMATCH[2]}

[[ -r "$key" ]] || { echo "Signing key not found: $key" >&2; exit 1; }
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT

draft="$(gh release view "v$ver" --repo "$repo" --json isDraft -q .isDraft)"
[[ "$draft" == true ]] || { echo "v$ver is not a draft release; refusing to re-sign a published release" >&2; exit 1; }
sha="$(gh api "repos/$repo/releases" --paginate \
  -q ".[] | select(.tag_name == \"v$ver\") | .target_commitish")"
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "Release target is not a commit sha: $sha" >&2; exit 1; }
[[ "$sha" == "$packed_sha" ]] || { echo 'Draft release target differs from the locally packed commit.' >&2; exit 1; }
git -C "$here" cat-file -e "$sha^{commit}" 2>/dev/null \
  && git -C "$here" merge-base --is-ancestor "$sha" HEAD \
  || { echo "Release commit $sha is not on the local branch; review it before signing" >&2; exit 1; }

gh release download "v$ver" --repo "$repo" --dir "$work" --pattern "$name" --pattern "$name.sha256"
grep -qxE "[0-9a-f]{64}  ${name//./\\.}" "$work/$name.sha256" || { echo "Malformed checksum file" >&2; exit 1; }
(cd "$work" && sha256sum --quiet -c "$name.sha256")
actual="$(sha256sum "$work/$name")"
[[ "${actual%% *}" == "$packed_digest" ]] ||
  { echo 'Draft tarball differs from the local build; upload the assets from pack-release.sh.' >&2; exit 1; }
pkg_ver="$(tar -xzOf "$work/$name" package/package.json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).version))')"
[[ "$pkg_ver" == "$ver" ]] || { echo "Tarball version $pkg_ver differs from $ver" >&2; exit 1; }

ssh-keygen -q -Y sign -f "$key" -n proxyroute-release "$work/$name.sha256"
ssh-keygen -Y verify -f "$signers" -I proxyroute-release -n proxyroute-release \
  -s "$work/$name.sha256.sig" < "$work/$name.sha256" >/dev/null

gh release upload "v$ver" "$work/$name.sha256.sig" --repo "$repo" --clobber
gh release edit "v$ver" --repo "$repo" --draft=false --latest
echo "Signed and published v$ver (commit $sha)."
