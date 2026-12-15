import { getAdapter } from "../driver.js";

const nowSec = () => Math.floor(Date.now() / 1000);

// Signed-out dashboard sessions stay listed until their JWT would expire anyway.
export async function revokeDashboardSessionId(jti, expiresAt) {
  if (typeof jti !== "string" || !jti || !Number.isFinite(expiresAt)) return;
  const db = await getAdapter();
  db.run("DELETE FROM revokedSessions WHERE expiresAt <= ?", [nowSec()]);
  if (expiresAt <= nowSec()) return;
  db.run("INSERT INTO revokedSessions (jti, expiresAt) VALUES (?, ?) ON CONFLICT (jti) DO NOTHING", [jti, Math.floor(expiresAt)]);
}

export async function isDashboardSessionRevoked(jti) {
  if (typeof jti !== "string" || !jti) return false;
  const db = await getAdapter();
  return Boolean(db.get("SELECT 1 AS hit FROM revokedSessions WHERE jti = ? AND expiresAt > ?", [jti, nowSec()]));
}
