import fs from "node:fs";
import fsAsync from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { proxy } from "@/dashboardGuard";
import { GET } from "@/app/api/settings/database/disk-space/route";
import { DATA_DIR, DATA_FILE } from "@/lib/db/paths";
import { getDiskSpace } from "@/lib/diskSpace";

vi.mock("@/lib/db/paths", () => {
  const dir = fs.mkdtempSync(join(tmpdir(), "proxyroute-disk-space-"));
  return { DATA_DIR: dir, DATA_FILE: join(dir, "data.sqlite") };
});
vi.mock("@/lib/localDb", () => ({ getSettings: async () => ({ requireLogin: false }) }));
vi.mock("@/lib/auth/dashboardSession", () => ({
  getDashboardAuthSession: async token => (token === "admin" || token === "viewer" ? { role: token } : null),
}));

const MIB = 1024 ** 2;
const path = "/api/settings/database/disk-space";
const request = token => new NextRequest(`http://localhost${path}`, {
  headers: { host: "localhost", ...(token && { Cookie: `auth_token=${token}` }) },
});
let statfs;

beforeEach(() => { statfs = vi.spyOn(fsAsync, "statfs"); });
afterEach(() => {
  statfs.mockRestore();
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(DATA_FILE + suffix, { force: true });
});
afterAll(() => fs.rmSync(DATA_DIR, { recursive: true, force: true }));

describe("disk space", () => {
  it.each([
    [20_000, 3000, "ok"], // exactly 15%
    [20_000, 2999, "warn"],
    [60_000, 3000, "warn"], // exactly 5%; percentage warning only
    [60_000, 2999, "critical"],
    [4000, 2048, "ok"], // exactly 2 GiB
    [4000, 2047, "warn"],
    [2000, 512, "warn"], // exactly 512 MiB
    [2000, 511, "critical"],
    [2000, 0, "critical"],
  ])("classifies %i MiB total and %i MiB available as %s", async (blocks, bavail, level) => {
    statfs.mockResolvedValue({ blocks, bavail, bfree: blocks, bsize: MIB });
    expect(await getDiskSpace()).toEqual({ freeBytes: bavail * MIB, totalBytes: blocks * MIB, dbBytes: 0, level });
    expect(statfs).toHaveBeenCalledWith(DATA_DIR);
  });

  it("counts the main database, WAL and shared-memory files independently", async () => {
    statfs.mockResolvedValue({ blocks: 10_000, bavail: 3000, bsize: MIB });
    for (const [suffix, size] of [["", 34], ["-wal", 55], ["-shm", 89]]) {
      fs.writeFileSync(DATA_FILE + suffix, Buffer.alloc(size));
    }
    expect((await getDiskSpace()).dbBytes).toBe(178);
    fs.unlinkSync(DATA_FILE + "-wal");
    expect((await getDiskSpace()).dbBytes).toBe(123);
  });

  it.each([[undefined, 401], ["viewer", 403]])("denies %s even with dashboard login disabled", async (token, status) => {
    const req = request(token);
    expect((await proxy(req)).status).toBe(status);
    expect((await GET(req)).status).toBe(status);
    expect(statfs).not.toHaveBeenCalled();
  });

  it("returns only usage metrics to the administrator and hides filesystem errors", async () => {
    statfs.mockResolvedValueOnce({ blocks: 4000, bavail: 600, bsize: MIB });
    expect((await proxy(request("admin"))).status).toBe(200);
    const res = await GET(request("admin"));
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({ freeBytes: 600 * MIB, totalBytes: 4000 * MIB, dbBytes: 0, level: "warn" });

    statfs.mockRejectedValueOnce(new Error(`permission denied: ${DATA_DIR}`));
    const failure = await GET(request("admin"));
    expect(failure.status).toBe(503);
    expect(await failure.json()).toEqual({ error: "Disk space information unavailable" });
  });
});
