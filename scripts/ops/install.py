"""Install ProxyRoute on Linux with systemd.

Usage: sudo python3 -I <installer> [--publish HOST | --upgrade]

--publish HOST  Also serve the dashboard and API at https://HOST, a DNS name or the
                server's public IPv4 address. Works on an existing managed installation.
--upgrade       Update a managed installation and refresh its unchanged stock files.
"""
from contextlib import ExitStack
import fcntl
import grp
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import platform
import pwd
import re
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
NET = Path("/proc/net")
WEB_APP = Path("/opt/proxyroute-web")
WEB_CONFIG = Path("/etc/proxyroute-web/Caddyfile")
WEB_UNIT = UNIT.with_name("proxyroute-web.service")
CADDY = "2.11.9"
CADDY_SHA256 = "5b8cb7faf8726a2028ad96a66e54e6e81e8f361bc6175e5d22bbd997cc5177fb"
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


def public_host(value):
    """Return the validated host and whether it is an IP address."""
    try:
        address = ipaddress.ip_address(value)
    except ValueError:
        label = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
        if len(value) > 253 or not re.fullmatch(rf"(?:{label}\.)+(?:[a-z]{{2,63}}|xn--[a-z0-9-]{{1,59}})", value):
            raise RuntimeError("--publish needs a lowercase DNS name or a public IPv4 address, "
                               "without a scheme, port or path.") from None
        return value, False
    if address.version != 4 or not address.is_global or address.is_multicast:
        raise RuntimeError("--publish accepts a public IPv4 address. Use a DNS name for IPv6 or private networks.")
    return str(address), True


def listening_ports():
    """Return TCP ports in the LISTEN state (0A) on any address."""
    rows = [line.split() for name in ("tcp", "tcp6") if (NET / name).exists()
            for line in (NET / name).read_text().splitlines()[1:]]
    return {int(row[1].rpartition(":")[2], 16) for row in rows if row[3] == "0A"}


def check_publish(host, is_ip):
    if not is_ip:
        try:
            socket.getaddrinfo(host, 443)
        except socket.gaierror:
            raise RuntimeError(f"{host} has no DNS record yet. Point it to this server first. Nothing changed.") from None
    if ENV.exists():
        if not (APP / ".installed").is_file():
            raise RuntimeError("Not a managed installation. Nothing changed. See docs/TEAM_SERVER.md.")
        settings = dict(line.split("=", 1) for line in ENV.read_text().splitlines()
                        if "=" in line and not line.lstrip().startswith("#"))
        if settings.get("PROXYROUTE_PUBLIC_HOST"):
            raise RuntimeError("PROXYROUTE_PUBLIC_HOST is set: this server publishes the API only. Nothing changed.")
        if settings.get("HOSTNAME") != "127.0.0.1" or settings.get("PORT") != "20128":
            raise RuntimeError("Custom HOSTNAME or PORT in /etc/proxyroute.env. Nothing changed. See docs/INSTALL.md.")
    if WEB_UNIT.exists():
        if (WEB_CONFIG.lstat().st_uid != os.geteuid() or WEB_CONFIG.is_symlink()
                or not WEB_CONFIG.read_text().startswith(WEB_MARKER)):
            raise RuntimeError(f"{WEB_CONFIG} has local changes. Nothing changed.")
        return
    for path in (WEB_APP, WEB_CONFIG.parent):
        if os.path.lexists(path):
            raise RuntimeError(f"{path} already exists. Nothing changed.")
    for port in (80, 443):
        if port in listening_ports():
            raise RuntimeError(f"Another service uses port {port}. Nothing changed. "
                               "Use that web server instead: docs/TEAM_SERVER.md.")


WEB_MARKER = "# Managed by the ProxyRoute installer. Replace this line to keep your own changes.\n"


def web_config(host, is_ip):
    # Let's Encrypt issues IP address certificates only with its short-lived
    # profile. Clients do not name an IP address in the TLS handshake.
    sni = f"\n\tdefault_sni {host}" if is_ip else ""
    tls = """
	tls {
		issuer acme {
			profile shortlived
		}
	}""" if is_ip else """
	header Strict-Transport-Security max-age=31536000"""
    # Requests can carry keys in headers or the query string, so errors omit both.
    # Caddy replaces forwarding headers from clients and streams without a deadline.
    return WEB_MARKER + f"""{{
	admin off
	persist_config off
	storage file_system /var/lib/proxyroute-web{sni}
	servers {{
		protocols h1 h2
		timeouts {{
			read_header 10s
		}}
	}}
	log {{
		format filter {{
			request>uri delete
			request>headers delete
		}}
	}}
}}

{host} {{{tls}
	reverse_proxy 127.0.0.1:20128 {{
		flush_interval -1
		header_up -Forwarded
		header_up -X-Forwarded-Port
		header_up -X-Real-IP
	}}
}}
"""


def fetch_caddy(work):
    archive = work / "caddy.tar.gz"
    run("curl", "-qfsSL", "--proto", "=https", "--max-time", "300", "--max-filesize", "75000000", "-o", archive,
        f"https://github.com/caddyserver/caddy/releases/download/v{CADDY}/caddy_{CADDY}_linux_amd64.tar.gz")
    if hashlib.sha256(archive.read_bytes()).hexdigest() != CADDY_SHA256:
        raise RuntimeError("Caddy checksum mismatch.")
    run("tar", "--extract", "--gzip", "--no-same-owner", "--file", archive, "--directory", work, "caddy")
    return (work / "caddy").read_bytes()


