# Notifications

Notification rules, sources, scheduling, transport and storage live in `src/lib/notifications/`; persistent records use `src/lib/db/repos/notificationsRepo.js`. API handlers under `src/app/api/notifications/` manage notifications, settings, channels and mutes, including channel tests. The dashboard maintains notification state separately from inference request handling.

Notification delivery depends on configured channels and the running scheduler; do not treat it as a replacement for independent service monitoring.

## Signals

| Event family | Condition |
| --- | --- |
| `key.quota.80`, `key.quota.100` | Key quota or budget reaches a threshold |
| `key.expiring` | An active key is approaching expiry |
| `provider.unavailable`, `provider.needs_reauth` | Connection outage or credential reauthentication |
| `errors.high` | Elevated recent error rate |
| `health.failed` | Local health check fails |
| `disk.critical` | Data filesystem reaches the configured critical condition |
| `backup.failed` | Backup status indicates failure |

The scheduler evaluates events periodically, tracks open and resolved incidents, and supports time-limited mutes. A mute can suppress new notification delivery without repairing the underlying problem. The dashboard bell shows recent events; viewer and administrator capabilities differ. See `src/lib/notifications/rules.js` and `src/lib/notifications/sources.js` for actual thresholds.

## Delivery and security

Administrators can configure and test webhook and Telegram channels. Channel configuration is encrypted with the gateway key-encryption material; restore the matching database and key material together. Webhook delivery uses destination validation and does not follow redirects. Optional webhook signatures are computed over the JSON payload; secrets must not be included in tickets or shared logs.

Delivery is not a guaranteed exactly-once external alerting system. A stopped gateway cannot report its own failure; use independent monitoring for service availability.

## Console

The dashboard console filters displayed log lines by text, level and request ID. Pausing freezes the view rather than stopping collection, and clearing the view affects the current tab. Logs remain sensitive even after masking; see [log privacy](log-privacy.md).

## Threshold and scheduling details

- `key.expiring` covers the 72 hours before expiration. Quota warnings include applicable request and token or cost limits.
- `provider.unavailable` requires 15 minutes of observed unavailable or rate-limited state; reauthentication is a separate signal.
- `errors.high` defaults to at least 20 requests and a 25% error rate over 15 minutes; administrators can change the thresholds.
- `disk.critical` uses data-directory filesystem availability and triggers at 90% usage.
- Backup status is read from `DATA_DIR/backup-status.json`; an absent or unreadable file does not establish a successful backup.

A repeated open incident updates its observed state rather than producing a new incident for every evaluation. Resolution is recorded separately. Channel rate limits cover both automatic attempts and tests. Queued transitions are not a guarantee of retry after an uncertain delivery.

Webhook signatures use the `X-ProxyRoute-Signature` header with a SHA-256 HMAC of the delivered JSON bytes. The webhook transport validates DNS destinations and rejects redirects. Even the HTTP exception is not permission to target arbitrary private or metadata addresses. Channel listings do not disclose the encrypted channel configuration.
