# API key connection restrictions

Gateway keys can restrict provider connections using `allowedConnections`. Restrictions apply by provider: for a provider with selected connections, only those connections are eligible; providers without selections remain unrestricted. Model access is controlled separately.

The key API accepts connection selections on creation and update. On update, `null` or an empty array removes the restriction; omitting the field preserves it. See `src/lib/db/repos/keyConnectionsRepo.js` and the key API handlers for validation and enforcement.

## Creating and editing

`POST /api/keys` accepts `allowedConnections` when creating a key, and `PUT /api/keys/[id]` can change it. For example, the following is a request body, not a complete authenticated request:

```json
{"allowedConnections":["<connection-id>"]}
```

At most 200 unique existing connection IDs are accepted. An omitted update field preserves the previous selection. An empty array or `null` clears restrictions. The dashboard and CLI expose account selection; selection management requires authorized administrative access. Audit events record the action without recording the selected account IDs.

## Enforcement and persistence

Eligible connection filtering precedes account selection and fallback. If all permitted accounts for a provider are unavailable, the router must not silently fall back to a disallowed account. The restrictions apply to account selection for chat and other provider-backed inference, including nested routing paths that carry the request context. Model and combo authorization remains separate.

Migration 011 stores selections and the provider mapping at selection time. Remembering that mapping means deleting a selected account does not silently turn its provider unrestricted. Import/export must preserve both fields. Older keys without a selection remain unrestricted by this feature.

The administrative provider view can show which keys are pinned to a connection, without returning the key value as part of that annotation. Viewer access uses the restricted provider summary rather than the full administrative provider response. See `tests/unit/key-connections.test.js` and `tests/unit/key-connection-routes.test.js`.

## Administration and diagnostics

The dashboard groups selectable accounts by provider. The CLI presents the existing selection and can save a revised selection or leave without saving. A provider with at least one selected account is restricted to its selected set; a provider with no selection is not restricted by this field. For instance, selecting one connection for one provider does not restrict an unrelated provider.

When a connection is deleted, its stored provider association prevents the restriction from disappearing silently. An administrator must review and update stale selections. A connection may be allowed by a key but still unusable because it is disabled, rate-limited, needs reauthentication, or lacks access to the requested model. Check those conditions before changing the key policy.
