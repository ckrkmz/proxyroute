"""Offline configuration and online SQLite backup for a Community Scripts install.

Full offline recovery archives require GnuPG and a separate passphrase file.

--no-secrets (used by the release updater) creates a diagnostic summary only.
Use a full encrypted backup for recovery.
"""
import argparse
import hashlib
import hmac
import json
import os
from pathlib import Path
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


def backup(data, unit, package, parent, secrets=True, env_file=None, passphrase_file=None):
    with open_data_dir(data) as directory:
        try:
            dest = _backup(directory, unit, package, parent, secrets, env_file, passphrase_file)
        except Exception:
            record_status(directory, "failed")
            raise
        # A diagnostic snapshot must not clear a failed recovery-backup alert.
        if secrets:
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


def record_status(directory, status, name="backup-status.json"):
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
            os.replace(tmp, name, src_dir_fd=directory, dst_dir_fd=directory)
            os.fsync(directory)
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
        ref = re.fullmatch(r"([1-9][0-9]{0,8}):([0-9a-f]{64})(:vault)?", metadata["providerKek"])
        if not ref:
            raise ValueError("Invalid key reference")
        version, check, vault = ref.groups()
        backend = "vault" if vault else "file"
        provider = {"backend": backend, "version": int(version)}
        if ((snapshot / "provider-key-version").read_text().strip() != version or
                (snapshot / "provider-key-backend").read_text().strip() != backend):
            raise ValueError("Key reference mismatch")
        if key_dir is not None:
            name = f"v{version}." + ("vault" if vault else "key")
            with open_data_dir(key_dir) as directory, data_file(directory, name) as stream:
                if os.fstat(stream.fileno()).st_mode & 0o077:
                    raise ValueError("Unsafe provider key permissions")
                raw = stream.read(16385)
            if vault:
                if len(raw) > 16384 or not re.fullmatch(rb"vault:v[1-9][0-9]*:[a-zA-Z0-9+/]+=*", raw.strip()):
                    raise ValueError("Invalid wrapped key")
            else:
                actual = hmac.digest(raw, b"proxyroute:provider-kek:v1:" + version.encode(), "sha256").hex()
                if len(raw) != 32 or not hmac.compare_digest(actual, check):
                    raise ValueError("Provider key mismatch")
    return {"format": "proxyroute-host-v1", "schema": schema, "provider": provider, "counts": counts,
            "release": (snapshot / "COMPLETE").read_text().strip(),
            "files": {p.name: file_hash(p) for p in snapshot.iterdir() if p.name != "manifest.json"}}


def encrypt_backup(snapshot, dest, passphrase_file):
    manifest = snapshot_metadata(snapshot)
    manifest["createdAt"] = datetime.now(timezone.utc).isoformat()
    (snapshot / "manifest.json").write_text(json.dumps(manifest, sort_keys=True))
    archive = dest / "snapshot.tar.gpg"
    with gpg_session(passphrase_file) as (command, fds):
        with subprocess.Popen(command("--cipher-algo", "AES256", "--force-mdc", "--output", archive,
                                     "--symmetric"), stdin=subprocess.PIPE, pass_fds=fds) as proc:
            with proc.stdin, tarfile.open(mode="w|", fileobj=proc.stdin) as tar:
                for item in sorted(snapshot.iterdir()):
                    tar.add(item, arcname=item.name, recursive=False)
            if proc.wait() != 0:
                raise RuntimeError("Full backup encryption failed")
        subprocess.run(command("--decrypt", archive), stdout=subprocess.DEVNULL, pass_fds=fds, check=True)
    with archive.open("rb") as output:
        os.fsync(output.fileno())
    shutil.copyfile(snapshot / "COMPLETE", dest / "COMPLETE")


def verify_backup(directory, passphrase_file, key_dir):
    # Do not process any unauthenticated tar output or write to the live database.
    with tempfile.TemporaryDirectory(prefix="proxyroute-verify-") as temp:
        root = Path(temp)
        snapshot = root / "snapshot"
        snapshot.mkdir(mode=0o700)
        with open_data_dir(directory) as source, data_file(source, "COMPLETE") as marker:
            release = marker.read(128)
            with data_file(source, "snapshot.tar.gpg") as archive, gpg_session(passphrase_file) as (command, fds):
                with (root / "verified.tar").open("xb") as plain:
                    subprocess.run(command("--decrypt"), stdin=archive, stdout=plain, stderr=subprocess.DEVNULL,
                                   pass_fds=fds, check=True)
        with tarfile.open(root / "verified.tar", mode="r:") as tar:
            for item in tar:
                if not item.isfile() or not re.fullmatch(r"[a-zA-Z0-9._-]+", item.name) or item.name in (".", ".."):
                    raise ValueError("Invalid archive entry")
                with tar.extractfile(item) as src, (snapshot / item.name).open("xb") as out:
                    shutil.copyfileobj(src, out)
        if not release or release != (snapshot / "COMPLETE").read_bytes():
            raise ValueError("Backup marker mismatch")
        if not (snapshot / "machine-id").is_file() or not any((snapshot / n).is_file() for n in (".env", "service.env")):
            raise ValueError("Incomplete backup")
        manifest = json.loads((snapshot / "manifest.json").read_text())
        created = datetime.fromisoformat(manifest.pop("createdAt"))
        if created.tzinfo is None or manifest != snapshot_metadata(snapshot, key_dir):
            raise ValueError("Backup integrity mismatch")
        if manifest["provider"] and manifest["provider"]["backend"] == "vault":
            return "Archive verified; wrapped file present. Vault decryption still requires an isolated startup."
        return "Verified archive, release marker, SQLite integrity and referenced keys."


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


