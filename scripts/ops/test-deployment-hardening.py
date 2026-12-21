"""Offline tests for the managed systemd refresh and legacy data permissions."""

import contextlib
import hashlib
import io
import os
from pathlib import Path
import runpy
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

OPS = Path(__file__).resolve().parent
# A representative old unit; the guard is supplied its checksum in these tests.
STOCK = b"[Service]\nExecStart=/bin/true\n"


class UnitRefresh(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.unit = Path(temp.name) / "proxyroute.service"
        self.unit.write_bytes(STOCK)
        self.unit.chmod(0o640)
        self.replacement = (OPS / "systemd/proxyroute.service").read_bytes()
        refresh = runpy.run_path(str(OPS / "install.py"))["refresh_stock_unit"]
        self.refresh = refresh
        self.state = refresh.__globals__
        self.state.update(UNIT=self.unit, PREVIOUS_UNIT_SHA256=hashlib.sha256(STOCK).hexdigest())

        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.dict(self.state))
        self.run = stack.enter_context(patch.object(subprocess, "run"))
        self.run.return_value = subprocess.CompletedProcess(
            [], 0, stdout=f"FragmentPath={self.unit}\nDropInPaths=\n")
        self.state["service_healthy"] = lambda: True
        stack.enter_context(contextlib.redirect_stdout(io.StringIO()))

    def test_refreshes_stock_unit_and_checks_health_on_restart(self):
        calls = []

        def restart():
            calls.append(self.unit.read_bytes())

        self.state["restart_service"] = restart
        self.refresh()
        self.assertEqual(calls, [self.replacement])
        self.assertEqual(stat.S_IMODE(self.unit.stat().st_mode), 0o640)
        self.refresh()
        self.assertEqual(calls, [self.replacement])

    def test_rollback_preserves_original_unit_and_file_mode(self):
        calls = []

        def restart():
            calls.append(self.unit.read_bytes())
            if len(calls) == 1:
                raise RuntimeError("fixture: health check failed")

        self.state["restart_service"] = restart
        with self.assertRaisesRegex(RuntimeError, "previous healthy unit"):
            self.refresh()
        self.assertEqual(calls, [self.replacement, STOCK])
        self.assertEqual(stat.S_IMODE(self.unit.stat().st_mode), 0o640)

    def test_custom_drop_in_is_preserved(self):
        self.run.return_value.stdout = (f"FragmentPath={self.unit}\n"
                                        "DropInPaths=/etc/systemd/system/proxyroute.service.d/custom.conf\n")
        self.state["restart_service"] = self.fail
        self.refresh()
        self.assertEqual(self.unit.read_bytes(), STOCK)

    def test_custom_unit_and_unhealthy_service_are_skipped(self):
        self.state["restart_service"] = self.fail
        self.unit.write_bytes(b"# edited\n" + STOCK)
        self.refresh()
        self.run.assert_not_called()
        self.assertEqual(self.unit.read_bytes(), b"# edited\n" + STOCK)
        self.unit.write_bytes(STOCK)
        self.state["service_healthy"] = lambda: False
        self.refresh()
        self.assertEqual(self.unit.read_bytes(), STOCK)


class LegacyPermissions(unittest.TestCase):
    def test_data_modes_preserve_owner_execute_and_ignore_symlinks(self):
        with tempfile.TemporaryDirectory() as tmp:
            fixture = Path(tmp)
            data = fixture / "data"
            data.mkdir()
            outside = fixture / "outside"
            outside.touch(mode=0o644)
            (data / "link").symlink_to(outside)
            helper = data / "cloudflared"
            helper.touch(mode=0o755)
            db = data / "database"
            db.touch(mode=0o644)
            # Exercise the same code in a rootless fixture; .env root ownership
            # is enforced by the helper and requires root to test end to end.
            subprocess.run([sys.executable, "-I", OPS / "harden-data.py", "apply",
                            data, str(os.geteuid()), str(os.getegid())], check=True)
            self.assertEqual(stat.S_IMODE(helper.stat().st_mode), 0o700)
            self.assertEqual(stat.S_IMODE(db.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(outside.stat().st_mode), 0o644)


if __name__ == "__main__":
    unittest.main()
