"""Package only the trusted host helpers, byte-identical across build machines."""
import hashlib
from pathlib import Path
import sys
import zipfile

ROOT = Path(__file__).resolve().parent
FILES = ["install.py", "release-signers", "update.sh", "backup.py",
         "systemd/proxyroute.service", "systemd/update.path", "systemd/update.service"]


def build(output):
    with zipfile.ZipFile(output, "w") as archive:
        for name in FILES:
            entry = zipfile.ZipInfo("__main__.py" if name == "install.py" else name)
            entry.create_system = 3
            archive.writestr(entry, (ROOT / name).read_bytes())
    return hashlib.sha256(output.read_bytes()).hexdigest()


if __name__ == "__main__":
    output = Path(sys.argv[1])
    digest = build(output)
    print(digest, " " + output.name)
    if "--check" in sys.argv:
        for readme in ("README.md", "README.tr.md"):
            if digest not in (ROOT.parents[1] / readme).read_text():
                sys.exit(f"Update the installer SHA-256 in {readme}: {digest}")
