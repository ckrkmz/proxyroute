import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDiskLevel } from "@/lib/diskSpace";
import {
  AUDIT_RETENTION_KEY, auditRetention, cleanLogs, DAY_MS, maxLogRetentionDays, startLogMaintenance, validAuditRetention, validRetention,
} from "@/lib/db/logRetention";
import initial from "@/lib/db/migrations/001-initial";
import bodyExpiry from "@/lib/db/migrations/013-request-body-expiry-index";
import { getBudgetBalance } from "@/lib/db/repos/budgetLedger";
import { mergeWithDefaults } from "@/lib/db/repos/settingsRepo";
import { REQUEST_WINDOWS, requestQuotaSummary } from "@/shared/utils/requestWindows";

vi.mock("@/lib/diskSpace", () => ({ getDiskLevel: vi.fn() }));

const now = new Date(2026, 11, 15, 12).getTime();
const iso = ms => new Date(ms).toISOString();
const day = ms => {
  const date = new Date(ms);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
};
let sqlite, db;

beforeEach(() => {
  getDiskLevel.mockReset().mockReturnValue("ok");
  sqlite = new DatabaseSync(":memory:");
  db = {
    exec: sql => sqlite.exec(sql),
    run: (sql, params = []) => sqlite.prepare(sql).run(...params),
    get: (sql, params = []) => sqlite.prepare(sql).get(...params),
    all: (sql, params = []) => sqlite.prepare(sql).all(...params),
  };
  initial.up(db);
  bodyExpiry.up(db);
});

afterEach(() => sqlite.close());

function seedUsage(id, ms) {
  db.run("INSERT INTO usageHistory(requestId, timestamp) VALUES (?, ?)", [id, iso(ms)]);
  db.run("INSERT OR IGNORE INTO usageDaily(dateKey, data) VALUES (?, '{}')", [day(ms)]);
  db.run("INSERT INTO requestDetails(id, timestamp, data) VALUES (?, ?, '{}')", [id, iso(ms)]);
  db.run(`INSERT INTO auditLog(timestamp, actorRole, actor, action, result, detail)
    VALUES (?, 'admin', 'fixture', ?, 'success', '{}')`, [iso(ms), id]);
}

