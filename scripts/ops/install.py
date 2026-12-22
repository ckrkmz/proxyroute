"""Install on Linux/systemd. Use --upgrade to update a managed installation and refresh an unchanged stock unit."""
from contextlib import ExitStack
import fcntl
import grp
import hashlib
import json
import os
from pathlib import Path
import platform
import pwd
import secrets
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import time
import zipfile

APP = Path("/opt/proxyroute")
DATA = Path("/opt/proxyroute_data")
UNIT = Path("/etc/systemd/system/proxyroute.service")
ENV = Path("/etc/proxyroute.env")
DEFAULTS = Path("/etc/default/proxyroute-update")
UPDATE = Path("/usr/bin/update")
TRUST = Path("/etc/proxyroute-update/allowed_signers")
BACKUP = Path("/usr/local/lib/proxyroute-update/backup.py")
MIGRATION = BACKUP.with_name("migrate-nginx.py")
WATCH = UNIT.with_name("proxyroute-update.path")
HELPER = UNIT.with_name("proxyroute-update.service")
CACHE = Path("/var/cache/proxyroute-update")
UPDATE_LOCK = Path("/run/proxyroute-update.lock")
PACKAGE = APP / "lib/node_modules/proxyroute"
NODE = "v24.22.1"
NODE_SHA256 = "6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6"
SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
# The stock unit installed by releases 1.1.1–1.1.5. Custom units are never replaced.
PREVIOUS_UNIT_SHA256 = "a5148b95e7ea3bf556b8aee5fef637ac15d8f224cf40bd98ceb7791fc4f35f9a"
# Helpers installed by releases 1.1.1–1.1.6. Edited helpers are never replaced.
PREVIOUS_HELPERS = {
    "update.sh": {"da41d4a7e748237cb53422c7d0591594ceaebae4c775aae0b6df59e7e885dc85",
                  "5215657a4e0c09a92ab9550a8713dbf77a9df6230002f8e5359f57f66e38b2ff"},
    "backup.py": {"02796cf7c9da3c6ef07fa408cbf40450582215947bfa4a7f9f681d8afaafbb90",
                  "941e09fd0a2454b4e7c06162f014622129f947188a34215b1391b77f35e0e45e"},
}
FILES = {
    "update.sh": UPDATE, "backup.py": BACKUP, "migrate-nginx.py": MIGRATION, "release-signers": TRUST,
    "systemd/proxyroute.service": UNIT, "systemd/update.path": WATCH,
    "systemd/update.service": HELPER,
}


def asset(name):
    if __loader__ and hasattr(__loader__, "archive"):
        with zipfile.ZipFile(__loader__.archive) as package:
            return package.read(name)
    return (Path(__file__).resolve().parent / name).read_bytes()


def run(*args, **options):
    subprocess.run(args, check=True, **options)


def check_host():
    if sys.version_info < (3, 9):
        raise RuntimeError("Python 3.9 or newer is required.")
    if sys.platform != "linux" or platform.machine() != "x86_64" or not Path("/run/systemd/system").is_dir():
        raise RuntimeError("Requires x86_64 Linux with systemd. Use Docker for other platforms.")
    libc, version = platform.libc_ver()
    if libc != "glibc" or tuple(map(int, version.split(".")[:2])) < (2, 28):
        raise RuntimeError("Requires glibc 2.28 or newer.")
    required = "bash curl ssh-keygen sha256sum useradd userdel tar xz flock systemctl nologin".split()
    missing = [cmd for cmd in required if not shutil.which(cmd)]
    if missing:
        raise RuntimeError("Install missing host tools and retry: " + ", ".join(missing))


def preflight():
    # Never adopt a partial, custom, or unrelated install by guessing its settings.
    for path in [APP, DATA, ENV, DEFAULTS, CACHE, *FILES.values()]:
        if os.path.lexists(path):
            raise RuntimeError(f"{path} already exists. Nothing changed. See docs/INSTALL.md for existing hosts.")
    for name in (UNIT.name, WATCH.name, HELPER.name):
        result = subprocess.run(["systemctl", "show", "-p", "LoadState", "--value", name],
                                check=True, text=True, stdout=subprocess.PIPE)
        if result.stdout.strip() != "not-found":
            raise RuntimeError(f"Existing systemd unit: {name}. Nothing changed.")
    for lookup in (pwd.getpwnam, grp.getgrnam):
        try:
            lookup("proxyroute")
        except KeyError:
            continue
        raise RuntimeError("The proxyroute account or group already exists. Nothing changed.")
    if shutil.disk_usage(APP.parent).free < 1024 ** 3:
        raise RuntimeError("At least 1 GiB free space is required under /opt.")
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 20128))


def fetch_node(work):
    name = f"node-{NODE}-linux-x64.tar.xz"
    archive = work / name
    run("curl", "-qfsSL", "--proto", "=https", "--max-time", "300", "--max-filesize",
        "75000000", "-o", archive, f"https://nodejs.org/dist/{NODE}/{name}")
    if hashlib.sha256(archive.read_bytes()).hexdigest() != NODE_SHA256:
        raise RuntimeError("Node.js checksum mismatch.")
    run("tar", "--extract", "--xz", "--no-same-owner", "--strip-components=1",
        "--file", archive, "--directory", APP)


