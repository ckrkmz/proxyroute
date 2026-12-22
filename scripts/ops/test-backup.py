"""Rehearse full backup, separate keys, restore and rollback with synthetic data only."""
import hmac
import json
import os
from pathlib import Path
import secrets
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest

OPS = Path(__file__).resolve().parent


def private(path, content):
    path.write_bytes(content)
    path.chmod(0o600)
    return path


class Backup(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.data = self.root / "data"
        for name in ("data/db", "keys", "backups", "key-backups", "private"):
            (self.root / name).mkdir(mode=0o700, parents=True)
        self.gateway, self.provider = secrets.token_bytes(32), secrets.token_bytes(32)
        private(self.data / "key-encryption-key", self.gateway)
        private(self.data / "machine-id", b"synthetic-machine")
        private(self.root / "keys/v1.key", secrets.token_bytes(32))
        private(self.root / "keys/v2.key", self.provider)
        self.env = private(self.root / "service.env", b"JWT_SECRET=synthetic\n")
        self.password = private(self.root / "private/data-pass", secrets.token_hex(32).encode())
        self.key_password = private(self.root / "private/key-pass", secrets.token_hex(32).encode())
        self.package = private(self.root / "package.json", b'{"version":"1.2.3"}')
        self.sql("CREATE TABLE _meta(key TEXT PRIMARY KEY, value TEXT)",
                 "CREATE TABLE apiKeys(id TEXT, key_ciphertext TEXT)", "INSERT INTO apiKeys VALUES('a','v1:x')",
                 "CREATE TABLE providerConnections(id TEXT)", "INSERT INTO providerConnections VALUES('p')")
        gateway_check = hmac.digest(self.gateway, b"proxyroute:gateway-kek-check:v1", "sha256").hex()
        provider_check = hmac.digest(self.provider, b"proxyroute:provider-kek:v1:2", "sha256").hex()
        for key, value in (("schemaVersion", "18"), ("backupSchemaVersion", "18"),
                           ("gatewayKekCheck", gateway_check), ("providerKek", "2:" + provider_check)):
            self.sql(f"INSERT INTO _meta VALUES('{key}','{value}')")

    def sql(self, *statements):
        db = sqlite3.connect(self.data / "db/data.sqlite")
        try:
            result = [db.execute(statement).fetchall() for statement in statements][-1]
            db.commit()
            return result
        finally:
            db.close()

    def run_helper(self, *args, ok=True):
        result = subprocess.run([sys.executable, "-I", OPS / "backup.py", *args], capture_output=True, text=True)
        self.assertEqual(result.returncode == 0, ok, result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        return result

    def full(self, *extra, ok=True):
        return self.run_helper("--data", self.data, "--unit", OPS / "systemd/proxyroute.service", "--package", self.package,
                               "--parent", self.root / "backups", "--env-file", self.env,
                               "--passphrase-file", self.password, "--provider-key-dir", self.root / "keys", *extra, ok=ok)

    def both(self):
        output = self.full("--key-parent", self.root / "key-backups", "--key-passphrase-file", self.key_password)
        self.assertNotIn("WARNING", output.stderr)
        return map(Path, output.stdout.split())

    def status(self):
        return json.loads((self.data / "backup-status.json").read_text())

    def test_backup_without_keys_says_so(self):
        output = self.full()
        self.assertIn("cannot open provider accounts", output.stderr)
        self.assertEqual(self.status(), {"status": "ok", "keys": "missing"})

    def test_two_archives_restore_a_new_host(self):
        archive, keys = self.both()
        self.assertEqual(self.status(), {"status": "ok", "keys": "saved"})
        self.assertEqual({p.name for p in keys.iterdir()}, {"COMPLETE", "provider-keys.tar.gpg"})
        # Neither archive opens with the other one's passphrase.
        crossed = ["--key-archive", keys, "--key-passphrase-file", self.password]
        self.run_helper("--verify", archive, "--passphrase-file", self.password, *crossed, ok=False)
        self.run_helper("--verify", archive, "--passphrase-file", self.key_password,
                        "--key-archive", keys, "--key-passphrase-file", self.key_password, ok=False)
        opened = ["--passphrase-file", self.password, "--key-archive", keys, "--key-passphrase-file", self.key_password]
        self.run_helper("--verify", archive, *opened)

        host = self.root / "new-host"
        host.mkdir()
        target = ["--to", host / "data", "--keys-to", host / "keys"]
        self.run_helper("--restore", archive, *opened, *target)
        restored = sqlite3.connect(host / "data/db/data.sqlite")
        self.assertEqual(restored.execute("SELECT id FROM providerConnections").fetchall(), [("p",)])
        restored.close()
        self.assertEqual((host / "data/key-encryption-key").read_bytes(), self.gateway)
        self.assertEqual((host / "data/restored-host-config/service.env").read_bytes(), self.env.read_bytes())
        self.assertEqual({p.name for p in (host / "keys").iterdir()}, {"v1.key", "v2.key"})
        self.assertEqual((host / "keys/v2.key").read_bytes(), self.provider)
        for path in host.rglob("*"):
            self.assertEqual(path.stat().st_mode & 0o777, 0o700 if path.is_dir() else 0o600, path)

        # Never replace an installation, and leave nothing behind after a failure.
        before = (host / "data/db/data.sqlite").stat().st_ino
        self.assertIn("not empty", self.run_helper("--restore", archive, *opened, *target, ok=False).stderr)
        self.assertEqual((host / "data/db/data.sqlite").stat().st_ino, before)
        broken = archive / "snapshot.tar.gpg"
        broken.write_bytes(broken.read_bytes()[:-32])
        self.run_helper("--restore", archive, *opened, "--to", host / "other", "--keys-to", host / "other-keys", ok=False)
        self.assertEqual({p.name for p in host.iterdir()}, {"data", "keys"})

    def test_wrong_key_and_mixed_storage_are_refused(self):
        (self.root / "keys/v2.key").write_bytes(secrets.token_bytes(32))
        extra = ("--key-parent", self.root / "key-backups", "--key-passphrase-file", self.key_password)
        self.assertIn("was not found", self.full(*extra, ok=False).stderr)
        self.assertEqual(self.status(), {"status": "failed"})
        self.assertEqual(list((self.root / "backups").iterdir()) + list((self.root / "key-backups").iterdir()), [])
        private(self.root / "keys/v2.key", self.provider)
        nested = self.root / "backups/keys"
        nested.mkdir()
        self.full("--key-parent", nested, "--key-passphrase-file", self.key_password, ok=False)
        same = private(self.root / "private/same", self.password.read_bytes() + b"\n")
        self.assertIn("different passphrase", self.full("--key-parent", self.root / "key-backups",
                                                        "--key-passphrase-file", same, ok=False).stderr)

    def test_rollback_copy_holds_no_keys(self):
        make = ["--rollback", "--data", self.data, "--package", self.package, "--parent", self.root / "backups"]
        self.assertIn("was not found", self.run_helper(*make, ok=False).stderr)
        self.assertEqual(list((self.root / "backups").iterdir()), [])
        copy = Path(self.run_helper(*make, "--provider-key-dir", self.root / "keys").stdout.strip())
        self.assertEqual({p.name for p in copy.iterdir()}, {"COMPLETE", "ROLLBACK-ONLY", "data.sqlite", "rollback.json"})
        for path in copy.iterdir():
            for key in (self.gateway, self.provider):
                self.assertNotIn(key, path.read_bytes())
        self.assertFalse((self.data / "backup-status.json").exists())

        restore = ["--restore-rollback", copy, "--data", self.data]
        self.sql("INSERT INTO providerConnections VALUES('later')")
        self.assertIn("unchanged", self.run_helper(*restore).stdout)
        self.assertEqual(self.sql("SELECT count(*) FROM providerConnections"), [(2,)])
        # An uncheckpointed WAL from the newer release must not be replayed.
        live = sqlite3.connect(self.data / "db/data.sqlite")
        self.addCleanup(live.close)
        live.execute("PRAGMA journal_mode=WAL")
        live.execute("UPDATE _meta SET value='19' WHERE key='schemaVersion'")
        live.commit()
        self.assertTrue((self.data / "db/data.sqlite-wal").stat().st_size)
        kept = Path(self.run_helper(*restore).stdout.strip().rpartition(" ")[2])
        self.assertTrue((kept / "data.sqlite-wal").stat().st_size)
        self.assertFalse((self.data / "db/data.sqlite-wal").exists())
        self.assertEqual(self.sql("SELECT value FROM _meta WHERE key='schemaVersion'"), [("18",)])
        self.assertEqual(self.sql("SELECT count(*) FROM providerConnections"), [(1,)])

        damaged = copy / "data.sqlite"
        damaged.write_bytes(damaged.read_bytes()[:-1] + b"!")
        self.sql("UPDATE _meta SET value='19' WHERE key='schemaVersion'")
        self.assertIn("damaged", self.run_helper(*restore, ok=False).stderr)
        self.assertEqual(self.sql("SELECT value FROM _meta WHERE key='schemaVersion'"), [("19",)])

    def test_rollback_replaces_a_corrupt_database(self):
        copy = Path(self.run_helper("--rollback", "--data", self.data, "--package", self.package, "--parent",
                                    self.root / "backups", "--provider-key-dir", self.root / "keys").stdout.strip())
        (self.data / "db/data.sqlite").write_bytes(b"not a database" * 500)
        self.run_helper("--restore-rollback", copy, "--data", self.data)
        self.assertEqual(self.sql("SELECT id FROM providerConnections"), [("p",)])

    @unittest.skipUnless(os.geteuid() == 0, "needs root")
    def test_root_acts_as_the_service_account(self):
        self.root.chmod(0o755)
        for path in (self.data, self.data / "db", self.data / "db/data.sqlite", self.data / "key-encryption-key"):
            os.chown(path, 65534, 65534)
        copy = Path(self.run_helper("--rollback", "--data", self.data, "--package", self.package, "--parent",
                                    self.root / "backups", "--provider-key-dir", self.root / "keys").stdout.strip())
        self.assertEqual(copy.stat().st_uid, 0)
        self.sql("UPDATE _meta SET value='19' WHERE key='schemaVersion'")
        kept = Path(self.run_helper("--restore-rollback", copy, "--data", self.data).stdout.strip().rpartition(" ")[2])
        for path in (self.data / "db/data.sqlite", kept):
            self.assertEqual(path.stat().st_uid, 65534)


if __name__ == "__main__":
    if not shutil.which("gpg"):
        sys.exit("GnuPG is required")
    unittest.main()
