import os from "node:os";
import path from "node:path";

const APP_NAME = "proxyroute";

export function defaultDataDir() {
  if (process.platform === "win32") {
    return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), APP_NAME);
  }
  return path.join(os.homedir(), `.${APP_NAME}`);
}

export function configuredDataDir() {
  const dir = process.env.DATA_DIR;
  // A Linux config may be left in the environment on Windows.
  return dir && !(process.platform === "win32" && dir.startsWith("/")) ? dir : null;
}
