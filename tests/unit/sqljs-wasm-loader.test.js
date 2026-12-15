import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("loadSqlJs", () => {
  it("loads sql.js from the app's node_modules with the wasm bytes", async () => {
    vi.spyOn(process, "cwd").mockReturnValue(path.resolve(__dirname, "../.."));
    const { loadSqlJs } = await import("../../src/lib/db/helpers/sqlJs.js");
    const { Database } = await loadSqlJs();
    const db = new Database();
    expect(db.exec("SELECT 1 AS one")[0].values).toEqual([[1]]);
    db.close();
  });

  it("rejects with a catchable error when the wasm cannot be found", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sqljs-missing-"));
    const pkg = path.join(root, "node_modules", "sql.js");
    fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "sql.js", main: "dist/sql-wasm.js" }));
    fs.writeFileSync(path.join(pkg, "dist", "sql-wasm.js"), "module.exports = {};");
    vi.spyOn(process, "cwd").mockReturnValue(root);
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const { loadSqlJs } = await import("../../src/lib/db/helpers/sqlJs.js");
      await expect(loadSqlJs()).rejects.toMatchObject({ code: "ENOENT" });
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
