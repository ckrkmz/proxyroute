import { createHash, randomUUID } from "node:crypto";
import {
  isAutoUseEnabled, normalizeAutoUseConfig, RESET_CREDIT_AUTO_USE_KEY, supportsResetCredits,
} from "../../../shared/services/resetCreditAutoUseConfig.js";

const SCOPE = "reset-credit-claims";
export const SAME_CREDIT_MS = 60_000;
const keyOf = ({ provider, id }) => JSON.stringify([provider, id]);
const digest = id => createHash("sha256").update(String(id)).digest("hex");

function read(db, key) {
  return JSON.parse(db.get("SELECT value FROM kv WHERE scope=? AND key=?", [SCOPE, key])?.value ?? "[]");
}

function save(db, key, claims) {
  db.run("UPDATE kv SET value=? WHERE scope=? AND key=?", [JSON.stringify(claims), SCOPE, key]);
}

// Acquire the SQLite writer lock before reading eligibility. FULL sync makes the
// reservation durable before an irreversible HTTP request can leave the process.
export function claimReset(db, conn, credit, requestId, now = Date.now) {
  if (!["node:sqlite", "better-sqlite3", "bun:sqlite"].includes(db.driver)) return null;
  const key = keyOf(conn);
  const previous = db.get("PRAGMA synchronous").synchronous;
  if (previous < 2) db.exec("PRAGMA synchronous=FULL");
  try {
    return db.transaction(() => {
      db.run("INSERT OR IGNORE INTO kv(scope,key,value) VALUES(?,?,'[]')", [SCOPE, key]);
      const account = db.get("SELECT provider, authType, isActive FROM providerConnections WHERE id=?", [conn.id]);
      if (!account?.isActive || account.provider !== conn.provider || account.authType !== conn.authType ||
          !supportsResetCredits(account)) return null;
      const settings = JSON.parse(db.get("SELECT data FROM settings WHERE id=1")?.data ?? "{}");
      const config = normalizeAutoUseConfig(settings[RESET_CREDIT_AUTO_USE_KEY]);
      const at = now();
      const expires = credit.expiresMs;
      if (!isAutoUseEnabled(config, conn.id) || !Number.isFinite(expires) ||
          at >= expires || at < expires - config.leadMinutes * 60_000) return null;

      const claims = read(db, key);
      const grant = credit.grantId ? digest(credit.grantId) : null;
      const matches = claims.filter(c => grant && c.grant ? c.grant === grant :
        Math.abs(c.expires - expires) <= SAME_CREDIT_MS);
      // No lease expiry: even a dead owner may have sent its request.
      if (matches.some(c => c.state !== "refused" || c.requestId === requestId)) return null;
      const owner = randomUUID();
      claims.push({ owner, requestId, grant, expires: matches[0]?.expires ?? expires, at, state: "pending" });
      save(db, key, claims);
      return { key, owner };
    });
  } finally {
    if (previous < 2) db.exec(previous === 1 ? "PRAGMA synchronous=NORMAL" : "PRAGMA synchronous=OFF");
  }
}

export function settleReset(db, { key, owner }, result) {
  return db.transaction(() => {
    db.run("UPDATE kv SET value=value WHERE scope=? AND key=?", [SCOPE, key]);
    const claims = read(db, key);
    const record = claims.find(c => c.owner === owner && c.state === "pending");
    if (!record) return false;
    record.state = result.ok ? "used" : result.refused ? "refused" : "review";
    save(db, key, claims);
    return true;
  });
}

export function pendingReset(db, conn) {
  const record = read(db, keyOf(conn)).findLast(c => c.state === "pending" || c.state === "review");
  return record ? new Date(record.at).toISOString() : null;
}
