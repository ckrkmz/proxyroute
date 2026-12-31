"""Exercise trusted local release archives with real npm, SQLite and loopback HTTP.
Usage: python3 -I scripts/ops/test-upgrade.py previous.tgz candidate.tgz
Use --latest instead of previous.tgz to verify the last published stable release.
Use --from-1.1.2 to exercise the fixed signed schema-18 baseline in CI.
With one archive, verify initial install and restart. Never touches host services.
"""
import hashlib
import http.client
import json
import os
from contextlib import closing
from pathlib import Path
import re
import runpy
import secrets
import shutil
import socket
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
from http.server import ThreadingHTTPServer

OPS = Path(__file__).resolve().parent
Provider = runpy.run_path(str(OPS / "http-smoke.py"))["Provider"]
TARGET_SCHEMA = 19
HANDOFF_SCHEMAS = (16, 17, 18)
TARIFF_TABLES = {"tariffSourceState", "tariffVersions", "tariffCurrent"}


def read_database(path):
    return closing(sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True))


def schema_version(db):
    return int(db.execute("SELECT value FROM _meta WHERE key='schemaVersion'").fetchone()[0])


def assert_target_schema(db):
    assert schema_version(db) == TARGET_SCHEMA
    stamp = db.execute("SELECT value FROM _meta WHERE key='backupSchemaVersion'").fetchone()
    assert int(stamp[0]) == TARGET_SCHEMA
    tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert TARIFF_TABLES <= tables


def version_of(archive):
    with tarfile.open(archive) as tar:
        meta = json.load(tar.extractfile("package/package.json"))
    if meta["name"] != "proxyroute" or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", meta["version"]):
        raise ValueError("Expected a stable ProxyRoute package")
    return meta["version"]


def previous_release(directory, candidate, baseline=None):
    repo = os.environ.get("PROXYROUTE_UPDATE_REPO", "ckrkmz/proxyroute")
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repo):
        raise ValueError("Invalid repository")
    curl = ["curl", "-qfsSL", "--proto", "=https", "--retry", "2", "--max-time", "300"]
    if baseline and not re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", baseline):
        raise ValueError("Invalid baseline tag")
    source = f"tags/{baseline}" if baseline else "latest"
    # Hosted runners share the unauthenticated API quota. Limit the read-only
    # workflow token to metadata lookup; never pass it into the install or VM.
    token = os.environ.pop("PROXYROUTE_RELEASE_READ_TOKEN", None)
    endpoint = f"repos/{repo}/releases/{source}"
    if token:
        metadata = subprocess.check_output(["gh", "api", endpoint], env={**os.environ, "GH_TOKEN": token})
    else:
        metadata = subprocess.check_output([*curl, "--max-filesize", "1000000",
                                            f"https://api.github.com/{endpoint}"])
    release = json.loads(metadata)
    tag = release["tag_name"]
    if baseline and baseline != tag:
        raise ValueError("Unexpected baseline release")
    if release["draft"] or release["prerelease"] or not re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", tag):
        raise ValueError("Expected a published stable release")
    if tuple(map(int, tag[1:].split("."))) >= tuple(map(int, version_of(candidate).split("."))):
        raise ValueError(f"Candidate must be newer than {tag}")
    archive = directory / f"proxyroute-{tag[1:]}.tgz"
    checksum = directory / (archive.name + ".sha256")
    signature = directory / (checksum.name + ".sig")
    for output in (checksum, signature, archive):
        subprocess.run([*curl, "--max-filesize", "200000000" if output == archive else "8192",
                        "-o", output, f"https://github.com/{repo}/releases/download/{tag}/{output.name}"],
                       check=True)
    subprocess.run(["ssh-keygen", "-Y", "verify", "-f", OPS / "release-signers",
                    "-I", "proxyroute-release", "-n", "proxyroute-release", "-s", signature],
                   input=checksum.read_bytes(), check=True)
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    if checksum.read_bytes() != f"{digest}  {archive.name}\n".encode() or version_of(archive) != tag[1:]:
        raise ValueError(f"Archive or checksum mismatch for {tag}")
    return archive