def dashboard():
    print("Dashboard: http://127.0.0.1:20128/dashboard")
    print("Remote server: ssh -N -L 20128:127.0.0.1:20128 USER@SERVER")
    print("First password (on the server): sudo cat /opt/proxyroute_data/initial-password")
    print("Change it locally, then connect a provider and create a gateway key.")
    print("Updates: Dashboard > Update now, or sudo update")


def responds_to_health():
    result = subprocess.run(["curl", "-qfsS", "--noproxy", "*", "--max-time", "2",
                             "http://127.0.0.1:20128/api/health"],
                            capture_output=True)
    return result.returncode == 0 and result.stdout.strip() == b'{"ok":true}'


def service_healthy():
    return (subprocess.run(["systemctl", "is-active", "--quiet", UNIT.name]).returncode == 0
            and responds_to_health())


def wait_ready():
    for _ in range(60):
        if (responds_to_health() and (DATA / "initial-password").is_file()
                and (DATA / "db/data.sqlite").is_file()):
            return
        time.sleep(1)
    raise RuntimeError("Service did not initialize. Check journalctl -u proxyroute.service.")


def install():
    if (APP / ".installed").is_file():
        print("ProxyRoute is already installed. No settings or keys changed.")
        print("Use sudo update to upgrade. Check status: systemctl status proxyroute")
        return
    preflight()
    with tempfile.TemporaryDirectory() as tmp, ExitStack() as rollback:
        work = Path(tmp)
        APP.mkdir(mode=0o755)
        rollback.callback(shutil.rmtree, APP)
        print("Installing a private Node.js runtime...", flush=True)
        fetch_node(work)
        for name in ("update.sh", "release-signers"):
            (work / name).write_bytes(asset(name))
        CACHE.mkdir(mode=0o700)
        rollback.callback(shutil.rmtree, CACHE)
        env = dict(os.environ, PATH=f"{APP}/bin:{SYSTEM_PATH}", DATA_DIR=tmp,
                   npm_config_prefix=str(APP), npm_config_userconfig="/dev/null",
                   PROXYROUTE_UPDATE_SIGNERS=str(work / "release-signers"))
        print("Checking the latest signed ProxyRoute release...", flush=True)
        run("bash", work / "update.sh", "--install-only", env=env, cwd=work)
        version = json.loads((PACKAGE / "package.json").read_text())["version"]
        if not (PACKAGE / "app/custom-server.js").is_file():
            raise RuntimeError("Missing standalone server in the release.")
        run("useradd", "--system", "--user-group", "--no-create-home", "--home-dir", DATA,
            "--shell", shutil.which("nologin"), "proxyroute")
        rollback.callback(subprocess.run, ["userdel", "proxyroute"])
        DATA.mkdir(mode=0o700)
        rollback.callback(shutil.rmtree, DATA)
        shutil.chown(DATA, "proxyroute", "proxyroute")
        # Verify module loading and directory traversal under the service identity.
        run(APP / "bin/node", "-e", "require('node:sqlite');require('wreq-js')", cwd=PACKAGE / "app",
            user="proxyroute", group="proxyroute", extra_groups=[], env=dict(os.environ, HOME=str(DATA)))
        config = f"DATA_DIR={DATA}\nPORT=20128\nHOSTNAME=127.0.0.1\nNODE_ENV=production\n"
        for key in ("JWT_SECRET", "API_KEY_SECRET", "MACHINE_ID_SALT"):
            config += f"{key}={secrets.token_hex(32)}\n"

        def create(path, content, mode):
            path.parent.mkdir(parents=True, exist_ok=True)
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
            rollback.callback(path.unlink)
            with os.fdopen(fd, "wb") as stream:
                stream.write(content)

        create(ENV, config.encode(), 0o600)
        create(DEFAULTS, (f"export PATH={APP}/bin:{SYSTEM_PATH}\n"
                          f"export npm_config_prefix={APP} npm_config_userconfig=/dev/null\n").encode(), 0o600)
        for name, path in FILES.items():
            create(path, asset(name), 0o755 if path == UPDATE else 0o644)

        run("systemctl", "daemon-reload")
        rollback.callback(subprocess.run, ["systemctl", "disable", "--now", WATCH.name, UNIT.name])
        run("systemctl", "enable", "--now", UNIT.name)
        wait_ready()
        run("systemctl", "enable", "--now", WATCH.name)
        for name in (UNIT.name, WATCH.name):
            run("systemctl", "is-active", "--quiet", name)
        create(APP / ".installed", (version + "\n").encode(), 0o600)
        rollback.pop_all()
    print(f"Installed ProxyRoute v{version}.")
    dashboard()


