"""Offline configuration and online SQLite backup for a Community Scripts install.

Full offline recovery archives require GnuPG and a separate passphrase file.
Provider keys never enter that archive: --key-parent writes them to a second one
with its own passphrase, so one stolen archive does not open provider accounts.
--restore rebuilds a new data directory and key directory from both archives.

--rollback (used by the release updater) copies the database without any keys.
It only helps on the same host, whose keys stay in place. --no-secrets (used by
older updaters) creates a diagnostic summary only.
"""
import argparse
import hashlib
import hmac
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile
import uuid
from collections import Counter
from contextlib import closing, contextmanager
from datetime import datetime, timezone


# Installer layout first, then the default of every other deployment.
KEY_DIRS = (Path("/var/lib/proxyroute-keys"), Path("provider-keys"))
MARGIN = 64 * 1024 * 1024


class UserError(Exception):
    """A message without secrets that the operator can act on."""


def backup(data, unit, package, parent, secrets=True, env_file=None, passphrase_file=None,
           key_dir=None, key_parent=None, key_passphrase_file=None):
    with open_data_dir(data) as directory:
        key_dest = None
        reference = provider_reference(directory) if secrets else None
        try:
            if key_parent:
                # Keys first: a finished database archive then always has its keys.
                key_dest = export_keys(directory, data, key_dir, key_parent, key_passphrase_file)
            dest = _backup(directory, unit, package, parent, secrets, env_file, passphrase_file)
            if key_dest and provider_reference(directory) != reference:
                shutil.rmtree(dest)
                raise UserError("Provider keys were rotated during the backup. Run it again.")
        except BaseException as error:
            if key_dest:
                shutil.rmtree(key_dest)
            if isinstance(error, Exception):
                record_status(directory, "failed")
            raise
        # A diagnostic snapshot must not clear a failed recovery-backup alert.
        if secrets:
            keys = "saved" if key_dest else "missing" if reference else None
            record_status(directory, "ok", keys=keys)
            if keys == "missing":
                print("WARNING: this archive cannot open provider accounts, proxies or settings. Provider keys "
                      "are not in it. Add --key-parent and --key-passphrase-file, or copy the key directory "
                      "to separate protected storage yourself.", file=sys.stderr)
        return dest, key_dest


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


def record_status(directory, status, name="backup-status.json", keys=None):
    # Atomic replacement: readers never mistake a partial write for recovery.
    owner = os.fstat(directory)
    tmp = ".backup-status." + uuid.uuid4().hex
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
    try:
        with os.fdopen(fd, "w") as stream:
            json.dump({"status": status, **({"keys": keys} if keys else {})}, stream)
            stream.flush()
            os.fchmod(stream.fileno(), 0o600)
            if (os.geteuid(), os.getegid()) != (owner.st_uid, owner.st_gid):
                os.fchown(stream.fileno(), owner.st_uid, owner.st_gid)
            os.fsync(stream.fileno())
            os.replace(tmp, name, src_dir_fd=directory, dst_dir_fd=directory)
            os.fsync(directory)
    finally:
        try:
            os.unlink(tmp, dir_fd=directory)
        except FileNotFoundError:
            pass


@contextmanager
def as_owner(directory):
    # The app account can write here. Act as that account, never as root.
    owner = os.fstat(directory)
    uid, gid = os.geteuid(), os.getegid()
    groups = os.getgroups()
    try:
        if uid == 0:
            os.setgroups([])
            os.setegid(owner.st_gid)
            os.seteuid(owner.st_uid)
        yield
    finally:
        if uid == 0:
            os.seteuid(uid)
            os.setegid(gid)
            os.setgroups(groups)


