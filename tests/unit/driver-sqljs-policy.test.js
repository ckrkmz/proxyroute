import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
  pkg: { version: "1.2.4" },
  sqljs: vi.fn(() => ({ driver: "sql.js", close: vi.fn() })),
  native: vi.fn(() => null),
}));

vi.mock("../../package.json", () => ({ default: fixtures.pkg }));
vi.mock("@/lib/db/paths.js", () => ({ ensureDirs: vi.fn(), DATA_FILE: "/not-used.sqlite", DATA_DIR: "/not-used" }));
vi.mock("@/lib/db/adapters/betterSqliteAdapter.js", () => ({ createBetterSqliteAdapter: fixtures.native }));
vi.mock("@/lib/db/adapters/bunSqliteAdapter.js", () => ({ createBunSqliteAdapter: fixtures.native }));
vi.mock("@/lib/db/adapters/nodeSqliteAdapter.js", () => ({ createNodeSqliteAdapter: fixtures.native }));
vi.mock("@/lib/db/adapters/sqljsAdapter.js", () => ({ createSqlJsAdapter: fixtures.sqljs }));
vi.mock("@/lib/db/logRetention.js", () => ({ startLogMaintenance: vi.fn() }));
vi.mock("@/lib/db/migrate.js", () => ({ runMigrationOnce: vi.fn() }));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  delete global._dbAdapter;
  fixtures.pkg.version = "1.2.4";
  vi.stubEnv("ALLOW_SQLJS", undefined);
});
afterEach(() => {
  global._dbAdapter?.instance?.close();
  delete global._dbAdapter;
  vi.unstubAllEnvs();
});

const getAdapter = async () => (await import("@/lib/db/driver.js")).getAdapter();

it.each([undefined, "0", "true"])("fails fast without the exact opt-in (%s)", async value => {
  vi.stubEnv("ALLOW_SQLJS", value);
  await expect(getAdapter()).rejects.toMatchObject({
    code: "ERR_GATEWAY_DB_STARTUP",
    message: expect.stringMatching(/better-sqlite3, node:sqlite \(Node >= 22\.13 or >= 23\.4\), or bun:sqlite/),
  });
  expect(fixtures.sqljs).not.toHaveBeenCalled();
});

it("permits sql.js fallback with ALLOW_SQLJS=1", async () => {
  vi.stubEnv("ALLOW_SQLJS", "1");
  expect((await getAdapter()).driver).toBe("sql.js");
  expect(fixtures.sqljs).toHaveBeenCalledOnce();
});
