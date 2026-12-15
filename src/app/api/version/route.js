import { compareVersions, fetchLatestReleaseVersion, isUpdaterInstalled } from "@/lib/releaseUpdate";
import pkg from "../../../../package.json" with { type: "json" };

const VERSION_CACHE_TTL_MS = 3600000; // cache the latest-release lookup for 1h

// Survive hot reload; one cache per process
const versionCache = (global.__releaseVersionCache ??= { value: null, fetchedAt: 0 });

async function getLatestVersionCached() {
  if (versionCache.value && Date.now() - versionCache.fetchedAt < VERSION_CACHE_TTL_MS) {
    return versionCache.value;
  }
  const latest = await fetchLatestReleaseVersion();
  if (latest) {
    versionCache.value = latest;
    versionCache.fetchedAt = Date.now();
  }
  return latest;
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
  });
}
