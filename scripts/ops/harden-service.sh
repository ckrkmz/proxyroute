#!/usr/bin/env bash
# Configure the systemd service from the host. By default, only print the plan.
set -euo pipefail
umask 077
export LC_ALL=C
here="$(cd "$(dirname "$0")" && pwd)"

die() { printf 'harden-service: %s\n' "$*" >&2; exit 1; }
usage() {
  cat <<'EOF'
Usage: harden-service.sh [--dry-run | --apply | --revert]
                         [--service NAME.service] [--user NAME] [--data-dir DIR]
                         [--force-restart]

Defaults: proxyroute.service, proxyroute, and DATA_DIR from EnvironmentFile (or
/opt/proxyroute_data). The default mode is --dry-run. Run as root on the host.
For offline dry runs only, HARDEN_ROOT points at a fixture filesystem.
With --revert only, --force-restart allows a restart after permission restore
errors. The revert still exits nonzero and keeps the ownership backup active.
EOF
}

mode=--dry-run service=proxyroute.service user=proxyroute override= force_restart=false
while (( $# )); do
  case "$1" in
    --dry-run|--apply|--revert) mode=$1; shift ;;
    --force-restart) force_restart=true; shift ;;
    --service|--user|--data-dir)
      (( $# >= 2 )) && [[ -n "$2" && "$2" != --* ]] || die "Missing value for $1"
      case "$1" in
        --service) service=$2 ;;
        --user) user=$2 ;;
        --data-dir) override=$2 ;;
      esac
      shift 2 ;;
    --help|-h) usage; exit 0 ;;
    *) die "Unknown option: $1" ;;
  esac
done
if "$force_restart" && [[ "$mode" != --revert ]]; then die '--force-restart requires --revert'; fi
[[ "$service" =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.@:-]*\.service$ ]] || die 'Invalid service name'
[[ "$user" =~ ^[a-zA-Z0-9_][a-zA-Z0-9_-]*$ && "$user" != root && ! "$user" =~ ^[0-9]+$ ]] || die 'Invalid service account name'

prefix=${HARDEN_ROOT:-}
if [[ -n "$prefix" ]]; then
  [[ "$mode" == --dry-run ]] || die 'HARDEN_ROOT is for dry runs only'
  prefix=$(realpath -e -- "$prefix") || die 'Invalid HARDEN_ROOT'
  [[ -d "$prefix" && "$prefix" != / ]] || die 'Invalid HARDEN_ROOT'
else
  (( EUID == 0 )) || die 'Run as root'
fi

drop_dir="${prefix}/etc/systemd/system/$service.d"
drop_in="$drop_dir/10-hardening.conf"
# Keep these apart from the updater's /var/backups/proxyroute-* database snapshots.
backup_dir="${prefix}/var/backups/proxyroute/harden/$service"
active="$backup_dir/active"
marker='# Managed by harden-service.sh'
snapshot=
if [[ "$mode" != --dry-run ]]; then
  # Share the updater's lock: neither script can stop or restart the other's unit.
  exec 9>/run/proxyroute-update.lock
  flock -n 9 || die 'An update or hardening operation is already running'
fi

if [[ -n "$prefix" ]]; then
  unit=$(cat -- "$prefix/etc/systemd/system/$service")
else
  unit=$(systemctl cat --no-pager -- "$service")
fi

trim() {
  REPLY=${1#"${1%%[![:space:]]*}"}
  REPLY=${REPLY%"${REPLY##*[![:space:]]}"}
}

# Read the unit and its drop-ins in order. EnvironmentFile= resets the list.
env_files=()
section=
while IFS= read -r line; do
  trim "$line"
  if [[ "$REPLY" == \[*\] ]]; then
    section=$REPLY
  elif [[ "$section" == '[Service]' && "$REPLY" =~ ^EnvironmentFile[[:space:]]*=(.*)$ ]]; then
    trim "${BASH_REMATCH[1]}"
    if [[ -z "$REPLY" ]]; then env_files=(); else env_files+=("$REPLY"); fi
  fi
done <<< "$unit"

# Only extract the two scalar values we need. Never source a service's env file.
configured_data='' port=''
env_path_re='^/[a-zA-Z0-9._/-]+$'
for entry in "${env_files[@]}"; do
  env_file=${entry#-}
  [[ "$env_file" =~ $env_path_re ]] || die 'EnvironmentFile must be a literal absolute path'
  host_file=$prefix$env_file
  env_required=required
  if [[ "$entry" == -* ]]; then env_required=optional; fi
  env_text=$(python3 -I "$here/harden-data.py" read-env "$host_file" "$env_required") ||
    die "EnvironmentFile is missing or unsafe: $env_file"
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" =~ ^[[:space:]]*(DATA_DIR|PORT)[[:space:]]*=(.*)$ ]] || continue
    key=${BASH_REMATCH[1]}
    trim "${BASH_REMATCH[2]}"
    case "$REPLY" in
      \"*\"|\'*\') REPLY=${REPLY:1:${#REPLY}-2} ;;
    esac
    case "$key" in
      DATA_DIR) configured_data=$REPLY ;;
      PORT) port=$REPLY ;;
    esac
  done <<< "$env_text"
