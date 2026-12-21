# Data protection and diagnostic retention

ProxyRoute forwards request content to the selected provider as part of inference. Provider copies, response caches outside ProxyRoute, and client-side logs follow the policies of those systems. The local settings below control diagnostic storage in ProxyRoute.

## Local data inventory

| Destination | What it can contain | Lifecycle |
| --- | --- | --- |
| SQLite `usageHistory` and `usageDaily` | Request times and IDs, provider and model, connection identifiers, gateway key fingerprints, token counts, timing, cost and usage totals. | `auditRetentionDays`, 90 days by default. Lifetime counters, quotas and budget reservations have separate accounting lifecycles. |
| SQLite `requestDetails` | Request ID, timestamp, provider, model, connection ID, status, error category and numeric token and latency data. The ordinary details API returns only that metadata and body redaction markers. | `auditRetentionDays` and the request detail row cap (200 by default). |
| SQLite `requestDetails` debug fields | A privileged debug window can capture redacted client and provider requests and responses. Prompt text and tool arguments may still contain personal or confidential data. | Capture is off by default. An authorized window lasts 1–1440 minutes; the writer rechecks authorization and stores a body expiry 24 hours after the window ends. Stopping or replacing an active window adjusts the prior bodies’ expiry. |
| SQLite `auditLog` | Action, result, sanitized actor and target, verified peer address when available, and limited event metadata such as settings field names. | `auditRetentionDays`. Audit records are separate from configuration exports. |
| Process console and dashboard console stream | Operational messages and error diagnostics. The server applies credential redaction before sending captured console lines to the original console and dashboard. | Dashboard buffer holds the most recent 200 lines per process and can be cleared; clearing also cancels unsent dashboard log batches. Terminal, journal, container or hosted collectors have their own rotation and retention. |
| `DATA_DIR/logs/mitm/` | Development MITM diagnostics: method, sanitized target and host, selected content headers, status and wire body byte counts. Names use random IDs. Request and response bodies are omitted. | SQLite startup and periodic maintenance remove recognized legacy dumps and new diagnostics over 24 hours old. MITM startup also clears recognized dumps. Disk pressure at the critical threshold clears current MITM files early. |
| Other local data | SQLite settings and credential records, account metadata, access policies, authentication material, and operational files such as updater progress and rotated PXPipe statistics. | Manage credentials and application state separately. The inference log cleanup does not delete configuration, updater files, or PXPipe statistics. |
| Backups, exports and historical artifacts | Full backups, old SQLite pages and sidecars, obsolete on-disk debug artifacts, and third-party copies may retain data that no longer appears in the app. | Restrict access and apply an operator-managed expiration policy. See [operations](../OPERATIONS.md) for backup and restore procedures. |

`LOG_RETENTION_MAX_DAYS` caps the configured SQLite retention. Accepted values are 1–3650; invalid values fall back to 90. Raising the ceiling leaves the default at 90; a lower ceiling also lowers the effective default. Maintenance runs at database startup and every minute in bounded batches. It removes expired or unauthorized request payload fields, including bodies with missing or invalid expiry, and removes captured bodies early at critical disk pressure. An already captured, valid window from an earlier release still follows its stored expiry.

## What gets scrubbed

The shared log sanitizer handles credential fields in structured records, header pairs, headers, JSON-encoded arguments, and error messages, stacks and causes. It also masks recognizable inline secrets and strips userinfo, queries and fragments from URL diagnostics. It preserves ordinary model labels, paths, status codes, and token counts. Captured debug bodies pass through this sanitizer before truncation; the Responses transformer and the SSE request logger have no independent file body capture.

Redaction is best effort: unlabeled credentials, plain text or fragments in verbose logging, and personal data can remain. Review logs before sharing. Existing system journals, backups, and historical `logs/responses_*` folders outside the managed MITM directory require separate handling. Row removal and file deletion are logical cleanup, not forensic erasure. See [log privacy](log-privacy.md) for the debug API and disk-space thresholds.
