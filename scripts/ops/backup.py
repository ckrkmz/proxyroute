"""Offline configuration and online SQLite backup for a Community Scripts install.

Run locally on the host. Output is confidential; no secrets are printed.

--no-secrets (used by the release updater) omits secret files and scrubs provider
and settings credentials from the database copy. Restore the dashboard password,
OIDC secret, MITM sudo password, provider credentials, authenticated URLs,
and provider header overrides as needed. Use a full backup for recovery.
"""
import argparse
import hmac
import json
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import tempfile
import uuid
from contextlib import closing, contextmanager
from urllib.parse import urlsplit


def backup(data, unit, package, parent, secrets=True):
    with open_data_dir(data) as directory:
        try:
            dest = _backup(directory, unit, package, parent, secrets)
        except Exception:
            record_status(directory, "failed")
            raise
        record_status(directory, "ok")
        return dest


@contextmanager
def open_data_dir(data):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open("/", flags)
    try:
        for part in Path(os.path.abspath(data)).parts[1:]:
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


@contextmanager
def data_file(directory, name, optional=False):
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    except FileNotFoundError:
        if not optional:
            raise
        yield None
        return
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError(f"Unsafe backup source: {name}")
        yield stream


def record_status(directory, status):
    # Atomic replacement: readers never mistake a partial write for recovery.
    owner = os.fstat(directory)
    tmp = ".backup-status." + uuid.uuid4().hex
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
    try:
        with os.fdopen(fd, "w") as stream:
            json.dump({"status": status}, stream)
            stream.flush()
            os.fchmod(stream.fileno(), 0o600)
            if (os.geteuid(), os.getegid()) != (owner.st_uid, owner.st_gid):
                os.fchown(stream.fileno(), owner.st_uid, owner.st_gid)
            os.fsync(stream.fileno())
            os.replace(tmp, "backup-status.json", src_dir_fd=directory, dst_dir_fd=directory)
    finally:
        try:
            os.unlink(tmp, dir_fd=directory)
        except FileNotFoundError:
            pass