done

data_dir=${override:-${configured_data:-/opt/proxyroute_data}}
data_dir=${data_dir%/}
[[ -z "$configured_data" || "${configured_data%/}" == "$data_dir" ]] || die 'DATA_DIR in EnvironmentFile differs from --data-dir'
[[ "$data_dir" =~ $env_path_re && "$data_dir" == /*/* ]] || die 'DATA_DIR must be a dedicated directory with a literal absolute path'
case "$data_dir" in
  /home/*|/root/*|/run/user/*|/tmp/*|/var/tmp/*) die 'DATA_DIR is hidden by ProtectHome or PrivateTmp' ;;
  /etc/*|/usr/*|/proc/*|/sys/*|/dev/*|/var/backups|/var/backups/*|/var/lib|/var/cache|/var/log)
    die 'DATA_DIR must not be a system directory' ;;
esac
data=$prefix$data_dir
[[ -d "$data" && "$(realpath -e -- "$data")" == "$data" ]] || die 'DATA_DIR is missing or uses a symlink'
[[ ! -L "$data/.env" && ( ! -e "$data/.env" || -f "$data/.env" ) ]] || die 'DATA_DIR/.env must be a regular file'
for entry in "${env_files[@]}"; do
  env_file=${entry#-}
  if [[ "$env_file" == "$data_dir/"* && "$env_file" != "$data_dir/.env" ]]; then
    die 'The only supported EnvironmentFile inside DATA_DIR is DATA_DIR/.env'
  fi
done

port=${port:-3000} # The packaged Next standalone server's default.
if [[ ! "$port" =~ ^[0-9]{1,5}$ ]] || (( 10#$port > 65535 )); then die 'Invalid PORT in EnvironmentFile'; fi
port=$((10#$port))
if [[ "$mode" != --revert ]] && (( port < 1024 )); then die 'PORT below 1024 requires privileges; refusing to harden'; fi

if [[ -e "$active" ]]; then
  read -r backup_name < "$active"
  [[ "$backup_name" =~ ^[a-zA-Z0-9-]+$ ]] || die 'Invalid backup reference'
  snapshot="$backup_dir/$backup_name"
  [[ -f "$snapshot/ownership" && "$(cat -- "$snapshot/data-dir")" == "$data_dir" ]] || die 'Ownership backup is missing or belongs to another DATA_DIR'
fi
if [[ -e "$drop_in" || -L "$drop_in" ]]; then
  [[ ! -L "$drop_dir" && ! -L "$drop_in" && -f "$drop_in" ]] || die 'Unsafe drop-in path'
  IFS= read -r header < "$drop_in" || die 'Cannot read drop-in'
  [[ "$header" == "$marker" ]] || die "Refusing to replace or remove an unmanaged drop-in: $drop_in"
fi

# A read-only bind mount prevents replacement of .env from the service even
# though the service owns the parent directory.
drop_in_text() {
  cat <<EOF
$marker
[Service]
User=$user
Group=$user
UMask=0077
Environment=HOME=$data_dir
Environment=DATA_DIR=$data_dir
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=$data_dir
ReadOnlyPaths=-$data_dir/.env
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictSUIDSGID=yes
RestrictRealtime=yes
LockPersonality=yes
RestrictNamespaces=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
CapabilityBoundingSet=
AmbientCapabilities=
SystemCallArchitectures=native
EOF
}

if [[ -f "$drop_in" && "$mode" != --revert && "$(cat -- "$drop_in")" != "$(drop_in_text)" ]]; then
  die 'The service already has different hardening settings; revert them before applying'
fi

if [[ "$mode" == --dry-run ]]; then
  cat <<EOF
Dry run: ensure a system user and group $user with home $data_dir and shell /usr/sbin/nologin.
Stop $service before changing DATA_DIR.
Save original ownership and modes under $backup_dir (reuse an existing baseline).
Set DATA_DIR ownership to $user:$user, directories to 0700 and regular files to 0600 without following symlinks.
Keep $data_dir/.env root:root 0600 if present and mount it read-only for the service.
Write $drop_in:
EOF
  drop_in_text
  printf '%s\n' "Reload systemd, restart $service, check active state and poll http://127.0.0.1:$port/api/health for up to 60s." \
    'On failure, show the last 40 journal lines and restore ownership and modes. If restoration succeeds, remove the drop-in, reload, restart, and check health again.'
  exit 0
fi

healthy() {
  local deadline=$((SECONDS + 60)) remaining
  while (( (remaining = deadline - SECONDS) > 0 )); do
    if systemctl is-active --quiet -- "$service" &&
      curl --noproxy '*' -fsS --max-time "$((remaining < 3 ? remaining : 3))" -o /dev/null \
        "http://127.0.0.1:$port/api/health" 2>/dev/null && systemctl is-active --quiet -- "$service"; then
      return 0
    fi
    if (( SECONDS < deadline )); then sleep 1; fi
  done
  return 1
}

journal() { journalctl --unit "$service" --lines 40 --no-pager >&2 || true; }

reload_restart() {
  systemctl daemon-reload || return 1
  systemctl reset-failed -- "$service" || true
  systemctl restart --no-block -- "$service" && healthy
}

restore_permissions() {
  local ownership=
  if [[ -n "$snapshot" ]]; then
    ownership="$snapshot/ownership"
  else
    printf '%s\n' 'No ownership backup; restoring root:root and keeping current modes.' >&2
  fi
  python3 -I "$here/harden-data.py" restore "$data" "$ownership"
}

revert() {
  local status=0
  systemctl stop -- "$service" || return 1
  restore_permissions || status=$?
  if (( status == 2 )); then
    printf '%s\n' 'Permission restore skipped unsafe DATA_DIR entries listed above.' >&2
  elif (( status != 0 )); then
    printf '%s\n' 'Permission restore failed.' >&2
  fi
  if (( status != 0 )); then
    if ! "$force_restart"; then
      printf '%s\n' 'Service left stopped. Fix permissions and retry --revert, or use --revert --force-restart to override.' >&2
      return 1
    fi
    printf '%s\n' 'Restarting despite permission restore errors (--force-restart).' >&2
  fi
  rm -f -- "$drop_in" || return 1
  reload_restart || return 1
  (( status == 0 )) || return 1
  rm -f -- "$active"
}

if [[ "$mode" == --revert ]]; then
  if ! revert; then journal; die 'Revert did not complete or the service is unhealthy'; fi
  printf 'Reverted hardening for %s.\n' "$service"
  exit 0
fi

if ! getent passwd "$user" >/dev/null; then
  group_args=(--user-group)
  if getent group "$user" >/dev/null; then group_args=(--gid "$user"); fi
  useradd --system --home-dir "$data_dir" --no-create-home --shell /usr/sbin/nologin "${group_args[@]}" -- "$user"
fi
account=$(getent passwd "$user")
group=$(getent group "$user")
IFS=: read -r _ _ uid gid _ home shell <<< "$account"
IFS=: read -r _ _ group_id _ <<< "$group"
[[ "$uid" != 0 && "$gid" != 0 && "$gid" == "$group_id" && "$home" == "$data_dir" && "$shell" == */nologin ]] ||
  die 'Existing service account must have a same-name non-root primary group, DATA_DIR home, and a nologin shell'
