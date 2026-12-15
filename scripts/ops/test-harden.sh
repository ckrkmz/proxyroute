#!/usr/bin/env bash
# Exercise the plan against a fixture without running systemd or requiring root.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
export HARDEN_ROOT="$fixture"
mkdir -p "$fixture/etc/systemd/system" "$fixture/opt/test-data"
unit="$fixture/etc/systemd/system/test.service"
env_file="$fixture/opt/test-data/.env"
cat > "$unit" <<'EOF'
[Unit]
Description=Test service
[Service]
EnvironmentFile=-/opt/test-data/.env
EOF
printf 'DATA_DIR="/opt/test-data"\nPORT=02012\n' > "$env_file"
chmod 0640 "$env_file"
before=$(stat -c '%u:%g %a' -- "$env_file")

plan=$(bash "$here/harden-service.sh" --service test.service --user test-router)
diff -u <(sed -n '/^# Managed by harden-service.sh$/,/^SystemCallArchitectures=native$/p' <<< "$plan") - <<'EOF'
# Managed by harden-service.sh
[Service]
User=test-router
Group=test-router
UMask=0077
Environment=HOME=/opt/test-data
Environment=DATA_DIR=/opt/test-data
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=/opt/test-data
ReadOnlyPaths=-/opt/test-data/.env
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
grep -qF 'Keep /opt/test-data/.env root:root 0600' <<< "$plan"
grep -qF 'http://127.0.0.1:2012/api/health' <<< "$plan"
[[ "$(stat -c '%u:%g %a' -- "$env_file")" == "$before" && ! -e "$unit.d" && ! -e "$fixture/var" ]]
echo 'ok   default dry run shows the drop-in and .env exception without changing the fixture'

printf 'PORT="01023"\n' >> "$env_file"
if plan=$(bash "$here/harden-service.sh" --service test.service 2>&1); then
  echo 'FAIL privileged port accepted' >&2; exit 1
fi
grep -qF 'PORT below 1024' <<< "$plan"
echo 'ok   privileged port refused'

if plan=$(bash "$here/harden-service.sh" --service test.service --apply 2>&1); then
  echo 'FAIL fixture allowed mutation' >&2; exit 1
fi
grep -qF 'HARDEN_ROOT is for dry runs only' <<< "$plan"
echo 'ok   fixture cannot enable apply'

mv -- "$env_file" "$fixture/target"
ln -s -- "$fixture/target" "$env_file"
if plan=$(bash "$here/harden-service.sh" --service test.service 2>&1); then
  echo 'FAIL symlink EnvironmentFile accepted' >&2; exit 1
fi
grep -qF 'EnvironmentFile is missing or unsafe' <<< "$plan"
echo 'ok   symlink EnvironmentFile refused'
