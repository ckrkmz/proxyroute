import { describe, expect, it, vi } from "vitest";
import { isCommunityScriptsInstall } from "@/lib/managedInstall";
const effects = vi.hoisted(() => ({ killAppProcesses: vi.fn(), spawnUpdaterAndExit: vi.fn() }));
vi.mock("@/lib/appUpdater", () => effects);
const release = vi.hoisted(() => ({ installed: false, requestUpdate: vi.fn() }));
vi.mock("@/lib/releaseUpdate", async (importOriginal) => ({
  ...(await importOriginal()),
  isUpdaterInstalled: () => release.installed,
  requestUpdate: release.requestUpdate,
}));
vi.mock("@/lib/observability/audit.js", () => ({ audit: vi.fn(), beginAudit: async () => ({}), finishAudit: async () => {} }));
import { POST as update } from "@/app/api/version/update/route";
import { POST as shutdown } from "@/app/api/version/shutdown/route";

describe("managed Community Scripts installation", () => {
  it("recognizes the installed layout without treating every systemd service as managed", () => {
    const env = { DATA_DIR: "/opt/proxyroute_data" };
    expect(isCommunityScriptsInstall(env, () => true)).toBe(true);
    expect(isCommunityScriptsInstall(env, p => p === "/usr/bin/update")).toBe(false);
    expect(isCommunityScriptsInstall({ DATA_DIR: "/srv/other" }, () => true)).toBe(false);
  });
  it("refuses manual shutdown and routes updates to the release updater", async () => {
    vi.stubEnv("PROXYROUTE_INSTALL_TYPE", "community-scripts");
    vi.useFakeTimers();
    try {
      const down = await shutdown();
      expect(down.status).toBe(409);
      expect((await down.json()).code).toBe("managed_install");

      release.installed = false;
      const missing = await update();
      expect(missing.status).toBe(409);
      expect((await missing.json()).code).toBe("updater_missing");
      expect(release.requestUpdate).not.toHaveBeenCalled();

      release.installed = true;
      const queued = await update();
      expect(queued.status).toBe(202);
      expect(release.requestUpdate).toHaveBeenCalledTimes(1);

      expect(effects.killAppProcesses).not.toHaveBeenCalled();
      expect(effects.spawnUpdaterAndExit).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally { release.installed = false; vi.unstubAllEnvs(); vi.useRealTimers(); }
  });
});
