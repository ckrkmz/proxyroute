"""Start the built standalone gateway in a private, local development environment."""
import json
import os
from pathlib import Path
import secrets
import shutil

root = Path(__file__).resolve().parents[2]
os.umask(0o077)
state = root / ".scratch" / "gateway"
state.mkdir(parents=True, exist_ok=True)
for name in ("home", "data"):
    (state / name).mkdir(exist_ok=True)
config = state / "local-secrets.json"
if not config.exists():
    with config.open("x") as f:
        json.dump({k: secrets.token_hex(32) for k in
                   ("INITIAL_PASSWORD", "JWT_SECRET", "API_KEY_SECRET", "MACHINE_ID_SALT")}, f)
env = {**json.loads(config.read_text()), "HOME": str(state / "home"),
       "PATH": os.environ["PATH"], "DATA_DIR": str(state / "data"),
       "NODE_ENV": "production", "HOSTNAME": "127.0.0.1", "PORT": "21128",
       "BASE_URL": "http://127.0.0.1:21128", "ENABLE_REQUEST_LOGS": "false",
       "NEXT_TELEMETRY_DISABLED": "1"}
entry = root / ".next" / "standalone" / "custom-server.js"
if not entry.is_file():
    raise SystemExit("Build the standalone app first")
os.chdir(entry.parent)
node = shutil.which("node")
os.execve(node, [node, str(entry)], env)
