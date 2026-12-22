"""Exercise the shipped Nginx policy using ephemeral TLS and a loopback fixture."""
import base64
import hmac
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


def nginx(root, backend, edge, cleanup):
    cert, key = root / "cert.pem", root / "key.pem"
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                    "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1",
                    "-keyout", key, "-out", cert], check=True, stderr=subprocess.DEVNULL)
    def local(policy):
        policy = policy.replace("listen 443 ssl", f"listen 127.0.0.1:{edge} ssl").replace(":20128;", f":{backend};")
        policy = policy.replace("/etc/letsencrypt/live/api.example.com/fullchain.pem", str(cert))
        policy = policy.replace("/etc/letsencrypt/live/api.example.com/privkey.pem", str(key))
        return policy.replace("/var/log/nginx/", str(root) + "/")

    profile = root / "conf.d/public.conf"
    profile.parent.mkdir()
    profile.parent.chmod(0o755)
    legacy = OPS.parents[1] / "tests/fixtures/public-api-1.1.1.nginx.conf"
    profile.write_text(local(legacy.read_text()))
    profile.chmod(0o644)
    paths = "".join(f"{name}_temp_path {root}/{name};\n" for name in ["client_body", "proxy", "fastcgi", "uwsgi", "scgi"])
    conf = root / "nginx.conf"
    conf.write_text("daemon off; pid nginx.pid; error_log stderr; events {} http { access_log off;\n" +
                    paths + f"include {profile};\n}}\n")
    command = ["nginx", "-e", "stderr", "-p", root, "-c", conf]
    proc = subprocess.Popen(command)
    cleanup.callback(stop, proc)
    for _ in range(100):
        if (root / "nginx.pid").exists() or proc.poll() is not None:
            break
        time.sleep(.02)
    migrate = runpy.run_path(str(OPS / "migrate-nginx.py"))["migrate"]
    fixture = migrate.__globals__
    fixture.update(NGINX=root, BACKUPS=root, ENV=root / "env")
    fixture["ENV"].write_text(f"PROXYROUTE_PUBLIC_HOST={HOST}\n")
    fixture["ENV"].chmod(0o600)
    transform = fixture["transform"]

    def adapt(data, host, port):
        # Only the test listener and log directory differ from the production profile.
        original = data.replace(f"listen 127.0.0.1:{edge} ssl".encode(), b"listen 443 ssl")
        for name in (b"proxyroute-access.log", b"proxyroute-error.log"):
            original = original.replace(os.fsencode(root) + b"/" + name, b"/var/log/nginx/" + name)
        return local(transform(original, host, port).decode()).encode()

    def control(*args):
        if args[0] == "nginx":
            return subprocess.run([*command, args[1]], capture_output=True, check=True).stdout
        if args[1] == "reload":
            subprocess.run([*command, "-s", "reload"], check=True)
        assert proc.poll() is None

    fixture.update(transform=adapt, run=control)
    migrate(str(backend).encode())
    assert profile.read_text().split() == local((OPS / "public-api.nginx.conf").read_text()).split()
    return ssl.create_default_context(cafile=cert)


