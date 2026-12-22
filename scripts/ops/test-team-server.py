"""Exercise the installer's Caddy configuration and the documented Nginx example against the built server."""
from contextlib import ExitStack, closing
import http.client
import json
import os
from pathlib import Path
import re
import runpy
import secrets
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from http.server import ThreadingHTTPServer

OPS = Path(__file__).resolve().parent
ROOT = OPS.parents[1]
SERVER = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else ROOT / ".next/standalone/custom-server.js"
Provider = runpy.run_path(str(OPS / "http-smoke.py"))["Provider"]
installer = runpy.run_path(str(OPS / "install.py"), run_name="installer")
HOST = "ai.example.com"


def port():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def stop(process):
    if process.poll() is None:
        process.terminate()
        process.wait(timeout=10)


def replace(text, *pairs):
    for old, new in pairs:
        assert old in text, old
        text = text.replace(old, new)
    return text


def caddy(root, backend, edge, cert, key):
    # Only the listener, storage and certificate source differ from the installed file.
    config = replace(installer["web_config"](HOST, False), ("/var/lib/proxyroute-web", str(root / "caddy-data")),
                     ("127.0.0.1:20128", f"127.0.0.1:{backend}"), ("\tadmin off", "\tadmin off\n\tauto_https off"),
                     (f"{HOST} {{", f"https://{HOST}:{edge} {{\n\tbind 127.0.0.1\n\ttls {cert} {key}"))
    (root / "Caddyfile").write_text(config)
    binary = root / "caddy"
    binary.write_bytes(installer["fetch_caddy"](root))
    binary.chmod(0o700)
    return [binary, "run", "--config", root / "Caddyfile", "--adapter", "caddyfile"]


def nginx(root, backend, edge, cert, key):
    guide = (ROOT / "docs/INSTALL.md").read_text()
    server = re.search(r"### nginx\n\n```nginx\n(.*?)```", guide, re.S).group(1)
    server = replace(server, ("listen 443 ssl", f"listen 127.0.0.1:{edge} ssl"), ("example.com", HOST),
                     ("<certificate-file>", str(cert)), ("<private-key-file>", str(key)), (":20128;", f":{backend};"))
    paths = "".join(f"{name}_temp_path {root}/{name};\n" for name in ["client_body", "proxy", "fastcgi", "uwsgi", "scgi"])
    (root / "nginx.conf").write_text(f"daemon off; pid {root}/nginx.pid; error_log stderr; events {{}}\n"
                                     f"http {{ access_log off;\n{paths}{server}}}\n")
    return ["nginx", "-e", "stderr", "-p", root, "-c", root / "nginx.conf"]