def exercise_handoff(root, package, env, version, previous_schema, password, port, reject):
    """Run real candidate/rollback servers when the frozen helper probes health."""
    database = root / "data/db/data.sqlite"

    def existing_state():
        with read_database(database) as db:
            db.execute("BEGIN")
            objects = db.execute("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").fetchall()
            versions = db.execute("SELECT key, value FROM _meta WHERE key IN ('schemaVersion', 'backupSchemaVersion')"
                                  " ORDER BY key").fetchall()
            rows = [db.execute(f"SELECT * FROM {table} ORDER BY rowid").fetchall() for table in
                    ("settings", "providerConnections", "providerNodes", "apiKeys", "usageHistory", "usageDaily", "kv")]
            return objects, versions, rows

    before = existing_state()
    gate = root / "probe"
    (root / "data/update-request").touch()
    status = root / "data/update-status.json"
    updater = subprocess.Popen(["bash", root / "update", "--from-request"],
                               env={**env, "UPDATE_HEALTH_TIMEOUT": "2" if reject else "30"},
                               cwd=root, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    server = None

    def request(path, login=False):
        client = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
        try:
            client.request("POST" if login else "GET", path,
                           json.dumps({"password": password}) if login else None,
                           {"Content-Type": "application/json"})
            return client.getresponse().status
        finally:
            client.close()

    try:
        for rollback in ([False, True] if reject else [False]):
            deadline = time.monotonic() + 90
            while not gate.exists():
                assert updater.poll() is None and time.monotonic() < deadline, "Updater did not probe readiness"
                time.sleep(.05)
            installed = json.loads((package / "package.json").read_text())["version"]
            assert (installed != version) == rollback
            server = subprocess.Popen(["node", "custom-server.js"], cwd=package / "app", env=env,
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            for _ in range(150):
                assert server.poll() is None, "Server exited before updater readiness"
                try:
                    if request("/api/health") == 200:
                        break
                except ConnectionRefusedError:
                    pass
                time.sleep(.1)
            else:
                raise RuntimeError("Readiness timed out")
            if previous_schema in HANDOFF_SCHEMAS and not rollback:
                assert request("/v1/models") == 503
                assert existing_state() == before, "Candidate exposed schema or user data before approval"
            if reject and not rollback:
                server.terminate()
                server.wait(timeout=15)
                server = None
                assert existing_state() == before, "Rejected candidate persisted schema or user data"
                gate.rename(root / "reject")
                continue
            gate.unlink()
            assert updater.wait(timeout=30) == int(reject)
            assert json.loads(status.read_text())["state"] == ("rolled_back" if reject else "done")
            for _ in range(100):
                if request("/v1/models") != 503:
                    break
                time.sleep(.1)
            if reject:
                assert existing_state() == before, "Rollback did not restore the old schema and user data"
            else:
                with read_database(database) as db:
                    assert_target_schema(db)
            assert request("/api/auth/login", True) == 200
            print("PASS: frozen updater", "restored old server and schema" if reject else "confirmed real readiness")
    finally:
        for proc in (server, updater):
            if proc and proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=15)


def restore_fixture(root, package, env, version):
    config = root / "service.env"
    fields = ("JWT_SECRET", "API_KEY_SECRET", "MACHINE_ID_SALT")
    config.write_text("".join(f"{name}={env[name]}\n" for name in fields))
    config.chmod(0o600)
    password = root / "archive-password"
    password.write_text(secrets.token_hex(32))
    password.chmod(0o600)
    backups = root / "backups"
    backups.mkdir(mode=0o700)
    create = [
        sys.executable, "-I", OPS / "backup.py", "--data", root / "data",
        "--unit", OPS / "systemd/proxyroute.service", "--package", package / "package.json",
        "--parent", backups, "--env-file", config, "--passphrase-file", password
    ]
    output = subprocess.check_output(create, text=True)
    dest = Path(output.strip())
    assert {f.name for f in dest.iterdir()} == {"COMPLETE", "snapshot.tar.gpg"}
    archive = dest / "snapshot.tar.gpg"
    assert config.read_bytes() not in archive.read_bytes()
    keys = root / "independent-keys"
    keys.mkdir(mode=0o700)
    assert json.loads((root / "data/backup-status.json").read_text())== {"status": "ok", "keys": "missing"}
    verify = [sys.executable, "-I", OPS / "backup.py", "--verify", dest, "--passphrase-file", password,
              "--report-verification", "--data", root / "data",
              "--provider-key-dir", keys]
    independent = keys / "v1.key"
    independent.write_bytes(secrets.token_bytes(32))
    independent.chmod(0o600)
    assert subprocess.run(verify, capture_output=True).returncode == 1
    assert json.loads((root / "data/backup-verification.json").read_text())["status"] == "failed"
    shutil.copy(root / "data/provider-keys/v1.key", independent)
    subprocess.run(verify, check=True)
    assert json.loads((root / "data/backup-verification.json").read_text())["status"] == "ok"
    assert not (root / "data/recovery-drill.json").exists()
    original = archive.read_bytes()
    archive.write_bytes(original[:-32])
    assert subprocess.run(verify, capture_output=True).returncode == 1
    archive.write_bytes(original)
    print("PASS: separate provider key verified; wrong key and truncated archive refused")
    gpg = ["gpg", "--no-options", "--homedir", str(root), "--batch", "--pinentry-mode", "loopback",
           "--no-symkey-cache", "--passphrase-fd", "0", "--decrypt"]
    assert subprocess.run([*gpg, archive], input=secrets.token_hex(32).encode(), stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL).returncode != 0
    plain = root / "recovery.tar"
    with plain.open("xb") as stream:
        subprocess.run([*gpg, archive], input=password.read_bytes(), stdout=stream, check=True)
    snapshot = root / "snapshot"
    snapshot.mkdir()
    with tarfile.open(plain) as tar:
        for item in tar:
            assert item.isfile() and Path(item.name).name == item.name
            (snapshot / item.name).write_bytes(tar.extractfile(item).read())
    assert (snapshot / "COMPLETE").read_text().strip() == version
    assert (snapshot / "provider-key-version").read_text().strip() == "1"
    assert (snapshot / "provider-key-backend").read_text().strip() == "file"
    assert (snapshot / "service.env").read_bytes() == config.read_bytes()
    manifest = json.loads((snapshot / "manifest.json").read_text())
    assert manifest["release"] == version and manifest["schema"] == TARGET_SCHEMA
    assert manifest["counts"]["apiKeys"] == 2 and manifest["counts"]["providerConnections"] == 1
    assert manifest["counts"]["auditLog"] > 0
    assert not any(item.suffix in (".key", ".vault") for item in snapshot.iterdir())
    # Rebuild from the two archives alone, as on a new host.
    key_password = root / "key-archive-password"
    key_password.write_text(secrets.token_hex(32))
    key_password.chmod(0o600)
    key_backups = root / "key-backups"
    key_backups.mkdir(mode=0o700)
    dest, key_dest = map(Path, subprocess.check_output([
        *create, "--key-parent", key_backups, "--key-passphrase-file", key_password], text=True).split())
    assert json.loads((root / "data/backup-status.json").read_text()) == {"status": "ok", "keys": "saved"}
    restored, keys = root / "restored", root / "recovery-keys"
    subprocess.run([sys.executable, "-I", OPS / "backup.py", "--restore", dest, "--passphrase-file", password,
                    "--key-archive", key_dest, "--key-passphrase-file", key_password,
                    "--to", restored, "--keys-to", keys], check=True)
    env["PROXYROUTE_PROVIDER_KEY_DIR"] = str(keys)
    env["DATA_DIR"] = str(restored)
    env.update(dict(line.split("=", 1) for line in (restored / "restored-host-config/service.env").read_text().splitlines()))


def fixture(root, archives, expected_previous_schema=None):
    env = dict(PATH=f"{root}/bin:{os.environ['PATH']}", HOME=str(root),
               npm_config_prefix=str(root / "prefix"), npm_config_userconfig="/dev/null",
               PROXYROUTE_UPDATE_SIGNERS=str(root / "signers"), UPDATE_BACKUP="0",
               PROXYROUTE_UPDATE_CACHE=str(root / "cache"), DATA_DIR=str(root / "data"),
               NODE_ENV="production", HOSTNAME="127.0.0.1", MODEL_CATALOG_SYNC="off",
               MODEL_DISCOVERY="off", ALLOW_PRIVATE_PROVIDER_URLS="true",
               PROXYROUTE_PRIVATE_PROVIDER_ORIGINS=f"http://127.0.0.1:{mock.server_port}",
               API_KEY_SECRET=secrets.token_hex(), JWT_SECRET=secrets.token_hex(),
               MACHINE_ID_SALT=secrets.token_hex(), NEXT_TELEMETRY_DISABLED="1")
    for name in ("data", "bin"):
        (root / name).mkdir()
    # Simulate GitHub and the host control plane only. The launcher, updater,
    # npm installation, authentication, fixture provider and SQLite are real.
    for name, script in {
        "id": "echo 0",
        "systemctl": "exit 0",
        "curl": r'''while (( $# )); do
  case "$1" in -o) dest=$2; shift;; https:*|http:*) url=$1;; esac
  shift
done
case "$url" in
  */releases/latest) cat "$HOME/latest";;
  */releases/download/*) cp "$HOME/$(basename "$url")" "$dest";;
  */api/health)
    touch "$HOME/probe"
    while [[ -e "$HOME/probe" ]]; do sleep .05; done
    if [[ -e "$HOME/reject" ]]; then rm "$HOME/reject"; exit 22; fi
    exit 0;;
  *) exit 22;;
esac'''
    }.items():
        path = root / "bin" / name
        path.write_text("#!/bin/bash\nset -eu\n" + script + "\n")
        path.chmod(0o700)

    key = root / "sign"
    subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key], check=True)
    (root / "signers").write_text("proxyroute-release " + key.with_suffix(".pub").read_text())
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    env["PORT"] = str(port)
    password = secrets.token_hex()
    provider_secret = secrets.token_hex()
    for i, archive in enumerate(archives):
        version = version_of(archive)
        name = f"proxyroute-{version}.tgz"
        shutil.copyfile(archive, root / name)
        checksum = root / (name + ".sha256")
        checksum.write_text(hashlib.sha256((root / name).read_bytes()).hexdigest() + "  " + name + "\n")
        subprocess.run(["ssh-keygen", "-q", "-Y", "sign", "-f", key, "-n", "proxyroute-release", checksum],
                       check=True)
        (root / "latest").write_text(json.dumps({"tag_name": "v" + version}))
        helper = OPS / "update.sh" if i == 0 else OPS.parents[1] / "tests/fixtures/update-1.0.0.sh"
        (root / "update").write_text(helper.read_text()
                                   .replace("/etc/default/proxyroute-update", str(root / "default"))
                                   .replace("/run/proxyroute-update.lock", str(root / "lock")))
        package = root / "prefix/lib/node_modules/proxyroute"
        if i:
            with read_database(root / "data/db/data.sqlite") as old:
                previous_schema = schema_version(old)
                prior_provider = old.execute("SELECT data FROM providerConnections").fetchone()[0]
            if i == 1 and expected_previous_schema is not None:
                assert previous_schema == expected_previous_schema
            if previous_schema in HANDOFF_SCHEMAS:
                exercise_handoff(root, package, env, version, previous_schema, password, port, True)
            snapshot_pattern = f"schema-{previous_schema}-to-{TARGET_SCHEMA}-*/data.sqlite.enc"
            prior_snapshots = set((root / "data/db/backups").glob(snapshot_pattern))
            exercise_handoff(root, package, env, version, previous_schema, password, port, False)
        else:
            subprocess.run(["bash", root / "update", "--install-only"], env=env, cwd=root,
                           check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        assert json.loads((package / "package.json").read_text())["version"] == version
        assert not (root / "data/update-request").exists()
        if i:
            status = json.loads((root / "data/update-status.json").read_text())
            assert (status["state"], status["version"]) == ("done", version)

        def call(method, path, status=200, body=None, headers=None):
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
            try:
                conn.request(method, path, None if body is None else json.dumps(body),
                             {"Content-Type": "application/json", **(headers or {})})
                res = conn.getresponse()
                assert res.status == status, (method, path, res.status, status)
                return res.headers, res.read()
            finally:
                conn.close()

        for boot in range(3 if len(archives) == 1 else 1):
            if boot == 1:
                restore_fixture(root, package, env, version)
            if boot == 2:
                env["PROXYROUTE_PROVIDER_KEY_VERSION"] = "2"
            proc = subprocess.Popen(["node", "custom-server.js"], cwd=package / "app", env=env,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                for _ in range(100):
                    if proc.poll() is not None:
                        raise RuntimeError("Service exited during startup")
                    try:
                        call("GET", "/api/health")
                        break
                    except ConnectionRefusedError:
                        time.sleep(.1)
                else:
                    raise RuntimeError("Service failed its readiness check")
                first = not i and not boot
                initial = Path(env["DATA_DIR"]) / "initial-password"
                login = initial.read_text().strip() if first else password
                hd, _ = call("POST", "/api/auth/login", body={"password": login})
                admin = {"Cookie": hd["Set-Cookie"].split(";")[0], "Origin": f"http://127.0.0.1:{port}"}
                if first:
                    hd, _ = call("POST", "/api/auth/change-password", 204, {"newPassword": password}, admin)
                    admin["Cookie"] = hd["Set-Cookie"].split(";")[0]
                    _, b = call("POST", "/api/provider-nodes", 201, {"name": "Fixture", "prefix": "fixture",
                                "apiType": "chat", "baseUrl": f"http://127.0.0.1:{mock.server_port}/v1"}, admin)
                    call("POST", "/api/providers", 201, {"name": "fixture", "provider": json.loads(b)["node"]["id"],
                         "apiKey": provider_secret}, admin)
                    _, b = call("POST", "/api/keys", 201, {"name": "active"}, admin)
                    auth = {"Authorization": "Bearer " + json.loads(b)["key"]}
                    _, b = call("POST", "/api/keys", 201, {"name": "disabled"}, admin)
                    disabled = json.loads(b)
                    call("PUT", "/api/keys/" + disabled["id"], 200, {"isActive": False}, admin)
                assert not initial.exists()
                _, state = call("GET", "/api/version/update/status", headers=admin)
                assert json.loads(state)["currentVersion"] == version
                call("GET", "/v1/models", 401, headers={"Authorization": "Bearer " + disabled["key"]})
                _, stream = call("POST", "/v1/chat/completions", 200, {"model": "fixture/fixture",
                                 "messages": [{"role": "user", "content": "test"}], "stream": True}, auth)
                assert b"fixture-ok" in stream and b"[DONE]" in stream
                if i == len(archives) - 1:
                    current = Path(env["DATA_DIR"])
                    headers, overview = call("GET", "/api/settings/security/overview", headers=admin)
                    assert "no-store" in headers["Cache-Control"]
                    checks = {entry["name"]: entry["state"] for entry in json.loads(overview)["checks"]}
                    assert checks["Gateway encryption metadata"] == checks["Provider encryption metadata"] == "ok"
                    _, listing = call("GET", "/api/keys", headers=admin)
                    assert len(json.loads(listing)["keys"]) == 2
                    assert all(value.encode() not in overview + listing for value in (
                        provider_secret, disabled["key"], auth["Authorization"].split()[1], password))
                    with read_database(current / "db/data.sqlite") as db:
                        assert_target_schema(db)
                        stored = db.execute("SELECT data FROM providerConnections").fetchone()[0]
                        assert provider_secret not in stored and json.loads(stored)["sealed"].startswith("v1:")
                    headers, report = call("POST", "/api/settings/database", 200, {
                        "action": "summary", "password": password
                    }, admin)
                    summary = json.loads(report)
                    assert "no-store" in headers["Cache-Control"]
                    assert summary["format"] == "proxyroute-configuration-summary-v1"
                    assert summary["restorable"] is False and summary["counts"]["gatewayKeys"] == 2
                    assert summary["providerConnections"][0]["provider"] == "custom-1"
                    assert all(value.encode() not in report for value in (
                        provider_secret, disabled["key"], auth["Authorization"].split()[1], password, "127.0.0.1"))
                    call("POST", "/api/settings/database", 400, {
                        "action": "import", "password": password, "archive": summary
                    }, admin)
                    backup_password = secrets.token_hex()
                    _, encrypted = call("POST", "/api/settings/database", 200, {
                        "action": "export", "password": password, "backupPassword": backup_password
                    }, admin)
                    assert json.loads(encrypted)["format"] == "proxyroute-configuration-v1"
                    assert provider_secret.encode() not in encrypted and disabled["key"].encode() not in encrypted
                    call("POST", "/api/settings/database", 200, {
                        "action": "import", "password": password, "backupPassword": backup_password,
                        "archive": json.loads(encrypted)
                    }, admin)
                    call("GET", "/api/settings", 401, headers=admin)
                    hd, _ = call("POST", "/api/auth/login", body={"password": password})
                    admin["Cookie"] = hd["Set-Cookie"].split(";")[0]
                    _, settings = call("GET", "/api/settings", headers=admin)
                    assert json.loads(settings)["requireApiKey"] and json.loads(settings)["requireLogin"]
                    call("GET", "/v1/models", 401, headers={"Authorization": "Bearer " + disabled["key"]})
                    call("GET", "/v1/models", 200, headers=auth)
                    print("PASS: encrypted configuration restore, session revocation and gateway key policies")
                    if i and previous_schema < TARGET_SCHEMA:
                        snapshots = set((current / "db/backups").glob(snapshot_pattern)) - prior_snapshots
                        assert len(snapshots) == 1, "Missing encrypted snapshot from the approved upgrade"
                        snapshot = snapshots.pop()
                        recovered = root / "old.sqlite"
                        subprocess.run(["node", OPS / "recover-snapshot.mjs", snapshot, current / "provider-keys",
                                        recovered], env=env, check=True)
                        with read_database(recovered) as db:
                            assert db.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
                            assert schema_version(db) == previous_schema
                            assert db.execute("SELECT data FROM providerConnections").fetchone()[0] == prior_provider
                            if previous_schema < 17:
                                assert provider_secret in prior_provider
                        print("PASS: encrypted migration snapshot recovers original provider configuration")
                print(f"PASS: v{version} - login, provider, active and disabled keys, SSE")
                if boot == 1:
                    print("PASS: wrong password refused; encrypted SQLite backup restored into a new data directory")
                if boot == 2:
                    assert json.loads(stored)["sealed"].startswith("v1:2:")
                    assert (root / "recovery-keys/v2.key").is_file()
                    assert (root / "recovery-keys/v1.key").read_bytes() == (root / "data/provider-keys/v1.key").read_bytes()
                    print("PASS: restored provider keys rotated to v2; v1 retained for archived data")
                    subprocess.run([sys.executable, "-I", OPS / "backup.py", "--record-drill", "ok",
                                    "--data", root / "data"], check=True)
                    assert json.loads((root / "data/recovery-drill.json").read_text()) == {"status": "ok"}
            finally:
                proc.terminate()
                proc.wait(timeout=15)


if __name__ == "__main__":
    if len(sys.argv) < 2 or not __debug__:
        sys.exit(__doc__)
    with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Provider) as mock:
        threading.Thread(target=mock.serve_forever, daemon=True).start()
        archives = sys.argv[1:]
        signed_schema_18 = archives[0] == "--from-1.1.2"
        if archives[0] in ("--latest", "--from-1.1.2"):
            if len(archives) != 2:
                sys.exit(__doc__)
            download = Path(tmp) / "verified"
            download.mkdir()
            archives[0] = previous_release(download, archives[1], "v1.1.2" if signed_schema_18 else None)
        fixture(Path(tmp), archives, expected_previous_schema=18 if signed_schema_18 else None)