def run(root, cleanup):
    provider = cleanup.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), Provider))
    threading.Thread(target=provider.serve_forever, daemon=True).start()
    cleanup.callback(provider.shutdown)
    backend = port()
    password = secrets.token_hex()
    env = dict(PATH=os.environ["PATH"], HOME=str(root), DATA_DIR=str(root / "data"), PORT=str(backend),
               HOSTNAME="127.0.0.1", NODE_ENV="production", JWT_SECRET=secrets.token_hex(),
               API_KEY_SECRET=secrets.token_hex(), INITIAL_PASSWORD=password, MODEL_DISCOVERY="off",
               MODEL_CATALOG_SYNC="off", NEXT_TELEMETRY_DISABLED="1", PROXYROUTE_PRIVATE_PROVIDER_ORIGINS=f"http://127.0.0.1:{provider.server_port}")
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
    app = start(True)
    admin = login(app)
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
    tls = nginx(root, backend, edge, cleanup)
    for _ in range(50):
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
    security = "/api/settings/security"
    call("GET", security, 404, admin, public=True)
    call("GET", security + "/overview", 404, admin, public=True)
    invalid, _ = call("POST", security, 400, admin, {"action": "setup", "password": []})
    assert invalid["X-Request-Id"] and "no-store" in invalid["Cache-Control"]
    call("POST", security, 413, admin, {"action": "policy", "policy": "x" * 17000})
    _, data = call("GET", security, 200, admin)
    defaults = json.loads(data)["policy"]
    # The app was private on first start, so publishing it must use the protective limits.
    assert defaults == {"enabled": True, "defaultOutput": 0, "maxOutput": 0, "bodyMiB": 64, "seconds": 14400,
                        "rate": 100, "ipRate": 20, "slots": 128, "ipSlots": 32}

    def configure(**settings):
        call("POST", security, 200, admin, {"action": "policy", "policy": {**defaults, **settings}})

    high = {**msg, "max_tokens": 100000}
    call("POST", "/v1/chat/completions", 200, auth, high, True)
    assert Provider.last_output == 100000
    call("POST", "/v1/chat/completions", 200, auth, {k: v for k, v in msg.items() if k != "max_tokens"}, True)
    assert Provider.last_output is None
    oversized = http.client.HTTPSConnection("127.0.0.1", edge, context=tls, timeout=5)
    try:
        oversized.request("POST", "/v1/chat/completions", headers={"Host": HOST, **auth, "Content-Length": str(64 * 1024**2 + 1)})
        assert oversized.getresponse().status == 413
    finally:
        oversized.close()
    configure(enabled=False)
    call("GET", "/v1/models", 404, auth, public=True)
    stop(app)
    app = start(True)
    admin = login(app)
    call("GET", "/v1/models", 404, auth, public=True)
    configure(maxOutput=8192, bodyMiB=8, slots=1, seconds=3)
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
    assert Provider.calls == 2
    _, stream = call("POST", "/v1/chat/completions", 200, auth, msg, True)
    assert b"fixture-ok" in stream and b"[DONE]" in stream
    call("PUT", "/api/keys/" + gateway["id"], 200, admin, {"expiresAt": "2000-01-01T00:00:00Z"})
    call("POST", "/v1/chat/completions", 401, auth, msg, True)
    call("PUT", "/api/keys/" + gateway["id"], 200, admin, {"expiresAt": None, "isActive": False})
    call("POST", "/v1/chat/completions", 401, auth, msg, True)
    assert Provider.calls == 3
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
        assert busy["Retry-After"] == "1" and Provider.calls == 4
        try:
            tail = response.read()
        except http.client.IncompleteRead as error:
            tail = error.partial
        assert b"[DONE]" not in tail and 2.5 <= time.monotonic() - started < 6
    finally:
        Provider.stream_release.set()
        stream_client.close()
    call("GET", "/v1/models", 200, auth, public=True)
    configure(rate=1)
    for _ in range(2):
        call("GET", "/v1/models", 200, auth, public=True)
    busy, _ = call("GET", "/v1/models", 429, auth, public=True)
    assert busy["Retry-After"] == "1" and Provider.calls == 4
    configure()
    call("POST", "/v1/chat/completions", 200, auth, high, True)
    assert Provider.last_output == 100000
    _, data = call("POST", security, 200, admin, {"action": "setup", "password": password})
    factor = json.loads(data)
    key = base64.b32decode(factor["secret"])
    mac = hmac.digest(key, (int(time.time()) // 30).to_bytes(8, "big"), "sha1")
    offset = mac[-1] & 15
    code = f"{(int.from_bytes(mac[offset:offset+4], 'big') & 0x7fffffff) % 1000000:06d}"
    recovery = factor["codes"]
    call("POST", security, 401, admin, {"action": "enable", "code": recovery[0]})
    call("POST", security, 200, admin, {"action": "enable", "code": code})
    call("GET", security, 401, admin)
    _, challenge = call("POST", "/api/auth/login", 401, body={"password": password})
    assert json.loads(challenge)["requiresFactor"]
    for value, status in [(code, 401), (recovery[0], 200), (recovery[0], 401)]:
        hd, _ = call("POST", "/api/auth/login", status, body={"password": password, "code": value})
        if status == 200:
            admin["Cookie"] = hd["Set-Cookie"].split(";")[0]
    _, data = call("GET", security, 200, admin)
    assert json.loads(data)["remaining"] == 7
    _, general = call("GET", "/api/settings", 200, admin)
    for material in [factor["secret"], *recovery]:
        assert material.encode() not in data + general + (root / "server.log").read_bytes()
    call("PATCH", "/api/settings", 200, admin, {"adminFactor": None, "publicPolicy": {"enabled": False}})
    call("POST", security, 401, admin, {"action": "disable", "password": password, "code": recovery[0]})
    call("POST", security, 200, admin, {"action": "disable", "password": password, "code": recovery[1]})
    login(app)
    for path in root.glob("*.log"):
        assert gateway["key"].encode() not in path.read_bytes()
    print("PASS: private management, TLS, 2FA, key policy, default public limits, provider output defaults, body/output limits, rate, concurrency, SSE deadline and redacted logs")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
        run(Path(tmp), stack)
