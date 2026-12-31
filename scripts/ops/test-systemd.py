"""Rehearse a bundled installation in an offline Ubuntu cloud VM, never on the host.
Usage: python3 -I scripts/ops/test-systemd.py CLOUD_IMAGE NODE_TAR_XZ CANDIDATE_TGZ [--upgrade]
"""
import hashlib
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tempfile
import zipfile

OPS = Path(__file__).resolve().parent
VERSION = json.loads((OPS.parents[1] / "package.json").read_text())["version"]

# All files below are consumed exclusively by the guest. During the failed
# upgrade only, withhold a successful health response from the updater.
CURL = """#!/bin/bash
set -eu
args=("$@")
while (( $# )); do
  case "$1" in -o) dest=$2; shift;; http:*|https:*) url=$1;; esac
  shift
done
case "$url" in
  https://nodejs.org/dist/*) cp /mnt/fixture/node.tar.xz "$dest";;
  https://api.github.com/repos/ckrkmz/proxyroute/releases/latest) cat /run/latest;;
  https://github.com/ckrkmz/proxyroute/releases/download/*) cp "/mnt/fixture/$(basename "$url")" "$dest";;
  http://127.0.0.1:20128/api/health)
    /usr/bin/curl "${args[@]}"
    if [[ -f /run/reject-candidate ]]; then
      # Match only the installed version. Even 1.1.0 depends on node-machine-id 1.1.12.
      installed=$(node -p 'JSON.stringify(require(process.argv[1]).version)' /usr/lib/node_modules/proxyroute/package.json)
      rejected=$(cat /run/reject-candidate)
      if [[ "$installed" == "$rejected" ]]; then
        touch /run/candidate-ready
        exit 22
      fi
    fi;;
  *) exit 22;;
esac
"""

USER_DATA = r"""#!/bin/bash
set -euo pipefail
trap 'echo "VM exit status: $?"; systemctl poweroff --no-block' EXIT
# Only the disposable guest uses this console. A login prompt taking over
# ttyS0 during cloud-init can hang up the rehearsal and lose its exit marker.
systemctl mask --runtime --now serial-getty@ttyS0.service
exec >/dev/ttyS0 2>&1
echo "Starting ProxyRoute guest rehearsal"
mkdir -p /mnt/fixture
mount -o ro /dev/disk/by-label/cidata /mnt/fixture
install -m 755 /mnt/fixture/curl /usr/local/bin/curl
cp /mnt/fixture/latest /run/latest
python3 -I /mnt/fixture/install.pyz
systemd-analyze verify proxyroute.service proxyroute-update.service proxyroute-update.path
systemctl is-active --quiet proxyroute.service
systemctl is-active --quiet proxyroute-update.path
test "$(systemctl show -p User --value proxyroute)" = proxyroute
test "$(stat -c '%a:%U' /etc/proxyroute.env)" = 600:root
if [[ -f /mnt/fixture/upgrade.py ]]; then
  # Reproduce the old system-wide npm prefix expected by the frozen helper.
  systemctl stop proxyroute.service
  mkdir -p /usr/lib/node_modules /etc/systemd/system/proxyroute.service.d
  mv /opt/proxyroute/lib/node_modules/proxyroute /usr/lib/node_modules/
  printf '[Service]\nWorkingDirectory=/usr/lib/node_modules/proxyroute/app\n' > /etc/systemd/system/proxyroute.service.d/legacy.conf
  systemctl daemon-reload
  install -m 755 /mnt/fixture/frozen-update /usr/bin/update
  # Only shorten the intentional rejection. The real retry needs the
  # production health window, especially on a busy virtual disk.
  printf 'export npm_config_prefix=/usr\nif [ -e /run/reject-candidate ]; then UPDATE_HEALTH_TIMEOUT=30; fi\n' >> /etc/default/proxyroute-update
  echo ALLOW_PRIVATE_PROVIDER_URLS=true >> /etc/proxyroute.env
  echo PROXYROUTE_PRIVATE_PROVIDER_ORIGINS=http://127.0.0.1:28089 >> /etc/proxyroute.env
  systemctl restart proxyroute.service
  /usr/bin/curl --retry 30 --retry-connrefused --retry-delay 1 -fs -o /dev/null http://127.0.0.1:20128/api/health
  if ! python3 -I /mnt/fixture/upgrade.py; then
    # Do not print service logs or credentials. Only emit known failure classes.
    journalctl -b -u proxyroute-update.service --no-pager -o cat |
      grep -Eo 'heap out of memory|npm error code [A-Z0-9_]+|did not become healthy|ENOSPC|Killed|Aborted|status=[0-9]+/FAILURE' | tail -12 || true
    df -h /
    exit 1
  fi
  echo PROXYROUTE_VM_OK
  exit 0
fi
test "$(stat -c '%a:%U' /var/lib/proxyroute-keys/v1.key)" = 600:proxyroute
test ! -e /opt/proxyroute_data/provider-keys
test -s /opt/proxyroute_data/db/data.sqlite
test -s /opt/proxyroute_data/initial-password
state() { sha256sum /etc/proxyroute.env /var/lib/proxyroute-keys/v1.key /opt/proxyroute_data/initial-password; }
original=$(state)
python3 -I /mnt/fixture/install.pyz
systemctl restart proxyroute.service
curl --retry 20 --retry-connrefused --retry-delay 1 -fsS http://127.0.0.1:20128/api/health
test "$(state)" = "$original"
/usr/bin/update --check
runuser -u proxyroute -- touch /opt/proxyroute_data/update-request
for i in {1..30}; do
  if grep -qs '"state":"up_to_date"' /opt/proxyroute_data/update-status.json; then break; fi
  sleep 1
done
grep -q '"state":"up_to_date"' /opt/proxyroute_data/update-status.json
test ! -e /opt/proxyroute_data/update-request
echo PROXYROUTE_VM_OK
"""


