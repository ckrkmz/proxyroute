"""Exercise the shipped Nginx policy using ephemeral TLS and a loopback fixture."""
import http.client
import json
import os
from pathlib import Path
import runpy
import secrets
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import ExitStack
from http.server import ThreadingHTTPServer

OPS = Path(__file__).resolve().parent
Provider = runpy.run_path(str(OPS / "http-smoke.py"))["Provider"]
SERVER = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else OPS.parents[1] / ".next/standalone/custom-server.js"
HOST = "api.example.com"


def port():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def stop(process):
    if process.poll() is None:
        process.terminate()
        process.wait(timeout=10)


def nginx(root, backend, edge, slow_rate=False):
    cert, key = root / "cert.pem", root / "key.pem"
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                    "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1",
                    "-keyout", key, "-out", cert], check=True, stderr=subprocess.DEVNULL)
    policy = (OPS / "public-api.nginx.conf").read_text()
    # Shorten the fixture without changing the directives under test.
    policy = policy.replace("limit_conn pr_client_slots 4;", "limit_conn pr_client_slots 1;")
    if slow_rate:
        policy = policy.replace("rate=5r/s", "rate=1r/m").replace("burst=20 ", "burst=1 ")
    policy = policy.replace("listen 443 ssl", f"listen 127.0.0.1:{edge} ssl").replace(":20128;", f":{backend};")
    policy = policy.replace("/etc/letsencrypt/live/api.example.com/fullchain.pem", str(cert))
    policy = policy.replace("/etc/letsencrypt/live/api.example.com/privkey.pem", str(key))
    policy = policy.replace("/var/log/nginx/", str(root) + "/")
    paths = "".join(f"{name}_temp_path {root}/{name};\n" for name in ["client_body", "proxy", "fastcgi", "uwsgi", "scgi"])
    conf = root / "nginx.conf"
    conf.write_text("daemon off; pid nginx.pid; error_log stderr; events {} http { access_log off;\n" + paths + policy + "}\n")
    return subprocess.Popen(["nginx", "-e", "stderr", "-p", root, "-c", conf]), ssl.create_default_context(cafile=cert)


