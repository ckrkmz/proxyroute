const MIB = 1024 ** 2;

export const MIN_LOG_RETENTION_DAYS = 1;
// Default retention and default ceiling; operators can change the ceiling with LOG_RETENTION_MAX_DAYS.
export const MAX_LOG_RETENTION_DAYS = 90;
// Hard upper bound for LOG_RETENTION_MAX_DAYS (10 years).
export const LOG_RETENTION_CEILING_LIMIT_DAYS = 3650;
// The audit log is small and is evidence: it has its own, longer retention with a floor,
// so shortening usage retention cannot erase the record of who did it.
export const DEFAULT_AUDIT_RETENTION_DAYS = 365;
export const MIN_AUDIT_RETENTION_DAYS = 30;
export const LOG_RETENTION_INTERVAL_MS = 60_000;

export const DISK_SPACE_THRESHOLDS = {
  warn: { fraction: 0.15, bytes: 2048 * MIB },
  critical: { fraction: 0.05, bytes: 512 * MIB },
};
