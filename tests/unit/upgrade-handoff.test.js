import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LOG_RETENTION_INTERVAL_MS } from "@/shared/constants/logStorage.js";
import pkg from "../../package.json";

const tariffTables = ["tariffCurrent", "tariffSourceState", "tariffVersions"];
const prices = JSON.stringify({ "fixture/model": { input: 4, output: 5 } });
const oldVersion = "0.0.18";
const versionsSql = "SELECT key, value FROM _meta WHERE key IN ('schemaVersion','backupSchemaVersion','appVersion')";
const tablesSql = "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'tariff%' ORDER BY name";
const usageSql = "SELECT requestId,cost FROM usageHistory ORDER BY requestId";
const retainedUsage = [{ requestId: "fixture-request", cost: 1.25 }];

let root;
let data;
let mitmLog;
let reader;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "proxyroute-handoff-"));
  data = join(root, "data");
  mitmLog = join(data, "logs", "mitm", "kiro-debug.log");
  const home = join(root, "home");
  mkdirSync(home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("DATA_DIR", data);
  vi.stubEnv("PROXYROUTE_PROVIDER_KEY_DIR", join(data, "provider-keys"));
  vi.stubEnv("PROXYROUTE_PROVIDER_KEY_MODE", "local");
  vi.stubEnv("PROXYROUTE_PROVIDER_KEY_VERSION", "1");
  vi.stubEnv("API_KEY_SECRET", "synthetic-handoff-test-key");
  vi.stubEnv("NODE_ENV", "production");
  resetAdapter();
});

