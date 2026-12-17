import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeSqliteAdapter } from "../../src/lib/db/adapters/nodeSqliteAdapter.js";
import { claimReset, settleReset, pendingReset } from "../../src/lib/db/repos/resetClaims.js";

const conn = { id: "test", provider: "codex", authType: "oauth" };
let db, dir, file, credit;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "reset-claims-"));
  file = join(dir, "claims.db");
  db = await createNodeSqliteAdapter(file);
  db.exec(`CREATE TABLE kv(scope TEXT,key TEXT,value TEXT,PRIMARY KEY(scope,key));
    CREATE TABLE settings(id INTEGER PRIMARY KEY,data TEXT);
    CREATE TABLE providerConnections(id TEXT PRIMARY KEY,provider TEXT,authType TEXT,isActive INTEGER);
    INSERT INTO providerConnections VALUES('test','codex','oauth',1);
    INSERT INTO settings VALUES(1,'{"resetCreditAutoUse":{"enabled":true}}');`);
  credit = { expiresMs: Date.now() + 180000 };
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("native SQLite reset dispatch", () => {
  it("allows one dispatch across two processes and blocks replay after abrupt exit", async () => {
    const worker = `
      import { createNodeSqliteAdapter } from "./src/lib/db/adapters/nodeSqliteAdapter.js";
      import { claimReset } from "./src/lib/db/repos/resetClaims.js";
      import { writeSync } from "node:fs";
      const db = await createNodeSqliteAdapter(process.argv[1]);
      const ticket = claimReset(db, JSON.parse(process.argv[2]), JSON.parse(process.argv[3]), crypto.randomUUID());
      writeSync(1, ticket ? "dispatch" : "blocked");
      process.exit(0);`;
    const start = (offset) => promisify(execFile)(process.execPath, [
      "--input-type=module", "-e", worker, file, JSON.stringify(conn),
      JSON.stringify({ expiresMs: credit.expiresMs + offset }),
    ], { cwd: new URL("../../", import.meta.url) }).then(r => r.stdout);
    expect((await Promise.all([start(0), start(500)])).sort()).toEqual(["blocked", "dispatch"]);
    expect(await start(1000)).toBe("blocked");
    expect(pendingReset(db, conn)).toBeTruthy();
  });

  it("fences a late result, including when the grant expiry changes", () => {
    credit.grantId = "grant-test";
    const first = claimReset(db, conn, credit, "first");
    expect(settleReset(db, first, { refused: true })).toBe(true);
    expect(claimReset(db, conn, credit, "first")).toBeNull();
    const second = claimReset(db, conn, credit, "second");
    expect(settleReset(db, first, { ok: true })).toBe(false);
    expect(settleReset(db, second, { ok: true })).toBe(true);
    credit.expiresMs += 90000;
    expect(claimReset(db, conn, credit, "third")).toBeNull();
    expect(db.get("SELECT value FROM kv").value).not.toContain("grant-test");
  });

  it("reads current settings and account status inside the lock and refuses non-native storage", () => {
    expect(claimReset({ driver: "sql.js" }, conn, credit, "id")).toBeNull();
    db.run("UPDATE providerConnections SET isActive=0");
    expect(claimReset(db, conn, credit, "id")).toBeNull();
    db.run("UPDATE providerConnections SET isActive=1");
    db.run("UPDATE settings SET data='{}'");
    expect(claimReset(db, conn, credit, "id")).toBeNull();
    expect(pendingReset(db, conn)).toBeNull();
  });
});
