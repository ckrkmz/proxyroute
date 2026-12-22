import { AUDIT_RETENTION_KEY, auditRetention, validAuditRetention } from "../logRetention.js";

async function auditDatabase() {
  const { getAdapter } = await import("../driver.js");
  return getAdapter();
}

export const createAuditRow = row => ({ timestamp: new Date().toISOString(), ...row });

const columns = ["timestamp", "actorRole", "actor", "actorId", "action", "target", "result", "ip", "detail"];
const values = row => columns.map(name => name === "detail" ? JSON.stringify(row.detail) : row[name] ?? null);

export function writeAuditEntry(db, row) {
  return db.run(`INSERT INTO auditLog(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`, values(row)).lastInsertRowid;
}

export async function insertAuditEntry(row) {
  return writeAuditEntry(await auditDatabase(), row);
}

// Only an entry still waiting for its outcome can change; a finished one is never rewritten.
export async function completeAuditEntry(id, row) {
  const db = await auditDatabase();
  const { changes } = db.run(`UPDATE auditLog SET ${columns.map(name => name + "=?").join(",")} WHERE id=? AND result='started'`,
    [...values(row), id]);
  if (!changes) writeAuditEntry(db, row);
}

export async function listAuditEntries({ startDate, endDate, action, actor, page, pageSize }) {
  const where = [], args = [];
  if (startDate) { where.push("timestamp >= ?"); args.push(startDate); }
  if (endDate) { where.push("timestamp <= ?"); args.push(endDate); }
  if (action) { where.push("action = ?"); args.push(action); }
  if (actor) { where.push("(instr(lower(actor), lower(?)) > 0 OR actorId = ?)"); args.push(actor, actor); }
  const filter = where.length ? " WHERE " + where.join(" AND ") : "";
  const db = await auditDatabase();
  return db.all("SELECT * FROM auditLog" + filter + " ORDER BY timestamp DESC,id DESC LIMIT ? OFFSET ?",
    [...args, pageSize + 1, (page - 1) * pageSize]);
}

export async function getAuditRetention() {
  return auditRetention(await auditDatabase());
}

export async function setAuditRetention(days) {
  if (!validAuditRetention(days)) throw new RangeError("Invalid audit retention");
  (await auditDatabase()).run("INSERT OR REPLACE INTO _meta(key,value) VALUES(?,?)", [AUDIT_RETENTION_KEY, String(days)]);
}