def write_backup(directory, unit, package, dest, secrets, env_file):
    with closing(open_source(directory)) as source:
        with closing(sqlite3.connect(dest / "data.sqlite")) as target:
            if secrets:
                source.backup(target, pages=128)
            else:
                if source.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                    raise RuntimeError("SQLite integrity check failed")
                write_diagnostic(source, target)
            columns = {r[1] for r in source.execute("PRAGMA table_info(apiKeys)")}
            needs_kek = "key_ciphertext" in columns and source.execute(
                "SELECT 1 FROM apiKeys WHERE key_ciphertext IS NOT NULL LIMIT 1").fetchone()
            if source.execute("SELECT 1 FROM sqlite_master WHERE name='notificationChannels'").fetchone():
                needs_kek = needs_kek or source.execute("SELECT 1 FROM notificationChannels LIMIT 1").fetchone()
            expected = source.execute("SELECT value FROM _meta WHERE key='gatewayKekCheck'").fetchone() if needs_kek else None
            if secrets and source.execute("SELECT 1 FROM sqlite_master WHERE name='_meta'").fetchone():
                ref = source.execute("SELECT value FROM _meta WHERE key='providerKek'").fetchone()
                if ref:
                    (dest / "provider-key-version").write_text(ref[0].split(":")[0] + "\n")
                    backend = "vault" if ref[0].endswith(":vault") else "file"
                    (dest / "provider-key-backend").write_text(backend + "\n")
    with data_file(directory, "key-encryption-key", optional=not needs_kek) as stream:
        if stream is not None:
            key = stream.read(33)
            if len(key) != 32 or (needs_kek and (not expected or not hmac.compare_digest(
                    hmac.digest(key, b"proxyroute:gateway-kek-check:v1", "sha256").hex(), expected[0]))):
                raise RuntimeError("Invalid gateway encryption key; restore it from backup")
            if secrets:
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


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path)
    parser.add_argument("--unit", type=Path, default=Path("/etc/systemd/system/proxyroute.service"))
    parser.add_argument("--package", type=Path, default=Path("/usr/lib/node_modules/proxyroute/package.json"))
    parser.add_argument("--parent", type=Path, default=Path("/var/backups"))
    parser.add_argument("--passphrase-file", type=Path, help="private GnuPG passphrase file for full backup")
    parser.add_argument("--verify", type=Path, help="verify a full archive directory without restoring it")
    parser.add_argument("--report-verification", action="store_true",
                        help="record the result of --verify for the dashboard in --data")
    parser.add_argument("--record-drill", choices=("ok", "failed"),
                        help="attest the result of a separate isolated recovery drill in --data")
    parser.add_argument("--provider-key-dir", type=Path, help="separate key directory for --verify")
    parser.add_argument("--inventory", type=Path, help="count candidate backups and keys under a dedicated directory")
    parser.add_argument("--env-file", type=Path,
                        help="back up an external systemd environment file as service.env instead of DATA_DIR/.env")
    parser.add_argument("--no-secrets", action="store_true",
                        help="write only diagnostic counts and schema version")
    args = parser.parse_args()
    os.umask(0o077)
    if (args.record_drill or args.report_verification) and args.data is None:
        parser.error("specify --data explicitly for dashboard reporting")
    args.data = args.data or Path("/opt/proxyroute_data")
    if args.record_drill:
        if args.verify or args.inventory or args.report_verification or args.no_secrets or args.passphrase_file or args.provider_key_dir or args.env_file:
            parser.error("--record-drill is a standalone operation")
        with open_data_dir(args.data) as directory:
            record_status(directory, args.record_drill, "recovery-drill.json")
        sys.exit(0)
    if args.report_verification and not args.verify:
        parser.error("--report-verification requires --verify")
    if args.inventory:
        if args.verify or args.provider_key_dir or args.passphrase_file or args.no_secrets or args.env_file:
            parser.error("--inventory requires only a directory")
        try:
            print(json.dumps(inventory(args.inventory), sort_keys=True))
        except (OSError, RecursionError):
            sys.exit("Inventory incomplete; check directory permissions and depth.")
        sys.exit(0)
    if args.verify:
        if not args.passphrase_file or not args.provider_key_dir or args.no_secrets or args.env_file:
            parser.error("--verify requires --passphrase-file and --provider-key-dir")
        verified = False
        try:
            print(verify_backup(args.verify, args.passphrase_file, args.provider_key_dir))
            verified = True
        except Exception:
            sys.exit("Verification failed. Check the archive, manifest, marker, passphrase and separate key files.")
        finally:
            if args.report_verification:
                with open_data_dir(args.data) as directory:
                    record_status(directory, "ok" if verified else "failed", "backup-verification.json")
        sys.exit(0)
    if args.provider_key_dir:
        parser.error("--provider-key-dir requires --verify")
    if args.no_secrets and (args.env_file or args.passphrase_file):
        parser.error("--env-file and --passphrase-file cannot be combined with --no-secrets")
    if not args.no_secrets and not args.passphrase_file:
        parser.error("full backups require --passphrase-file; store it separately from backups")
    if args.passphrase_file and any(path.resolve() in args.passphrase_file.resolve().parents
                                    for path in (args.data, args.parent)):
        parser.error("store the passphrase outside both the data directory and backup tree")
    print(backup(args.data, args.unit, args.package, args.parent, secrets=not args.no_secrets,
                 env_file=args.env_file, passphrase_file=args.passphrase_file))
