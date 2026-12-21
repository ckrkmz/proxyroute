"""Record and verify ProxyRoute's CI inventory and release rehearsal evidence."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys


OPS = Path(__file__).resolve().parent
ROOT = OPS.parents[1]
INVENTORIES = ("gateway", "cli", "tests", "gitbook")
RECOVERY = {
    "provider-key-verification": "PASS: separate provider key verified; wrong key and truncated archive refused",
    "configuration-restore": "PASS: encrypted configuration restore, session revocation and gateway key policies",
    "sqlite-restore": "PASS: wrong password refused; encrypted SQLite backup restored into a new data directory",
    "provider-key-rotation": "PASS: restored provider keys rotated to v2; v1 retained for archived data",
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def load(path):
    return json.loads(path.read_bytes())


def write(path, report):
    path.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def stable_version(version):
    require(re.fullmatch(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", version),
            "Expected a stable release version")
    return version


def run_identity(run):
    require(re.fullmatch(r"[1-9][0-9]*:[1-9][0-9]*", run), "Expected run ID and attempt")
    run_id, attempt = run.split(":")
    return {"id": int(run_id), "attempt": int(attempt)}


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()


def source(commit):
    require(re.fullmatch(r"[0-9a-f]{40}", commit), "Expected a full Git commit SHA")
    require(git("rev-parse", "HEAD") == commit, "Source checkout is on a different commit")
    subprocess.run(["git", "diff", "--quiet", "--no-ext-diff", "HEAD", "--"], cwd=ROOT, check=True)
    command = ["git", "-c", "tar.umask=0002", "archive", "--format=tar", commit]
    with subprocess.Popen(command, cwd=ROOT, stdout=subprocess.PIPE) as git_tar:
        archive_hash = hashlib.file_digest(git_tar.stdout, "sha256").hexdigest()
        require(git_tar.wait() == 0, "Could not hash Git source archive")
    return {"commit": commit, "tree": git("rev-parse", "HEAD^{tree}"), "git_archive_tar_sha256": archive_hash}


def inventory(directory):
    # Regenerate in memory from all four validated, committed lockfile inputs.
    subprocess.run(["node", OPS / "lock-sbom.mjs", "verify", directory], cwd=ROOT, check=True)
    return {f"{name}.cdx.json": digest(directory / f"{name}.cdx.json") for name in INVENTORIES}


def recovery_record(archive_hash, version):
    return {"archive_sha256": archive_hash, "version": stable_version(version), "passed": sorted(RECOVERY)}


def record_recovery(archive, version, out):
    require(archive.name == f"proxyroute-{stable_version(version)}.tgz", "Unexpected candidate archive filename")
    before = digest(archive)
    # -I runs the recovery fixture with assertions enabled, independent of PYTHONOPTIMIZE.
    proc = subprocess.run([sys.executable, "-I", OPS / "test-upgrade.py", archive.resolve()],
                          stdout=subprocess.PIPE, text=True, check=True)
    lines = proc.stdout.splitlines()
    require(all(lines.count(marker) == (3 if key == "configuration-restore" else 1)
                for key, marker in RECOVERY.items()), "Recovery rehearsal results are incomplete")
    require(lines.count(f"PASS: v{version} - login, provider, active and disabled keys, SSE") == 3,
            "Candidate did not pass install, restored boot and key rotation health checks")
    require(before == digest(archive), "Candidate archive changed during recovery rehearsal")
    write(out, recovery_record(before, version))
    print("PASS: encrypted recovery recorded for the tested release archive")


def build_report(kind, commit, run, directory, dist=None, version=None, checks=None):
    report = {"format": f"proxyroute-{kind}-evidence-v1", "source": source(commit), "run": run_identity(run),
              "lock_sboms_sha256": inventory(directory)}
    if kind == "release":
        stable_version(version)
        for path in (ROOT / "package.json", ROOT / "cli/package.json"):
            require(load(path)["version"] == version, "Release version differs from source package")
        archive = f"proxyroute-{version}.tgz"
        installer = "proxyroute-install.pyz"
        files = {name: digest(dist / name) for name in (archive, installer)}
        recovery = recovery_record(files[archive], version)
        require(load(directory / "recovery.json") == recovery, "Recovery evidence does not match the tested tarball")
        report.update(version=version, gateway_checks=run_identity(checks), assets_sha256=files, recovery=recovery)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    rec = modes.add_parser("record-recovery")
    rec.add_argument("archive", type=Path)
    rec.add_argument("version")
    rec.add_argument("out", type=Path)
    for kind in ("source", "release"):
        for mode in ("record", "verify"):
            cmd = modes.add_parser(f"{mode}-{kind}")
            cmd.add_argument("commit")
            cmd.add_argument("run", help="GitHub Actions run ID and attempt, separated by a colon")
            cmd.add_argument("directory", type=Path, help="Directory containing inventory and evidence files")
            if kind == "release":
                cmd.add_argument("dist", type=Path, help="Directory containing the packaged tarball and installer")
                cmd.add_argument("version")
                cmd.add_argument("checks", help="Gateway checks run ID and attempt")
    args = vars(parser.parse_args())
    mode = args.pop("mode")
    if mode == "record-recovery":
        record_recovery(**args)
    else:
        verb, kind = mode.split("-")
        report = build_report(kind, **args)
        manifest = args["directory"] / f"{kind}-evidence.json"
        if verb == "record":
            write(manifest, report)
        else:
            require(load(manifest) == report, f"{kind.capitalize()} evidence does not match the checked inputs")
        print(f"PASS: {mode} for {args['commit']}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError) as error:
        print(f"release-evidence: {error}", file=sys.stderr)
        sys.exit(1)