def install_web(config, activate=True):
    """Install or refresh the HTTPS entry point. Restores the previous files if it cannot start.

    Without activate, a service that the administrator stopped or disabled stays that way.
    """
    active, enabled = (subprocess.run(["systemctl", query, "--quiet", WEB_UNIT.name]).returncode == 0
                       for query in ("is-active", "is-enabled"))
    files = {WEB_CONFIG: (config.encode(), 0o644), WEB_UNIT: (asset("systemd/web.service"), 0o644)}
    with tempfile.TemporaryDirectory() as tmp:
        files[WEB_APP / "caddy"] = (fetch_caddy(Path(tmp)), 0o755)
    previous = {path: path.read_bytes() if path.exists() else None for path in files}
    for path, (content, mode) in files.items():
        path.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
        replace_file(path, content, mode)
    try:
        run(WEB_APP / "caddy", "validate", "--config", WEB_CONFIG, "--adapter", "caddyfile",
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=dict(os.environ, HOME="/nonexistent"))
        run("systemctl", "daemon-reload")
        if activate:
            run("systemctl", "enable", WEB_UNIT.name)
        if activate or active:
            run("systemctl", "restart", WEB_UNIT.name)
    except (OSError, subprocess.CalledProcessError, KeyboardInterrupt) as error:
        if previous[WEB_UNIT] is None:
            subprocess.run(["systemctl", "disable", "--now", WEB_UNIT.name])
            shutil.rmtree(WEB_APP)
            shutil.rmtree(WEB_CONFIG.parent)
            WEB_UNIT.unlink()
            subprocess.run(["systemctl", "daemon-reload"])
        else:
            for path, content in previous.items():
                replace_file(path, content, files[path][1])
            subprocess.run(["systemctl", "daemon-reload"])
            if not enabled:
                subprocess.run(["systemctl", "disable", WEB_UNIT.name])
            subprocess.run(["systemctl", "restart" if active else "stop", WEB_UNIT.name])
        raise RuntimeError("The HTTPS service did not start. Previous files restored. "
                           "ProxyRoute itself is unchanged.") from error


def set_password():
    if not (DATA / "initial-password").exists() or not sys.stdin.isatty():
        return
    print("Choose the dashboard administrator password.", flush=True)
    with tempfile.TemporaryDirectory() as tmp:
        script = Path(tmp) / "setup-password.mjs"
        script.write_bytes(asset("setup-password.mjs"))
        script.chmod(0o644)
        Path(tmp).chmod(0o755)
        for _ in range(3):
            if subprocess.run([APP / "bin/node", script], cwd="/", user="proxyroute", group="proxyroute",
                              extra_groups=[], env=dict(os.environ, HOME=str(DATA), DATA_DIR=str(DATA),
                                                        PORT="20128")).returncode == 0:
                return


def publish(host, is_ip):
    print(f"Publishing https://{host} ...", flush=True)
    install_web(web_config(host, is_ip))
    set_password()
    print("Waiting for the certificate...", flush=True)
    for _ in range(45):
        result = subprocess.run(["curl", "-qfsS", "--noproxy", "*", "--max-time", "5",
                                 "--resolve", f"{host}:443:127.0.0.1", f"https://{host}/api/health"],
                                capture_output=True)
        if result.returncode == 0 and result.stdout.strip() == b'{"ok":true}':
            break
        time.sleep(2)
    else:
        raise RuntimeError(f"No certificate for {host} yet. Allow inbound TCP 80 and 443 in the server firewall "
                           "and the hosting panel, and check that the address points to this server. Then run "
                           "this command again. Details: journalctl -u proxyroute-web.service")
    print(f"Dashboard: https://{host}/dashboard")
    print(f"API for team clients: https://{host}/v1")
    if (DATA / "initial-password").exists():
        print("The first password still needs a local change before web sign-in works:")
        print("run this command again in a terminal, or see docs/TEAM_SERVER.md.")
    print("Next: turn on two-step verification in Profile > Security, then create one API key per person.")


def refresh_web():
    if not WEB_UNIT.exists():
        return
    config = WEB_CONFIG.read_text()
    if not config.startswith(WEB_MARKER):
        print(f"{WEB_CONFIG} has local changes; left the HTTPS service untouched.")
        return
    host, is_ip = public_host(re.search(r"^(\S+) \{$", config, re.M).group(1))
    install_web(web_config(host, is_ip), activate=False)
    print("Refreshed the HTTPS service.")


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


def install(publishing=False):
    if (APP / ".installed").is_file():
        if publishing:
            return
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
    if not publishing:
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
        refresh_web()


def main():
    if sys.argv[1:] in (["--help"], ["-h"]):
        print(__doc__)
        return
    target = public_host(sys.argv[2]) if sys.argv[1:2] == ["--publish"] and len(sys.argv) == 3 else None
    if (not target and sys.argv[1:] not in ([], ["--upgrade"])) or os.geteuid() != 0:
        raise RuntimeError("Run with sudo python3 -I <installer> [--publish HOST | --upgrade].")
    os.environ.clear()
    os.environ.update(PATH=SYSTEM_PATH, HOME="/root", LC_ALL="C")
    os.umask(0o022)
    check_host()
    with open("/run/proxyroute-install.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if sys.argv[1:] == ["--upgrade"]:
            upgrade()
            return
        if target:
            check_publish(*target)
        install(publishing=bool(target))
        if target:
            publish(*target)


if __name__ == "__main__":
    try:
        main()
    except (OSError, subprocess.CalledProcessError, RuntimeError) as exc:
        sys.exit(f"Installation failed: {exc}")
