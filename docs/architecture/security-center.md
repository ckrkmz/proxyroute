# Security Center and 1.1.6 upgrade checklist

**Before upgrading:** verify a full encrypted backup and access to the separate
provider keys. Keep a local administrator or SSH path open. The dashboard
requires HTTPS through a trusted reverse proxy or a verified loopback connection.
For managed Linux, forward the dashboard port over SSH and open localhost.
Sign in again after the upgrade. Old cookies have no live server-side record.

Replace `ALLOW_PRIVATE_PROVIDER_URLS=true` with exact exceptions such as
`PROXYROUTE_PRIVATE_PROVIDER_ORIGINS=http://127.0.0.1:11434` and, separately,
`PROXYROUTE_PRIVATE_PROXY_ORIGINS=http://127.0.0.1:7890` **before** restarting.
Use the actual scheme, host and port, without secrets or paths. Review HTTP
providers, SOCKS and relay configurations against the [outbound rules](outbound-url-policy.md).
Do not add a private exception for a public provider. Fixed local provider
defaults remain available. Existing installations use the normal signed updater.
Run the verified installer with `--upgrade` to refresh host helpers and eligible
stock units. Review custom units separately. See [deployment](deployment-hardening.md).

## Checks and operator actions

Open **Profile > Security > Security Center** as an administrator. Run checks
after changes. The local overview returns counts, categories and times. A
metadata check validates the presence and format of storage fields; only a
restore exercise verifies actual recovery. No records, an unsupported permission
check or missing evidence means unverified. Check the firewall, external TLS,
actual Vault policy and broker availability independently. A configured socket
alone does not prove the broker is healthy.

Require dashboard login and gateway keys, enable MFA for password accounts
and require equivalent protection at the identity provider. Keep the public
API behind the [documented private management boundary](../INSTALL.md).
Never publish the dashboard port. New installations limit public request size,
duration, rate and concurrency, and new keys have request quotas. Installations
that were already public before these defaults keep their limits off until an
administrator [turns them on](../INSTALL.md#public-api-limits); the overview marks
them for review. Output tokens and cost stay unlimited unless the operator sets
a maximum or a key budget. Check upstream quotas, memory, CPU and file descriptors under expected
load. A private dashboard does not prevent abuse of a stolen inference key.

| Boundary | Owner and review | Evidence |
| --- | --- | --- |
| Public API and browser | Operator: verify private administration, TLS, proxy trust and MFA after every change | Overview, Nginx public API rehearsal, [sessions](dashboard-session-policy.md) |
| Role and method | Application maintainer: classify every added route at review | [Route matrix](rbac.md), CI inventory test |
| Requests and logs | Application maintainer: validate new inputs and test all sinks | [Management errors](management-http.md), [data inventory](data-protection.md) |
| Provider and proxy | Operator: authorize each origin, isolate secrets and revoke compromised credentials at issuer | [Broker](../CREDENTIAL_BROKER.md), [key rotation](key-rotation.md), connection test |
| Host and data | Operator: protect the service account, backup passphrase, signing material and key store separately | Deployment profile, independent recovery record |
| Delivery | Release maintainer: verify commit, required checks, signature, package and rollback evidence | [Supply chain](supply-chain.md) |

Review drift after each update and monthly. Record deployment, release digest,
expected and observed states, date, owner and expiry for every exception in the
operator's protected register. Review overdue exceptions immediately. Track
ASVS V1 through V9, V11, V13 and V14 against the rows above each quarter;
report controls tested, missing evidence and unclassified operations separately.
This is operational guidance, not an ASVS certification. Triage critical
dependency alerts within one day and high alerts within three days; target
fixes within 72 hours and seven days respectively. Review other alerts weekly.

## Recovery evidence

Use [backup and restore](../OPERATIONS.md#backup-and-restore) to create a
full archive, store it off-host, and restore into a separate directory.
Diagnostic update summaries are not recovery copies. Example for an existing
archive using the matching trusted helper:

```sh
sudo python3 -I scripts/ops/backup.py --verify "$archive_dir" \
  --provider-key-dir "$key_dir" --passphrase-file "$passphrase_file" \
  --report-verification --data "$data_dir"
```

The archive check writes only its outcome. A drill also requires a separate
isolated boot, login, integrity and policy checks, and a request to a mock
provider. Revoke restored sessions before opening access. Record the tested
archive digest, release, operator, start/end time, data loss interval and
outcome outside the service. Only then report the result, setting
`result` to `ok` or `failed`:

```sh
sudo python3 -I scripts/ops/backup.py --record-drill "$result" --data "$data_dir"
```

Agree on a recovery point and time with the service owner. A starting target
is at most 24 hours of lost data and 4 hours to restore. Schedule full backups
accordingly and rehearse quarterly and after key or schema changes. Set
`PROXYROUTE_BACKUP_MAX_HOURS=24` for that age target (default 168; 1-8760).
This setting does not schedule jobs. Monitor missing jobs externally.

The three files in the data directory are advisory reports, not tamper-proof
receipts. Their times are filesystem modification times. A verification or
drill may relate to an earlier archive. Missing reports do not resolve open
failures. Notification rules aggregate recent security events over ten minutes;
a resolved activity alert means the window expired, not that the action was
authorized. Investigate unexpected exports, imports, key display, rotation,
capture or authentication changes in the audit log. Revoke affected sessions
and keys, check upstream usage and follow the [incident procedure](../OPERATIONS.md).