afterEach(() => {
  resetAdapter();
  vi.useRealTimers();
  vi.restoreAllMocks();
  reader?.close();
  reader = undefined;
  delete globalThis.__proxyRouteHandoff;
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function resetAdapter() {
  global._dbAdapter?.instance?.close();
  delete global._dbAdapter;
  vi.resetModules();
}

function useFakeTimers() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
}

async function openAdapter() {
  const { getAdapter } = await import("@/lib/db/driver.js");
  return getAdapter();
}

function insertExpiredUsage(db) {
  db.run("INSERT INTO usageHistory(timestamp,requestId,cost) VALUES ('2000-01-01T00:00:00.000Z','expired-fixture',0.25)");
}

async function seedDatabase(schema) {
  const db = await openAdapter();
  if (schema < 19) {
    db.exec("DROP TABLE tariffCurrent; DROP TABLE tariffVersions; DROP TABLE tariffSourceState");
    db.run("UPDATE _meta SET value=? WHERE key IN ('schemaVersion','backupSchemaVersion')", [String(schema)]);
    db.run("UPDATE _meta SET value=? WHERE key='appVersion'", [oldVersion]);
  }
  db.run("INSERT INTO kv VALUES ('pricing','fixture',?)", [prices]);
  db.run("INSERT INTO usageHistory(timestamp,requestId,cost) VALUES (?,'fixture-request',1.25)", [new Date().toISOString()]);
  insertExpiredUsage(db);
  resetAdapter();
  mkdirSync(join(data, "logs", "mitm"), { recursive: true });
  writeFileSync(mitmLog, "synthetic legacy log");
  reader = new DatabaseSync(join(data, "db/data.sqlite"), { readOnly: true });
}

function setUpdateStatus(state, version = pkg.version) {
  writeFileSync(join(data, "update-status.json"), JSON.stringify({ state, version }));
}

function readState() {
  return {
    versions: Object.fromEntries(reader.prepare(versionsSql).all().map(({ key, value }) => [key, value])),
    tables: reader.prepare(tablesSql).all().map(({ name }) => name),
    prices: reader.prepare("SELECT value FROM kv WHERE scope='pricing' AND key='fixture'").get().value,
    usage: reader.prepare(usageSql).all(),
  };
}

function expectCandidateSchema(state) {
  expect(state.versions).toMatchObject({ schemaVersion: "19", backupSchemaVersion: "19" });
  expect(state.tables).toEqual(tariffTables);
}

describe("managed SQLite upgrade handoff", () => {
  it.each([16, 17, 18])("keeps schema %i visible and starts jobs after approval commits schema 19", async schema => {
    await seedDatabase(schema);
    const before = readState();
    expect(before.versions.schemaVersion).toBe(String(schema));
    expect(before.tables).toEqual([]);
    setUpdateStatus("installing");

    useFakeTimers();
    const db = await openAdapter();
    const { finishUpgradeHandoff } = await import("@/lib/db/upgradeHandoff.js");
    expect(db.get("SELECT value FROM _meta WHERE key='schemaVersion'").value).toBe("19");
    expect(db.all(tablesSql).map(({ name }) => name)).toEqual(tariffTables);
    expect(globalThis.__proxyRouteHandoff?.db).toBe(db);
    expect(db.all(usageSql)).toEqual(before.usage);
    expect(vi.getTimerCount()).toBe(1); // SQLite checkpoint only.

    const maintenanceStates = [];
    const run = db.run;
    vi.spyOn(db, "run").mockImplementation((sql, ...args) => {
      if (sql.startsWith("DELETE FROM usageHistory")) maintenanceStates.push(readState());
      return run(sql, ...args);
    });
    let stateAtJobStart;
    const startJobs = vi.fn(async () => { stateAtJobStart = readState(); });
    expect(finishUpgradeHandoff(startJobs)).toBeUndefined();
    finishUpgradeHandoff(startJobs);
    expect(vi.getTimerCount()).toBe(2); // Checkpoint and updater poll.
    vi.advanceTimersByTime(100);
    expect(startJobs).not.toHaveBeenCalled();
    expect(db.all(usageSql)).toEqual(before.usage);
    expect(readState()).toEqual(before);
    expect(existsSync(mitmLog)).toBe(true);

    setUpdateStatus("done");
    vi.advanceTimersByTime(100);
    expect(globalThis.__proxyRouteHandoff).toBeUndefined();
    expect(startJobs).toHaveBeenCalledTimes(1);
    expect(maintenanceStates).toHaveLength(1);
    expectCandidateSchema(maintenanceStates[0]);
    expect(maintenanceStates[0].usage).toEqual(before.usage);
    expectCandidateSchema(stateAtJobStart);
    expect(stateAtJobStart.versions.appVersion).not.toBe(oldVersion);
    expect(stateAtJobStart.prices).toEqual(before.prices);
    expect(stateAtJobStart.usage).toEqual(retainedUsage);
    expect(existsSync(mitmLog)).toBe(false);
    expect(vi.getTimerCount()).toBe(2); // Checkpoint and retention.

    db.close();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(LOG_RETENTION_INTERVAL_MS);
    expect(startJobs).toHaveBeenCalledTimes(1);
    expect(maintenanceStates).toHaveLength(1);
    expect(readState()).toEqual(stateAtJobStart);
  });

  it("rolls back schema 18, preserves usage and custom prices, and leaves jobs stopped on rejection", async () => {
    await seedDatabase(18);
    const before = readState();
    setUpdateStatus("installing");
    useFakeTimers();
    const db = await openAdapter();
    const { finishUpgradeHandoff } = await import("@/lib/db/upgradeHandoff.js");
    const startJobs = vi.fn(async () => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {});

    finishUpgradeHandoff(startJobs);
    expect(db.all(tablesSql).map(({ name }) => name)).toEqual(tariffTables);
    expect(readState()).toEqual(before);
    setUpdateStatus("rolled_back", oldVersion);
    vi.advanceTimersByTime(100);

    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(startJobs).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(() => db.all(tablesSql)).toThrow();
    expect(readState()).toEqual(before);
    expect(existsSync(mitmLog)).toBe(true);
    expect(reader.prepare("PRAGMA integrity_check").get().integrity_check).toBe("ok");
  });

  it.each([false, true])("discards the migration when closed before approval (poll started: %s)", async polling => {
    await seedDatabase(18);
    const before = readState();
    setUpdateStatus("installing");
    useFakeTimers();
    const db = await openAdapter();
    const { finishUpgradeHandoff } = await import("@/lib/db/upgradeHandoff.js");
    const startJobs = vi.fn(async () => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {});
    if (polling) finishUpgradeHandoff(startJobs);
    expect(vi.getTimerCount()).toBe(polling ? 2 : 1);

    db.close();
    setUpdateStatus("done");
    finishUpgradeHandoff(startJobs);
    vi.advanceTimersByTime(100);

    expect(vi.getTimerCount()).toBe(0);
    expect(startJobs).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
    expect(readState()).toEqual(before);
    expect(existsSync(mitmLog)).toBe(true);
  });

  it.each([
    { label: "manual upgrade", schema: 18, version: null },
    { label: "unrelated updater status", schema: 18, version: oldVersion },
    { label: "already current database", schema: 19, version: pkg.version },
  ])("starts immediately for $label", async ({ schema, version }) => {
    await seedDatabase(schema);
    if (version) setUpdateStatus("installing", version);
    useFakeTimers();
    const db = await openAdapter();
    expect(globalThis.__proxyRouteHandoff).toBeUndefined();
    expectCandidateSchema(readState());
    expect(readState().usage).toEqual(retainedUsage);
    expect(existsSync(mitmLog)).toBe(false);
    expect(vi.getTimerCount()).toBe(2);

    const { finishUpgradeHandoff } = await import("@/lib/db/upgradeHandoff.js");
    const startJobs = vi.fn(async () => {});
    await finishUpgradeHandoff(startJobs);
    expect(startJobs).toHaveBeenCalledTimes(1);

    insertExpiredUsage(db);
    vi.advanceTimersByTime(LOG_RETENTION_INTERVAL_MS - 1);
    expect(readState().usage).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(readState().usage).toEqual(retainedUsage);
    db.close();
    expect(vi.getTimerCount()).toBe(0);
  });
});