def run(root, cleanup):
    provider = cleanup.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), Provider))
    threading.Thread(target=provider.serve_forever, daemon=True).start()
    cleanup.callback(provider.shutdown)
    backend = port()
    password = secrets.token_hex()
    env = dict(PATH=os.environ["PATH"], HOME=str(root), DATA_DIR=str(root / "data"), PORT=str(backend),
               HOSTNAME="127.0.0.1", NODE_ENV="production", JWT_SECRET=secrets.token_hex(),
               API_KEY_SECRET=secrets.token_hex(), INITIAL_PASSWORD=password, MODEL_DISCOVERY="off",
               MODEL_CATALOG_SYNC="off", NEXT_TELEMETRY_DISABLED="1", ALLOW_PRIVATE_PROVIDER_URLS="true",
               PROXYROUTE_PUBLIC_TIMEOUT_SECONDS="3")
    log = cleanup.enter_context((root / "server.log").open("wb"))

    def call(method, path, expected, headers=None, body=None, public=False):
        if public:
            client = http.client.HTTPSConnection("127.0.0.1", edge, context=tls, timeout=10)
            headers = {"Host": HOST, **(headers or {})}
        else:
            client = http.client.HTTPConnection("127.0.0.1", backend, timeout=10)
        try:
            client.request(method, path, json.dumps(body) if body is not None else None,
                           {"Content-Type": "application/json", **(headers or {})})
            res = client.getresponse()
            assert res.status == expected, (method, path.partition("?")[0], res.status, expected)
            return res.headers, res.read()
        finally:
            client.close()

    def start(public):
        proc = subprocess.Popen(["node", SERVER], env={**env, "PROXYROUTE_PUBLIC_HOST": HOST if public else ""},
                                cwd=SERVER.parent, stdout=log, stderr=log)
        cleanup.callback(stop, proc)
        return proc

    def login(proc):
        for _ in range(120):
            if proc.poll() is not None:
                raise RuntimeError("Startup failed")
            try:
                call("GET", "/api/health", 200)
                break
            except ConnectionRefusedError:
                time.sleep(.1)
        hd, _ = call("POST", "/api/auth/login", 200, body={"password": password})
        return {"Cookie": hd["Set-Cookie"].split(";")[0], "Origin": f"http://127.0.0.1:{backend}"}

    app = start(False)
    admin = login(app)
    call("PATCH", "/api/settings", 200, admin, {"requireApiKey": False})
    stop(app)
    assert start(True).wait(timeout=15) == 1
    assert b"Enable dashboard login and API key enforcement" in (root / "server.log").read_bytes()
    app = start(False)
    admin = login(app)
    call("PATCH", "/api/settings", 200, admin, {"requireApiKey": True})
    stop(app)
    admin = login(start(True))
    for field in ("requireApiKey", "requireLogin"):
        call("PATCH", "/api/settings", 409, admin, {field: False})
    call("POST", "/api/settings/debug-logging", 403, admin, {"minutes": 5})
    call("POST", "/api/tunnel/enable", 403, admin)
    _, data = call("POST", "/api/provider-nodes", 201, admin, {"name": "Fixture", "prefix": "fixture",
                   "apiType": "chat", "baseUrl": f"http://127.0.0.1:{provider.server_port}/v1"})
    call("POST", "/api/providers", 201, admin, {"name": "test", "provider": json.loads(data)["node"]["id"], "apiKey": "fixture"})
    _, data = call("POST", "/api/keys", 201, admin, {"name": "public"})
    gateway = json.loads(data)
    auth = {"Authorization": "Bearer " + gateway["key"]}
    edge = port()
    proxy, tls = nginx(root, backend, edge)
    cleanup.callback(stop, proxy)
    for _ in range(50):
        if proxy.poll() is not None:
            raise RuntimeError("Nginx startup failed")
        try:
            call("GET", "/api/health", 404, public=True)
            break
        except ConnectionRefusedError:
            time.sleep(.1)
    forwarded = {"Host": HOST, "X-Forwarded-Host": HOST, "X-Forwarded-Proto": "https", "X-Forwarded-For": "192.0.2.1"}
    for path in ["/", "/login", "/dashboard", "/api/settings", "/api/health", "/api/version/update",
                 "/api/v1/models", "/v1/v1/models", "/v1/models?key=" + gateway["key"], "/v1/chat/completions"]:
        call("GET", path, 404, {**admin, **auth}, public=True)
        call("GET", path, 404, {**forwarded, **auth})
    call("GET", "/v1/models", 403, {**forwarded, **auth, "X-Forwarded-Proto": "http"})
    call("GET", "/v1/models", 404, {**auth, "Host": "other.example.com"}, public=True)
    call("GET", "/v1/models", 401, admin, public=True)
    call("GET", "/v1/models", 200, auth, public=True)
    msg = {"model": "fixture/fixture", "messages": [{"role": "user", "content": "test"}], "stream": True, "max_tokens": 20}
    for path in ["/v1/chat/completions", "/v1/responses", "/v1/messages"]:
        call("POST", path, 401, {"X-Api-Key": "invalid"}, msg, True)
        field = "max_output_tokens" if path == "/v1/responses" else "max_tokens"
        _, denied = call("POST", path, 400, auth, {"model": msg["model"], field: 8193}, True)
        assert field.encode() in denied and b"8192" in denied
    call("POST", "/v1/chat/completions", 400, auth, {**msg, "n": 2}, True)
    large = http.client.HTTPSConnection("127.0.0.1", edge, context=tls, timeout=5)
    try:
        large.request("POST", "/v1/chat/completions", headers={"Host": HOST, **auth, "Content-Length": str(8 * 1024**2 + 1)})
        assert large.getresponse().status == 413
    finally:
        large.close()
    assert Provider.calls == 0
    _, stream = call("POST", "/v1/chat/completions", 200, auth, msg, True)
    assert b"fixture-ok" in stream and b"[DONE]" in stream
    call("PUT", "/api/keys/" + gateway["id"], 200, admin, {"expiresAt": "2000-01-01T00:00:00Z"})
    call("POST", "/v1/chat/completions", 401, auth, msg, True)
    call("PUT", "/api/keys/" + gateway["id"], 200, admin, {"expiresAt": None, "isActive": False})
    call("POST", "/v1/chat/completions", 401, auth, msg, True)
    assert Provider.calls == 1
    call("PUT", "/api/keys/" + gateway["id"], 200, admin, {"isActive": True})
    paused = {**msg, "messages": [{"role": "user", "content": "pause-stream"}]}
    stream_client = http.client.HTTPSConnection("127.0.0.1", edge, context=tls, timeout=7)
    try:
        started = time.monotonic()
        stream_client.request("POST", "/v1/chat/completions", json.dumps(paused),
                              {"Host": HOST, **auth, "Content-Type": "application/json"})
        response = stream_client.getresponse()
        assert response.status == 200 and Provider.stream_open.wait(timeout=1)
        assert b"fixture-ok" in response.read1(4096)
        busy, _ = call("GET", "/v1/models", 429, auth, public=True)
        assert busy["Retry-After"] == "1" and Provider.calls == 2
        try:
            tail = response.read()
        except http.client.IncompleteRead as error:
            tail = error.partial
        assert b"[DONE]" not in tail and 2.5 <= time.monotonic() - started < 6
    finally:
        Provider.stream_release.set()
        stream_client.close()
    call("GET", "/v1/models", 200, auth, public=True)
    stop(proxy)
    edge = port()
    proxy, tls = nginx(root, backend, edge, slow_rate=True)
    cleanup.callback(stop, proxy)
    for _ in range(50):
        try:
            call("GET", "/v1/models", 401, public=True)
            break
        except ConnectionRefusedError:
            time.sleep(.1)
    call("GET", "/v1/models", 401, public=True)
    busy, _ = call("GET", "/v1/models", 429, public=True)
    assert busy["Retry-After"] == "1" and Provider.calls == 2
    for path in root.glob("*.log"):
        assert gateway["key"].encode() not in path.read_bytes()
    print("PASS: private management, TLS, key policy, body/output limits, rate, concurrency, SSE deadline and redacted logs")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
        run(Path(tmp), stack)
