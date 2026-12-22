// Optional copy of every completed audit event as one JSON line on stdout, for journald,
// Docker logging drivers and SIEM agents. Local administrators cannot edit the collector's copy.
export const auditStreamEnabled = (env = process.env) => env.AUDIT_LOG_STDOUT === "true";

export function streamAuditEntry({ timestamp, actorRole, actor, actorId, action, target, result, ip, detail }) {
  if (!auditStreamEnabled()) return;
  try {
    // Bypass console capture: its redaction and dashboard buffer are for diagnostics.
    process.stdout.write(JSON.stringify({ type: "proxyroute.audit", timestamp, actorRole, actor, actorId, action, target, result, ip, detail }) + "\n");
  } catch { console.warn("[audit] Event could not be streamed:", action); }
}
