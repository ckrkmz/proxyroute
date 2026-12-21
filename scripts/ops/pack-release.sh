#!/usr/bin/env bash
# Build the release locally, then upload these exact assets to the draft before signing.
set -euo pipefail
umask 077
export LC_ALL=C

die() { printf 'pack-release: %s\n' "$*" >&2; exit 1; }
(( $# >= 1 && $# <= 3 )) || die 'Usage: pack-release.sh <version> [<commit>] [<output-dir>]'
ver=${1#v}
[[ "$ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "Not a release version: $ver"
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(git -C "$here" rev-parse --show-toplevel)"
git -C "$repo" symbolic-ref --quiet HEAD >/dev/null || die 'Check out the reviewed local branch first.'
[[ -z "$(git -C "$repo" status --porcelain --untracked-files=no)" ]] || die 'Commit or stash tracked changes before packing.'
sha="$(git -C "$repo" rev-parse --verify --end-of-options "${2:-HEAD}^{commit}")" || die 'Invalid commit.'
git -C "$repo" merge-base --is-ancestor "$sha" HEAD || die 'The commit is not on the local branch.'

out="$(realpath -m -- "${3:-./dist-release/$ver}")"
state="${XDG_STATE_HOME:-$HOME/.local/state}/proxyroute-release"
state="$(realpath -m -- "$state")"
case "$state/" in
  "$repo/"*) die 'Release state must be outside the repository.' ;;
esac

work="$(mktemp -d)"
tree="$work/tree"
manifest_tmp=
cleanup() {
  if [[ -n "$manifest_tmp" ]]; then rm -f -- "$manifest_tmp"; fi
  if [[ -e "$tree/.git" ]]; then git -C "$repo" worktree remove --force "$tree"; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
git -C "$repo" worktree add --detach "$tree" "$sha"

name="proxyroute-$ver.tgz"
(
  cd "$tree"
  [[ "$(node -p 'require("./package.json").version')" == "$ver" &&
     "$(node -p 'require("./cli/package.json").version')" == "$ver" ]] ||
    die "The commit's package versions must both equal $ver."
  npm ci --ignore-scripts --no-audit --no-fund
  npm --prefix cli ci --ignore-scripts --no-audit --no-fund
  NEXT_TELEMETRY_DISABLED=1 npm run cli:pack
  python3 -I scripts/ops/build-installer.py "$work/proxyroute-install.pyz" --check
  bash scripts/ops/test-update.sh "$name"
  node scripts/ops/lock-sbom.mjs generate "$work/evidence"
  python3 -I scripts/ops/release-evidence.py record-recovery "$name" "$ver" "$work/evidence/recovery.json"
  python3 -I scripts/ops/test-upgrade.py --latest "$name"
  node scripts/ops/lock-sbom.mjs verify "$work/evidence"
)

tar -tzf "$tree/$name" > "$work/contents"
if awk '
  /(^|\/)node_modules\// { next }
  /(^|\/)(AGENTS\.md|production-upgrade-plan\.md|\.env|data\.sqlite|[^/]*\.(key|pem))\/?$/ { found=1 }
  END { exit !found }
' "$work/contents"; then
  die 'Tarball contains files that must not ship.'
fi
(cd "$tree" && sha256sum "$name" > "$work/$name.sha256")
read -r digest _ < "$work/$name.sha256"

mkdir -p -- "$out"
install -m 0644 -- "$tree/$name" "$work/$name.sha256" "$work/proxyroute-install.pyz" "$out/"
install -d -m 0700 -- "$state"
if git -C "$state" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  die 'Release state must be outside any repository.'
fi
evidence="$state/$ver-$sha-$digest"
if [[ ! -e "$evidence" ]]; then
  mkdir -m 0700 -- "$evidence"
  install -m 0600 -- "$work/evidence/"*.json "$evidence/"
fi
echo "Local recovery and lock inventories: $evidence"
manifest_tmp="$(mktemp "$state/.manifest.XXXXXXXX")"
printf '%s %s\n' "$sha" "$digest" > "$manifest_tmp"
chmod 0600 -- "$manifest_tmp"
mv -fT -- "$manifest_tmp" "$state/$ver"
manifest_tmp=
printf 'Packed v%s from %s in %s. Upload these assets to the draft before signing.\n' "$ver" "$sha" "$out"