def replace_file(path, content, mode):
    with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
        staged = Path(tmp) / path.name
        staged.write_bytes(content)
        staged.chmod(mode)
        os.replace(staged, path)


def restart_service():
    run("systemctl", "daemon-reload")
    run("systemctl", "restart", UNIT.name)
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        if service_healthy():
            return
        time.sleep(1)
    raise RuntimeError("ProxyRoute did not become healthy with the refreshed systemd unit.")


def refresh_stock_unit():
    try:
        info = UNIT.lstat()
    except FileNotFoundError:
        print("No managed ProxyRoute unit to refresh. Review local systemd hardening.")
        return
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022:
        print("ProxyRoute unit has custom ownership, mode or type; left it untouched.")
        return
    previous = UNIT.read_bytes()
    replacement = asset("systemd/proxyroute.service")
    if previous == replacement:
        return
    if hashlib.sha256(previous).hexdigest() != PREVIOUS_UNIT_SHA256:
        print("ProxyRoute unit has local changes; left it untouched.")
        return
    result = subprocess.run(["systemctl", "show", "-p", "FragmentPath", "-p", "DropInPaths", UNIT.name],
                            check=True, text=True, stdout=subprocess.PIPE)
    properties = dict(line.split("=", 1) for line in result.stdout.splitlines() if "=" in line)
    if properties.get("FragmentPath") != str(UNIT) or properties.get("DropInPaths") != "":
        print("ProxyRoute has systemd overrides; left its unit untouched.")
        return
    if not service_healthy():
        print("ProxyRoute is not healthy on the default loopback endpoint; left its unit untouched.")
        return

    mode = stat.S_IMODE(info.st_mode)
    replace_file(UNIT, replacement, mode)
    try:
        restart_service()
    except (OSError, subprocess.CalledProcessError, RuntimeError, KeyboardInterrupt):
        try:
            replace_file(UNIT, previous, mode)
            restart_service()
        except (OSError, subprocess.CalledProcessError, RuntimeError) as error:
            raise RuntimeError("Could not restore the previous ProxyRoute systemd service. "
                               "Inspect journalctl -u proxyroute.service.") from error
        raise RuntimeError("The package update completed, but the systemd hardening failed. "
                           "Restored the previous healthy unit. Inspect journalctl -u proxyroute.service.")
    print("Refreshed the stock ProxyRoute systemd unit and verified local health.")


def upgrade():
    # 1.1.1 installed an independent, root-owned updater which intentionally
    # ignores package install scripts. Do not adopt unrelated or edited helpers.
    if not (APP / ".installed").is_file() or not (PACKAGE / "package.json").is_file():
        raise RuntimeError("Not a managed installation. See docs/INSTALL.md.")
    with UPDATE_LOCK.open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        for path in (UPDATE, BACKUP, MIGRATION.parent, TRUST, DEFAULTS):
            info = path.lstat()
            if path.is_symlink() or info.st_uid != os.geteuid() or info.st_mode & 0o022:
                raise RuntimeError(f"Unsafe updater path: {path}")
        if TRUST.read_bytes() != asset("release-signers"):
            raise RuntimeError("Custom signer configuration; update the host helper manually.")
        script, backup = asset("update.sh"), asset("backup.py")
        for name, path, content in (("update.sh", UPDATE, script), ("backup.py", BACKUP, backup)):
            old = path.read_bytes()
            if old != content and hashlib.sha256(old).hexdigest() not in PREVIOUS_HELPERS[name]:
                raise RuntimeError(f"Custom or unknown updater ({path}); no changes.")
        helper = asset("migrate-nginx.py")
        if os.path.lexists(MIGRATION) and (MIGRATION.is_symlink() or MIGRATION.read_bytes() != helper):
            raise RuntimeError("Existing custom Nginx helper; no changes.")
        # The updater comes last: it needs the matching backup helper.
        for path, content, mode in [(MIGRATION, helper, 0o644), (BACKUP, backup, 0o644), (UPDATE, script, 0o755)]:
            replace_file(path, content, mode)
    run(UPDATE, "--yes", env=dict(os.environ, PROXYROUTE_NGINX_RETRY="1"))
    # The signed updater takes this same lock. Refresh the unit only after a
    # successful package update and while any dashboard update is excluded.
    with UPDATE_LOCK.open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        refresh_stock_unit()


def main():
    if sys.argv[1:] in (["--help"], ["-h"]):
        print(__doc__)
        return
    if sys.argv[1:] not in ([], ["--upgrade"]) or os.geteuid() != 0:
        raise RuntimeError("Run with sudo python3 -I <installer> [--upgrade].")
    os.environ.clear()
    os.environ.update(PATH=SYSTEM_PATH, HOME="/root", LC_ALL="C")
    os.umask(0o022)
    check_host()
    with open("/run/proxyroute-install.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if sys.argv[1:]:
            upgrade()
        else:
            install()


if __name__ == "__main__":
    try:
        main()
    except (OSError, subprocess.CalledProcessError, RuntimeError) as exc:
        sys.exit(f"Installation failed: {exc}")
