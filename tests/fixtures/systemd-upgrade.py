"""Guest only: drive the dashboard API and check the frozen updater's handoff."""
import http.client
import json
from pathlib import Path
import runpy
import secrets
import sqlite3
import subprocess
import threading
import time
from http.server import ThreadingHTTPServer

SEED = Path("/mnt/fixture")
DATA = Path("/opt/proxyroute_data")
STATUS = DATA / "update-status.json"
TARGET_SCHEMA = 19
TARIFF_TABLES = {"tariffCurrent", "tariffSourceState", "tariffVersions"}


def call(method, path, expected=200, body=None, headers=None):
    client = http.client.HTTPConnection("127.0.0.1", 20128, timeout=15)
    try:
        client.request(method, path, None if body is None else json.dumps(body),
                       {"Content-Type": "application/json", **(headers or {})})
        response = client.getresponse()
        assert response.status == expected, (path, response.status, expected)
        return response.headers, response.read()
    finally:
        client.close()


def session(headers):
    return {"Origin": "http://127.0.0.1:20128", "Cookie": headers["Set-Cookie"].split(";")[0]}


def login(password):
    return session(call("POST", "/api/auth/login", body={"password": password})[0])


def wait_for(predicate, label, seconds=600, *, retry=False):
    deadline = time.monotonic() + seconds
    previous_state = None
    while time.monotonic() < deadline:
        if predicate():
            return
        if STATUS.exists():
            state = json.loads(STATUS.read_text())["state"]
            # Ignore the original rollback until the new attempt has started.
            if retry and state == "rolled_back" and previous_state not in (None, "rolled_back"):
                raise RuntimeError("Candidate rolled back again on retry")
            if state != previous_state:
                print(f"{label}: {state}", flush=True)
                previous_state = state
            if state == "failed":
                raise RuntimeError("Updater failed during " + label)
        time.sleep(.25)
    raise RuntimeError("Timed out: " + label)


def schema(*, check_tariffs=False):
    db = sqlite3.connect(f"file:{DATA}/db/data.sqlite?mode=ro", uri=True)
    try:
        if check_tariffs:
            tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            assert TARIFF_TABLES <= tables
        return int(db.execute("SELECT value FROM _meta WHERE key='schemaVersion'").fetchone()[0])
    finally:
        db.close()


def rehearsal(mock):
    candidate = (SEED / "candidate").read_text()
    password = secrets.token_hex()
    admin = login((DATA / "initial-password").read_text().strip())
    admin = session(call("POST", "/api/auth/change-password", 204, {"newPassword": password}, admin)[0])
    node = json.loads(call("POST", "/api/provider-nodes", 201, {"name": "Fixture", "prefix": "fixture",
                      "apiType": "chat", "baseUrl": f"http://127.0.0.1:{mock.server_port}/v1"}, admin)[1])
    call("POST", "/api/providers", 201, {"name": "fixture", "provider": node["node"]["id"],
         "apiKey": secrets.token_hex()}, admin)
    active, disabled = [json.loads(call("POST", "/api/keys", 201, {"name": name}, admin)[1])
                        for name in ("active", "disabled")]
    call("PUT", "/api/keys/" + disabled["id"], 200, {"isActive": False}, admin)

    def verify(version, expected_schema):
        assert schema(check_tariffs=expected_schema == TARGET_SCHEMA) == expected_schema
        assert not (DATA / "initial-password").exists()
        admin = login(password)
        result = json.loads(call("GET", "/api/version/update/status", headers=admin)[1])
        assert result["currentVersion"] == version
        call("GET", "/v1/models", 401, headers={"Authorization": "Bearer " + disabled["key"]})
        stream = call("POST", "/v1/chat/completions", 200, {"model": "fixture/fixture",
                      "messages": [{"role": "user", "content": "test"}], "stream": True},
                      {"Authorization": "Bearer " + active["key"]})[1]
        assert b"fixture-ok" in stream and b"[DONE]" in stream
        return admin

    admin = verify("1.1.0", 16)
    Path("/run/latest").write_text(json.dumps({"tag_name": "v" + candidate}))
    check = subprocess.check_output(["/usr/bin/update", "--check"], text=True)
    assert "Installed: 1.1.0" in check and f"Release:   {candidate}" in check
    reject = Path("/run/reject-candidate")
    reject.write_text(json.dumps(candidate))
    call("POST", "/api/version/update", 202, {}, admin)
    wait_for(Path("/run/candidate-ready").exists, "candidate health")
    assert schema() == 16
    call("GET", "/v1/models", 503)
    wait_for(lambda: json.loads(STATUS.read_text())["state"] == "rolled_back", "old version rollback")
    admin = verify("1.1.0", 16)
    assert any(marker.read_text().strip() == "1.1.0"
               for marker in Path("/var/backups/proxyroute-update").glob("proxyroute-*/COMPLETE"))
    reject.unlink()
    # The operator should need only another click, even after a failed unit.
    call("POST", "/api/version/update", 202, {}, admin)
    wait_for(lambda: json.loads(STATUS.read_text())["state"] == "done", "successful retry", retry=True)
    wait_for(lambda: schema() == TARGET_SCHEMA, "committed migration")
    verify(candidate, TARGET_SCHEMA)
    subprocess.run(["systemctl", "restart", "proxyroute.service"], check=True)
    # During a restart the old listener may reset the connection (curl 56).
    subprocess.run(["/usr/bin/curl", "--retry", "30", "--retry-all-errors", "--retry-delay", "1",
                    "--max-time", "5", "--retry-max-time", "60",
                    "-fs", "-o", "/dev/null", "http://127.0.0.1:20128/api/health"], check=True)
    verify(candidate, TARGET_SCHEMA)
    assert not (DATA / "update-request").exists()
    assert Path("/usr/bin/update").read_bytes() == (SEED / "frozen-update").read_bytes()


if __name__ == "__main__":
    if not __debug__ or Path(__file__).resolve() != SEED / "upgrade.py":
        raise SystemExit("Run scripts/ops/test-systemd.py --upgrade in a disposable VM")
    provider = runpy.run_path(str(SEED / "http-smoke.py"))["Provider"]
    with ThreadingHTTPServer(("127.0.0.1", 28089), provider) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        rehearsal(server)
