# Current architecture

The repository implements a Next.js dashboard and inference gateway backed by SQLite. The database, migrations and repositories live under `src/lib/db/`; inference handlers live under `src/sse/handlers/` and `open-sse/`. Gateway key policies, budget accounting and dashboard authorization are implemented in the application rather than inferred from a deployment inventory.

See [architecture](../ARCHITECTURE.md) for the request path, [project status](../PROJECT_STATUS.md) for the scope of this document, and [operations](../OPERATIONS.md) for deployment procedures. A running host's version, configuration and service state must be checked on that host; this document makes no claim about any particular installation.

## Runtime inventory checklist

A source checkout and a running installation are not necessarily the same release. Check the installed package version and deployment method, service unit and runtime, listening address, configured data directory, and health independently. A successful health response alone does not exercise inference or prove backup recoverability. Avoid collecting secret environment values, account credentials or request bodies during inventory.

## Current implementation boundaries

| Area | Where to inspect |
| --- | --- |
| Routing and fallback | `src/sse/handlers/chat.js`, `open-sse/handlers/chatCore.js` |
| Data and migrations | `src/lib/db/`, especially `driver.js`, `paths.js` and `migrations/` |
| Dashboard authorization | `src/dashboardGuard.js`, `src/lib/auth/` |
| Key policy and accounting | `src/lib/db/repos/` and `src/sse/handlers/budgetInference.js` |
| Service and recovery | `scripts/ops/`, [operations](../OPERATIONS.md) |

The signed updater is a separate release and host workflow, not an assumption that an arbitrary running process is managed. Establish the installation's actual update and rollback procedure before making changes.

## Persistence and security state

| Component | Current source of truth | Operational check |
| --- | --- | --- |
| Database | `DATA_DIR/db/data.sqlite` | Confirm actual `DATA_DIR`, adapter and backup coverage. |
| Schema | `src/lib/db/schema.js` and numbered migrations | Check migration logs and test recovery before an upgrade. |
| Gateway keys | Encrypted key records and indexed verifiers | Retain matching encryption material with a consistent backup. |
| Usage | SQLite usage history and daily records | Apply retention and review exports as sensitive. |
| Dashboard | Session and role guards | Confirm login, admin recovery and trusted proxy settings. |
| Providers | Stored connection records and runtime selection | Test the intended upstream account separately from process health. |
| Updates | Release and update scripts | Confirm that the installed host is managed before using managed update procedures. |

The prior document described a particular historical host and its installed package. That inventory is not evidence of the state of a different deployment or of the present service. In particular, observed port ownership, process IDs, file permissions, backup contents, package version and external proxy topology must be checked again on the actual host.

## Release review

The package version identifies the source release, not necessarily the exact binary deployed elsewhere. Before changing a running system, establish provenance, the update mechanism, the service restart behavior and the rollback path. Keep upstream and fork release histories distinct; compare the actual package and `CHANGELOG.md` rather than assuming version equality proves code equality.

A migration snapshot can omit request details and is not equivalent to a full recovery backup. Confirm the backup source, matching encryption material and restore outcome independently. See [operations](../OPERATIONS.md) and [key rotation](key-rotation.md).
