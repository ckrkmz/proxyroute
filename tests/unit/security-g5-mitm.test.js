import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import loader from "../../src/mitm/verifiedServer.js";

it("executes a verified snapshot and resolves relative modules from the installation", () => {
  const dir = mkdtempSync(join(tmpdir(), "mitm-snapshot-"));
  try {
    const runtime = join(dir, "cache.js");
    const entry = join(dir, "server.js");
    writeFileSync(join(dir, "fixture.cjs"), 'exports.message = "verified fixture";');
    const trusted = Buffer.from('console.log(require("./fixture.cjs").message);');
    const args = loader.verifiedServerArgs(runtime, entry, trusted);
    writeFileSync(runtime, trusted);
    const valid = spawnSync(process.execPath, args, { encoding: "utf8" });
    expect(valid.status).toBe(0);
    expect(valid.stdout.trim()).toBe("verified fixture");

    writeFileSync(runtime, Buffer.alloc(trusted.length, " "));
    const invalid = spawnSync(process.execPath, args, { encoding: "utf8" });
    expect(invalid.status).not.toBe(0);
    expect(invalid.stdout).toBe("");
    expect(invalid.stderr).toContain("MITM server could not be verified");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
