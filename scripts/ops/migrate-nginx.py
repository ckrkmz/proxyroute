"""One-time migration of the public API profile shipped with ProxyRoute 1.1.1."""
import hashlib
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile

# Fingerprint of tests/fixtures/public-api-1.1.1.nginx.conf, excluding comments
# and indentation. Never rewrite a profile with operator-edited directives.
LEGACY = "104cb922473293ea33d3b3081a5082b06cc0cacf63845fff13930ae3e3379f3b"
NGINX = Path("/etc/nginx")
BACKUPS = Path("/var/backups")
ENV = Path("/etc/proxyroute.env")


def transform(data, host, port):
    lines = data.splitlines(keepends=True)
    normalized = []
    result = []
    busy = False
    for line in lines:
        directive = line.strip()
        if not directive or directive.startswith(b"#"):
            result.append(line)
            continue
        if re.fullmatch(rb"ssl_certificate(_key)? /[A-Za-z0-9_./+-]+;", directive):
            key = directive.startswith(b"ssl_certificate_key ")
            canonical = (b"ssl_certificate_key /etc/letsencrypt/live/api.example.com/privkey.pem;" if key else
                         b"ssl_certificate /etc/letsencrypt/live/api.example.com/fullchain.pem;")
        elif directive.startswith(b"proxy_pass "):
            if directive != b"proxy_pass http://127.0.0.1:" + port + b";":
                return None
            canonical = b"proxy_pass http://127.0.0.1:20128;"
        elif directive.startswith((b"server_name ", b"if ($host ", b"proxy_set_header Host ",
                                   b"proxy_set_header X-Forwarded-Host ")):
            if host not in directive:
                return None
            canonical = directive.replace(host, b"api.example.com")
        else:
            canonical = directive
        normalized.append(canonical)
        if directive == b"location @busy {":
            busy = True
        if busy:
            busy = directive != b"}"
            continue
        if directive.startswith((b"limit_req", b"limit_conn", b"error_page 429 ")):
            continue
        if directive == b"proxy_buffering off;":
            result.append(line.replace(directive, b"proxy_request_buffering off;"))
        result.append(line.replace(b"client_max_body_size 8m;", b"client_max_body_size 0;")
                      .replace(b"proxy_read_timeout 120s;", b"proxy_read_timeout 3600s;"))
    if hashlib.sha256(b"\n".join(normalized)).hexdigest() != LEGACY:
        return None
    return b"".join(result)


def trusted(path, directory=False):
    info = path.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    return (kind(info.st_mode) and info.st_uid == os.geteuid() and not info.st_mode & 0o022
            and (directory or info.st_nlink == 1))


def candidates():
    for subdir in ("conf.d", "sites-enabled"):
        folder = NGINX / subdir
        if not folder.exists() or not trusted(folder, True):
            continue
        for entry in folder.iterdir():
            if entry.name.startswith(".") or (subdir == "conf.d" and entry.suffix != ".conf"):
                continue
            path = entry
            if entry.is_symlink():
                if entry.lstat().st_uid != os.geteuid():
                    continue
                path = Path(os.path.abspath(entry.parent / os.readlink(entry)))
                if path.parent != NGINX / "sites-available" or not trusted(path.parent, True):
                    continue
            if path.exists() and trusted(path) and path.stat().st_size <= 65536:
                yield entry, path


def write_file(path, data, mode, group):
    with path.open("xb") as stream:
        stream.write(data)
        stream.flush()
        os.fchown(stream.fileno(), -1, group)
        os.fchmod(stream.fileno(), mode)
        os.fsync(stream.fileno())


def replace(path, expected, data):
    info = path.lstat()
    with tempfile.TemporaryDirectory(prefix=".proxyroute-", dir=path.parent) as tmp:
        staged = Path(tmp) / "profile"
        write_file(staged, data, stat.S_IMODE(info.st_mode), info.st_gid)
        if not trusted(path) or path.read_bytes() != expected:
            raise RuntimeError("Nginx profile changed concurrently; refusing to overwrite")
        os.replace(staged, path)


def run(*args):
    return subprocess.run(args, check=True, timeout=30, capture_output=True).stdout


def migrate(port):
    if not NGINX.exists() or not ENV.exists() or not trusted(NGINX, True) or not trusted(ENV):
        return
    hosts = re.findall(rb"(?m)^\s*PROXYROUTE_PUBLIC_HOST=(.*)$", ENV.read_bytes())
    if not hosts:
        return
    if len(hosts) != 1 or not re.fullmatch(rb"[a-z0-9.-]+\.[a-z]{2,63}", hosts[0]):
        raise RuntimeError("Cannot identify public host")
    host = hosts[0]
    profiles = []
    for entry, path in candidates():
        data = path.read_bytes()
        if b"proxyroute_public" in data and host in data and b"pr_client_rate" in data:
            profiles.append((entry, path, data))
    if not profiles:
        return
    if len(profiles) != 1:
        raise RuntimeError("Ambiguous public API profiles; no changes")
    entry, path, data = profiles[0]
    updated = transform(data, host, port)
    if updated is None:
        raise RuntimeError("Customized public API profile; no changes")
    run("systemctl", "is-active", "--quiet", "nginx.service")
    dump = run("nginx", "-T")
    if b"# configuration file " + os.fsencode(entry) + b":\n" + data not in dump:
        raise RuntimeError("Profile not included in active Nginx configuration")
    if not trusted(BACKUPS, True):
        raise RuntimeError("Unsafe Nginx backup directory")
    backup = Path(tempfile.mkdtemp(prefix="proxyroute-nginx-", dir=BACKUPS)) / path.name
    write_file(backup, data, 0o600, os.getegid())
    print(f"[update] Nginx backup: {backup}", file=sys.stderr)
    replace(path, data, updated)
    reloading = False
    try:
        run("nginx", "-t")
        reloading = True
        run("systemctl", "reload", "nginx.service")
        run("systemctl", "is-active", "--quiet", "nginx.service")
    except (OSError, subprocess.SubprocessError, KeyboardInterrupt):
        replace(path, updated, data)
        run("nginx", "-t")
        if reloading:
            run("systemctl", "reload", "nginx.service")
        raise RuntimeError("Nginx migration failed; previous profile restored") from None
    print("[update] Migrated ProxyRoute Nginx defaults", file=sys.stderr)


if __name__ == "__main__":
    try:
        if os.geteuid() != 0 or len(sys.argv) != 2 or not sys.argv[1].isdigit():
            raise RuntimeError("Expected a root updater and a numeric gateway port")
        migrate(sys.argv[1].encode())
    except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
        sys.exit(f"[update] Check Nginx configuration: {exc}")