[[ ! -L "$drop_dir" ]] || die 'Unsafe drop-in directory'

systemctl stop -- "$service"
changed=false
drop_tmp=
apply_exit() {
  local rc=$?
  if (( rc == 0 )); then return; fi
  trap - EXIT
  if [[ -n "$drop_tmp" ]]; then rm -f -- "$drop_tmp" || true; fi
  journal
  if "$changed"; then
    printf '%s\n' 'Hardening failed; reverting the drop-in and permissions.' >&2
    if ! revert; then journal; printf '%s\n' 'Automatic revert failed; run --revert after investigating.' >&2; fi
  elif ! reload_restart; then
    journal
  fi
  exit "$rc"
}
trap apply_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [[ ! -f "$drop_in" ]]; then
  # A file with multiple links may have a name outside DATA_DIR. Refuse set-ID
  # files so revert cannot restore their privileges after the service edits them.
  python3 -I "$here/harden-data.py" check "$data" ||
    die 'Check DATA_DIR for inaccessible, hard-linked or set-ID files before applying'
fi

if [[ -z "$snapshot" ]]; then
  install -d -m 0700 -- "$backup_dir"
  snapshot=$(mktemp -d "$backup_dir/$(date -u +%Y%m%dT%H%M%SZ)-XXXXXXXX")
  printf '%s\n' "$data_dir" > "$snapshot/data-dir"
  python3 -I "$here/harden-data.py" snapshot "$data" > "$snapshot/ownership"
  printf '%s\n' "${snapshot##*/}" > "$active"
fi

if [[ ! -f "$drop_in" ]]; then
  changed=true
  python3 -I "$here/harden-data.py" apply "$data" "$uid" "$gid"
  if [[ ! -d "$drop_dir" ]]; then install -d -m 0755 -- "$drop_dir"; fi
  drop_tmp=$(mktemp "$drop_dir/.10-hardening.XXXXXXXX")
  drop_in_text > "$drop_tmp"
  chmod -- 0644 "$drop_tmp"
  mv -fT -- "$drop_tmp" "$drop_in"
  drop_tmp=
fi

changed=true
reload_restart || die "$service did not become active and healthy within 60s"
printf 'Hardened %s. Original permissions: %s/ownership\n' "$service" "$snapshot"
