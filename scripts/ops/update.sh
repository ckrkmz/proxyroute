#!/usr/bin/env bash
# proxyroute updater: installs a GitHub release of this project.
#
#   update              show current/latest and install after confirmation
#   update --check      only show current/latest
#   update --yes [VER]  install VER (default: latest) without asking
#   update --install-only  provision an empty npm prefix for the host installer
#   update --from-request
#                       run by proxyroute-update.service when the dashboard asks for an
#                       update. Always installs the latest release and never a version
#                       taken from the request, so the app user cannot force a downgrade.
#
# Runs as root. Each release ships proxyroute-<ver>.tgz, its .sha256 and .sha256.sig. The
# .sha256 must carry a valid SSH signature from a key in $SIGNERS (installed by
# install-updater.sh; the signing key never lives on GitHub, so a compromised GitHub
# account cannot publish an installable release), and the tarball must match it.
# Without an explicit version the updater refuses to go backwards. When the service
# does not come back healthy, the previously installed tarball is reinstalled.
set -uo pipefail
export LC_ALL=C

# shellcheck source=/dev/null
[[ -r /etc/default/proxyroute-update ]] && . /etc/default/proxyroute-update

REPO="${PROXYROUTE_UPDATE_REPO:-ckrkmz/proxyroute}"
DATA="${DATA_DIR:-/opt/proxyroute_data}"
UNIT="${PROXYROUTE_UNIT:-proxyroute.service}"
PORT="${PROXYROUTE_PORT:-20128}"
CACHE="${PROXYROUTE_UPDATE_CACHE:-/var/cache/proxyroute-update}"
LIB="${PROXYROUTE_UPDATE_LIB:-/usr/local/lib/proxyroute-update}"
BACKUP="${UPDATE_BACKUP:-1}"
HEALTH_TIMEOUT="${UPDATE_HEALTH_TIMEOUT:-120}"
KEEP_TARBALLS=3
KEEP_BACKUPS="${UPDATE_KEEP_BACKUPS:-5}"
UPDATE_BACKUPS="/var/backups/proxyroute-update"
SIGNERS="${PROXYROUTE_UPDATE_SIGNERS:-/etc/proxyroute-update/allowed_signers}"
SIG_IDENTITY=proxyroute-release
SIG_NAMESPACE=proxyroute-release
VERSION_RE='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?$'

mode=interactive
target=""
explicit=0
for arg in "$@"; do
  case "$arg" in
    --check) mode=check ;;
    --yes|-y) mode=yes ;;
    --from-request) mode=request ;;
    --install-only) mode=install ;;
    -h|--help) sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) target="$arg"; explicit=1 ;;
  esac
