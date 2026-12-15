import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const scripts = fileURLToPath(new URL("../../scripts/ops/", import.meta.url));
const python = (code, ...args) => execFileSync("python3", ["-I", "-c", code, ...args], { encoding: "utf8" });

describe.skipIf(process.platform !== "linux")("credential and permission handling", () => {
  let root;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "fixture-")); });
  afterEach(() => { rmSync(root, { force: true, recursive: true }); });

  it("scrubs settings credentials and omits the MITM key from a no-secrets backup", () => {
    const data = join(root, "data");
    const db = join(data, "db", "data.sqlite");
    const service = join(root, "fixture.service");
    const pkg = join(root, "package.json");
    mkdirSync(join(data, "db"), { recursive: true });
    writeFileSync(service, "[Service]\n");
    writeFileSync(pkg, JSON.stringify({ version: "1.0.0" }));
    writeFileSync(join(data, "mitm-sudo-key"), randomBytes(32), { mode: 0o600 });

    const tokens = Array.from({ length: 9 }, () => randomUUID());
    const [password, currentPassword, newPassword, oidcClientSecret, mitmSudoEncrypted, proxy, headroom, router, header] = tokens;
    const settings = {
      password, currentPassword, newPassword, oidcClientSecret, mitmSudoEncrypted,
      oidcConfigured: true, generatedPasswordPending: true, authMode: "both",
      oidcIssuerUrl: "https://issuer.invalid", oidcClientId: "fixture-client",
      outboundProxyUrl: `https://fixture:${proxy}@proxy.invalid`, outboundProxyEnabled: true,
      headroomUrl: `https://fixture:${headroom}@headroom.invalid`, headroomEnabled: true,
      mitmRouterBaseUrl: `https://fixture:${router}@router.invalid`,
      providerOverrides: { fixture: { headers: { Authorization: header } } },
    };
    python(`
import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("CREATE TABLE settings (id INTEGER PRIMARY KEY, data TEXT)")
    db.execute("INSERT INTO settings VALUES (1, ?)", (sys.argv[2],))
`, db, JSON.stringify(settings));
    const backup = execFileSync("python3", ["-I", join(scripts, "backup.py"), "--no-secrets",
      "--data", data, "--unit", service, "--package", pkg, "--parent", root], { encoding: "utf8" }).trim();
    const copy = join(backup, "data.sqlite");
    const restored = JSON.parse(python(`
import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    print(db.execute("SELECT data FROM settings WHERE id=1").fetchone()[0])
`, copy));
    expect(restored).toEqual({
      authMode: "both", oidcIssuerUrl: settings.oidcIssuerUrl, oidcClientId: settings.oidcClientId,
      outboundProxyEnabled: false, headroomEnabled: false,
    });
    expect(existsSync(join(backup, "mitm-sudo-key"))).toBe(false);
    const bytes = readFileSync(copy);
    for (const token of tokens) expect(bytes.includes(token)).toBe(false);
  });

  it.each([1, 2])("keeps the service stopped after permission restore exit %s unless forced", (restoreStatus) => {
    const script = readFileSync(join(scripts, "harden-service.sh"), "utf8");
    // Run the actual revert function with service commands stubbed; no root or systemd needed.
    const revert = script.match(/^revert\(\) \{\n[\s\S]*?^\}/m)?.[0];
    expect(revert).toBeTruthy();
    const active = join(root, "active");
    const dropIn = join(root, "drop-in");
    writeFileSync(active, "fixture");
    writeFileSync(dropIn, "fixture");
    const run = (force) => spawnSync("bash", ["-s", "--", String(restoreStatus), String(force), active, dropIn], {
      encoding: "utf8",
      input: `set -euo pipefail
restore_status=$1 force_restart=$2 active=$3 drop_in=$4 service=fixture.service
systemctl() { printf '%s\\n' "$1"; }
restore_permissions() { return "$restore_status"; }
reload_restart() { printf '%s\\n' restart; }
${revert}
revert
`,
    });

    const stopped = run(false);
    expect(stopped.status).toBe(1);
    expect(stopped.stdout.trim()).toBe("stop");
    expect(stopped.stderr).toContain("Service left stopped");
    expect(existsSync(dropIn)).toBe(true);

    const restarted = run(true);
    expect(restarted.status).toBe(1);
    expect(restarted.stdout.trim().split("\n")).toEqual(["stop", "restart"]);
    expect(restarted.stderr).toContain("--force-restart");
    expect(existsSync(dropIn)).toBe(false);
    expect(existsSync(active)).toBe(true);
  });
});
