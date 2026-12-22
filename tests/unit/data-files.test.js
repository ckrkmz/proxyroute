import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const scripts = fileURLToPath(new URL("../../scripts/ops/", import.meta.url));

describe.skipIf(process.platform !== "linux")("data files", () => {
  it("publishes updater status without writing through status or request links", () => {
    const output = execFileSync("bash", [join(scripts, "test-update.sh")], { encoding: "utf8" });
    expect(output).toContain("ok   status and request symlinks are replaced or removed");
    expect(output).toContain("ok   failed release restores package and database");
  }, 120000);

  it("rejects service environment links while preserving a regular file", () => {
    const output = execFileSync("bash", [join(scripts, "test-harden.sh")], { encoding: "utf8" });
    expect(output).toContain("ok   symlink EnvironmentFile refused");
  });

  it("changes and restores permissions on files inside DATA_DIR without following links", () => {
    const root = mkdtempSync(join(tmpdir(), "harden-test-"));
    try {
      const data = join(root, "data");
      const snapshot = join(root, "snapshot");
      const owned = join(data, "owned");
      const sibling = join(root, "sibling");
      mkdirSync(data);
      writeFileSync(owned, "inside");
      writeFileSync(sibling, "outside");
      chmodSync(owned, 0o640);
      chmodSync(sibling, 0o640);
      symlinkSync(sibling, join(data, "link"));
      const run = (action, ...args) => execFileSync("python3", ["-I", join(scripts, "harden-data.py"), action, data, ...args]);
      writeFileSync(snapshot, run("snapshot"));
      run("apply", String(process.getuid()), String(process.getgid()));
      expect(statSync(owned).mode & 0o777).toBe(0o600);
      expect(statSync(sibling).mode & 0o777).toBe(0o640);
      if (process.getuid() === 0) {
        run("restore", snapshot);
        expect(statSync(owned).mode & 0o777).toBe(0o640);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("inventories backup candidates without reporting names or following directory links", () => {
    const root = mkdtempSync(join(tmpdir(), "inventory-"));
    try {
      const dir = join(root, "history");
      mkdirSync(dir);
      for (const name of ["data.sqlite.enc", "snapshot.tar.gpg", "v1.key", "private-label.json"]) {
        writeFileSync(join(dir, name), "private-content", { mode: 0o600 });
      }
      chmodSync(join(dir, "private-label.json"), 0o644);
      symlinkSync(root, join(dir, "cycle"));
      const result = execFileSync("python3", ["-I", join(scripts, "backup.py"), "--inventory", dir], { encoding: "utf8" });
      expect(JSON.parse(result)).toEqual({ reviewDataFiles: 1, reviewKeyFiles: 1, groupOrWorldPermissions: 1,
        skippedLinksOrSpecialFiles: 1, encryptedArchivesUnverified: 1, sealedSnapshotsUnverified: 1 });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("creates an aggregate-only diagnostic and refuses to read catalog links", () => {
    const root = mkdtempSync(join(tmpdir(), "backup-test-"));
    try {
      const data = join(root, "data");
      const unit = join(root, "test.service");
      const pkg = join(root, "package.json");
      mkdirSync(join(data, "db"), { recursive: true });
      writeFileSync(unit, "[Service]\n");
      writeFileSync(pkg, '{"version":"1.0.0"}');
      const dbFile = join(data, "db", "data.sqlite");
      const sentinels = Object.fromEntries([
        "accessToken", "refreshToken", "apiKey", "idToken", "cookies", "storageState", "secretAccessKey",
        "proxyPassword", "oldToken",
      ].map((field, index) => [field, `backup-sentinel-${index}-${"x".repeat(70)}`]));
      execFileSync("python3", ["-I", "-c", `
import json, sqlite3, sys
db = sqlite3.connect(sys.argv[1])
fields = json.loads(sys.argv[2])
db.execute("CREATE TABLE apiKeys (id INTEGER)")
db.execute("CREATE TABLE providerConnections (id TEXT, data TEXT, isActive INTEGER)")
db.execute("CREATE TABLE proxyPools (id TEXT, data TEXT, isActive INTEGER)")
db.execute("CREATE TABLE providerNodes (id TEXT, data TEXT)")
db.execute("CREATE TABLE settings (id INTEGER, data TEXT)")
db.execute("INSERT INTO settings VALUES (1, ?)", (json.dumps({"_sealedConfig": fields["apiKey"]}),))
db.execute("INSERT INTO providerNodes VALUES ('node', ?)", (json.dumps({"baseUrl": "https://example.invalid/" + fields["apiKey"]}),))
db.execute("PRAGMA secure_delete=OFF")
conn = {k: fields[k] for k in ("accessToken", "refreshToken", "apiKey", "idToken")}
conn["providerSpecificData"] = {"cookies": [fields["cookies"]], "storageState": fields["storageState"],
                               "credentials": {"secretAccessKey": fields["secretAccessKey"]}}
conn["defaultModel"] = "saved-model"
db.execute("INSERT INTO providerConnections VALUES (?, ?, ?)", ("provider", json.dumps(conn), 1))
proxy = {"proxyUrl": "http://operator:" + fields["proxyPassword"] + "@proxy.example.test"}
db.execute("INSERT INTO proxyPools VALUES (?, ?, ?)", ("proxy", json.dumps(proxy), 1))
db.execute("INSERT INTO providerConnections VALUES (?, ?, ?)", ("old", fields["oldToken"], 1))
db.execute("DELETE FROM providerConnections WHERE id='old'")
db.commit()`, dbFile, JSON.stringify(sentinels)]);
      const args = ["-I", join(scripts, "backup.py"), "--no-secrets", "--data", data, "--unit", unit, "--package", pkg, "--parent", root];
      const normal = spawnSync("python3", args, { encoding: "utf8" });
      expect(normal.stderr).toBe("");
      expect(normal.status).toBe(0);
      expect(existsSync(join(data, "backup-status.json"))).toBe(false);
      const backedUp = readFileSync(join(normal.stdout.trim(), "data.sqlite"));
      const live = readFileSync(dbFile);
      for (const [field, value] of Object.entries(sentinels)) {
        expect(live.includes(value), field).toBe(true);
        expect(backedUp.includes(value), field).toBe(false);
      }
      expect(backedUp.includes("saved-model")).toBe(false);
      expect(existsSync(join(normal.stdout.trim(), "test.service"))).toBe(false);
      const count = execFileSync("python3", ["-I", "-c",
        "import sqlite3, sys; print(sqlite3.connect(sys.argv[1]).execute(\"SELECT records FROM diagnostics WHERE resource='providerConnections'\").fetchone()[0])",
        join(normal.stdout.trim(), "data.sqlite")], { encoding: "utf8" });
      expect(count.trim()).toBe("1");
      expect(existsSync(join(normal.stdout.trim(), "data.sqlite-wal"))).toBe(false);

      symlinkSync(unit, join(data, "model-catalog.json"));
      const linked = spawnSync("python3", args, { encoding: "utf8" });
      expect(linked.status).toBe(1);
      expect(JSON.parse(readFileSync(join(data, "backup-status.json"), "utf8"))).toEqual({ status: "failed" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