@contextmanager
def open_db_dir(directory):
    fd = os.open("db", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
    try:
        yield fd
    finally:
        os.close(fd)


def open_source(directory):
    # SQLite can create WAL and SHM files on the first read, even in mode=ro.
    # Open the read transaction as the app user so these files have the right owner.
    source = None
    try:
        with as_owner(directory), open_db_dir(directory) as db_dir:
            with data_file(db_dir, "data.sqlite"):
                source = sqlite3.connect(f"file:/proc/self/fd/{db_dir}/data.sqlite?mode=ro", uri=True)
            source.execute("BEGIN")
            source.execute("PRAGMA schema_version").fetchone()
        return source
    except BaseException:
        if source is not None:
            source.close()
        raise


def read_meta(db):
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_meta'").fetchone():
        return {}
    return dict(db.execute("SELECT key,value FROM _meta WHERE key IN "
                           "('schemaVersion','backupSchemaVersion','providerKek','gatewayKekCheck')"))


def schema_versions(meta):
    return [int(meta.get(name) or 0) for name in ("schemaVersion", "backupSchemaVersion")]


def parse_reference(value):
    ref = re.fullmatch(r"([1-9][0-9]{0,8}):([0-9a-f]{64})(:vault)?", value)
    if not ref:
        raise ValueError("Invalid key reference")
    version, check, vault = ref.groups()
    return version, check, "vault" if vault else "file"


def provider_reference(directory):
    with closing(open_source(directory)) as source:
        return read_meta(source).get("providerKek")


def check_provider_key(key_dir, reference):
    """Raise unless key_dir holds the key that the database refers to."""
    version, check, backend = parse_reference(reference)
    name = f"v{version}." + ("vault" if backend == "vault" else "key")
    with open_data_dir(key_dir) as directory, data_file(directory, name) as stream:
        if os.fstat(stream.fileno()).st_mode & 0o077:
            raise ValueError("Unsafe provider key permissions")
        raw = stream.read(16385)
    if backend == "vault":
        if len(raw) > 16384 or not re.fullmatch(rb"vault:v[1-9][0-9]*:[a-zA-Z0-9+/]+=*", raw.strip()):
            raise ValueError("Invalid wrapped key")
    else:
        actual = hmac.digest(raw, b"proxyroute:provider-kek:v1:" + version.encode(), "sha256").hex()
        if len(raw) != 32 or not hmac.compare_digest(actual, check):
            raise ValueError("Provider key mismatch")


def find_provider_keys(data, key_dir, reference):
    # The stored check identifies the key, so an unrelated directory never matches.
    for candidate in [key_dir] if key_dir else [data / path for path in KEY_DIRS]:
        try:
            check_provider_key(candidate, reference)
            return candidate
        except (OSError, ValueError):
            continue
    raise UserError("The provider key for this database was not found. Pass its directory with --provider-key-dir "
                    "(updater: PROXYROUTE_PROVIDER_KEY_DIR in /etc/default/proxyroute-update).")


def require_space(path, needed):
    if shutil.disk_usage(path).free < needed + MARGIN:
        raise UserError(f"Not enough free space under {path}: {(needed + MARGIN) // 1024 ** 2} MiB required.")


def write_diagnostic(source, target):
    # A fresh projection cannot carry deleted pages, old credentials, user
    # labels, request bodies or secrets embedded in unit and catalog files.
    tables = {row[0] for row in source.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    with target:
        target.execute("CREATE TABLE diagnostics(resource TEXT PRIMARY KEY, records INTEGER NOT NULL)")
        for name in ("apiKeys", "providerConnections", "providerNodes", "proxyPools", "combos",
                     "usageHistory", "budgetReservations", "auditLog"):
            if name in tables:
                count = source.execute(f"SELECT COUNT(*) FROM {name}").fetchone()[0]
                target.execute("INSERT INTO diagnostics VALUES(?, ?)", (name, count))
        if "_meta" in tables:
            row = source.execute("SELECT value FROM _meta WHERE key='schemaVersion'").fetchone()
            if row:
                target.execute("PRAGMA user_version=" + str(int(row[0])))


@contextmanager
def gpg_session(passphrase_file):
    # Passphrase goes via a private descriptor, never argv, environment or the archive.
    with open_data_dir(passphrase_file.parent) as config, data_file(config, passphrase_file.name) as stream:
        info = os.fstat(stream.fileno())
        if info.st_mode & 0o077 or info.st_size > 1024:
            raise ValueError("Use a private backup passphrase file (mode 0600)")
        password = stream.read().rstrip(b"\n")
        if len(password) < 32 or any(c in password for c in (b"\n", b"\r", b"\0")):
            raise ValueError("Use a single line with at least 32 random characters")
        with tempfile.TemporaryDirectory() as home:
            base = ["gpg", "--no-options", "--homedir", home, "--batch", "--no-tty",
                    "--pinentry-mode", "loopback", "--no-symkey-cache", "--passphrase-fd", str(stream.fileno())]
            def command(*args):
                stream.seek(0)
                return [*base, *args]
            yield command, (stream.fileno(),)


def file_hash(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def snapshot_metadata(snapshot, key_dir=None):
    uri = (snapshot / "data.sqlite").resolve().as_uri() + "?mode=ro&immutable=1"
    with closing(sqlite3.connect(uri, uri=True)) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)] or db.execute("PRAGMA foreign_key_check").fetchone():
            raise ValueError("SQLite integrity check failed")
        metadata = dict(db.execute("SELECT key,value FROM _meta WHERE key IN ('schemaVersion','providerKek','gatewayKekCheck')"))
        counts = {name: db.execute(f"SELECT COUNT(*) FROM {name}").fetchone()[0]
                  for name in ("apiKeys", "providerConnections", "budgetReservations", "auditLog")
                  if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone()}
    schema = int(metadata["schemaVersion"])
    if "gatewayKekCheck" in metadata:
        gateway = (snapshot / "key-encryption-key").read_bytes()
        check = hmac.digest(gateway, b"proxyroute:gateway-kek-check:v1", "sha256").hex()
        if len(gateway) != 32 or not hmac.compare_digest(check, metadata["gatewayKekCheck"]):
            raise ValueError("Gateway key mismatch")
    provider = None
    if schema >= 17 or "providerKek" in metadata:
        version, _, backend = parse_reference(metadata["providerKek"])
        provider = {"backend": backend, "version": int(version)}
        if ((snapshot / "provider-key-version").read_text().strip() != version or
                (snapshot / "provider-key-backend").read_text().strip() != backend):
            raise ValueError("Key reference mismatch")
        if key_dir is not None:
            check_provider_key(key_dir, metadata["providerKek"])
    return {"format": "proxyroute-host-v1", "schema": schema, "provider": provider, "counts": counts,
            "release": (snapshot / "COMPLETE").read_text().strip(),
            "files": {p.name: file_hash(p) for p in snapshot.iterdir() if p.name != "manifest.json"}}


def encrypt_tree(source, archive, passphrase_file):
    with gpg_session(passphrase_file) as (command, fds):
        with subprocess.Popen(command("--cipher-algo", "AES256", "--force-mdc", "--output", archive,
                                     "--symmetric"), stdin=subprocess.PIPE, pass_fds=fds) as proc:
            with proc.stdin, tarfile.open(mode="w|", fileobj=proc.stdin) as tar:
                for item in sorted(source.iterdir()):
                    tar.add(item, arcname=item.name, recursive=False)
            if proc.wait() != 0:
                raise RuntimeError("Archive encryption failed")
        subprocess.run(command("--decrypt", archive), stdout=subprocess.DEVNULL, pass_fds=fds, check=True)
    with archive.open("rb") as output:
        os.fsync(output.fileno())


def decrypt_tree(source, name, passphrase_file, target):
    # Do not process any unauthenticated tar output or write to the live database.
    target.mkdir(mode=0o700)
    plain_file = target.with_name(target.name + ".tar")
    with data_file(source, name) as archive, gpg_session(passphrase_file) as (command, fds):
        with plain_file.open("xb") as plain:
            subprocess.run(command("--decrypt"), stdin=archive, stdout=plain, stderr=subprocess.DEVNULL,
                           pass_fds=fds, check=True)
    with tarfile.open(plain_file, mode="r:") as tar:
        for item in tar:
            if not item.isfile() or not re.fullmatch(r"[a-zA-Z0-9._-]+", item.name) or item.name in (".", ".."):
                raise ValueError("Invalid archive entry")
            with tar.extractfile(item) as src, (target / item.name).open("xb") as out:
                shutil.copyfileobj(src, out)
    plain_file.unlink()


def encrypt_backup(snapshot, dest, passphrase_file):
    manifest = snapshot_metadata(snapshot)
    manifest["createdAt"] = datetime.now(timezone.utc).isoformat()
    (snapshot / "manifest.json").write_text(json.dumps(manifest, sort_keys=True))
    encrypt_tree(snapshot, dest / "snapshot.tar.gpg", passphrase_file)
    shutil.copyfile(snapshot / "COMPLETE", dest / "COMPLETE")


KEY_NAME = re.compile(r"v[1-9][0-9]{0,8}\.(key|vault)")


def export_keys(directory, data, key_dir, parent, passphrase_file):
    reference = provider_reference(directory)
    if not reference:
        return None
    key_dir = find_provider_keys(data, key_dir, reference)
    dest = Path(tempfile.mkdtemp(prefix="proxyroute-keys-", dir=parent))
    try:
        with tempfile.TemporaryDirectory(prefix="proxyroute-private-") as tmp:
            root = Path(tmp)
            # Every retained version: older archives still depend on earlier keys.
            with open_data_dir(key_dir) as source:
                for name in sorted(filter(KEY_NAME.fullmatch, os.listdir(source))):
                    with data_file(source, name) as stream, (root / name).open("xb") as out:
                        shutil.copyfileobj(stream, out)
            check_provider_key(root, reference)
            (root / "manifest.json").write_text(json.dumps({
                "format": "proxyroute-provider-keys-v1", "createdAt": datetime.now(timezone.utc).isoformat(),
                "files": {p.name: file_hash(p) for p in root.iterdir()}}, sort_keys=True))
            encrypt_tree(root, dest / "provider-keys.tar.gpg", passphrase_file)
        (dest / "COMPLETE").write_text("provider-keys\n")
    except BaseException:
        shutil.rmtree(dest)
        raise
    return dest


@contextmanager
def opened_keys(key_dir, key_archive, passphrase_file):
    if not key_archive:
        yield key_dir
        return
    with tempfile.TemporaryDirectory(prefix="proxyroute-keys-") as temp:
        root = Path(temp).resolve() / "keys"
        with open_data_dir(key_archive) as source:
            with data_file(source, "COMPLETE"):
                pass
            decrypt_tree(source, "provider-keys.tar.gpg", passphrase_file, root)
        manifest = json.loads((root / "manifest.json").read_text())
        (root / "manifest.json").unlink()
        if manifest["format"] != "proxyroute-provider-keys-v1" or manifest["files"] != {
                p.name: file_hash(p) for p in root.iterdir()}:
            raise ValueError("Key archive mismatch")
        yield root


@contextmanager
def verified_backup(directory, passphrase_file, key_dir):
    with tempfile.TemporaryDirectory(prefix="proxyroute-verify-") as temp:
        snapshot = Path(temp) / "snapshot"
        with open_data_dir(directory) as source:
            with data_file(source, "COMPLETE") as marker:
                release = marker.read(128)
            decrypt_tree(source, "snapshot.tar.gpg", passphrase_file, snapshot)
        if not release or release != (snapshot / "COMPLETE").read_bytes():
            raise ValueError("Backup marker mismatch")
        if not (snapshot / "machine-id").is_file() or not any((snapshot / n).is_file() for n in (".env", "service.env")):
            raise ValueError("Incomplete backup")
        manifest = json.loads((snapshot / "manifest.json").read_text())
        created = datetime.fromisoformat(manifest.pop("createdAt"))
        if created.tzinfo is None or manifest != snapshot_metadata(snapshot, key_dir):
            raise ValueError("Backup integrity mismatch")
        yield snapshot, manifest


def verify_backup(directory, passphrase_file, key_dir):
    with verified_backup(directory, passphrase_file, key_dir) as (_, manifest):
        if manifest["provider"] and manifest["provider"]["backend"] == "vault":
            return "Archive verified; wrapped file present. Vault decryption still requires an isolated startup."
        return "Verified archive, release marker, SQLite integrity and referenced keys."


DATA_FILES = ("key-encryption-key", "machine-id", "key-verifier-pepper", "jwt-secret", "mitm-sudo-key", ".env",
              "model-catalog.json", "model-catalog-raw.json")


def restore_backup(directory, passphrase_file, key_dir, target, key_target, owner):
    """Build new directories. An existing installation is never overwritten."""
    for path in (target, key_target):
        if os.path.lexists(path) and (path.is_symlink() or not path.is_dir() or any(path.iterdir())):
            raise UserError(f"{path} is not empty. Move the old directory aside first; nothing was changed.")
        if not path.parent.is_dir():
            raise UserError(f"{path.parent} does not exist; nothing was changed.")
    account = pwd.getpwnam(owner) if owner else None
    with verified_backup(directory, passphrase_file, key_dir) as (snapshot, manifest):
        require_space(target.parent, sum(p.stat().st_size for p in snapshot.iterdir()))
        staged = Path(tempfile.mkdtemp(prefix=".proxyroute-restore-", dir=target.parent))
        staged_keys = Path(tempfile.mkdtemp(prefix=".proxyroute-restore-", dir=key_target.parent))
        try:
            (staged / "db").mkdir()
            shutil.copyfile(snapshot / "data.sqlite", staged / "db/data.sqlite")
            for name in DATA_FILES:
                if (snapshot / name).is_file():
                    shutil.copyfile(snapshot / name, staged / name)
            # Host files hold secrets for root only; they are not used from here.
            host = staged / "restored-host-config"
            host.mkdir()
            known = {*DATA_FILES, "data.sqlite", "manifest.json", "COMPLETE", "provider-key-version", "provider-key-backend"}
            for item in snapshot.iterdir():
                if item.name not in known:
                    shutil.copyfile(item, host / item.name)
            if manifest["provider"]:
                with open_data_dir(key_dir) as source:
                    for name in filter(KEY_NAME.fullmatch, os.listdir(source)):
                        with data_file(source, name) as stream, (staged_keys / name).open("xb") as out:
                            shutil.copyfileobj(stream, out)
            for root in (staged, staged_keys):
                for path in [root, *root.rglob("*")]:
                    path.chmod(0o700 if path.is_dir() else 0o600)
                    if account and host not in (path, path.parent):
                        os.chown(path, account.pw_uid, account.pw_gid)
                    fd = os.open(path, os.O_RDONLY)
                    try:
                        os.fsync(fd)
                    finally:
                        os.close(fd)
            # Keys first: the database must never be in place without them.
            os.replace(staged_keys, key_target)
            os.replace(staged, target)
        finally:
            for path in (staged, staged_keys):
                if path.exists():
                    shutil.rmtree(path)
        return manifest["release"]


def create_rollback(data, package, parent, key_dir):
    """Copy the database for a return to the previous release on this host."""
    with open_data_dir(data) as directory:
        with as_owner(directory), open_db_dir(directory) as db_dir:
            size = sum(os.stat(name, dir_fd=db_dir, follow_symlinks=False).st_size
                       for name in ("data.sqlite", "data.sqlite-wal") if name in os.listdir(db_dir))
        require_space(parent, size)
        dest = Path(tempfile.mkdtemp(prefix="proxyroute-", dir=parent))
        try:
            with closing(open_source(directory)) as source:
                meta = read_meta(source)
                read_gateway_key(directory, source)
                if "providerKek" in meta:
                    find_provider_keys(data, key_dir, meta["providerKek"])
                with closing(sqlite3.connect(dest / "data.sqlite")) as target:
                    source.backup(target)
                    if target.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                        raise UserError("The database failed its SQLite integrity check.")
            fd = os.open(dest / "data.sqlite", os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
            if schema_versions(meta)[0] < 18:
                (dest / "PLAINTEXT-CREDENTIALS").write_text(
                    "This older schema stores provider credentials or proxy settings unencrypted. Never copy it off this host.\n")
            (dest / "ROLLBACK-ONLY").write_text(
                "Database for returning to the previous release on this host. Contains no encryption keys, "
                "so it is not a replacement for a full backup.\n")
            (dest / "rollback.json").write_text(json.dumps({
                "format": "proxyroute-rollback-v1", "schema": schema_versions(meta), "sha256": file_hash(dest / "data.sqlite")}))
            (dest / "COMPLETE").write_text(json.loads(package.read_text())["version"] + "\n")
        except BaseException:
            shutil.rmtree(dest)
            raise
        return dest


def restore_rollback(data, snapshot, force=False):
    """Put the snapshot back if the newer release changed the schema. The service must be stopped."""
    info = json.loads((snapshot / "rollback.json").read_text())
    if info["format"] != "proxyroute-rollback-v1" or not (snapshot / "COMPLETE").is_file():
        raise UserError("Not a complete rollback snapshot.")
    if file_hash(snapshot / "data.sqlite") != info["sha256"]:
        raise UserError("The rollback snapshot is damaged; the live database was not changed.")
    with open_data_dir(data) as directory, (snapshot / "data.sqlite").open("rb") as source:
        if not force:
            try:
                with closing(open_source(directory)) as live:
                    unchanged = (schema_versions(read_meta(live)) == info["schema"]
                                 and live.execute("PRAGMA quick_check").fetchall() == [("ok",)])
            except (sqlite3.DatabaseError, FileNotFoundError):
                unchanged = False
            if unchanged:
                return None
        with as_owner(directory), open_db_dir(directory) as db_dir:
            tmp = ".restore-" + uuid.uuid4().hex
            kept = "replaced-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ-") + uuid.uuid4().hex[:6]
            try:
                fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=db_dir)
                with os.fdopen(fd, "wb") as out:
                    shutil.copyfileobj(source, out, 1024 * 1024)
                    out.flush()
                    os.fsync(out.fileno())
                os.mkdir(kept, 0o700, dir_fd=db_dir)
                kept_dir = os.open(kept, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=db_dir)
                try:
                    # The main file stays in place until the atomic replacement.
                    # An old WAL must never be paired with the restored file.
                    names = os.listdir(db_dir)
                    if "data.sqlite" in names:
                        os.link("data.sqlite", "data.sqlite", src_dir_fd=db_dir, dst_dir_fd=kept_dir, follow_symlinks=False)
                    for name in ("data.sqlite-wal", "data.sqlite-shm", "data.sqlite-journal"):
                        if name in names:
                            os.rename(name, name, src_dir_fd=db_dir, dst_dir_fd=kept_dir)
                    os.fsync(kept_dir)
                    os.replace(tmp, "data.sqlite", src_dir_fd=db_dir, dst_dir_fd=db_dir)
                    os.fsync(db_dir)
                finally:
                    os.close(kept_dir)
            finally:
                try:
                    os.unlink(tmp, dir_fd=db_dir)
                except FileNotFoundError:
                    pass
        return data / "db" / kept


