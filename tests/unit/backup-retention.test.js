import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import runtime from "../../startup-config.cjs";

describe("migration backup retention", () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "retention-"));
    vi.stubEnv("DATA_DIR", dir);
    vi.resetModules();
  });
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true }); });

  it("prunes only its own snapshots, never an operator's", async () => {
    const { makeBackupDir, pruneOldBackups } = await import("@/lib/db/backup.js");
    const { BACKUPS_DIR } = await import("@/lib/db/paths.js");
    const own = Array.from({ length: 5 }, (_, i) => {
      const made = makeBackupDir("schema-1-to-" + (i + 2));
      fs.utimesSync(made, 1000 + i, 1000 + i);
      return path.basename(made);
    });
    const manual = ["before-upgrade", "schema-1-to-2-keep-this", "2026-12-14"];
    for (const name of manual) {
      fs.mkdirSync(path.join(BACKUPS_DIR, name));
      fs.utimesSync(path.join(BACKUPS_DIR, name), 1, 1);
    }
    pruneOldBackups();
    expect(fs.readdirSync(BACKUPS_DIR).sort()).toEqual([...own.slice(2), ...manual].sort());
  });
});

describe("SQLite runtime check", () => {
  afterEach(() => vi.unstubAllEnvs());
  const missing = () => { throw new Error("missing"); };
  it("stops an unusable Node.js before the first database access", () => {
    vi.stubEnv("ALLOW_SQLJS", "");
    expect(() => runtime.validateSqliteRuntime()).not.toThrow();
    expect(() => runtime.validateSqliteRuntime(missing, "22.12.0")).toThrow(/22\.12\.0 has no usable SQLite driver/);
    const addon = vi.fn(name => {
      if (name !== "better-sqlite3") throw new Error("missing");
      return class { close() {} };
    });
    expect(() => runtime.validateSqliteRuntime(addon, "20.18.1")).not.toThrow();
    addon.mockClear();
    // The addon crashes Node.js 24, so it must not even be loaded there.
    expect(() => runtime.validateSqliteRuntime(addon, "24.0.0")).toThrow();
    expect(addon).toHaveBeenCalledTimes(1);
    vi.stubEnv("ALLOW_SQLJS", "1");
    expect(() => runtime.validateSqliteRuntime(missing, "20.18.1")).not.toThrow();
  });
});
