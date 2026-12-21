import { getAdapter } from "../db/driver.js";

const initialized = new WeakSet();
async function store() {
  const db = await getAdapter();
  if (!initialized.has(db)) {
    // Authentication owns this ephemeral table. Configuration exports do not include it.
    db.exec(`CREATE TABLE IF NOT EXISTS dashboardSessions (
      id TEXT PRIMARY KEY,
      issuedAt INTEGER NOT NULL,
      expiresAt INTEGER NOT NULL,
      lastActiveAt INTEGER NOT NULL,
      idleExpiresAt INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS dashboardSessions_expires ON dashboardSessions(expiresAt);
    CREATE INDEX IF NOT EXISTS dashboardSessions_idleExpires ON dashboardSessions(idleExpiresAt);`);
    initialized.add(db);
  }
  return db;
}

export async function registerSession(id, now, policy) {
  const db = await store();
  db.run("DELETE FROM dashboardSessions WHERE expiresAt <= ? OR idleExpiresAt <= ?", [now, now]);
  db.run("INSERT INTO dashboardSessions VALUES (?, ?, ?, ?, ?)",
    [id, now, now + policy.absoluteSeconds, now, now + policy.idleSeconds]);
}

const liveWhere = "id = ? AND expiresAt > ? AND idleExpiresAt > ? AND issuedAt > ? AND lastActiveAt > ?";
const liveParams = (id, now, policy) => [id, now, now, now - policy.absoluteSeconds, now - policy.idleSeconds];

export async function isLiveSession(id, now, policy) {
  return Boolean((await store()).get(`SELECT 1 FROM dashboardSessions WHERE ${liveWhere}`, liveParams(id, now, policy)));
}

export async function touchSession(id, now, policy) {
  const db = await store();
  // An expired or revoked session cannot be recreated, even by another request racing logout.
  return Boolean(db.run(`UPDATE dashboardSessions
    SET lastActiveAt = MAX(lastActiveAt, ?), idleExpiresAt = MAX(lastActiveAt, ?) + ?
    WHERE ${liveWhere}`, [now, now, policy.idleSeconds, ...liveParams(id, now, policy)]).changes);
}

export async function removeSession(id) {
  return Boolean((await store()).run("DELETE FROM dashboardSessions WHERE id = ?", [id]).changes);
}
