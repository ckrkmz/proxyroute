"""Exercise the standalone build against an ephemeral loopback SSE provider."""
import http.client
import json
import os
from pathlib import Path
import secrets
import shutil
import sqlite3
import socket
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[2]
SERVER = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 and __name__ == "__main__" else ROOT / ".next/standalone/custom-server.js"


class Provider(BaseHTTPRequestHandler):
    calls = 0
    stream_open = threading.Event()
    stream_release = threading.Event()

    def log_message(self, *args):
        pass

    def do_POST(self):
        Provider.calls += 1
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        Provider.last_output = body.get("max_tokens", body.get("max_completion_tokens"))
        if not body.get("stream"):
            result = {"model": "fixture", "choices": [{"message": {"role": "assistant", "content": "ok"}}],
                      "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5}}
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(result).encode())
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for delta, finish in [({"role": "assistant", "content": "fixture-ok"}, None), ({}, "stop")]:
            event = {"id": "fixture", "object": "chat.completion.chunk", "model": "fixture",
                     "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
            self.wfile.write(("data: " + json.dumps(event) + "\n\n").encode())
        if body["messages"][0]["content"] == "truncate-stream":
            return
        if body["messages"][0]["content"] == "pause-stream":
            self.wfile.flush()
            Provider.stream_open.set()
            if not Provider.stream_release.wait(timeout=8):
                return
        if body.get("stream_options", {}).get("include_usage"):
            final = {"choices": [], "usage": {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5}}
            self.wfile.write(("data: " + json.dumps(final) + "\n\n").encode())
        self.wfile.write(b"data: [DONE]\n\n")


def smoke():
    with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Provider) as mock:
        threading.Thread(target=mock.serve_forever, daemon=True).start()
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        password = secrets.token_hex()
        env = dict(PATH=os.environ["PATH"], HOME=tmp, DATA_DIR=tmp + "/data", PORT=str(port),
                   BASE_URL=f"http://127.0.0.1:{port}", HOSTNAME="127.0.0.1", NODE_ENV="production",
                   NEXT_TELEMETRY_DISABLED="1", ENABLE_REQUEST_LOGS="false", INITIAL_PASSWORD=password,
                   API_KEY_SECRET=secrets.token_hex(), JWT_SECRET=secrets.token_hex(),
                   PROXYROUTE_INSTALL_TYPE="community-scripts", PROXYROUTE_PRIVATE_PROVIDER_ORIGINS=f"http://127.0.0.1:{mock.server_port}")
        def call(method, path, status, data=None, headers=None):
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
            try:
                conn.request(method, path, None if data is None else json.dumps(data),
                             {"Content-Type": "application/json", **(headers or {})})
                res = conn.getresponse()
                assert res.status == status, (method, path, res.status, status)
                return res.headers, res.read()
            finally:
                conn.close()
        proc = subprocess.Popen([shutil.which("node"), SERVER], env=env, cwd=SERVER.parent,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            for _ in range(80):
                if proc.poll() is not None:
                    raise RuntimeError("Standalone gateway exited during startup")
                try:
                    call("GET", "/api/health", 200)
                    break
                except ConnectionRefusedError:
                    time.sleep(0.1)
            hd, _ = call("POST", "/api/auth/login", 200, {"password": password})
            cookie = {"Cookie": hd["Set-Cookie"].split(";")[0], "Origin": f"http://127.0.0.1:{port}"}
            for action in ("update", "shutdown"):
                call("POST", "/api/version/" + action, 409, {}, cookie)
            _, blocked = call("POST", "/api/pxpipe/install", 403, {}, cookie)
            assert json.loads(blocked)["code"] == "RUNTIME_INSTALL_DISABLED"
            _, b = call("POST", "/api/provider-nodes", 201,
                        {"name": "Fixture", "prefix": "fixture", "apiType": "chat",
                         "baseUrl": f"http://127.0.0.1:{mock.server_port}/v1"}, cookie)
            node = json.loads(b)["node"]["id"]
            call("POST", "/api/providers", 201, {"name": "fixture", "provider": node, "apiKey": "fixture"}, cookie)
            _, b = call("POST", "/api/keys", 201, {"name": "test", "rpmLimit": 1}, cookie)
            key = json.loads(b)
            call("GET", "/api/keys?view=summary", 401)
            call("GET", "/api/keys?view=typo", 400, headers=cookie)
            hd, b = call("GET", "/api/keys?view=summary", 200, headers=cookie)
            rows = json.loads(b)["keys"]
            assert hd.get("Cache-Control") == "no-store" and key["key"].encode() not in b
            assert any(r["id"] == key["id"] for r in rows)
            # Secret-free summary (viewer-visible): ownership fields are public text,
            # the free-form description and any key material never appear.
            assert all(set(r) == {"id", "name", "owner", "project", "createdAt", "expiresAt", "isActive"} for r in rows)
            assert all("description" not in r and "key" not in r for r in rows)
            auth = {"Authorization": "Bearer " + key["key"]}
            payload = {"model": "fixture/fixture", "stream": True, "messages": [{"role": "user", "content": "test"}]}
            # Avoid crossing the fixed-minute boundary between the two calls.
            if time.time() % 60 > 53:
                time.sleep(60 - time.time() % 60 + 0.05)
            _, stream = call("POST", "/v1/chat/completions", 200, payload, auth)
            assert b"fixture-ok" in stream and b"[DONE]" in stream
            hd, _ = call("POST", "/api/v1/chat/completions", 429, payload, auth)
            assert int(hd["Retry-After"]) > 0 and Provider.calls == 1
            call("PUT", "/api/keys/" + key["id"], 200, {"expiresAt": "2000-01-01T00:00:00Z"}, cookie)
            call("GET", "/v1/models", 401, headers=auth)
            # Reserve 10 input + 5 output at 1 / 2 micro-USD per token. Two
            # settled calls cost 7 each; only one upfront hold of 20 fits at a time.
            budget = {"provider": node, "model": "fixture", "tokenLimit": 20, "costLimitMicros": 27,
                      "inputTokenCeiling": 10, "inputRate": 1000000, "outputRate": 2000000,
                      "tariffDate": "2026-11-23"}
            _, b = call("POST", "/api/keys", 201, {"name": "metered", "budget": budget}, cookie)
            metered = json.loads(b)
            auth = {"Authorization": "Bearer " + metered["key"]}
            # Budgeted keys need an explicit output cap on every endpoint, aliases included.
            call("POST", "/responses", 400, payload, auth)
            msg = {**payload, "max_tokens": 5}
            hd, stream = call("POST", "/v1/chat/completions", 200, msg, auth)
            assert b"fixture-ok" in stream and hd.get("X-Request-Id")
            _, answer = call("POST", "/v1/chat/completions", 200, {**msg, "stream": False}, auth)
            assert json.loads(answer)["usage"]["total_tokens"] == 5
            call("POST", "/v1/chat/completions", 429, msg, auth)
            assert Provider.calls == 3
            _, b = call("GET", "/api/keys/" + metered["id"] + "/budget", 200, headers=cookie)
            balance = json.loads(b)
            assert (balance["requests"], balance["holds"], balance["usedTokens"], balance["usedMicros"],
                    balance["remainingTokens"], balance["remainingMicros"]) == (2, 0, 10, 14, 10, 13)
            assert metered["key"].encode() not in b
            with sqlite3.connect(f"file:{tmp}/data/db/data.sqlite?mode=ro", uri=True) as db:
                assert db.execute("SELECT state, actualMicros FROM budgetReservations ORDER BY createdAt").fetchall() == [
                    ("settled", 7), ("settled", 7)]
            _, b = call("POST", "/api/keys", 201, {"name": "cut-stream", "budget": budget}, cookie)
            cut_key = json.loads(b)
            cut_auth = {"Authorization": "Bearer " + cut_key["key"]}
            cut_msg = {**msg, "messages": [{"role": "user", "content": "truncate-stream"}]}
            _, incomplete = call("POST", "/v1/chat/completions", 200, cut_msg, cut_auth)
            assert b"[DONE]" not in incomplete
            call("POST", "/v1/chat/completions", 429, msg, cut_auth)
            _, b = call("GET", "/api/keys/" + cut_key["id"] + "/budget", 200, headers=cookie)
            cut = json.loads(b)
            assert (cut["usedTokens"], cut["holds"], cut["heldTokens"], cut["heldMicros"]) == (0, 1, 15, 20)
            assert Provider.calls == 4
            # A pending stream consumes a slot until EOF. Rejected requests
            # must never reach the upstream or create another financial hold.
            _, b = call("POST", "/api/keys", 201, {"name": "one-slot", "budget": {
                **budget, "tokenLimit": 1000, "costLimitMicros": 1000, "concurrencyLimit": 1}}, cookie)
            slot_key = json.loads(b)
            slot_auth = {"Authorization": "Bearer " + slot_key["key"]}
            summary_path = "/api/keys/" + slot_key["id"] + "/budget"
            pause_msg = {**msg, "messages": [{"role": "user", "content": "pause-stream"}]}
            with ThreadPoolExecutor(max_workers=1) as pool:
                first = pool.submit(call, "POST", "/v1/chat/completions", 200, pause_msg, slot_auth)
                try:
                    assert Provider.stream_open.wait(timeout=6)
                    hd, b = call("POST", "/v1/chat/completions", 429, msg, slot_auth)
                    assert json.loads(b)["code"] == "key_concurrency_limit" and hd["Retry-After"] == "1"
                    _, b = call("GET", summary_path, 200, headers=cookie)
                    active = json.loads(b)
                    assert (active["activeRequests"], active["availableSlots"], active["requests"]) == (1, 0, 1)
                    assert Provider.calls == 5
                    rotate_path = "/api/keys/" + slot_key["id"] + "/rotate"
                    version = {"keyVersion": slot_key["keyVersion"]}
                    call("POST", rotate_path, 401, version)
                    hd, b = call("POST", rotate_path, 200, version, cookie)
                    rotated = json.loads(b)
                    assert hd["Cache-Control"] == "no-store" and rotated["id"] == slot_key["id"]
                    call("POST", rotate_path, 409, version, cookie)
                    call("POST", "/v1/chat/completions", 401, msg, slot_auth)
                    slot_auth = {"Authorization": "Bearer " + rotated["key"]}
                    call("POST", "/v1/chat/completions", 429, msg, slot_auth)
                finally:
                    Provider.stream_release.set()
                assert b"[DONE]" in first.result()[1]
            _, b = call("GET", summary_path, 200, headers=cookie)
            settled = json.loads(b)
            assert (settled["requests"], settled["holds"], settled["usedMicros"]) == (1, 0, 7)
            call("POST", "/v1/chat/completions", 200, cut_msg, slot_auth)
            _, b = call("GET", summary_path, 200, headers=cookie)
            completed = json.loads(b)
            assert (completed["activeRequests"], completed["availableSlots"], completed["heldTokens"]) == (0, 1, 15)
            _, b = call("POST", "/api/keys", 201, {"name": "minute", "budget": {
                **budget, "tokenLimit": 1000, "costLimitMicros": 1000, "tpmLimit": 19}}, cookie)
            minute_auth = {"Authorization": "Bearer " + json.loads(b)["key"]}
            if time.time() % 60 > 54:
                time.sleep(60 - time.time() % 60 + 0.05)
            call("POST", "/v1/chat/completions", 200, msg, minute_auth)
            hd, b = call("POST", "/v1/chat/completions", 429, msg, minute_auth)
            assert json.loads(b)["code"] == "key_tpm_limit" and 1 <= int(hd["Retry-After"]) <= 60
            _, b = call("POST", "/v1/chat/completions", 422, {**msg, "max_tokens": 10}, minute_auth)
            assert json.loads(b)["code"] == "request_exceeds_tpm_limit" and Provider.calls == 7
            _, b = call("POST", "/api/keys", 201, {
                "name": "calendar", "rpmLimit": 8, "hourlyRequestLimit": 3, "dailyRequestLimit": 4,
                "monthlyRequestLimit": 2, "expiresAt": "2099-01-01T00:00:00Z",
            }, cookie)
            calendar = json.loads(b)
            quota_auth = {"Authorization": "Bearer " + calendar["key"]}
            quota_path = "/api/keys/" + calendar["id"] + "/request-quotas"
            call("GET", quota_path, 401)
            # Model discovery can reach providers, so it counts against request quotas.
            call("GET", "/v1/models", 200, headers=quota_auth)
            call("POST", "/v1/chat/completions", 200, payload, quota_auth)
            for path in ["/api/v1/chat/completions", "/responses", "/systemone"]:
                hd, b = call("POST", path, 429, payload, quota_auth)
                assert json.loads(b)["windows"] == ["month"] and int(hd["Retry-After"]) > 0
            _, b = call("GET", quota_path, 200, headers=cookie)
            windows = json.loads(b)["windows"]
            assert calendar["key"].encode() not in b and Provider.calls == 8
            assert [windows[w]["used"] for w in ("hour", "day", "month")] == [2, 2, 2]
            assert [windows[w]["remaining"] for w in ("hour", "day", "month")] == [1, 2, 0]
            _, b = call("POST", "/api/keys", 201, {
                "name": "expired-at-creation", "expiresAt": "2000-01-01T00:00:00Z", "dailyRequestLimit": 1,
            }, cookie)
            expired = json.loads(b)
            call("POST", "/v1/chat/completions", 401, payload, {"Authorization": "Bearer " + expired["key"]})
            _, b = call("GET", "/api/keys/" + expired["id"] + "/request-quotas", 200, headers=cookie)
            assert json.loads(b)["windows"]["day"]["used"] == 0 and Provider.calls == 8
            # Check the first inference after creation, without an intervening PUT.
            _, before = call("GET", "/api/keys", 200, headers=cookie)
            call("POST", "/api/keys", 400, {"name": "invalid", "access": {"restricted": "yes"}}, cookie)
            _, after = call("GET", "/api/keys", 200, headers=cookie)
            assert len(json.loads(before)["keys"]) == len(json.loads(after)["keys"])
            call("POST", "/api/combos", 201, {"name": "TeamChat", "models": ["fixture/fixture"]}, cookie)
            for allow, denied, allowed in [
                ([], "fixture/fixture", None),
                (["TeamChat"], "fixture/fixture", "TeamChat"),
                (["fixture/fixture"], "TeamChat", "fixture/fixture"),
            ]:
                _, b = call("POST", "/api/keys", 201, {"name": "restricted", "monthlyRequestLimit": 10,
                    "access": {"restricted": True, "allow": allow}}, cookie)
                created = json.loads(b)
                assert created["access"] == {"restricted": True, "allow": allow}
                auth = {"Authorization": "Bearer " + created["key"]}
                dispatches = Provider.calls
                call("POST", "/v1/chat/completions", 403, {**payload, "model": denied}, auth)
                assert Provider.calls == dispatches
                if allowed:
                    _, stream = call("POST", "/v1/chat/completions", 200, {**payload, "model": allowed}, auth)
                    assert b"fixture-ok" in stream and Provider.calls == dispatches + 1
            print("PASS: restricted at creation; model and combo grants are distinct; empty list denies all")
            print("PASS: creation policy applies on first call; already-expired key consumes no quota")
            print("PASS: calendar limits enforced across rewrites; rejected calls leave all counters unchanged")
            print("PASS: open SSE consumes a single slot; EOF/truncation frees it; TPM rejects before dispatch")
            print("PASS: truncated upstream keeps funds on hold, without reporting them as actual usage")
            print("PASS: one reservation per metered HTTP call; SSE/JSON settlement, unsupported route and exhausted budget")
            print("PASS: managed update/shutdown 409, streamed response, one provider call, RPM 429, expiry 401")
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
            mock.shutdown()


if __name__ == "__main__":
    smoke()
