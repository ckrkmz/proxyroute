export const severity = Object.freeze({
  "backup.overdue": "warning", "backup.verification": "critical", "backup.drill": "critical",
  "security.export": "warning", "security.import": "critical", "security.rotate": "warning", "security.capture": "critical",
  "security.reveal": "warning",
  "security.failed_logins": "critical", "security.2fa.disable": "critical",
  "security.2fa.recovery": "warning", "security.policy": "warning",
  "key.quota.80": "warning", "key.quota.100": "critical", "key.expiring": "warning",
  "provider.unavailable": "critical", "provider.needs_reauth": "critical",
  "errors.high": "critical", "health.failed": "critical", "disk.critical": "critical", "backup.failed": "critical",
});
export const EVENT_TYPES = Object.keys(severity);
export const eventLabels = {
  "backup.overdue": "Full backup overdue", "backup.verification": "Archive verification failed",
  "backup.drill": "Recovery drill failed", "security.export": "Encrypted configuration exported",
  "security.import": "Configuration restored", "security.rotate": "Gateway key rotated",
  "security.capture": "Request body capture enabled",
  "security.reveal": "Gateway key revealed",
  "security.failed_logins": "5 or more failed administrator checks in 10 minutes",
  "security.2fa.disable": "Two-step verification disabled",
  "security.2fa.recovery": "Recovery code used", "security.policy": "Public API policy changed",
  "model.discovery": "Model discovery",
  "key.quota.80": "Key quota at 80%", "key.quota.100": "Key quota exhausted", "key.expiring": "Key expires within 72 hours",
  "provider.unavailable": "Provider unavailable for 15 minutes", "provider.needs_reauth": "Provider sign-in required",
  "errors.high": "High request error rate", "health.failed": "Gateway health check failed",
  "disk.critical": "Data disk at 90%", "backup.failed": "Backup failed",
};
