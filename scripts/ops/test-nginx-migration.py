"""Exercise the migration under a private root without changing host services."""
import types
from pathlib import Path
import subprocess
import tempfile
import unittest

OPS = Path(__file__).resolve().parent
OLD = (OPS.parents[1] / "tests/fixtures/public-api-1.1.1.nginx.conf").read_bytes()
HOST = b"inference.my-domain.net"


class Migration(unittest.TestCase):
    def setUp(self):
        m = self.m = types.ModuleType("migration")
        exec(compile((OPS / "migrate-nginx.py").read_bytes(), "migrate-nginx.py", "exec"), m.__dict__)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        m.NGINX, m.BACKUPS, m.ENV = root / "nginx", root / "backups", root / "env"
        m.ENV.write_bytes(b"PROXYROUTE_PUBLIC_HOST=" + HOST + b"\n")
        m.BACKUPS.mkdir()
        for name in ("sites-enabled", "sites-available", "conf.d"):
            (m.NGINX / name).mkdir(parents=True)
        self.profile = m.NGINX / "sites-available/api"
        self.entry = m.NGINX / "sites-enabled/api"
        self.entry.symlink_to("../sites-available/api")
        self.data = OLD.replace(b"api.example.com", HOST).replace(b"/etc/letsencrypt/live/", b"/etc/ssl/")
        self.profile.write_bytes(self.data)
        self.profile.chmod(0o640)
        for folder in [m.BACKUPS, m.NGINX, *m.NGINX.iterdir()]:
            folder.chmod(0o755)
        m.ENV.chmod(0o600)
        self.calls = []
        self.failure = None

        def command(*args):
            self.calls.append(args)
            if args == self.failure:
                self.failure = None
                raise subprocess.CalledProcessError(1, args)
            if args == ("nginx", "-T"):
                return b"# configuration file " + str(self.entry).encode() + b":\n" + self.profile.read_bytes()
        m.run = command

    def test_migration_matches_new_template_and_preserves_local_settings(self):
        self.m.migrate(b"20128")
        normalized = lambda data: [s for s in data.splitlines() if s.strip()]
        expected = (OPS / "public-api.nginx.conf").read_bytes().replace(b"api.example.com", HOST)
        self.assertEqual(normalized(self.profile.read_bytes()),
                         normalized(expected.replace(b"/etc/letsencrypt/live/", b"/etc/ssl/")))
        self.assertEqual(self.profile.stat().st_mode & 0o777, 0o640)
        self.assertTrue(self.entry.is_symlink())
        backup, = self.m.BACKUPS.glob("proxyroute-nginx-*/api")
        self.assertEqual(backup.read_bytes(), self.data)
        self.assertEqual(backup.stat().st_mode & 0o777, 0o600)
        self.calls.clear()
        self.m.migrate(b"20128")
        self.assertEqual(self.calls, [])

    def test_rollback(self):
        for command in [("nginx", "-t"), ("systemctl", "reload", "nginx.service")]:
            self.calls.clear()
            self.failure = command
            with self.assertRaisesRegex(RuntimeError, "restored"):
                self.m.migrate(b"20128")
            self.assertEqual(self.profile.read_bytes(), self.data)
            self.assertEqual(self.calls.count(("systemctl", "reload", "nginx.service")),
                             0 if command[0] == "nginx" else 2)

    def test_custom_and_ambiguous_configs_untouched(self):
        for old, new in [(b"5r/s", b"9r/s"), (b"8m;", b"64m;"), (b"20128;", b"3000;"),
                         (b"ssl_protocols", b"add_header X-Test custom;\n    ssl_protocols")]:
            changed = self.data.replace(old, new)
            self.profile.write_bytes(changed)
            with self.assertRaisesRegex(RuntimeError, "Customized"):
                self.m.migrate(b"20128")
            self.assertEqual(self.profile.read_bytes(), changed)
        self.profile.write_bytes(self.data)
        second = self.m.NGINX / "conf.d/second.conf"
        second.write_bytes(self.data)
        second.chmod(0o644)
        with self.assertRaisesRegex(RuntimeError, "Ambiguous"):
            self.m.migrate(b"20128")
        self.assertFalse(self.calls)

    def test_untrusted_links_private_hosts_and_inactive_includes(self):
        self.entry.unlink()
        outside = self.m.NGINX.parent / "other"
        outside.write_bytes(self.data)
        self.entry.symlink_to(outside)
        self.m.migrate(b"20128")
        self.assertFalse(self.calls)
        self.assertEqual(outside.read_bytes(), self.data)
        direct = self.m.NGINX / "conf.d/production.conf"
        direct.write_bytes(self.data)
        direct.chmod(0o644)
        with self.assertRaisesRegex(RuntimeError, "not included"):
            self.m.migrate(b"20128")
        self.assertEqual(direct.read_bytes(), self.data)
        self.m.ENV.write_bytes(b"HOSTNAME=127.0.0.1\n")
        self.calls.clear()
        self.m.migrate(b"20128")
        self.assertFalse(self.calls)


if __name__ == "__main__":
    unittest.main()