def open_source(directory):
    # SQLite can create WAL and SHM files on the first read, even in mode=ro.
    # Open the read transaction as the app user so these files have the right owner.
    owner = os.fstat(directory)
    uid, gid = os.geteuid(), os.getegid()
    groups = os.getgroups()
    source = None
    db_dir = None
    try:
        if uid == 0:
            os.setgroups([])
            os.setegid(owner.st_gid)
            os.seteuid(owner.st_uid)
        db_dir = os.open("db", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
        with data_file(db_dir, "data.sqlite"):
            source = sqlite3.connect(f"file:/proc/self/fd/{db_dir}/data.sqlite?mode=ro", uri=True)
        source.execute("BEGIN")
        source.execute("PRAGMA schema_version").fetchone()
        return source
    except BaseException:
        if source is not None:
            source.close()
        raise
    finally:
        if db_dir is not None:
            os.close(db_dir)
        if uid == 0:
            os.seteuid(uid)
            os.setegid(gid)
            os.setgroups(groups)


def scrub_provider_credentials(target):
    # Keep only known routing metadata. Provider-specific data and past errors
    # can contain credentials under arbitrary names or inside nested objects.
    safe_fields = {"weight", "displayName", "globalPriority", "defaultModel", "projectId"}
    target.execute("PRAGMA journal_mode=DELETE")
    target.execute("PRAGMA secure_delete=ON")
    with target:
        tables = {row[0] for row in target.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "providerConnections" in tables:
            for key, data in target.execute("SELECT id, data FROM providerConnections").fetchall():
                routing = {k: v for k, v in json.loads(data).items()
                           if k in safe_fields and isinstance(v, (str, int, float))}
                target.execute("UPDATE providerConnections SET data=?, isActive=0 WHERE id=?",
                               (json.dumps(routing), key))
        if "proxyPools" in tables:
            for key, data in target.execute("SELECT id, data FROM proxyPools").fetchall():
                pool = json.loads(data)
                # Signed relays reject requests without the secret: disable the pool.
                relay_secret = pool.pop("relaySecret", None) is not None
                if remove_url_credentials(pool, "proxyUrl") or relay_secret:
                    pool.pop("lastError", None)
                    target.execute("UPDATE proxyPools SET data=?, isActive=0 WHERE id=?",
                                   (json.dumps(pool), key))
        if "settings" in tables:
            row = target.execute("SELECT data FROM settings WHERE id=1").fetchone()
            if row:
                settings = json.loads(row[0])
                for field in ("providerOverrides", "password", "currentPassword", "newPassword",
                              "generatedPasswordPending", "oidcClientSecret", "oidcConfigured", "mitmSudoEncrypted"):
                    settings.pop(field, None)
                if remove_url_credentials(settings, "outboundProxyUrl"):
                    settings["outboundProxyEnabled"] = False
                if remove_url_credentials(settings, "headroomUrl"):
                    settings["headroomEnabled"] = False
                for field in ("cloudUrl", "mitmRouterBaseUrl", "oidcIssuerUrl", "samlEntryPoint"):
                    remove_url_credentials(settings, field)
                target.execute("UPDATE settings SET data=? WHERE id=1", (json.dumps(settings),))
    # The source can already contain deleted or replaced values on free pages.
    target.execute("VACUUM")


def remove_url_credentials(data, field):
    value = data.get(field)
    if not value:
        return False
    try:
        url = urlsplit(value if "://" in value else "//" + value)
        if url.username is None and url.password is None:
            return False
    except (TypeError, ValueError):
        pass
    data.pop(field)
    return True


def _backup(directory, unit, package, parent, secrets):
    dest = Path(tempfile.mkdtemp(prefix="proxyroute-", dir=parent))
    try:
        write_backup(directory, unit, package, dest, secrets)
    except BaseException:
        shutil.rmtree(dest)
        raise
    return dest


def write_backup(directory, unit, package, dest, secrets):
    with closing(open_source(directory)) as source:
        with closing(sqlite3.connect(dest / "data.sqlite")) as target:
            source.backup(target, pages=128)
            if target.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                raise RuntimeError("SQLite integrity check failed")
            columns = {r[1] for r in target.execute("PRAGMA table_info(apiKeys)")}
            needs_kek = "key_ciphertext" in columns and target.execute(
                "SELECT 1 FROM apiKeys WHERE key_ciphertext IS NOT NULL LIMIT 1").fetchone()
            if target.execute("SELECT 1 FROM sqlite_master WHERE name='notificationChannels'").fetchone():
                needs_kek = needs_kek or target.execute("SELECT 1 FROM notificationChannels LIMIT 1").fetchone()
            expected = target.execute("SELECT value FROM _meta WHERE key='gatewayKekCheck'").fetchone() if needs_kek else None
            if not secrets:
                scrub_provider_credentials(target)
    with data_file(directory, "key-encryption-key", optional=not needs_kek) as stream:
        if stream is not None:
            key = stream.read(33)
            if len(key) != 32 or (needs_kek and (not expected or not hmac.compare_digest(
                    hmac.digest(key, b"proxyroute:gateway-kek-check:v1", "sha256").hex(), expected[0]))):
                raise RuntimeError("Invalid gateway encryption key; restore it from backup")
            if secrets:
                (dest / "key-encryption-key").write_bytes(key)
    shutil.copyfile(unit, dest / unit.name)

    def copy_data_file(name, optional=False):
        with data_file(directory, name, optional) as stream:
            if stream is not None:
                with (dest / name).open("wb") as output:
                    shutil.copyfileobj(stream, output)

    for name in ("model-catalog.json", "model-catalog-raw.json"):
        copy_data_file(name, optional=True)
    if secrets:
        for name in (".env", "machine-id"):
            copy_data_file(name)
        for name in ("key-verifier-pepper", "mitm-sudo-key"):
            copy_data_file(name, optional=True)
    else:
        (dest / "SECRETS-NOT-INCLUDED").write_text(
            "key-encryption-key, .env, key-verifier-pepper, machine-id and mitm-sudo-key are not in this backup.\n"
            "Set up dashboard password access, re-enter the OIDC client secret and MITM sudo password as needed.\n"
            "Reconnect providers and reconfigure authenticated URLs and provider header overrides.\n"
            "The database matched the live key-encryption-key in DATA_DIR when it was taken.\n")
    (dest / "COMPLETE").write_text(json.loads(package.read_text())["version"] + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, default=Path("/opt/proxyroute_data"))
    parser.add_argument("--unit", type=Path, default=Path("/etc/systemd/system/proxyroute.service"))
    parser.add_argument("--package", type=Path, default=Path("/usr/lib/node_modules/proxyroute/package.json"))
    parser.add_argument("--parent", type=Path, default=Path("/var/backups"))
    parser.add_argument("--no-secrets", action="store_true",
                        help="omit secret files and scrub provider and settings credentials")
    args = parser.parse_args()
    os.umask(0o077)
    print(backup(args.data, args.unit, args.package, args.parent, secrets=not args.no_secrets))
