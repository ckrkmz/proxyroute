import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fsPromises from "fs/promises";
import * as childProcess from "child_process";

// Importing the route opens the app database: keep it out of the real (and mocked) home.
vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "proxyroute-cursor-import-"));
});

vi.mock("next/server", () => ({
  NextResponse: {
    json: vi.fn((body, init) => ({
      status: init?.status || 200,
      body,
      json: async () => body,
    })),
  },
}));

vi.mock("os", async (importOriginal) => {
  const actual = await importOriginal();
  const homedir = vi.fn(() => "/mock/home");
  return { ...actual, default: { ...actual.default, homedir }, homedir };
});

vi.mock("fs/promises", () => ({
  access: vi.fn(),
  constants: { R_OK: 4 },
}));

// The route reads the Cursor database with better-sqlite3 when its native
// binding loads, else with the sqlite3 CLI. Fail the native path so every case
// runs through the CLI, which is mockable here.
vi.mock("better-sqlite3", () => ({
  default: class {
    constructor() {
      throw new Error("native binding unavailable");
    }
  },
}));

vi.mock("child_process", () => ({ execFile: vi.fn() }));

const MAC_DB = "/mock/home/Library/Application Support/Cursor/User/globalStorage/state.vscdb";

/** Answer sqlite3 CLI queries from a key → value table; other commands fail. */
function cliRows(rows) {
  vi.mocked(childProcess.execFile).mockImplementation((cmd, args, _opts, cb) => {
    if (cmd !== "sqlite3") return cb(new Error(`${cmd} not found`));
    const key = /key='([^']+)'/.exec(args[1])?.[1];
    cb(null, { stdout: rows[key] ? `${rows[key]}\n` : "" });
  });
}

let GET;

describe("GET /api/oauth/cursor/auto-import", () => {
  const originalPlatform = process.platform;

  beforeEach(async () => {
    vi.clearAllMocks();
    Object.defineProperty(process, "platform", { value: "darwin", writable: true });
    ({ GET } = await import("../../src/app/api/oauth/cursor/auto-import/route.js"));
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform, writable: true });
  });

  it("lists the checked locations when no Cursor database is readable", async () => {
    vi.mocked(fsPromises.access).mockRejectedValue(new Error("ENOENT"));

    const response = await GET();

    expect(response.body.found).toBe(false);
    expect(response.body.error).toContain("Cursor database not found. Checked locations:");
    expect(response.body.error).toContain(MAC_DB);
  });

  it("extracts the access token and machine id", async () => {
    vi.mocked(fsPromises.access).mockResolvedValue();
    cliRows({ "cursorAuth/accessToken": "test-token", "storage.serviceMachineId": "test-machine-id" });

    const response = await GET();

    expect(response.body).toEqual({ found: true, accessToken: "test-token", machineId: "test-machine-id" });
    expect(childProcess.execFile.mock.calls[0][1][0]).toBe(MAC_DB);
  });

  it("unwraps JSON-encoded values and falls back to later keys", async () => {
    vi.mocked(fsPromises.access).mockResolvedValue();
    cliRows({ "cursorAuth/token": '"json-token"', "telemetry.machineId": '"json-machine-id"' });

    const response = await GET();

    expect(response.body).toEqual({ found: true, accessToken: "json-token", machineId: "json-machine-id" });
  });

  it("asks for manual entry when the database has no tokens", async () => {
    vi.mocked(fsPromises.access).mockResolvedValue();
    cliRows({});

    const response = await GET();

    expect(response.body).toEqual({ found: false, windowsManual: true, dbPath: MAC_DB });
  });

  it("skips leftover Linux config when Cursor itself is not installed", async () => {
    Object.defineProperty(process, "platform", { value: "linux", writable: true });
    vi.mocked(fsPromises.access).mockImplementation(async (path) => {
      if (path.endsWith("cursor.desktop")) throw new Error("ENOENT");
    });
    cliRows({ "cursorAuth/accessToken": "t", "storage.serviceMachineId": "m" });

    const response = await GET();

    expect(response.body.found).toBe(false);
    expect(response.body.error).toContain("does not appear to be installed");
  });
});