def run(*cmd, **opts):
    subprocess.run(cmd, check=True, **opts)


def test(work, base, node, archive, upgrade=False):
    seed = work / "seed"
    seed.mkdir()
    (seed / "meta-data").write_text("instance-id: proxyroute-test\nlocal-hostname: proxyroute-test\n")
    # No NIC is attached. Do not wait for DHCP on Ubuntu's default interface.
    (seed / "network-config").write_text("version: 2\nethernets:\n  eth0:\n    optional: true\n    dhcp4: false\n")
    (seed / "user-data").write_text(USER_DATA)
    (seed / "curl").write_text(CURL)
    if upgrade:
        # Keep a fixed schema-16 baseline even after 1.1.1 becomes latest.
        helpers = runpy.run_path(str(OPS / "test-upgrade.py"))
        helpers["previous_release"](seed, archive, "v1.1.0")
        shutil.copyfile(OPS.parents[1] / "tests/fixtures/update-1.0.0.sh", seed / "frozen-update")
        shutil.copyfile(OPS.parents[1] / "tests/fixtures/systemd-upgrade.py", seed / "upgrade.py")
        shutil.copyfile(OPS / "http-smoke.py", seed / "http-smoke.py")
        (seed / "candidate").write_text(VERSION)
    (seed / "latest").write_text(json.dumps({"tag_name": "v1.1.0" if upgrade else "v" + VERSION}))
    shutil.copyfile(node, seed / "node.tar.xz")
    name = f"proxyroute-{VERSION}.tgz"
    shutil.copyfile(archive, seed / name)
    digest = seed / (name + ".sha256")
    digest.write_text(hashlib.sha256(archive.read_bytes()).hexdigest() + "  " + name + "\n")
    key = work / "test-key"
    run("ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key)
    run("ssh-keygen", "-q", "-Y", "sign", "-f", key, "-n", "proxyroute-release", digest)
    run(sys.executable, "-I", OPS / "build-installer.py", work / "original.pyz", "--check")
    with zipfile.ZipFile(work / "original.pyz") as src, zipfile.ZipFile(seed / "install.pyz", "w") as dst:
        for f in src.infolist():
            data = src.read(f)
            if f.filename == "release-signers":
                data = data.rstrip() + b"\nproxyroute-release " + key.with_suffix(".pub").read_bytes()
            dst.writestr(f, data)
    iso = work / "fixture.iso"
    run("xorriso", "-as", "mkisofs", "-quiet", "-V", "cidata", "-J", "-r", "-o", iso, seed)
    overlay = work / "vm.qcow2"
    run("/usr/bin/qemu-img", "create", "-q", "-f", "qcow2", "-F", "qcow2", "-b", base, overlay, "14G")
    accel = ["-accel", "kvm", "-cpu", "host"] if os.access("/dev/kvm", os.W_OK) else ["-accel", "tcg", "-cpu", "max"]
    console = work / "serial"
    try:
        run("qemu-system-x86_64", *accel, "-smp", "2", "-m", "6144" if upgrade else "4096", "-display", "none",
            "-serial", "file:" + str(console), "-monitor", "none", "-nic", "none", "-no-reboot",
            "-drive", f"file={overlay},if=virtio,format=qcow2", "-cdrom", iso, timeout=1800 if upgrade else 900)
    except subprocess.TimeoutExpired:
        print("\n".join(console.read_text(errors="replace").splitlines()[-20:]), file=sys.stderr)
        raise
    output = console.read_text(errors="replace")
    if "PROXYROUTE_VM_OK" not in output.splitlines():
        before_shutdown = output.partition("VM exit status:")[0]
        print("\n".join(before_shutdown.splitlines()[-35:]), file=sys.stderr)
        sys.exit("Guest failed the systemd rehearsal")
    print("PASS: offline Ubuntu systemd", "dashboard upgrade, rollback, retry and restart" if upgrade
          else "install, rerun, restart, private keys and dashboard path trigger", digest.read_text().strip())


if __name__ == "__main__":
    if len(sys.argv) != 4 and not (len(sys.argv) == 5 and sys.argv[4] == "--upgrade"):
        sys.exit(__doc__)
    with tempfile.TemporaryDirectory() as tmp:
        test(Path(tmp), *(Path(arg).resolve(strict=True) for arg in sys.argv[1:4]), upgrade=len(sys.argv) == 5)
