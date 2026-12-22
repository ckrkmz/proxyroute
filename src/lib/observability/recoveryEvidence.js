import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";

// Advisory evidence only: the service account also has access to the data directory.
async function readMarker(directory, name, now) {
  let file;
  try {
    file = await open(path.join(directory, name), constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 512 || stat.mtimeMs > now + 60000) return null;
    const bytes = Buffer.alloc(513);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size) return null;
    const { status, keys } = JSON.parse(bytes.toString("utf8", 0, bytesRead));
    if (status !== "ok" && status !== "failed") return null;
    return { status, at: Math.trunc(stat.mtimeMs), ...(["saved", "missing"].includes(keys) && { keys }) };
  } catch { return null; }
  finally { await file?.close(); }
}

export async function recoveryEvidence(directory, now = Date.now()) {
  const [backup, verification, drill] = await Promise.all([
    readMarker(directory, "backup-status.json", now),
    readMarker(directory, "backup-verification.json", now),
    readMarker(directory, "recovery-drill.json", now),
  ]);
  const hours = Number(process.env.PROXYROUTE_BACKUP_MAX_HOURS);
  const maxHours = Number.isSafeInteger(hours) && hours > 0 && hours <= 8760 ? hours : 168;
  const overdue = backup ? now - backup.at > maxHours * 3600000 : null;
  return { backup, verification, drill, maxHours, overdue };
}
