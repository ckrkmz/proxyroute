# Architecture direction

The implemented architecture is described in [current state](current-state.md) and [architecture](../ARCHITECTURE.md). This file does not represent a deployment plan or promise future functionality. Evaluate changes against the actual code, migrations and operational procedures before adopting them.

## Change acceptance principles

The existing implementation should be evaluated rather than assuming a proposed design has already shipped. In particular:

- Validate identity, expiry, key scope and quotas before dispatch.
- Enforce request windows and budget reservations atomically where required; avoid refunding unconfirmed consumption.
- Keep key, connection and request identifiers distinct in reports and audit events.
- Apply account eligibility and access restrictions to fallbacks as well as first attempts.
- Keep administrative writes and sensitive details behind the appropriate dashboard role.
- Test backup and restore, including matching encryption material, before a deployment or migration.
- Verify managed-update and rollback procedures for the actual host; a dashboard is not a privileged shell.

These principles do not replace a version-specific review of routes, migrations and tests. See [current state](current-state.md), [RBAC](rbac.md), and [administration](ADMINISTRATION.md).

## Gateway key policy contracts

The key-management API supports optional request limits and an expiration timestamp. For example, an administrator can provide the following fields in a key creation request:

```json
{"name":"ci","rpmLimit":20,"expiresAt":"2027-01-01T00:00:00Z"}
```

The request limits `rpmLimit`, `hourlyRequestLimit`, `dailyRequestLimit` and `monthlyRequestLimit` accept positive integers or `null`; `expiresAt` accepts a UTC timestamp or `null`. On update, omitting a field preserves its existing value. Existing unrestricted keys remain unrestricted until policy is configured. See the key API handlers and `src/lib/db/repos/keyAdmission.js` for validation and admission behavior.

Request limits use fixed UTC calendar windows, not a sliding window. Traffic immediately before and after a boundary can therefore have a higher short-term peak than a sliding-window policy would permit. A quota rejection returns 429 with retry information; expired, disabled or invalid keys are not accepted. Budgeted traffic has additional requirements described in [budgeted inference](budget-inference.md).
