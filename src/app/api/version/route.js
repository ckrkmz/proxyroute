import { compareVersions, fetchLatestReleaseVersion, isUpdaterInstalled } from "@/lib/releaseUpdate";
import pkg from "../../../../package.json" with { type: "json" };

const VERSION_CACHE_TTL_MS = 5 * 60_000;
const RETRY_MS = 60_000;

// Survive hot reload; one cache per process
const versionCache = (global.__releaseVersionCache ??= { value: null, nextCheck: 0 });

async function getLatestVersionCached() {
  if (Date.now() < versionCache.nextCheck) return versionCache.value;
  // Desktop, mobile and other tabs share one GitHub request. A temporary
  // outage must not erase a release that was already discovered.
  if (!versionCache.pending) {
    versionCache.pending = fetchLatestReleaseVersion()
      .catch(() => null)
      .then(latest => {
        if (latest) versionCache.value = latest;
        versionCache.nextCheck = Date.now() + (latest ? VERSION_CACHE_TTL_MS : RETRY_MS);
        return versionCache.value;
      })
      .finally(() => { versionCache.pending = null; });
  }
  return versionCache.pending;
}

export async function GET() {
  const currentVersion = pkg.version;
  // Updates come from this project's GitHub releases only.
  const latestVersion = await getLatestVersionCached();
  const hasUpdate = latestVersion ? compareVersions(latestVersion, currentVersion) > 0 : false;
  return Response.json({
    currentVersion,
    latestVersion,
    hasUpdate,
    managedUpdate: false,
    updateMode: isUpdaterInstalled() ? "release" : "release-manual",
  }, { headers: { "Cache-Control": "no-store" } });
}
