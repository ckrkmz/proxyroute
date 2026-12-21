"""Offline release and Docker evidence fixtures; no Docker, network, or real secrets."""

import hashlib
import json
from pathlib import Path
import runpy
from subprocess import CalledProcessError, CompletedProcess
import tempfile
import unittest
from unittest.mock import patch


HERE = Path(__file__).resolve().parent
RELEASE = runpy.run_path(str(HERE / "release-evidence.py"))
DOCKER = runpy.run_path(str(HERE / "docker-evidence.py"))
COMMIT = "a" * 40
VERSION = "1.1.6"


class EvidenceTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.tmp = Path(scratch.name)

    def archive(self):
        archive = self.tmp / f"proxyroute-{VERSION}.tgz"
        archive.write_bytes(b"candidate archive fixture")
        return archive

    def test_recovery_needs_success_complete_witnesses_and_same_archive(self):
        archive = self.archive()
        report = self.tmp / "recovery.json"
        record = RELEASE["record_recovery"]
        witnesses = "\n".join(RELEASE["RECOVERY"].values()) + "\n"
        witnesses += (RELEASE["RECOVERY"]["configuration-restore"] + "\n") * 2
        good = witnesses + f"PASS: v{VERSION} - login, provider, active and disabled keys, SSE\n" * 3

        with patch.object(RELEASE["subprocess"], "run", side_effect=CalledProcessError(1, "rehearsal")):
            with self.assertRaises(CalledProcessError):
                record(archive, VERSION, report)
        with patch.object(RELEASE["subprocess"], "run", return_value=CompletedProcess([], 0, stdout=witnesses)):
            with self.assertRaisesRegex(ValueError, "health checks"):
                record(archive, VERSION, report)

        def change(*args, **kwargs):
            archive.write_bytes(b"replaced during rehearsal")
            return CompletedProcess([], 0, stdout=good)

        with patch.object(RELEASE["subprocess"], "run", side_effect=change):
            with self.assertRaisesRegex(ValueError, "changed during recovery"):
                record(archive, VERSION, report)
        self.assertFalse(report.exists())

        with patch.object(RELEASE["subprocess"], "run", return_value=CompletedProcess([], 0, stdout=good)):
            record(archive, VERSION, report)
        self.assertEqual(json.loads(report.read_text())["archive_sha256"], hashlib.sha256(archive.read_bytes()).hexdigest())

    def test_release_refuses_recovery_for_a_different_candidate(self):
        archive = self.archive()
        (self.tmp / "proxyroute-install.pyz").write_bytes(b"installer fixture")
        (self.tmp / "cli").mkdir()
        for path in (self.tmp / "package.json", self.tmp / "cli/package.json"):
            path.write_text(json.dumps({"version": VERSION}))
        report = self.tmp / "recovery.json"
        report.write_text(json.dumps(RELEASE["recovery_record"](RELEASE["digest"](archive), VERSION)))
        build = RELEASE["build_report"]
        with patch.dict(build.__globals__, ROOT=self.tmp, source=lambda sha: {"commit": sha},
                        inventory=lambda directory: {"gateway.cdx.json": "3" * 64}):
            evidence = build("release", COMMIT, "123:1", self.tmp, self.tmp, VERSION, "112:2")
            self.assertEqual(evidence["gateway_checks"], {"id": 112, "attempt": 2})
            self.assertEqual(evidence["assets_sha256"][archive.name], evidence["recovery"]["archive_sha256"])
            archive.write_bytes(b"a different archive")
            with self.assertRaisesRegex(ValueError, "Recovery evidence does not match"):
                build("release", COMMIT, "123:1", self.tmp, self.tmp, VERSION, "112:2")

    def test_docker_inventory_requires_exact_published_digest_and_both_package_types(self):
        sbom = self.tmp / "amd64.cdx.json"
        image = "ghcr.io/fixture/proxyroute@sha256:" + "2" * 64
        identity = "sha256:" + "1" * 64
        values = {
            "ImageID": identity,
            "RepoDigest": image,
            "Labels:org.opencontainers.image.revision": COMMIT,
            "Labels:org.opencontainers.image.version": VERSION,
        }
        report = {
            "bomFormat": "CycloneDX", "specVersion": "1.6",
            "metadata": {"component": {
                "type": "container",
                "properties": [{"name": "aquasecurity:trivy:" + k, "value": v} for k, v in values.items()],
            }},
            "components": [
                {"purl": "pkg:apk/alpine/ffmpeg@1.0.0", "version": "1.0.0"},
                {"purl": "pkg:npm/next@1.0.0", "version": "1.0.0"},
            ],
        }
        sbom.write_text(json.dumps(report))
        record = DOCKER["make_record"]
        result = record(sbom, image, identity, "linux/amd64", VERSION, COMMIT, "b" * 40, "3:2")
        self.assertEqual(result["sbom_sha256"], hashlib.sha256(sbom.read_bytes()).hexdigest())
        with self.assertRaisesRegex(ValueError, "published image digest"):
            record(sbom, image[:-1] + "9", identity, "linux/amd64", VERSION, COMMIT, "b" * 40, "3:2")
        with self.assertRaisesRegex(ValueError, "revision"):
            record(sbom, image, identity, "linux/amd64", VERSION, "c" * 40, "b" * 40, "3:2")
        report["components"].pop()
        sbom.write_text(json.dumps(report))
        with self.assertRaisesRegex(ValueError, "Next.js"):
            record(sbom, image, identity, "linux/amd64", VERSION, COMMIT, "b" * 40, "3:2")


if __name__ == "__main__":
    unittest.main()
