// ProxyRoute updates from this project's GitHub releases instead of the public
// npm package. The app never installs anything itself: it drops a request file that
// the root-owned proxyroute-update.path unit turns into a run of scripts/ops/update.sh,
// which always installs the latest release after checking its sha256.
import fs from "node:fs";
import path from "node:path";
import https from "node:https";
import { DATA_DIR } from "@/lib/dataDir.js";

export const RELEASE_REPO = process.env.PROXYROUTE_UPDATE_REPO || "ckrkmz/proxyroute";
const UPDATER_PATH_UNIT = "/etc/systemd/system/proxyroute-update.path";
const REQUEST_FILE = "update-request";
const STATUS_FILE = "update-status.json";
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/;
const STATES = new Set(["checking", "downloading", "backing_up", "installing", "done", "up_to_date", "failed", "rolled_back"]);

export function isUpdaterInstalled(exists = fs.existsSync) {
  return process.platform === "linux" && exists(UPDATER_PATH_UNIT);
}

function parse(version) {
  const [core, pre = ""] = String(version).split("-", 2);
  return { core: core.split(".").map(Number), pre: pre ? pre.split(".") : [] };
}

// Semver precedence, including prerelease identifiers (rc.9 < rc.10).
export function compareVersions(a, b) {
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const d = (pa.core[i] || 0) - (pb.core[i] || 0);
    if (d) return Math.sign(d);
  }
  if (!pa.pre.length || !pb.pre.length) return Math.sign(pb.pre.length - pa.pre.length);
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny && Number(x) !== Number(y)) return Math.sign(Number(x) - Number(y));
    if (nx !== ny) return nx ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export function fetchLatestReleaseVersion() {
  return new Promise((resolve) => {
    const req = https.get(
      `https://api.github.com/repos/${RELEASE_REPO}/releases/latest`,
      { timeout: 4000, headers: { "User-Agent": "proxyroute-updater", Accept: "application/vnd.github+json" } },
      (res) => {
        let data = "";
        res.on("data", (chunk) => { if (data.length < 1_000_000) data += chunk; });
        res.on("end", () => {
          try {
            const release = JSON.parse(data);
            const version = String(release.tag_name || "").replace(/^v/, "");
            resolve(res.statusCode === 200 && !release.draft && !release.prerelease &&
              /^\d+\.\d+\.\d+$/.test(version) ? version : null);
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on("error", () => resolve(null));
    req.on("timeout", () => { req.destroy(); resolve(null); });
  });
}

// Content is irrelevant to the updater; it only marks that an admin asked.
export function requestUpdate(dataDir = DATA_DIR) {
  const file = path.join(dataDir, REQUEST_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${new Date().toISOString()}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function readUpdateStatus(dataDir = DATA_DIR) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, STATUS_FILE), "utf8"));
    if (!STATES.has(raw.state)) return null;
    return {
      state: raw.state,
      version: VERSION_RE.test(raw.version || "") ? raw.version : null,
      message: String(raw.message || "").slice(0, 200),
      at: String(raw.at || "").slice(0, 40),
    };
  } catch {
    return null;
  }
}
