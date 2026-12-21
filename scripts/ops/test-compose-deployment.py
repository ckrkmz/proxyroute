"""Validate Compose offline; optionally smoke test locally cached images with no network."""

import argparse
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
BASE = "docker-compose.yml"
RELEASE = "docker-compose.release.yml"
RESOURCES = "docker-compose.resources.yml"


def compose(work, *args, files=(BASE,), **kwargs):
    command = ["docker", "compose", "-p", work.name]
    for path in files:
        command.extend(("-f", path))
    return subprocess.run(command + list(args), cwd=work, check=True, text=True, **kwargs)


def test_config(work):
    def config(files, env):
        result = compose(work, "config", "--format", "json", files=files, env=env, capture_output=True)
        return json.loads(result.stdout)

    clean = {key: val for key, val in os.environ.items() if not key.startswith("PROXYROUTE_RELEASE_")}
    source = config((BASE,), clean)
    gateway = source["services"]["proxyroute"]
    assert gateway["build"]["dockerfile"] == "Dockerfile"
    assert gateway["image"] == "proxyroute:local" and gateway["pull_policy"] == "never"
    assert not any(key in gateway for key in ("mem_limit", "pids_limit", "cpus"))
    assert source["volumes"]["proxyroute-data"]["name"] == "proxyroute-data"
    assert gateway["ports"][0]["host_ip"] == "127.0.0.1"
    sidecar = source["services"]["headroom"]
    assert "ports" not in sidecar and "env_file" not in sidecar and "JWT_SECRET" not in sidecar["environment"]
    assert sidecar["network_mode"] == "service:proxyroute"
    assert sidecar["depends_on"]["proxyroute"]["restart"]
    try:
        config((BASE, RELEASE), clean)
    except subprocess.CalledProcessError as error:
        assert "PROXYROUTE_RELEASE_VERSION" in error.stderr
    else:
        raise AssertionError("Release Compose accepted a missing version and digest")
    fixture_digest = "0" * 64
    release = config((BASE, RELEASE, RESOURCES),
                     dict(clean, PROXYROUTE_RELEASE_VERSION="0.0.0-fixture", PROXYROUTE_RELEASE_SHA256=fixture_digest))
    gateway = release["services"]["proxyroute"]
    assert gateway["image"] == f"ghcr.io/ckrkmz/proxyroute:0.0.0-fixture@sha256:{fixture_digest}"
    assert "build" not in gateway
    assert gateway["mem_limit"] and gateway["pids_limit"] and gateway["cpus"]
    print("PASS: source and verified-release paths, resource overlay, loopback and sidecar configuration")


PROBE = """
const assert = require("node:assert/strict");
const fs = require("node:fs");
const status = fs.readFileSync("/proc/self/status", "utf8");
assert.equal(process.getuid(), 1000);
assert.equal(process.getgid(), 1000);
assert.match(status, /^NoNewPrivs:\\s+1$/m);
assert.match(status, /^CapBnd:\\s+0+$/m);
assert.throws(() => fs.writeFileSync("/app/readonly-probe", "probe"), { code: "EROFS" });
for (const dir of ["/tmp", "/app/data-home", "/app/.next/cache"]) {
  fs.writeFileSync(dir + "/write-probe", "probe", { flag: "wx" });
  fs.unlinkSync(dir + "/write-probe");
}
assert.ok(fs.statSync("/app/data/db/data.sqlite").size);
assert.ok(fs.statSync("/app/data/initial-password").size);
const marker = "/app/data/deployment-probe";
if (process.argv[1] === "first") {
  fs.writeFileSync(marker, "persisted", { flag: "wx" });
} else {
  assert.equal(fs.readFileSync(marker, "utf8"), "persisted");
}
"""


def test_runtime(work, image):
    # Inspect a local image first. The Compose run never builds or pulls and
    # exposes no host port; even background connections cannot reach providers.
    subprocess.run(["docker", "image", "inspect", image], check=True, stdout=subprocess.DEVNULL)
    deployed = json.loads(compose(work, "config", "--format", "json", capture_output=True).stdout)
    subprocess.run(["docker", "image", "inspect", deployed["services"]["headroom"]["image"]],
                   check=True, stdout=subprocess.DEVNULL)
    override = "offline-fixture.yml"
    (work / override).write_text(f"""\
services:
  proxyroute:
    image: {json.dumps(image)}
    container_name: !reset null
    ports: !reset []
    network_mode: none
  headroom:
    container_name: !reset null
    environment:
      HEADROOM_DISABLE_KOMPRESS: "1"
      HEADROOM_NO_SUBSCRIPTION_TRACKING: "1"
      LITELLM_LOCAL_MODEL_COST_MAP: "True"
volumes:
  proxyroute-data:
    name: {work.name}-data
""")
    files = (BASE, override)
    up = ("up", "-d", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "100")
    headroom_health = ("exec", "-T", "proxyroute", "node", "-e",
                       "fetch('http://127.0.0.1:8787/livez').then(r=>{if(!r.ok)process.exit(1)})")

    def gateway_id():
        return compose(work, "ps", "-q", "proxyroute", files=files, capture_output=True).stdout.strip()

    try:
        compose(work, *up, files=files)
        first_id = gateway_id()
        compose(work, "exec", "-T", "proxyroute", "node", "-e", PROBE, "first", files=files)
        compose(work, *headroom_health, files=files)
        with (work / ".env").open("a") as env:
            env.write("PROXYROUTE_DEPLOYMENT_TEST_REPLACE=1\n")
        compose(work, *up, files=files)
        assert gateway_id() != first_id
        compose(work, *headroom_health, files=files)
        compose(work, "exec", "-T", "proxyroute", "node", "-e", PROBE, "second", files=files)
        compose(work, "exec", "-T", "proxyroute", "node", "setup-password.mjs", files=files,
                input=secrets.token_hex(24) + "\n")
        print("PASS: offline health, process privileges, persistence, password setup and sidecar replacement")
    finally:
        compose(work, "down", "--volumes", files=files)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runtime-image", help="test a local gateway image and the cached pinned Headroom image")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="proxyroute-ops-") as temp:
        work = Path(temp)
        # Docker Compose project names permit lower case only.
        assert work.name == work.name.lower()
        for path in (BASE, RELEASE, RESOURCES):
            shutil.copyfile(ROOT / path, work / path)
        (work / ".env").write_text("".join(key + "=" + secrets.token_hex(32) + "\n"
                                          for key in ("JWT_SECRET", "API_KEY_SECRET", "MACHINE_ID_SALT")))
        test_config(work)
        if args.runtime_image:
            test_runtime(work, args.runtime_image)