describe("log retention", () => {
  it.each([undefined, 180])("uses 90 days for stored retention %s", stored => {
    if (stored !== undefined) db.run("INSERT INTO settings VALUES (1, ?)", [JSON.stringify({ auditRetentionDays: stored })]);
    const cutoff = now - 90 * DAY_MS;
    seedUsage("stale", cutoff - DAY_MS);
    seedUsage("boundary", cutoff);
    seedUsage("fresh", now - DAY_MS);

    cleanLogs(db, now);

    expect(db.all("SELECT requestId FROM usageHistory ORDER BY id").map(r => r.requestId)).toEqual(["boundary", "fresh"]);
    expect(db.all("SELECT dateKey FROM usageDaily ORDER BY dateKey").map(r => r.dateKey)).toEqual([day(cutoff), day(now - DAY_MS)]);
    expect(db.all("SELECT id FROM requestDetails ORDER BY id").map(r => r.id)).toEqual(["boundary", "fresh"]);
    expect(db.all("SELECT action FROM auditLog ORDER BY id").map(r => r.action)).toEqual(["stale", "boundary", "fresh"]);
    expect(mergeWithDefaults({ auditRetentionDays: stored }).auditRetentionDays).toBe(90);
  });

  it("accepts only integer writes from 1 to 90 and clamps old numeric settings on read", () => {
    expect([0, 1, 90, 91, "12", 1.5].map(validRetention)).toEqual([false, true, true, false, false, false]);
    expect(mergeWithDefaults({ auditRetentionDays: 0 }).auditRetentionDays).toBe(1);
  });

  describe("audit log", () => {
    const actions = () => db.all("SELECT action FROM auditLog ORDER BY id").map(r => r.action);
    const store = data => db.run("INSERT OR REPLACE INTO settings VALUES (1, ?)", [JSON.stringify(data)]);
    afterEach(() => vi.unstubAllEnvs());

    it("keeps a year by default, independently of usage retention", () => {
      seedUsage("expired", now - 366 * DAY_MS);
      seedUsage("kept", now - 364 * DAY_MS);
      cleanLogs(db, now);
      expect(actions()).toEqual(["kept"]);
      expect(auditRetention(db)).toEqual({ days: 365, min: 30, max: 3650 });
    });

    it("respects a shorter period chosen in an earlier release, down to 30 days", () => {
      store({ auditRetentionDays: 60 });
      expect(auditRetention(db).days).toBe(60);
      store({ auditRetentionDays: 1 });
      expect(auditRetention(db).days).toBe(30);
      db.run("INSERT INTO _meta(key, value) VALUES (?, '200')", [AUDIT_RETENTION_KEY]);
      expect(auditRetention(db).days).toBe(200);
      expect([29, 30, 3650, 3651, "90", 1.5].map(validAuditRetention)).toEqual([false, true, true, false, false, false]);
    });

    it("never exceeds a ceiling set by the operator", () => {
      vi.stubEnv("LOG_RETENTION_MAX_DAYS", "14");
      expect(auditRetention(db)).toEqual({ days: 14, min: 14, max: 14 });
    });
  });

  describe("LOG_RETENTION_MAX_DAYS", () => {
    afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

    it("parses the ceiling and falls back to 90 for invalid values", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(maxLogRetentionDays({})).toBe(90);
      expect(maxLogRetentionDays({ LOG_RETENTION_MAX_DAYS: " 365 " })).toBe(365);
      expect(maxLogRetentionDays({ LOG_RETENTION_MAX_DAYS: "30" })).toBe(30);
      for (const bad of ["0", "3651", "-5", "1.5", "1e3", "abc"]) {
        expect(maxLogRetentionDays({ LOG_RETENTION_MAX_DAYS: bad })).toBe(90);
      }
      expect(warn).toHaveBeenCalled();
    });

    it("raises the write limit but keeps the 90-day default for unset retention", () => {
      vi.stubEnv("LOG_RETENTION_MAX_DAYS", "365");
      expect([90, 365, 366].map(d => validRetention(d))).toEqual([true, true, false]);
      expect(mergeWithDefaults({}).auditRetentionDays).toBe(90);
      expect(mergeWithDefaults({ auditRetentionDays: 180 }).auditRetentionDays).toBe(180);
      expect(mergeWithDefaults({ auditRetentionDays: 9999 }).auditRetentionDays).toBe(365);
    });

    it("keeps 180-day-old rows when the ceiling and setting allow it", () => {
      vi.stubEnv("LOG_RETENTION_MAX_DAYS", "365");
      db.run("INSERT INTO settings VALUES (1, ?)", [JSON.stringify({ auditRetentionDays: 200 })]);
      seedUsage("old", now - 180 * DAY_MS);
      seedUsage("stale", now - 201 * DAY_MS);
      cleanLogs(db, now);
      expect(db.all("SELECT requestId FROM usageHistory ORDER BY id").map(r => r.requestId)).toEqual(["old"]);
    });

    it("lowers the default and clamps stored values when the ceiling is below 90", () => {
      vi.stubEnv("LOG_RETENTION_MAX_DAYS", "30");
      expect(mergeWithDefaults({}).auditRetentionDays).toBe(30);
      expect(mergeWithDefaults({ auditRetentionDays: 60 }).auditRetentionDays).toBe(30);
      expect(validRetention(31)).toBe(false);
    });
  });

  it("preserves current monthly quotas and lifetime budget balances even at one day", () => {
    db.run(`INSERT INTO settings VALUES (1, '{"auditRetentionDays":1}')`);
    seedUsage("early-this-month", now - 3 * DAY_MS);
    seedUsage("today", now);
    const month = REQUEST_WINDOWS.find(w => w.name === "month").at(now);
    db.run(`INSERT INTO apiKeys(id, key_ciphertext, createdAt, budget, monthlyRequestLimit, requestMonth, monthlyRequests)
      VALUES ('key', 'fixture', ?, '{"tokenLimit":100,"costLimitMicros":1000}', 20, ?, 7)`, [iso(now - 180 * DAY_MS), month]);
    db.run(`INSERT INTO budgetReservations(requestId, keyId, createdAt, state, policy, reservedTokens,
      reservedMicros, inputTokens, outputTokens, actualMicros) VALUES ('old', 'key', ?, 'settled', '{}', 12, 200, 5, 2, 80)`, [iso(now - 95 * DAY_MS)]);

    const balance = getBudgetBalance(db, "key", now);
    cleanLogs(db, now);

    expect(db.all("SELECT requestId FROM usageHistory").map(r => r.requestId)).toEqual(["today"]);
    expect(getBudgetBalance(db, "key", now)).toEqual(balance);
    expect(balance).toMatchObject({ usedTokens: 7, usedMicros: 80, remainingTokens: 93 });
    expect(requestQuotaSummary(db.get("SELECT * FROM apiKeys WHERE id='key'"), now).month)
      .toMatchObject({ limit: 20, used: 7, remaining: 13 });
  });

  it("works through the oldest backlog in bounded batches", () => {
    db.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5002)
      INSERT INTO usageHistory(timestamp) SELECT ? FROM n`, [iso(now - 91 * DAY_MS)]);
    // Leave one expired record with a newer timestamp and one current record.
    db.run("UPDATE usageHistory SET timestamp=? WHERE id=1", [iso(now - 90 * DAY_MS - 1)]);
    db.run("UPDATE usageHistory SET timestamp=? WHERE id=2", [iso(now)]);

    cleanLogs(db, now);
    expect(db.all("SELECT id FROM usageHistory ORDER BY id").map(r => r.id)).toEqual([1, 2]);
    cleanLogs(db, now);
    expect(db.all("SELECT id FROM usageHistory").map(r => r.id)).toEqual([2]);
  });

  it("clears expired bodies normally and unexpired bodies only under critical pressure", () => {
    const bodies = JSON.stringify({ status: "ok", request: {}, response: {}, providerRequest: {}, providerResponse: {} });
    for (const [id, expiry] of [["expired", now], ["active", now + DAY_MS]]) {
      db.run("INSERT INTO requestDetails(id, timestamp, bodyExpiresAt, data) VALUES (?, ?, ?, ?)", [id, iso(now), iso(expiry), bodies]);
    }
    const read = id => db.get("SELECT data, bodyExpiresAt FROM requestDetails WHERE id=?", [id]);

    getDiskLevel.mockImplementationOnce(() => { throw new Error("probe failed"); });
    cleanLogs(db, now);
    expect(read("expired")).toMatchObject({ data: '{"status":"ok"}', bodyExpiresAt: null });
    getDiskLevel.mockReturnValueOnce("warn");
    cleanLogs(db, now);
    expect(read("active")).toMatchObject({ data: bodies, bodyExpiresAt: iso(now + DAY_MS) });
    getDiskLevel.mockReturnValueOnce("critical");
    cleanLogs(db, now);
    expect(read("active")).toMatchObject({ data: '{"status":"ok"}', bodyExpiresAt: null });
  });

  it("does not fail database startup if cleanup hits a storage error", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let timer;
    try {
      const unavailable = { get() { throw new Error("SQLITE_FULL"); } };
      expect(() => { timer = startLogMaintenance(unavailable); }).not.toThrow();
      expect(warn).toHaveBeenCalledWith("[logs] Retention cleanup failed");
    } finally {
      clearInterval(timer);
      warn.mockRestore();
    }
  });
});
