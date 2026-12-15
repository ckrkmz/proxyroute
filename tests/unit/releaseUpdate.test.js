import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compareVersions, readUpdateStatus, requestUpdate } from "@/lib/releaseUpdate";

describe("release update", () => {
  it("orders versions numerically", () => {
    expect(compareVersions("1.0.10", "1.0.9")).toBe(1);
    expect(compareVersions("1.0.9", "1.0.10")).toBe(-1);
    expect(compareVersions("1.1.0", "1.0.20")).toBe(1);
    expect(compareVersions("2.0.0", "1.9.9")).toBe(1);
    expect(compareVersions("1.0.20", "1.0.20")).toBe(0);
  });

  it("ranks a release above its prerelease", () => {
    expect(compareVersions("1.0.0", "1.0.0-rc.2")).toBe(1);
    expect(compareVersions("1.0.0-rc.10", "1.0.0-rc.9")).toBe(1);
  });

  it("writes a request and reads only well-formed status", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-update-"));
    requestUpdate(dir);
    expect(fs.existsSync(path.join(dir, "update-request"))).toBe(true);
    expect(readUpdateStatus(dir)).toBeNull();
    fs.writeFileSync(path.join(dir, "update-status.json"), JSON.stringify({ state: "pwned", version: "1.0.0" }));
    expect(readUpdateStatus(dir)).toBeNull();
    fs.writeFileSync(path.join(dir, "update-status.json"),
      JSON.stringify({ state: "installing", version: "0.5.21", message: "Installing", at: "2026-12-03T10:00:00Z" }));
    expect(readUpdateStatus(dir)).toMatchObject({ state: "installing", version: "0.5.21" });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