done
if [[ "$mode" == install && $# != 1 ]]; then
  echo '--install-only accepts no other arguments' >&2
  exit 2
fi

log() { printf '[update] %s\n' "$*" >&2; }

# DATA is writable by the app account. Use a pinned directory and keep the
# temporary file open until it is ready to replace the old status.
data_action() {
  python3 -I - "$DATA" "$@" <<'PY'
import datetime
import json
import os
import sys
import uuid

data, action, *args = sys.argv[1:]
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
directory = os.open("/", flags)
try:
    try:
        for part in os.path.abspath(data).split("/")[1:]:
            if not part:
                continue
            child = os.open(part, flags, dir_fd=directory)
            os.close(directory)
            directory = child
    except FileNotFoundError:
        sys.exit(0)
    if action == "unlink-request":
        try:
            os.unlink("update-request", dir_fd=directory)
        except FileNotFoundError:
            pass
    else:
        state, message, version = args
        at = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        owner = os.fstat(directory)
        tmp = ".update-status." + uuid.uuid4().hex
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                json.dump(dict(state=state, version=version, message=message, at=at), stream, separators=(",", ":"))
                stream.write("\n")
                stream.flush()
                os.fchown(stream.fileno(), owner.st_uid, owner.st_gid)
                os.fchmod(stream.fileno(), 0o644)
                os.fsync(stream.fileno())
                os.rename(tmp, "update-status.json", src_dir_fd=directory, dst_dir_fd=directory)
        finally:
            try:
                os.unlink(tmp, dir_fd=directory)
            except FileNotFoundError:
                pass
finally:
    os.close(directory)
PY
}

status() {
  data_action publish "$1" "$2" "${3:-}" || log "Could not publish update status"
  return 0
}

fail() { status failed "$1" "${2:-}"; log "$1"; exit 1; }

[[ "$(id -u)" == 0 ]] || { echo "update must run as root" >&2; exit 1; }
[[ -z "$target" || "$target" =~ $VERSION_RE ]] || { echo "Invalid version: $target" >&2; exit 2; }

exec 9>/run/proxyroute-update.lock
flock -n 9 || { log "Another update is running"; exit 1; }

# The request file only means "update now"; its content is never read.
if [[ "$mode" == request ]]; then
  data_action unlink-request || fail "Could not remove update request"
fi

GLOBAL_ROOT="$(npm root -g)" || fail "npm not found"
current="$(node -p 'require(process.argv[1]).version' "$GLOBAL_ROOT/proxyroute/package.json" 2>/dev/null || true)"
if [[ "$mode" == install && ( -e "$GLOBAL_ROOT/proxyroute" || -L "$GLOBAL_ROOT/proxyroute" ) ]]; then
  fail "Package already exists; use update instead"
fi

if [[ -z "$target" ]]; then
  [[ "$mode" == check ]] || status checking "Checking for the latest release"
  target="$(curl -fsS --proto '=https' --max-time 20 -H 'Accept: application/vnd.github+json' \
      "https://api.github.com/repos/$REPO/releases/latest" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).tag_name||"").replace(/^v/,""))}catch{}})')"
  [[ "$target" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "Could not read the latest stable release"
fi

echo "Installed: ${current:-none}"
echo "Release:   $target"
[[ "$mode" == check ]] && exit 0

finish_update() {
  local message="$2"
  # Only the independently installed host helper has permission to edit Nginx.
  # Never run a hook from an npm package, a request file or the data directory.
  if [[ "${UPDATE_NGINX:-1}" == 1 && "$target" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ &&
        ( "$current" == 1.1.1 || "${PROXYROUTE_NGINX_RETRY:-0}" == 1 ) &&
        "$(printf '%s\n' 1.1.2 "$target" | sort -V | head -n 1)" == 1.1.2 ]]; then
    if ! python3 -I "$LIB/migrate-nginx.py" "$PORT"; then
      message+="; review Nginx settings (see updater journal)"
    fi
  fi
  status "$1" "$message" "$target"
  log "$message"
}

if [[ "$target" == "$current" ]]; then
  finish_update up_to_date "Already up to date"
  echo "Already up to date."
  exit 0
fi

# Only an operator naming a version on the host may downgrade; "latest" (and so the
# dashboard) never installs something older than what is running.
newest="$(printf '%s\n%s\n' "$current" "$target" | sort -V | tail -n 1)"
if [[ -n "$current" && "$explicit" == 0 && "$newest" != "$target" ]]; then
  fail "Latest release v$target is older than installed v$current; refusing to downgrade" "$target"
fi

if [[ "$mode" == interactive ]]; then
  read -r -p "Install v$target? [y/N] " answer
  [[ "$answer" =~ ^[Yy]$ ]] || exit 1
fi

install -d -m 700 "$CACHE"
name="proxyroute-$target.tgz"
base="https://github.com/$REPO/releases/download/v$target"
status downloading "Downloading v$target" "$target"
[[ -s "$SIGNERS" ]] || fail "No release signing key at $SIGNERS; run install-updater.sh" "$target"
for file in "$name" "$name.sha256" "$name.sha256.sig"; do
  curl -fsSL --proto '=https' --max-time 300 --max-filesize 200000000 -o "$CACHE/$file.part" "$base/$file" \
    || { [[ "$file" == *.sig ]] && fail "Release v$target is not signed; nothing was installed" "$target"; \
         fail "Download failed: $file" "$target"; }
  mv -f "$CACHE/$file.part" "$CACHE/$file" || fail "Could not store download: $file" "$target"
done
if ! ssh-keygen -Y verify -f "$SIGNERS" -I "$SIG_IDENTITY" -n "$SIG_NAMESPACE" \
    -s "$CACHE/$name.sha256.sig" < "$CACHE/$name.sha256" >/dev/null 2>&1; then
  rm -f -- "$CACHE/$name" "$CACHE/$name.sha256" "$CACHE/$name.sha256.sig"
  fail "Release signature is missing or invalid; nothing was installed" "$target"
fi
# The signed file names the tarball, so a signed checksum cannot be reused for another version.
checksum="$(cat "$CACHE/$name.sha256")" || fail "Unreadable checksum file" "$target"
[[ "$checksum" =~ ^[0-9a-f]{64}"  $name"$ ]] || fail "Malformed checksum file" "$target"
actual="$(sha256sum "$CACHE/$name")" || fail "Could not hash download" "$target"
[[ "${actual%% *}" == "${checksum%% *}" ]] || { rm -f "$CACHE/$name"; fail "Checksum mismatch" "$target"; }

# A fresh cache and prefix prove that this archive can install without using
# the registry, packages installed on this host, or cached dependency code.
install_work="$(mktemp -d "$CACHE/.install.XXXXXX")" || fail "Could not create install work directory" "$target"
trap 'rm -rf -- "$install_work"' EXIT
install_offline() {
  npm install -g --offline --ignore-scripts --no-audit --no-fund --cache "$install_work/npm-cache" "$@"
}
stage_root="$(npm root -g --prefix "$install_work/stage")" || fail "Could not locate staged package" "$target"
if ! install_offline --prefix "$install_work/stage" "$CACHE/$name" >&2 ||
   ! node -e 'const p = require(process.argv[1]); if (p.name !== "proxyroute" || p.version !== process.argv[2]) process.exit(1)' \
       "$stage_root/proxyroute/package.json" "$target" ||
   ! npm ls --prefix "$stage_root/proxyroute" --cache "$install_work/npm-cache" --offline --all --omit=dev >&2; then
  fail "Release cannot install offline with bundled dependencies; nothing was installed" "$target"
fi

if [[ "$mode" == install ]]; then
  install_offline "$CACHE/$name" >&2 || fail "Initial installation failed" "$target"
  exit 0
fi

if [[ "$BACKUP" == 1 ]]; then
  status backing_up "Backing up the database" "$target"
  if [[ -f "$LIB/backup.py" ]]; then
    # Updater snapshots live in their own directory so pruning never touches
    # backups an operator took by hand under /var/backups/proxyroute-*.
    install -d -m 700 "$UPDATE_BACKUPS" || fail "Could not create backup directory; nothing was changed" "$target"
    python3 -I "$LIB/backup.py" --data "$DATA" --parent "$UPDATE_BACKUPS" \
      --package "$GLOBAL_ROOT/proxyroute/package.json" --unit "/etc/systemd/system/$UNIT" \
      --no-secrets >/dev/null || fail "Backup failed; nothing was changed" "$target"
  else
    log "backup.py not installed; skipping backup"
  fi
  # Keep the newest few updater snapshots (names come from backup.py's mkdtemp).
  # shellcheck disable=SC2012
  ls -1dt "$UPDATE_BACKUPS"/proxyroute-*/ 2>/dev/null | tail -n +$((KEEP_BACKUPS + 1)) | while read -r old; do
    rm -rf -- "$old"
  done
fi

healthy() {
  local deadline=$((SECONDS + HEALTH_TIMEOUT))
  while (( SECONDS < deadline )); do
    curl -fsS --max-time 5 -o /dev/null "http://127.0.0.1:$PORT/api/health" 2>/dev/null && return 0
    sleep 2
  done
  return 1
}

install_tarball() {
  systemctl stop "$UNIT" || return 1
  install_offline "$1" >&2 || return 1
  systemctl start "$UNIT" && healthy
}

# Rollback target: the tarball of the running version. Installs done by hand have
# none in the cache, so snapshot the installed package first.
previous="$CACHE/proxyroute-$current.tgz"
if [[ -n "$current" && ! -f "$previous" && -d "$GLOBAL_ROOT/proxyroute" ]]; then
  npm pack --offline --ignore-scripts --silent --pack-destination "$CACHE" "$GLOBAL_ROOT/proxyroute" >/dev/null \
    || log "Could not snapshot v$current; rollback will not be possible"
fi

status installing "Installing v$target" "$target"
log "Installing v$target"
if install_tarball "$CACHE/$name"; then
  finish_update done "Updated to v$target"
else
  if [[ -n "$current" && -f "$previous" ]]; then
    log "v$target did not become healthy; reinstalling v$current"
    if install_tarball "$previous"; then
      status rolled_back "v$target did not start; rolled back to v$current" "$current"
      exit 1
    fi
  fi
  fail "v$target did not start and no rollback was possible" "$target"
fi

# Keep the newest tarballs (the current one is the rollback target next time).
# Cached tarball names use validated release versions.
# shellcheck disable=SC2012
ls -1t "$CACHE"/proxyroute-*.tgz 2>/dev/null | tail -n +$((KEEP_TARBALLS + 1)) | while read -r old; do
  rm -f -- "$old" "$old.sha256" "$old.sha256.sig"
done
