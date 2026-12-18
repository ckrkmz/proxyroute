import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compareVersions, readUpdateStatus, requestUpdate } from "@/lib/releaseUpdate";
import * as release from "@/lib/releaseUpdate";

describe("release update", () => {
  it("refreshes the running panel's version after five minutes and tolerates an outage", async () => {
    vi.useFakeTimers();
    const lookup = vi.spyOn(release, "fetchLatestReleaseVersion")
      .mockResolvedValueOnce("1.1.1")
      .mockResolvedValueOnce("99.0.0")
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("99.0.1");
    try {
      const { GET } = await import("@/app/api/version/route.js");
      const initial = await GET();
      expect(initial.headers.get("Cache-Control")).toBe("no-store");
      expect(await initial.json()).toMatchObject({ hasUpdate: false });
      vi.advanceTimersByTime(299_999);
      await GET();
      expect(lookup).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      const responses = await Promise.all([GET(), GET()]);
      for (const response of responses)
        expect(await response.json()).toMatchObject({ latestVersion: "99.0.0", hasUpdate: true });
      expect(lookup).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(300_000);
      expect(await (await GET()).json()).toMatchObject({ latestVersion: "99.0.0", hasUpdate: true });
      await GET();
      expect(lookup).toHaveBeenCalledTimes(3);
      vi.advanceTimersByTime(60_000);
      expect(await (await GET()).json()).toMatchObject({ latestVersion: "99.0.1", hasUpdate: true });
    } finally {
      lookup.mockRestore();
      vi.useRealTimers();
      delete global.__releaseVersionCache;
    }
  });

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