def inventory(directory):
    # Read directory metadata only. Never report potentially sensitive path names.
    counts = Counter()
    def walk(fd):
        with os.scandir(fd) as entries:
            for item in entries:
                info = item.stat(follow_symlinks=False)
                if stat.S_ISDIR(info.st_mode):
                    child = os.open(item.name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                    try:
                        walk(child)
                    finally:
                        os.close(child)
                    continue
                if not stat.S_ISREG(info.st_mode):
                    counts["skippedLinksOrSpecialFiles"] += 1
                    continue
                name = item.name.lower()
                if name == "snapshot.tar.gpg":
                    kind = "encryptedArchivesUnverified"
                elif name == "provider-keys.tar.gpg":
                    kind = "encryptedKeyArchivesUnverified"
                elif name == "rollback-only":
                    kind = "rollbackMarkers"
                elif name in ("data.sqlite.enc", "db.json.enc"):
                    kind = "sealedSnapshotsUnverified"
                elif name == "secrets-not-included":
                    kind = "diagnosticMarkers"
                elif name.endswith((".sqlite", ".sqlite3", ".db", "-wal", "-shm", "-journal", ".json", ".tar", ".bak", ".sql")):
                    kind = "reviewDataFiles"
                elif name.endswith((".key", ".vault", ".env")) or name in (
                        "key-encryption-key", "key-verifier-pepper", "jwt-secret", "initial-password", "mitm-sudo-key"):
                    kind = "reviewKeyFiles"
                else:
                    kind = "otherFiles"
                counts[kind] += 1
                if info.st_mode & 0o077:
                    counts["groupOrWorldPermissions"] += 1
    with open_data_dir(directory) as fd:
        walk(fd)
    return dict(counts)


def _backup(directory, unit, package, parent, secrets, env_file, passphrase_file):
    dest = Path(tempfile.mkdtemp(prefix="proxyroute-", dir=parent))
    try:
        if secrets:
            if not passphrase_file:
                raise ValueError("Full backups require --passphrase-file")
            with tempfile.TemporaryDirectory(prefix="proxyroute-private-") as tmp:
                write_backup(directory, unit, package, Path(tmp), True, env_file)
                encrypt_backup(Path(tmp), dest, passphrase_file)
        else:
            write_backup(directory, unit, package, dest, False, None)
    except BaseException:
        shutil.rmtree(dest)
        raise
    return dest


def read_gateway_key(directory, source):
    """Return the gateway key, or None when no row needs one yet."""
    columns = {r[1] for r in source.execute("PRAGMA table_info(apiKeys)")}
    needs_kek = "key_ciphertext" in columns and source.execute(
        "SELECT 1 FROM apiKeys WHERE key_ciphertext IS NOT NULL LIMIT 1").fetchone()
    if source.execute("SELECT 1 FROM sqlite_master WHERE name='notificationChannels'").fetchone():
        needs_kek = needs_kek or source.execute("SELECT 1 FROM notificationChannels LIMIT 1").fetchone()
    expected = read_meta(source).get("gatewayKekCheck") if needs_kek else None
    with data_file(directory, "key-encryption-key", optional=not needs_kek) as stream:
        if stream is None:
            return None
        key = stream.read(33)
    if len(key) != 32 or (needs_kek and (not expected or not hmac.compare_digest(
            hmac.digest(key, b"proxyroute:gateway-kek-check:v1", "sha256").hex(), expected))):
        raise UserError("Invalid gateway encryption key; restore it from backup")
    return key


def write_backup(directory, unit, package, dest, secrets, env_file):
    with closing(open_source(directory)) as source:
        with closing(sqlite3.connect(dest / "data.sqlite")) as target:
            if secrets:
                source.backup(target, pages=128)
            else:
                if source.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                    raise RuntimeError("SQLite integrity check failed")
                write_diagnostic(source, target)
            if secrets:
                ref = read_meta(source).get("providerKek")
                if ref:
                    version, _, backend = parse_reference(ref)
                    (dest / "provider-key-version").write_text(version + "\n")
                    (dest / "provider-key-backend").write_text(backend + "\n")
        key = read_gateway_key(directory, source)
        if secrets and key:
            (dest / "key-encryption-key").write_bytes(key)
    if secrets:
        with unit.open("rb") as src, (dest / unit.name).open("xb") as out:
            shutil.copyfileobj(src, out)

    def copy_data_file(name, optional=False):
        with data_file(directory, name, optional) as stream:
            if secrets and stream is not None:
                with (dest / name).open("xb") as output:
                    shutil.copyfileobj(stream, output)

    for name in ("model-catalog.json", "model-catalog-raw.json"):
        copy_data_file(name, optional=True)
    if secrets:
        if env_file is None:
            copy_data_file(".env")
        else:
            with open_data_dir(env_file.parent) as config, data_file(config, env_file.name) as stream:
                with (dest / "service.env").open("xb") as output:
                    shutil.copyfileobj(stream, output)
        copy_data_file("machine-id")
        for name in ("key-verifier-pepper", "mitm-sudo-key", "jwt-secret"):
            copy_data_file(name, optional=True)
    else:
        (dest / "SECRETS-NOT-INCLUDED").write_text(
            "Diagnostic counts only. Not a recovery backup. Use an encrypted host archive to restore.\n")
    (dest / "COMPLETE").write_text(json.loads(package.read_text())["version"] + "\n")


def inside(path, *parents):
    path = path.resolve()
    return any(p.resolve() == path or p.resolve() in path.parents for p in parents)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--verify", type=Path, metavar="ARCHIVE_DIR",
                       help="verify a full archive directory without restoring it")
    modes.add_argument("--restore", type=Path, metavar="ARCHIVE_DIR",
                       help="verify a full archive and rebuild it in the new directories --to and --keys-to")
    modes.add_argument("--rollback", action="store_true",
                       help="copy the database, without keys, for a return to the current release on this host")
    modes.add_argument("--restore-rollback", type=Path, metavar="SNAPSHOT_DIR",
                       help="with the service stopped, put a --rollback copy back if the schema has changed since")
    modes.add_argument("--no-secrets", action="store_true",
                       help="write only diagnostic counts and schema version")
    modes.add_argument("--inventory", type=Path,
                       help="count candidate backups and keys under a dedicated directory")
    modes.add_argument("--record-drill", choices=("ok", "failed"),
                       help="attest the result of a separate isolated recovery drill in --data")
    parser.add_argument("--data", type=Path)
    parser.add_argument("--unit", type=Path, default=Path("/etc/systemd/system/proxyroute.service"))
    parser.add_argument("--package", type=Path, default=Path("/usr/lib/node_modules/proxyroute/package.json"))
    parser.add_argument("--parent", type=Path, default=Path("/var/backups"))
    parser.add_argument("--passphrase-file", type=Path, help="private GnuPG passphrase file for the full archive")
    parser.add_argument("--provider-key-dir", type=Path,
                        help="provider key directory (default for backups: found automatically)")
    parser.add_argument("--key-parent", type=Path,
                        help="also write provider keys to a second archive here, away from --parent")
    parser.add_argument("--key-archive", type=Path, metavar="KEY_ARCHIVE_DIR",
                        help="provider key archive for --verify or --restore, instead of --provider-key-dir")
    parser.add_argument("--key-passphrase-file", type=Path,
                        help="a different passphrase file for the provider key archive")
    parser.add_argument("--env-file", type=Path,
                        help="back up an external systemd environment file as service.env instead of DATA_DIR/.env")
    parser.add_argument("--report-verification", action="store_true",
                        help="record the result of --verify for the dashboard in --data")
    parser.add_argument("--to", type=Path, help="new or empty data directory for --restore")
    parser.add_argument("--keys-to", type=Path, help="new or empty provider key directory for --restore")
    parser.add_argument("--owner", help="service account that owns the restored files")
    parser.add_argument("--force", action="store_true",
                        help="with --restore-rollback, restore even if the schema is unchanged")
    args = parser.parse_args()
    os.umask(0o077)

    opening = args.verify or args.restore
    full = not any((opening, args.rollback, args.restore_rollback, args.no_secrets, args.inventory, args.record_drill))

    def only(allowed, *names):
        for name in names:
            if getattr(args, name) and not allowed:
                parser.error(f"--{name.replace('_', '-')} does not apply to this operation")
    only(full, "env_file", "key_parent")
    only(full or opening, "passphrase_file", "key_passphrase_file")
    only(full or opening or args.rollback, "provider_key_dir")
    only(opening, "key_archive")
    only(args.verify, "report_verification")
    only(args.restore, "to", "keys_to", "owner")
    only(args.restore_rollback, "force")
    if (args.record_drill or args.report_verification) and args.data is None:
        parser.error("specify --data explicitly for dashboard reporting")
    if args.restore and args.data:
        parser.error("--restore writes to --to and --keys-to, never to --data")
    args.data = args.data or Path("/opt/proxyroute_data")

    if args.record_drill:
        with open_data_dir(args.data) as directory:
            record_status(directory, args.record_drill, "recovery-drill.json")
        return
    if args.inventory:
        try:
            print(json.dumps(inventory(args.inventory), sort_keys=True))
        except (OSError, RecursionError):
            sys.exit("Inventory incomplete; check directory permissions and depth.")
        return
    if opening:
        if not args.passphrase_file or bool(args.provider_key_dir) == bool(args.key_archive):
            parser.error("specify --passphrase-file and either --provider-key-dir or --key-archive")
        if bool(args.key_archive) != bool(args.key_passphrase_file):
            parser.error("--key-archive and --key-passphrase-file belong together")
    if args.restore:
        if not args.to or not args.keys_to or inside(args.to, args.keys_to) or inside(args.keys_to, args.to / "db"):
            parser.error("--restore requires separate --to and --keys-to directories")
        if inside(args.keys_to, args.to):
            parser.error("restore provider keys outside the data directory")
        try:
            with opened_keys(args.provider_key_dir, args.key_archive, args.key_passphrase_file) as keys:
                release = restore_backup(args.restore, args.passphrase_file, keys, args.to, args.keys_to, args.owner)
        except UserError:
            raise
        except Exception:
            sys.exit("Restore failed; no installation was changed. Check the archives, passphrases, key files and --owner.")
        print(f"Restored release {release} to {args.to} and provider keys to {args.keys_to}.")
        print(f"Host settings are in {args.to / 'restored-host-config'}: install them, then delete that directory.")
        return
    if args.verify:
        verified = False
        try:
            with opened_keys(args.provider_key_dir, args.key_archive, args.key_passphrase_file) as keys:
                print(verify_backup(args.verify, args.passphrase_file, keys))
            verified = True
        except Exception:
            sys.exit("Verification failed. Check the archive, manifest, marker, passphrase and separate key files.")
        finally:
            if args.report_verification:
                with open_data_dir(args.data) as directory:
                    record_status(directory, "ok" if verified else "failed", "backup-verification.json")
        return
    if args.rollback:
        print(create_rollback(args.data, args.package, args.parent, args.provider_key_dir))
        return
    if args.restore_rollback:
        kept = restore_rollback(args.data, args.restore_rollback, args.force)
        print(f"Restored the database. The replaced one is in {kept}" if kept
              else "The database schema is unchanged; kept the live database.")
        return

    if full:
        if not args.passphrase_file:
            parser.error("full backups require --passphrase-file; store it separately from backups")
        if bool(args.key_parent) != bool(args.key_passphrase_file):
            parser.error("--key-parent and --key-passphrase-file belong together")
        if inside(args.passphrase_file, args.data, args.parent):
            parser.error("store the passphrase outside both the data directory and backup tree")
        if args.key_parent:
            if inside(args.key_parent, args.parent, args.data) or inside(args.parent, args.key_parent):
                parser.error("store provider keys apart from the data directory and backup tree")
            if inside(args.key_passphrase_file, args.data, args.parent, args.key_parent) or \
                    inside(args.passphrase_file, args.key_parent):
                parser.error("store both passphrases outside the data directory and both backup trees")
            if args.passphrase_file.read_bytes().strip() == args.key_passphrase_file.read_bytes().strip():
                parser.error("use a different passphrase for the provider key archive")
    dest, key_dest = backup(args.data, args.unit, args.package, args.parent, secrets=full,
                            env_file=args.env_file, passphrase_file=args.passphrase_file,
                            key_dir=args.provider_key_dir, key_parent=args.key_parent,
                            key_passphrase_file=args.key_passphrase_file)
    print(dest)
    if key_dest:
        print(key_dest)


if __name__ == "__main__":
    try:
        main()
    except UserError as problem:
        sys.exit(str(problem))
