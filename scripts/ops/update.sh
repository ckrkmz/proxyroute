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
# Without an explicit version the updater refuses to go backwards. The service's own
# Node.js must be able to run the release. With the service stopped, the database is
# copied to $UPDATE_BACKUPS. When the service does not come back healthy, the previous
# tarball is reinstalled and, if the schema has changed, that copy is put back.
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
KEEP_BACKUPS="${UPDATE_KEEP_BACKUPS:-3}"
UPDATE_BACKUPS="${PROXYROUTE_UPDATE_BACKUPS:-/var/backups/proxyroute-update}"
KEY_DIR="${PROXYROUTE_PROVIDER_KEY_DIR:-}"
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

[[ "$KEEP_BACKUPS" =~ ^[1-9][0-9]{0,3}$ ]] || { echo "UPDATE_KEEP_BACKUPS must be at least 1" >&2; exit 2; }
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
resume=0
cleanup() {
  rm -rf -- "$install_work"
  # Interrupted while copying the database: the old release is still installed.
  if [[ "$resume" == 1 ]]; then systemctl start "$UNIT"; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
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

# npm only warns about an unsupported Node.js, and the service may use another
# binary than this shell. Test the one that will run the release before stopping it.
service_node() {
  local pid path
  pid="$(systemctl show -p MainPID --value "$UNIT" 2>/dev/null)"
  for path in "$(systemctl show -p ExecStart --value "$UNIT" 2>/dev/null | sed -n 's/^{ path=\([^ ;]*\) ;.*/\1/p' | head -n 1)" \
              "$(readlink "/proc/${pid:-0}/exe" 2>/dev/null)"; do
    if [[ "${path##*/}" == node && -x "$path" ]]; then printf '%s\n' "$path"; return; fi
  done
  command -v node
}
node_supports() { # node-binary package.json; prints the reason on failure
  "$1" - "$2" <<'JS'
const range = require(process.argv[2]).engines?.node;
const have = process.versions.node.split(".").map(Number);
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const parts = range?.split("||").map(part => /^\s*(\^|>=)(\d+)\.(\d+)\.(\d+)\s*$/.exec(part)) ?? [];
// Other range syntax is left to the SQLite test below.
if (parts.length && parts.every(Boolean) && !parts.some(([, op, ...min]) =>
  compare(have, min.map(Number)) >= 0 && (op === ">=" || have[0] === Number(min[0])))) {
  console.log(`needs Node.js ${range}, but the service uses ${process.version}`);
  process.exit(1);
}
if (range) {
  try { require("node:sqlite"); } catch {
    console.log(`needs built-in SQLite, which Node.js ${process.version} does not provide`);
    process.exit(1);
  }
}
JS
}
# ALLOW_SQLJS=1 in /etc/default/proxyroute-update accepts the less durable driver.
for binary in "$(command -v node)" "$(service_node)"; do
  [[ "${ALLOW_SQLJS:-}" != 1 ]] || break
  reason="$(node_supports "$binary" "$stage_root/proxyroute/package.json" 2>/dev/null)" ||
    fail "v$target ${reason:-cannot run on the installed Node.js}. Upgrade Node.js first; nothing was changed" "$target"
done

if [[ "$mode" == install ]]; then
  install_offline "$CACHE/$name" >&2 || fail "Initial installation failed" "$target"
  exit 0
fi

healthy() {
  local deadline=$((SECONDS + HEALTH_TIMEOUT))
  while (( SECONDS < deadline )); do
    curl -fsS --max-time 5 -o /dev/null "http://127.0.0.1:$PORT/api/health" 2>/dev/null && return 0
    sleep 2
  done
  return 1
}

# Rollback target: the tarball of the running version. Installs done by hand have
# none in the cache, so snapshot the installed package first.
previous="$CACHE/proxyroute-$current.tgz"
if [[ -n "$current" && ! -f "$previous" ]] &&
   ! { npm pack --offline --ignore-scripts --silent --pack-destination "$CACHE" "$GLOBAL_ROOT/proxyroute" >/dev/null &&
       [[ -f "$previous" ]]; }; then
  if [[ "$BACKUP" == 1 ]]; then
    fail "Could not save v$current for a rollback; nothing was changed" "$target"
  fi
  log "Could not snapshot v$current; rollback will not be possible"
fi

snapshot=""
if [[ "$BACKUP" == 1 ]]; then
  status backing_up "Backing up the database" "$target"
  [[ -f "$LIB/backup.py" ]] ||
    fail "Backup helper missing; run install-updater.sh again. Nothing was changed" "$target"
  # Updater snapshots live in their own directory, apart from the backups
  # an operator takes by hand under /var/backups/proxyroute-*.
  install -d -m 700 "$UPDATE_BACKUPS" || fail "Could not create backup directory; nothing was changed" "$target"
  if [[ -z "$KEY_DIR" ]]; then
    pid="$(systemctl show -p MainPID --value "$UNIT" 2>/dev/null)"
    if [[ "$pid" =~ ^[1-9][0-9]*$ && -r "/proc/$pid/environ" ]]; then
      KEY_DIR="$(tr '\0' '\n' < "/proc/$pid/environ" | sed -n 's/^PROXYROUTE_PROVIDER_KEY_DIR=//p' | head -n 1)"
    fi
  fi
  # Copy after the last write of the old release, so that a rollback loses nothing it stored.
  resume=1
  systemctl stop "$UNIT" || fail "Could not stop the service; nothing was changed" "$target"
  if ! snapshot="$(python3 -I "$LIB/backup.py" --rollback --data "$DATA" --parent "$UPDATE_BACKUPS" \
      --package "$GLOBAL_ROOT/proxyroute/package.json" ${KEY_DIR:+--provider-key-dir "$KEY_DIR"} 2>"$install_work/backup.err")"; then
    cat "$install_work/backup.err" >&2
    reason="$(tail -n 1 "$install_work/backup.err" | cut -c1-160)"
    fail "Backup failed; nothing was changed. $reason" "$target"
  fi
  resume=0
  log "Database copy: $snapshot"
fi

# Remove only copies that this updater made. Anything an operator placed here stays.
prune_backups() {
  [[ "$BACKUP" == 1 ]] || return 0
  # An old schema holds credentials in plain text. The new release has sealed its own
  # copy, or the previous one is running again, so do not leave this one behind.
  if [[ -f "$snapshot/PLAINTEXT-CREDENTIALS" ]]; then
    rm -rf -- "$snapshot"
  fi
  local dir kept=0
  # shellcheck disable=SC2012
  ls -1dt "$UPDATE_BACKUPS"/proxyroute-*/ 2>/dev/null | while read -r dir; do
    [[ -f "$dir/ROLLBACK-ONLY" || -f "$dir/SECRETS-NOT-INCLUDED" ]] || continue
    kept=$((kept + 1))
    if (( kept > KEEP_BACKUPS )); then rm -rf -- "$dir"; fi
  done
}

install_tarball() { # tarball [database copy]
  systemctl stop "$UNIT" || return 1
  install_offline "$1" >&2 || return 1
  if [[ -n "${2:-}" ]]; then
    python3 -I "$LIB/backup.py" --restore-rollback "$2" --data "$DATA" >&2 || return 1
  fi
  systemctl start "$UNIT" && healthy
}

status installing "Installing v$target" "$target"
log "Installing v$target"
if install_tarball "$CACHE/$name"; then
  finish_update done "Updated to v$target"
  prune_backups
else
  if [[ -n "$current" && -f "$previous" ]]; then
    log "v$target did not become healthy; reinstalling v$current"
    if install_tarball "$previous" "$snapshot"; then
      prune_backups
      status rolled_back "v$target did not start; rolled back to v$current" "$current"
      exit 1
    fi
  fi
  fail "v$target did not start and no rollback was possible${snapshot:+. Database copy: $snapshot}" "$target"
fi

# Keep the newest tarballs (the current one is the rollback target next time).
# Cached tarball names use validated release versions.
# shellcheck disable=SC2012
ls -1t "$CACHE"/proxyroute-*.tgz 2>/dev/null | tail -n +$((KEEP_TARBALLS + 1)) | while read -r old; do
  rm -f -- "$old" "$old.sha256" "$old.sha256.sig"
done
