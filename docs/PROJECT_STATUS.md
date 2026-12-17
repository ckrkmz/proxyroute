# Project status

Read the checkout version directly from [package.json](../package.json) with `npm pkg get version`. The [latest published release](https://github.com/ckrkmz/proxyroute/releases/latest) and the running installation can differ. See [architecture](ARCHITECTURE.md), [configuration](CONFIGURATION.md), [operations](OPERATIONS.md) and the [security roadmap](architecture/security-roadmap.md).

This document does not assert that any particular deployment has been upgraded, backed up, or tested. Check the running installation and perform a restore drill appropriate to the deployment. Historical test counts and host inventories are not current release guarantees.

## Implemented areas

| Area | Reference |
| --- | --- |
| SQLite persistence and migrations | `src/lib/db/`, [architecture](ARCHITECTURE.md) |
| Gateway keys, restrictions and rotation | [key connections](architecture/key-connections.md), [key rotation](architecture/key-rotation.md) |
| Budgeted inference and quotas | [budgeted inference](architecture/budget-inference.md) |
| Dashboard roles and session revocation | [RBAC](architecture/rbac.md) |
| Account and combo routing | [routing](architecture/routing.md) |
| Usage, live routes, request IDs and notification events | [analytics](architecture/usage-analytics.md), [live routes](architecture/live-routes.md), [notifications](architecture/notifications.md) |
| Offline update, backup and hardening scripts | `scripts/ops/`, [operations](OPERATIONS.md) |

## Release and validation boundaries

Version numbers alone do not prove a running service uses a particular source revision. Confirm installation method, version, configuration and migration state on each host. A healthy process is not proof that all upstream credentials work or that a backup is recoverable.

Before deployment, verify relevant automated tests, validate authentication and inference with suitable test accounts, and rehearse backup restoration. After deployment, check service and external monitoring independently. Consult `CHANGELOG.md` for release-specific changes instead of relying on old local test counts.

## Feature and recovery checklist

| Capability | Implementation evidence | Deployment-specific follow-up |
| --- | --- | --- |
| SQLite adapter selection and migrations | `src/lib/db/driver.js`, `src/lib/db/migrations/` | Verify the installed runtime and migration result. |
| Encrypted gateway keys and rotation | `src/lib/db/helpers/keyEncryption.js`, `src/lib/db/repos/keyRotation.js` | Test restoration with matching key material and update consumers after rotation. |
| Key ownership and connection restrictions | `src/lib/db/repos/apiKeysRepo.js`, `src/lib/db/repos/keyConnectionsRepo.js` | Review each key's model and account scope. |
| Budget, throughput and concurrency admission | `src/lib/db/repos/keyAdmission.js`, `src/lib/db/repos/budgetLedger.js` | Set limits and exercise supported request formats. |
| Dashboard roles and SSO sessions | `src/dashboardGuard.js`, `src/lib/auth/` | Test the actual identity provider and administrator recovery. |
| Request correlation and provider health | `src/lib/observability/` | Review logs and health without exposing credentials. |
| Usage analysis and redacted logging | `src/lib/usage/`, `src/lib/observability/logPrivacy.js` | Configure retention, access and secure exports. |
| Notifications | `src/lib/notifications/` | Configure and test channels; monitor the gateway independently. |
| Headroom integration | `src/lib/headroom/` | Confirm external service ownership, address policy and health. |
| Signed offline updates and backups | `scripts/ops/` | Verify signer trust, rollback and a full restore drill. |

The old status report recorded local validation and a historical deployment rather than a continuously updated inventory. Its old pass counts, host state and remaining-work counts must not be represented as current results. Run applicable tests for the checkout under review, and separately validate the target deployment's authentication, provider access, backup and update procedures.