def run(root, cleanup):
    root.chmod(0o711)  # Nginx workers use another account when this runs as root.
    provider = cleanup.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), Provider))
    threading.Thread(target=provider.serve_forever, daemon=True).start()
    cleanup.callback(provider.shutdown)
    backend, password = port(), secrets.token_hex()
    origin = f"http://127.0.0.1:{provider.server_port}"
    env = dict(PATH=os.environ["PATH"], HOME=str(root), DATA_DIR=str(root / "data"), PORT=str(backend),
               HOSTNAME="127.0.0.1", NODE_ENV="production", JWT_SECRET=secrets.token_hex(), API_KEY_SECRET=secrets.token_hex(),
               INITIAL_PASSWORD=password, MODEL_DISCOVERY="off", MODEL_CATALOG_SYNC="off", NEXT_TELEMETRY_DISABLED="1",
               PROXYROUTE_PRIVATE_PROVIDER_ORIGINS=origin)
    log = cleanup.enter_context((root / "log").open("wb"))
    app = subprocess.Popen(["node", SERVER], env=env, cwd=SERVER.parent, stdout=log, stderr=log)
    cleanup.callback(stop, app)
    cert, key = root / "cert.pem", root / "key.pem"
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", f"/CN={HOST}",
                    "-addext", f"subjectAltName=DNS:{HOST}", "-keyout", key, "-out", cert], check=True, stderr=subprocess.DEVNULL)
    tls = ssl.create_default_context(cafile=cert)
    edges = {}
    for start in (caddy, nginx):
        edges[start.__name__] = edge = port()
        command = start(root, backend, edge, cert, key)
        cleanup.callback(stop, subprocess.Popen(command, stdout=log, stderr=log, env={**os.environ, "HOME": str(root)}))

    def connect(edge):
        client = http.client.HTTPSConnection(HOST, edge, context=tls, timeout=10)
        client._create_connection = lambda address, *args: socket.create_connection(("127.0.0.1", edge), *args)
        return cleanup.enter_context(closing(client))

    def request(edge, method, path, expected, headers=None, body=None):
        client = connect(edge)
        client.request(method, path, None if body is None else json.dumps(body),
                       {"Host": HOST, "Content-Type": "application/json", **(headers or {})})
        response = client.getresponse()
        data = response.read()
        assert response.status == expected, (method, path, response.status, expected, data[:200])
        return response.headers, data

    for edge in edges.values():
        for attempt in range(150):
            try:
                request(edge, "GET", "/api/health", 200)
                break
            except (ConnectionRefusedError, AssertionError):
                assert attempt < 149, "Proxy or application did not start"
                time.sleep(.1)

    auth = None
    for name, edge in edges.items():
        site = {"Origin": f"https://{HOST}"}
        headers, _ = request(edge, "POST", "/api/auth/login", 200, site, {"password": password})
        cookie = headers["Set-Cookie"]
        assert "; Secure" in cookie and "; HttpOnly" in cookie, name
        admin = {**site, "Cookie": cookie.split(";")[0]}
        _, data = request(edge, "GET", "/api/settings/security/overview", 200, admin)
        checks = {check["name"]: check["state"] for check in json.loads(data)["checks"]}
        assert [checks[c] for c in ("Dashboard connection", "Reverse proxy", "Trusted proxies", "Direct access")] == ["ok"] * 4
        if not auth:
            _, data = request(edge, "POST", "/api/provider-nodes", 201, admin,
                              {"name": "Fixture", "prefix": "fixture", "apiType": "chat", "baseUrl": origin + "/v1"})
            request(edge, "POST", "/api/providers", 201, admin,
                    {"name": "test", "provider": json.loads(data)["node"]["id"], "apiKey": "fixture"})
            _, data = request(edge, "POST", "/api/keys", 201, admin, {"name": "member"})
            auth = {"Authorization": "Bearer " + json.loads(data)["key"]}
        # Claims from the internet never make a client local.
        request(edge, "GET", "/v1/models", 401, {"X-Forwarded-For": "127.0.0.1", "X-Real-IP": "127.0.0.1"})
        message = {"model": "fixture/fixture", "stream": True, "messages": [{"role": "user", "content": "x" * 2_000_000}]}
        _, data = request(edge, "POST", "/v1/chat/completions", 200, auth, message)
        assert b"[DONE]" in data, name
        # The first token arrives while the provider is still holding the stream open.
        Provider.stream_release.clear()
        client = connect(edge)
        message["messages"][0]["content"] = "pause-stream"
        client.request("POST", "/v1/chat/completions", json.dumps(message),
                       {"Host": HOST, "Content-Type": "application/json", **auth})
        response = client.getresponse()
        started = time.monotonic()
        assert response.status == 200 and b"fixture-ok" in response.read1(4096), name
        assert time.monotonic() - started < 4, f"{name} buffered the stream"
        Provider.stream_release.set()
        assert b"[DONE]" in response.read(), name

    # Proxy errors must not record keys from headers or the query string.
    stop(app)
    request(edges["caddy"], "GET", "/v1/models?key=LEAKED-query", 502, {"X-Api-Key": "LEAKED-header"})
    time.sleep(.2)
    logged = (root / "log").read_bytes()
    assert b"connection refused" in logged and b"LEAKED-" not in logged
    print("PASS: installer Caddy and documented Nginx configuration")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp, ExitStack() as cleanup:
        run(Path(tmp), cleanup)
