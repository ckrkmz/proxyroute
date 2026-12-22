#!/usr/bin/env bash
# Offline checks for update.sh: signature verification, checksum binding and the
# downgrade guard. Uses real npm with temporary prefixes and caches, stub
# curl/systemctl, and throwaway signing keys.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"
trap 'rm -rf -- "$T"' EXIT
real_npm="$(command -v npm)"
if [[ $# -eq 1 ]]; then
  archive="$(realpath "$1")"
  npm install -g --prefix "$T/installed" --cache "$T/npm-cache" --offline --ignore-scripts --no-audit --no-fund "$archive"
  package="$(npm root -g --prefix "$T/installed")/proxyroute"
  npm ls --prefix "$package" --cache "$T/npm-cache" --offline --all --omit=dev
  app="$package/app"
  node - "$app" <<'JS'
const { createRequire } = require("node:module");
const { join, relative } = require("node:path");
const app = process.argv[2];
const fromApp = createRequire(join(app, "server.js"));
fromApp.resolve("./server.js");
for (const dep of ["next/package.json", "sql.js", "open", "undici",
                   "@aws-sdk/credential-providers", "playwright-core", "wreq-js"]) {
  const file = fromApp.resolve(dep);
  if (!relative(app, file).startsWith("node_modules/")) {
    throw new Error(`Dependency is outside the signed app tree: ${dep}`);
  }
}
// Loading these also checks their runtime files and native binding.
if (!fromApp("playwright-core").chromium || !fromApp("wreq-js").createSession) {
  throw new Error("Bundled lazy runtime packages could not load");
}
JS
  echo "ok   release installs offline with both dependency trees"
  exit 0
fi
mkdir -p "$T"/{bin,rel,groot/proxyroute,data,cache,lib}
use_updater() {
  sed -e "s#/run/proxyroute-update.lock#$T/lock#" \
      -e "s#/etc/default/proxyroute-update#$T/default#" "$1" > "$T/update.sh"
}
use_updater "$here/update.sh"

printf '#!/bin/sh\necho 0\n' > "$T/bin/id"
cat > "$T/bin/systemctl" <<E
#!/bin/bash
if [[ "\$1" == show ]]; then
  if [[ "\$3" == ExecStart && -e "$T/service-node" ]]; then echo "{ path=\$(cat "$T/service-node") ; argv[]=node custom-server.js ; }"; fi
  exit 0
fi
printf '%s\n' "\$1" >> "$T/systemctl.calls"
if [[ "\$1" == start && -x "$T/on-start" ]]; then "$T/on-start"; fi
E
cat > "$T/bin/npm" <<E
#!/bin/bash
case "\$1" in
  root) if [[ "\$#" == 2 ]]; then echo "$T/groot"; else exec "$real_npm" "\$@"; fi ;;
  install)
    offline=0; ignore_scripts=0; stage=0
    for a; do
      case "\$a" in --offline) offline=1 ;; --ignore-scripts) ignore_scripts=1 ;; --prefix) stage=1 ;; esac
    done
    [[ "\$offline\$ignore_scripts" == 11 ]] || exit 97
    if (( stage )); then exec "$real_npm" "\$@"; fi
    "$real_npm" "\$@" --prefix "$T/installed" || exit
    cp "\$("$real_npm" root -g --prefix "$T/installed")/proxyroute/package.json" "$T/groot/proxyroute/package.json"
    ;;
  ls) exec "$real_npm" "\$@" ;;
  pack) if [[ ! -e "$T/no-pack" ]]; then cp "$T/previous.tgz" "\$6/proxyroute-1.0.21.tgz"; fi ;;
esac
E
cat > "$T/bin/curl" <<E
#!/bin/bash
out=""; url=""
while [ \$# -gt 0 ]; do case "\$1" in -o) out="\$2"; shift ;; --proto|--max-time|--max-filesize|-H) shift ;; http*) url="\$1" ;; esac; shift; done
case "\$url" in
  https://api.github.com/repos/ckrkmz/proxyroute/releases/latest) echo "{\"tag_name\":\"v\$(cat "$T/latest")\"}" ;;
  http://127.0.0.1:20128/api/health) if [[ -e "$T/reject" ]] && grep -qF -f "$T/reject" "$T/groot/proxyroute/package.json"; then exit 22; fi ;;
  https://github.com/ckrkmz/proxyroute/releases/download/v*) f="$T/rel/\$(basename "\$url")"; [ -f "\$f" ] || exit 22; cp "\$f" "\$out" ;;
  *) exit 22 ;;
