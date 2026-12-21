"""Smoke-test a local candidate image twice with one disposable named volume."""
from contextlib import ExitStack
import http.client
import json
import os
import secrets
import subprocess
import sys
import time


def docker(*args, env=None):
    return subprocess.check_output(["docker", *args], text=True, env=env).strip()


def request(port, path, password=None):
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        body = json.dumps({"password": password}) if password else None
        client.request("POST" if body else "GET", path, body, {"Content-Type": "application/json"})
        response = client.getresponse()
        return response.status, response.read()
    finally:
        client.close()


def smoke(image):
    tag = "proxyroute-test-" + secrets.token_hex(8)
    env = os.environ.copy()
    names = ["JWT_SECRET", "API_KEY_SECRET", "MACHINE_ID_SALT"]
    env.update({name: secrets.token_hex(32) for name in names})
    env_args = [part for name in names for part in ("--env", name)]
    with ExitStack() as stack:
        volume = docker("volume", "create", tag)
        stack.callback(docker, "volume", "rm", volume)
        for boot in range(2):
            with ExitStack() as instance:
                cid = docker("run", "--detach", "--pull=never", "--read-only",
                             "--security-opt=no-new-privileges", "--cap-drop=ALL",
                             "--tmpfs", "/tmp:rw,nosuid,nodev,size=128m",
                             "--publish", "127.0.0.1::20128", "--volume", volume + ":/app/data",
                             "--health-interval=2s", "--env", "MODEL_CATALOG_SYNC=off",
                             "--env", "MODEL_DISCOVERY=off", "--env", "PROXYROUTE_DOCKER_LOOPBACK=1",
                             *env_args, image, env=env)
                instance.callback(docker, "rm", "-f", cid)
                port = int(docker("port", cid, "20128/tcp").split(":")[-1])
                for _ in range(60):
                    state = json.loads(docker("inspect", "-f", "{{json .State}}", cid))
                    if not state["Running"]:
                        raise RuntimeError(f"Container exited with status {state['ExitCode']}")
                    if state["Health"]["Status"] == "healthy":
                        break
                    time.sleep(1)
                else:
                    raise RuntimeError("Container health check timed out")
                assert docker("exec", cid, "id", "-u") == "1000"
                assert request(port, "/api/health") == (200, b'{"ok":true}')
                assert request(port, "/v1/models")[0] == 401
                if not boot:
                    password = secrets.token_hex(24)
                    subprocess.run(["docker", "exec", "-i", cid, "node", "setup-password.mjs"],
                                   input=password + "\n", text=True, check=True)
                docker("exec", cid, "test", "!", "-e", "/app/data/initial-password")
                assert request(port, "/api/auth/login", password)[0] == 200
                assert docker("exec", cid, "stat", "-c", "%a", "/app/data/provider-keys/v1.key") == "600"
                assert docker("exec", cid, "test", "-s", "/app/data/db/data.sqlite") == ""
                print("PASS: non-root container, health, authentication and persistent state, boot", boot + 1)


if __name__ == "__main__":
    if len(sys.argv) != 2 or not __debug__:
        sys.exit("Usage: python3 -I scripts/ops/test-docker.py LOCAL_IMAGE")
    smoke(sys.argv[1])
