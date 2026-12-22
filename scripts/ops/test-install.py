"""Rootless first-install rehearsal. Only test files under a disposable root."""
import contextlib
import hashlib
import importlib.util
import io
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipimport

OPS = Path(__file__).resolve().parent


class Install(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        bundle = self.root / "installer.pyz"
        subprocess.run([sys.executable, "-I", OPS / "build-installer.py", bundle], check=True,
                       stdout=subprocess.DEVNULL)
        loader = zipimport.zipimporter(str(bundle))
        spec = importlib.util.spec_from_loader("__main__", loader)
        app = self.app = importlib.util.module_from_spec(spec)
        app.__name__ = "fixture"
        exec(loader.get_code("__main__"), app.__dict__)
        for name, val in vars(app).items():
            if isinstance(val, Path):
                setattr(app, name, self.root / val.relative_to("/"))
        app.FILES = {name: self.root / path.relative_to("/") for name, path in app.FILES.items()}
        app.APP.parent.mkdir()
        app.CACHE.parent.mkdir(parents=True)
        app.SYSTEM_PATH = os.environ["PATH"]
        self.commands = []
        self.output = io.StringIO()

        def command(args, **kwargs):
            self.commands.append([str(arg) for arg in args])
            if args[0] == "systemctl" and args[1] == "show":
                return subprocess.CompletedProcess(args, 0, stdout="not-found\n")
            if args[0] == app.APP / "bin/node":
                self.assertEqual((kwargs["user"], kwargs["group"], kwargs["extra_groups"]),
                                 ("proxyroute", "proxyroute", []))
            if args[0] == "bash":
                self.assertEqual(args[-1], "--install-only")
                self.assertEqual(kwargs["env"]["npm_config_prefix"], str(app.APP))
                self.assertEqual(args[1].read_bytes(), (OPS / "update.sh").read_bytes())
                (app.PACKAGE / "app").mkdir(parents=True)
                (app.PACKAGE / "app/custom-server.js").touch()
                (app.PACKAGE / "package.json").write_text('{"version":"1.1.0"}')
            return subprocess.CompletedProcess(args, 0)

        def missing(_):
            raise KeyError

        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.object(app, "fetch_node"))
        stack.enter_context(patch.object(app, "wait_ready"))
        stack.enter_context(patch.object(shutil, "chown"))
        stack.enter_context(patch.object(app.pwd, "getpwnam", missing))
        stack.enter_context(patch.object(app.grp, "getgrnam", missing))
        stack.enter_context(patch.object(app.socket, "socket"))
        stack.enter_context(patch.object(subprocess, "run", command))
        stack.enter_context(contextlib.redirect_stdout(self.output))

    def test_fresh_install_and_rerun(self):
        a = self.app
        a.install()
        self.assertIn(["systemctl", "enable", "--now", a.WATCH.name], self.commands)
        self.assertEqual(a.ENV.stat().st_mode & 0o777, 0o600)
        self.assertEqual(a.DATA.stat().st_mode & 0o777, 0o700)
        self.assertEqual(a.TRUST.read_bytes(), (OPS / "release-signers").read_bytes())
        config = dict(line.split("=", 1) for line in a.ENV.read_text().splitlines())
        self.assertEqual(config["HOSTNAME"], "127.0.0.1")
        values = {config[k] for k in ("JWT_SECRET", "API_KEY_SECRET", "MACHINE_ID_SALT")}
        self.assertEqual(len(values), 3)
        self.assertTrue(all(len(v) == 64 and v not in self.output.getvalue() for v in values))
        before = a.ENV.read_bytes()
        self.commands.clear()
        a.install()
        self.assertFalse(self.commands)
        self.assertEqual(before, a.ENV.read_bytes())

    def test_unrelated_update_command(self):
        a = self.app
        a.UPDATE.parent.mkdir(parents=True)
        a.UPDATE.write_text("owned by another application")
        with self.assertRaisesRegex(RuntimeError, "already exists"):
            a.install()
        self.assertFalse(self.commands)
        self.assertEqual(a.UPDATE.read_text(), "owned by another application")

    def test_upgrade_refreshes_only_stock_helpers(self):
        a = self.app
        a.install()
        a.UPDATE_LOCK.parent.mkdir()
        a.MIGRATION.parent.chmod(0o755)
        a.MIGRATION.unlink()
        a.BACKUP.write_bytes(b"custom")
        with self.assertRaisesRegex(RuntimeError, "unknown updater"):
            a.upgrade()
        self.assertEqual(a.BACKUP.read_bytes(), b"custom")
        # Stand in for the helpers of releases up to 1.1.6.
        released = b"released helper"
        a.PREVIOUS_HELPERS["backup.py"].add(hashlib.sha256(released).hexdigest())
        a.BACKUP.write_bytes(released)
        previous = a.UPDATE.read_bytes()
        a.UPDATE.write_bytes(b"custom")
        with self.assertRaisesRegex(RuntimeError, "unknown updater"):
            a.upgrade()
        self.assertFalse(a.MIGRATION.exists())
        self.assertEqual(a.UPDATE.read_bytes(), b"custom")
        a.UPDATE.write_bytes(previous)
        files = {p: p.read_bytes() for p in [a.ENV, a.DEFAULTS, a.TRUST, a.UNIT]}
        a.upgrade()
        self.assertEqual(self.commands[-1], [str(a.UPDATE), "--yes"])
        self.assertEqual(a.MIGRATION.read_bytes(), (OPS / "migrate-nginx.py").read_bytes())
        self.assertEqual(a.BACKUP.read_bytes(), (OPS / "backup.py").read_bytes())
        self.assertEqual(a.UPDATE.stat().st_mode & 0o777, 0o755)
        for path, value in files.items():
            self.assertEqual(path.read_bytes(), value)

    def test_failed_service(self):
        a = self.app
        a.wait_ready.side_effect = RuntimeError("start failed")
        with self.assertRaisesRegex(RuntimeError, "start failed"):
            a.install()
        self.assertIn(["systemctl", "disable", "--now", a.WATCH.name, a.UNIT.name], self.commands)
        for path in [a.APP, a.CACHE, a.DATA, a.ENV, a.DEFAULTS, *a.FILES.values()]:
            self.assertFalse(path.exists(), path)

    def test_publish(self):
        a = self.app
        for value in ("10.0.0.1", "127.0.0.1", "2606:4700::1", "localhost", "https://ai.example.com", "ai.example.com/x",
                      "AI.example.com", "ai.example.com {", "ai.example.com\nimport /etc/passwd", "-a.example.com"):
            with self.assertRaises(RuntimeError, msg=value):
                a.public_host(value)
        self.assertEqual(a.public_host("ai.example.com"), ("ai.example.com", False))
        self.assertEqual(a.public_host("8.8.8.8"), ("8.8.8.8", True))
        self.assertIn("profile shortlived", a.web_config("8.8.8.8", True))
        self.assertNotIn("shortlived", a.web_config("ai.example.com", False))

        a.install(publishing=True)
        self.assertNotIn("ssh", self.output.getvalue())
        keep = {p: p.read_bytes() for p in (a.ENV, a.UNIT, a.DEFAULTS)}
        a.NET.mkdir(parents=True)
        # Port 80 has only an outgoing connection; 443 has a listener on one IPv6 address.
        (a.NET / "tcp").write_text("header\n 0: 0100007F:0050 0100007F:9000 01\n")
        (a.NET / "tcp6").write_text(f"header\n 0: {'0' * 31}1:01BB {'0' * 32}:0000 0A\n")
        with self.assertRaisesRegex(RuntimeError, "uses port 443"):
            a.check_publish("8.8.8.8", True)
        (a.NET / "tcp6").unlink()
        with patch.object(a, "fetch_caddy", return_value=b"caddy 1"):
            a.check_publish("8.8.8.8", True)
            a.install_web(a.web_config("8.8.8.8", True))
        self.assertIn(["systemctl", "restart", a.WEB_UNIT.name], self.commands)
        self.assertEqual((a.WEB_APP / "caddy").stat().st_mode & 0o777, 0o755)
        a.check_publish("8.8.8.8", True)
        with patch.object(a, "fetch_caddy", return_value=b"caddy 2"):
            a.refresh_web()
            self.assertEqual((a.WEB_APP / "caddy").read_bytes(), b"caddy 2")
        self.assertEqual(self.commands[-1], ["systemctl", "restart", a.WEB_UNIT.name])
        original = subprocess.run

        def stopped(args, **kwargs):
            result = original(args, **kwargs)
            return subprocess.CompletedProcess(args, 3) if args[1] in ("is-active", "is-enabled") else result

        # An upgrade must not reopen public access that the administrator turned off.
        self.commands.clear()
        with patch.object(a, "fetch_caddy", return_value=b"caddy 2"), patch.object(subprocess, "run", stopped):
            a.refresh_web()
        self.assertFalse([c for c in self.commands if c[1] in ("enable", "restart", "start")])
        before = a.WEB_CONFIG.read_bytes()

        def reject_restart(args, **kwargs):
            if args[:2] == ("systemctl", "restart"):
                raise subprocess.CalledProcessError(1, args)
            return original(args, **kwargs)

        with patch.object(a, "fetch_caddy", return_value=b"caddy 3"), patch.object(subprocess, "run", reject_restart), \
                self.assertRaisesRegex(RuntimeError, "Previous files restored"):
            a.install_web(a.web_config("ai.example.com", False))
        self.assertEqual(a.WEB_CONFIG.read_bytes(), before)
        self.assertEqual((a.WEB_APP / "caddy").read_bytes(), b"caddy 2")
        a.WEB_CONFIG.write_text("custom")
        with self.assertRaisesRegex(RuntimeError, "local changes"):
            a.check_publish("8.8.8.8", True)
        a.refresh_web()
        self.assertEqual(a.WEB_CONFIG.read_text(), "custom")
        self.assertEqual({p: p.read_bytes() for p in keep}, keep)

    def test_publish_refuses_custom_hosts(self):
        a = self.app
        a.install()
        stock = a.ENV.read_text()
        for change, message in (("PROXYROUTE_PUBLIC_HOST=api.example.com\n", "API only"), ("HOSTNAME=0.0.0.0\n", "Custom HOSTNAME")):
            a.ENV.write_text(stock + change)
            with self.assertRaisesRegex(RuntimeError, message):
                a.check_publish("8.8.8.8", True)
        a.ENV.write_text(stock)
        (a.APP / ".installed").unlink()
        with self.assertRaisesRegex(RuntimeError, "Not a managed"):
            a.check_publish("8.8.8.8", True)

    def test_failed_download(self):
        a = self.app
        a.fetch_node.side_effect = RuntimeError("bad checksum")
        with self.assertRaisesRegex(RuntimeError, "bad checksum"):
            a.install()
        self.assertFalse(a.APP.exists())
        self.assertFalse(a.ENV.exists())
        self.assertFalse(a.DATA.exists())


if __name__ == "__main__":
    unittest.main()