esac
E
chmod +x "$T"/bin/*

ssh-keygen -q -t ed25519 -N '' -f "$T/good"
ssh-keygen -q -t ed25519 -N '' -f "$T/evil"
echo "proxyroute-release namespaces=\"proxyroute-release\" $(cut -d' ' -f1,2 "$T/good.pub")" > "$T/signers"

mk() {
  local dep=release-check-fixture
  rm -rf "$T/package"
  mkdir -p "$T/package"
  printf '{"name":"proxyroute","version":"%s","engines":{"node":"%s"},"dependencies":{"%s":"1.0.0"},"bundleDependencies":true}\n' "$1" "${engines:->=22.5.0}" "$dep" > "$T/package/package.json"
  if [[ "${2:-}" != missing ]]; then
    mkdir -p "$T/package/node_modules/$dep"
    printf '{"name":"%s","version":"1.0.0"}\n' "$dep" > "$T/package/node_modules/$dep/package.json"
  fi
  tar -czf "$T/rel/proxyroute-$1.tgz" -C "$T" package
  (cd "$T/rel" && sha256sum "proxyroute-$1.tgz" > "proxyroute-$1.tgz.sha256")
}
sign() { ssh-keygen -q -Y sign -f "$2" -n proxyroute-release "$T/rel/proxyroute-$1.tgz.sha256"; }

fails=0
expect() { # name expected-exit expected-message current latest args...
  local name="$1" want="$2" msg="$3" cur="$4" latest="$5"; shift 5
  echo "{\"version\":\"$cur\"}" > "$T/groot/proxyroute/package.json"; echo "$latest" > "$T/latest"; rm -f "$T"/cache/* "$T/systemctl.calls"
  local got=0
  PATH="$T/bin:$PATH" DATA_DIR="$T/data" PROXYROUTE_UPDATE_CACHE="$T/cache" PROXYROUTE_UPDATE_LIB="$T/lib" \
    PROXYROUTE_UPDATE_SIGNERS="$T/signers" UPDATE_BACKUP="${backup:-0}" PROXYROUTE_UPDATE_BACKUPS="$T/backups" UPDATE_HEALTH_TIMEOUT=1 \
    bash "$T/update.sh" "$@" >/dev/null 2>"$T/err" || got=$?
  if [[ "$got" == "$want" ]] && grep -qF "$msg" "$T/data/update-status.json"; then echo "ok   $name"
  else echo "FAIL $name (exit $got): $(cat "$T/data/update-status.json" 2>/dev/null)"; fails=$((fails + 1)); fi
}

mk 1.0.22; sign 1.0.22 "$T/good"
mk 1.0.23
mk 1.0.24; sign 1.0.24 "$T/evil"
mk 1.0.25; sign 1.0.25 "$T/good"
echo "$(printf x | sha256sum | cut -c1-64)  proxyroute-1.0.25.tgz" > "$T/rel/proxyroute-1.0.25.tgz.sha256"
mk 1.0.26
cp "$T/rel/proxyroute-1.0.22.tgz.sha256" "$T/rel/proxyroute-1.0.26.tgz.sha256"
cp "$T/rel/proxyroute-1.0.22.tgz.sha256.sig" "$T/rel/proxyroute-1.0.26.tgz.sha256.sig"
mk 1.0.27 missing; sign 1.0.27 "$T/good"

export PROXYROUTE_UPDATE_REPO=ckrkmz/proxyroute PROXYROUTE_PORT=20128
expect "refuse bootstrap over an existing package" 1 "already exists" 1.0.21 1.0.22 --install-only
expect "latest must be stable" 1 "latest stable" 1.0.21 1.0.22-rc.1 --from-request
[[ ! -e "$T/systemctl.calls" ]]
expect "signed release installs"        0 "Updated to v1.0.22" 1.0.21 1.0.22 --yes
expect "unsigned release refused"       1 "is not signed"                   1.0.21 1.0.23 --yes
expect "foreign key refused"            1 "signature is missing or invalid" 1.0.21 1.0.24 --yes
expect "checksum edited after signing"  1 "signature is missing or invalid" 1.0.21 1.0.25 --yes
expect "signature replayed on new tag"  1 "Malformed checksum file"         1.0.21 1.0.26 --yes
expect "archive needing registry refused" 1 "cannot install offline"        1.0.21 1.0.27 --yes
[[ ! -e "$T/systemctl.calls" ]]
grep -qF '"version":"1.0.21"' "$T/groot/proxyroute/package.json"
expect "latest older is refused"        1 "refusing to downgrade"           1.0.30 1.0.22 --from-request
expect "explicit downgrade allowed"     0 "Updated to v1.0.22" 1.0.30 unused --yes 1.0.22
expect "1.0.9 < 1.0.22" 0 "Updated to v1.0.22" 1.0.9  1.0.22 --from-request
mk 1.1.2; sign 1.1.2 "$T/good"
cat > "$T/lib/migrate-nginx.py" <<'PY'
from pathlib import Path
import sys
assert sys.argv[1:] == ["20128"]
root = Path(__file__).parents[1]
assert (root / "systemctl.calls").read_text().splitlines() == ["stop", "start"]
(root / "migrated").touch()
PY
expect "dashboard migrates the legacy public profile" 0 "Updated to v1.1.2" 1.1.1 1.1.2 --from-request
[[ -f "$T/migrated" ]]
rm "$T/migrated"
mk 1.1.3
expect "invalid signature cannot trigger migration" 1 "not signed" 1.1.1 1.1.3 --from-request
[[ ! -e "$T/migrated" ]]
printf 'untouched\n' > "$T/other-file"
rm -f "$T/data/update-status.json"
ln -s "$T/other-file" "$T/data/update-status.json"
ln -s "$T/other-file" "$T/data/update-request"
expect "status and request symlinks are replaced or removed" 0 "Already up to date" 1.0.22 1.0.22 --from-request
[[ ! -L "$T/data/update-status.json" && ! -L "$T/data/update-request" ]]
[[ "$(cat "$T/other-file")" == untouched && "$(stat -c %a -- "$T/data/update-status.json")" == 644 ]]
# The service can use another Node.js than root's shell. Refuse before stopping it.
printf '#!/bin/sh\nexec "%s" --no-experimental-sqlite "$@"\n' "$(command -v node)" > "$T/node"
chmod +x "$T/node"
echo "$T/node" > "$T/service-node"
expect "service Node.js without SQLite refused" 1 "needs built-in SQLite" 1.0.21 1.0.22 --yes
[[ ! -e "$T/systemctl.calls" ]]
rm "$T/service-node"
engines="^18.0.0 || >=99.1.0" mk 1.0.28; sign 1.0.28 "$T/good"
expect "unsupported Node.js version refused" 1 "needs Node.js ^18.0.0 || >=99.1.0" 1.0.21 1.0.28 --yes
[[ ! -e "$T/systemctl.calls" ]]
grep -qF '"version":"1.0.21"' "$T/groot/proxyroute/package.json"

# With backups on, use the real helper and a real SQLite database.
cp "$here/backup.py" "$T/lib/backup.py"
backup=1
db() { python3 -I - "$T/data/db/data.sqlite" "$1" <<'PY'
import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
rows = db.execute(sys.argv[2]).fetchall()
db.commit()
print(*(value for row in rows for value in row))
PY
}
copies() { find "$T/backups" -mindepth 1 -maxdepth 1 -name 'proxyroute-*' | wc -l; }
mkdir -p "$T/data/db" "$T/backups/proxyroute-taken-by-hand" "$T/backups/customer-copy"
touch "$T/backups/proxyroute-taken-by-hand/COMPLETE"
db "CREATE TABLE _meta(key TEXT PRIMARY KEY, value TEXT)"
db "INSERT INTO _meta VALUES('schemaVersion','18'),('backupSchemaVersion','18')"
db "CREATE TABLE usageHistory(id INTEGER PRIMARY KEY, note TEXT)"
db "INSERT INTO usageHistory(note) VALUES('before')"
mk 1.0.21; mv "$T/rel/proxyroute-1.0.21.tgz" "$T/previous.tgz"

touch "$T/no-pack"
expect "no update without a rollback package" 1 "nothing was changed" 1.0.21 1.0.22 --yes
[[ ! -e "$T/systemctl.calls" && "$(copies)" == 1 ]]
rm "$T/no-pack"

# The rejected release commits a new schema that the old release cannot open.
echo '"version":"1.0.22"' > "$T/reject"
cat > "$T/on-start" <<E
#!/bin/bash
grep -qF '"version":"1.0.22"' "$T/groot/proxyroute/package.json" || exit 0
python3 -I -c 'import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.execute("UPDATE _meta SET value=99 WHERE key=\"schemaVersion\"")
db.execute("DELETE FROM usageHistory")
db.commit()' "$T/data/db/data.sqlite"
E
chmod +x "$T/on-start"
expect "failed release restores package and database" 1 "rolled back to v1.0.21" 1.0.21 1.0.22 --yes
[[ "$(db "SELECT value FROM _meta WHERE key='schemaVersion'")" == 18 && "$(db "SELECT note FROM usageHistory")" == before ]]
[[ "$(find "$T"/data/db/replaced-* -name data.sqlite | wc -l)" == 1 ]]
grep -qF '"version":"1.0.21"' "$T/groot/proxyroute/package.json"

# With an unchanged schema, keep what the service has written since the copy.
rm "$T/on-start"
printf '#!/bin/sh\nexec python3 -I -c "import sqlite3; d=sqlite3.connect(\\"%s\\"); d.execute(\\"INSERT INTO usageHistory(note) VALUES(1)\\"); d.commit()"\n' "$T/data/db/data.sqlite" > "$T/on-start"
chmod +x "$T/on-start"
expect "same schema keeps newer writes" 1 "rolled back to v1.0.21" 1.0.21 1.0.22 --yes
[[ "$(db "SELECT count(*) FROM usageHistory")" == 3 && "$(find "$T"/data/db/replaced-* -name data.sqlite | wc -l)" == 1 ]]
rm "$T/on-start" "$T/reject"

for _ in 1 2 3 4; do expect "update with a database copy" 0 "Updated to v1.0.22" 1.0.21 1.0.22 --yes; done
[[ "$(copies)" == 4 && -e "$T/backups/proxyroute-taken-by-hand/COMPLETE" && -d "$T/backups/customer-copy" ]]
newest="$(find "$T/backups" -name ROLLBACK-ONLY -printf '%h\n' | head -n 1)"
[[ "$(stat -c %a "$newest" "$newest/data.sqlite" | sort -u)" == $'600\n700' ]]

db "UPDATE _meta SET value='16'"
expect "plaintext copy of an old schema is not retained" 0 "Updated to v1.0.22" 1.0.21 1.0.22 --yes
[[ -z "$(find "$T/backups" -name PLAINTEXT-CREDENTIALS)" ]]
db "UPDATE _meta SET value='18'"

db "INSERT INTO _meta VALUES('providerKek','1:$(printf x | sha256sum | cut -c1-64)')"
expect "missing provider key stops the update" 1 "provider key for this database was not found" 1.0.21 1.0.22 --yes
[[ "$(cat "$T/systemctl.calls")" == $'stop\nstart' ]]
grep -qF '"version":"1.0.21"' "$T/groot/proxyroute/package.json"
rm "$T/lib/backup.py"
expect "missing backup helper stops the update" 1 "Backup helper missing" 1.0.21 1.0.22 --yes
[[ ! -e "$T/systemctl.calls" ]]
backup=0

mv "$T/signers" "$T/signers.off"
expect "missing signers file refused"   1 "No release signing key"          1.0.21 1.0.22 --yes

# The host updater is NOT part of the npm upgrade. Exercise the unchanged
# v1.0.0 / 1.1.0 helper against today's three-file release layout.
legacy="$here/../../tests/fixtures/update-1.0.0.sh"
[[ "$(sha256sum "$legacy" | cut -d' ' -f1)" == 783ef5249ce69e4ef3633c5909ca73a8ed88575d88e24713528c81c562fc9411 ]]
use_updater "$legacy"
mv "$T/signers.off" "$T/signers"
mk 1.2.0; sign 1.2.0 "$T/good"
mk 1.3.0; sign 1.3.0 "$T/good"
printf '1.0.0\n' > "$T/data/update-request"
expect "legacy dashboard skips releases" 0 "Updated to v1.2.0" 1.0.0 1.2.0 --from-request
[[ ! -e "$T/data/update-request" ]]
grep -qF '"version":"1.2.0"' "$T/groot/proxyroute/package.json"
expect "same legacy helper updates again" 0 "Updated to v1.3.0" 1.2.0 1.3.0 --yes
grep -qF '"version":"1.3.0"' "$T/groot/proxyroute/package.json"
(( fails == 0 )) || { echo "$fails update.sh check(s) failed" >&2; exit 1; }
