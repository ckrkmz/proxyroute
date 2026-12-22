# Management API validation and request IDs

Notification, security settings, debug capture, and database management handlers use the helpers in
`src/lib/http/`. Each response produced by a wrapped handler has
`Cache-Control: no-store` and a fresh, server-generated UUID in `X-Request-Id`,
including authorization failures returned by the handler. Client-supplied IDs
do not become response IDs. Responses rejected earlier by Next.js or the
dashboard proxy may not have this header.

Success bodies and established error fields are unchanged. An error normally
has a single `error` field with fixed text. Channel delete and test actions
keep their status and `{ ok: false }` bodies when a channel is missing, a
delivery is limited, or the test fails. Unexpected errors return a safe 500
response. The server logs the route label, request ID, and status for 5xx
responses. It omits URLs, bodies, credentials, and raw exceptions. These IDs
correlate management failures with server logs; they are separate from inference
usage records and the existing administrator audit events.

## Request schemas

JSON bodies must be objects. Numeric JSON fields accept safe integers without
coercion. Unknown top-level fields are ignored; only declared fields are used.
All limits below count request bytes, including whitespace.

| Endpoint and method | Input contract |
| --- | --- |
| `GET /api/notifications` | Optional single `before` query parameter: decimal digits representing a positive safe integer. |
| `PATCH /api/notifications` | Positive safe integer `id`. |
| `POST /api/notifications/channels` | `kind` of `webhook` or `telegram`; `perMinute` 1–120. Webhook: `url` up to 2,048 characters, optional nullable `secret` up to 512 characters, optional boolean `allowInsecureLocal`. Telegram: `token` of 1–20 digits, a colon, and 20–128 ASCII letters, digits, underscores, or hyphens; `chatId` of 1–20 digits with an optional minus, or `@` followed by 5–32 ASCII letters, digits, or underscores. The notification service still validates destinations. |
| `DELETE /api/notifications/channels`, `POST /api/notifications/channels/test` | Nonempty string `id` up to 128 characters. |
| `GET /api/notifications/settings` | No body. |
| `PATCH /api/notifications/settings` | `minRequests` 1–1,000,000; `errorPercent` 1–100. |
| `POST /api/notifications/mutes` | `minutes` 1–525,600; at least one recognized event `type` or notification `target`. Targets are `gateway`, `backup`, `data`, `key:` followed by 36–64 hex digits or hyphens, or `connection:` followed by 8–32 hex digits or hyphens. Unselected fields may be omitted, null, or empty. |
| `DELETE /api/notifications/mutes` | Positive safe integer `id`. |
| `POST /api/settings/debug-logging` | `minutes` 1–1,440. |
| `DELETE /api/settings/debug-logging`, `GET /api/settings/database/disk-space` | No body. |
| `POST /api/settings/database` | `action` of `summary`, `export`, or `import`; dashboard `password` confirmation. Export and import require a `backupPassword` of at least 16 characters after trimming and at most 1,024 bytes; export requires it to differ from the dashboard password. Import requires a JSON `archive` object. The backup service remains responsible for checking the encrypted format and contents. |

Notification writes require `application/json` (parameters are allowed) and
return 415 for any other media type. Debug capture and backup continue accepting
JSON without a JSON content type for compatibility. Requests with no valid
body receive 400. The default body limit is 64 KiB (413 on overflow); the
database endpoint retains its inclusive 24 MiB limit and its existing 400
error. The limit applies while reading, even if `Content-Length` is missing
or smaller than the actual body. A configuration summary remains non-restorable.

## Extending the pattern

Wrap a handler with `withManagementRoute("resource.operation", handler)`. Use a
fixed label and return a Web `Response`; `managementJson` and `managementError`
create the usual JSON bodies. The wrapper passes
`(request, { requestId, run, warn }, nextContext)` to the handler. Pass only
fixed public text to `managementError` or `InputError` and only fixed event
names to `warn`. For audited actions, `run(() => operation())` returns the
safe response so its status can be used to record the result.

Apply the appropriate dashboard authorization before reading input. The
database route already uses the dashboard proxy's always-protected prefix
and verifies the dashboard password; the disk and debug handlers require an
administrator credential directly. Keep these checks when adding handlers.
Use `readJsonObject` with an explicit higher limit only for endpoints that
need it. Use `validateObject` with field predicates, then pass the projected
values to the service. Keep domain checks, authorization and audit behavior
in their existing layers. Export every write as `withAudit("area.action", handler)`
so it is recorded before it runs; see [audit trail](log-privacy.md#audit-trail).

Focused offline tests: run `./node_modules/.bin/vitest run
unit/management-request-validation.test.js unit/management-routes.test.js
unit/disk-space.test.js` from `tests/`.
