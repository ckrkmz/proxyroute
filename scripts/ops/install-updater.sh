#!/usr/bin/env bash
# One-time host setup for scripts/ops/update.sh. Run as root from a checkout
# (or a copy of scripts/ops/) on the proxyroute host:
#   sudo scripts/ops/install-updater.sh
# Replaces /usr/bin/update (the guard that blocks the Community Scripts updater)
# with the ProxyRoute updater and enables dashboard-triggered updates.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
[[ "$(id -u)" == 0 ]] || { echo "run as root" >&2; exit 1; }

if [[ -f /usr/bin/update ]] && ! grep -q 'proxyroute updater' /usr/bin/update; then
  cp -p /usr/bin/update "/usr/bin/update.before-proxyroute-updater"
fi
install -d -m 755 /usr/local/lib/proxyroute-update
install -m 644 "$here/backup.py" /usr/local/lib/proxyroute-update/backup.py
install -m 644 "$here/migrate-nginx.py" /usr/local/lib/proxyroute-update/migrate-nginx.py
install -m 755 "$here/update.sh" /usr/bin/update
# Public key that signs releases. Installed only from here (by root, by hand), never
# fetched from GitHub, so a compromised GitHub account cannot replace it.
install -d -m 755 /etc/proxyroute-update
install -m 644 "$here/release-signers" /etc/proxyroute-update/allowed_signers
install -m 644 "$here/systemd/update.service" /etc/systemd/system/proxyroute-update.service
install -m 644 "$here/systemd/update.path" /etc/systemd/system/proxyroute-update.path
systemctl daemon-reload
systemctl enable --now proxyroute-update.path
echo "Installed. Check with: update --check"
if [[ -f "$here/harden-service.sh" ]]; then
  echo "Optionally run harden-service.sh --apply to run the service as a dedicated user"
fi
