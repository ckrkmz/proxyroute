# Dashboard roles and gateway keys

Dashboard sessions distinguish `admin` and `viewer` roles in `src/lib/auth/dashboardRoles.js`. Requests pass through `src/dashboardGuard.js` before the handler. The handler can require stronger credentials for particular operations or parts of a response. SSO and local dashboard sessions are implemented in `src/lib/auth/`.

Gateway API keys authorize inference according to their model, account, quota, expiry and budget policies. A gateway key does not open dashboard routes. A dashboard session alone does not open the remote inference API.

## Route inventory

[The route matrix](../../src/lib/authz/routeMatrix.js) lists every explicit HTTP method and canonical App Router path. A row can group methods with identical requirements. Brackets denote Next.js dynamic segments. The matrix records the proxy policy first and, where applicable, a stricter handler requirement. It is used for review and testing; the proxy and handlers enforce access.

| Proxy policy | Who can reach the handler |
| --- | --- |
| `public` | No dashboard credential required. Origin, ingress and sign-in flow rules still apply. |
| `viewer-read` | Viewer or administrator for the listed read. |
| `viewer-key-summary` | Viewer only with the single query parameter `view=summary`. Administrators can request metadata without this filter. |
| `viewer-activity` | Exact `POST /api/auth/activity` for the caller's session. Browser sessions must send a matching origin or referer; the handler cannot touch another session. |
| `admin` | Administrator session, valid host CLI credential, or anonymous administration when login is disabled and the dashboard host is allowed. |
| `admin-credential` | Administrator session or valid host CLI credential, including when login is optional. |
| `admin-local` | Administrator over a direct local connection, or valid host CLI credential. The existing login setting still controls anonymous administration on the allowed local host. |
| `admin-local-credential` | Direct local administrator session or valid host CLI credential. Disabling login does not grant access. |
| `gateway` | Valid remote gateway key, local request, or valid host CLI credential, subject to gateway admission and handler rules. |
| `preflight` | Gateway CORS metadata; no inference or mutation. |

| Handler requirement | Applies after the proxy |
| --- | --- |
| `credential` | Requires administrator credentials even when login is disabled. |
| `admin-session` | Requires a signed-in browser administrator, including for `GET /api/settings/security/overview`. A CLI credential alone is insufficient. |
| `initial-password` | Requires the initial administrator session and a direct verified loopback connection. |
| `recent-admin-or-cli` | Requires a recently authenticated browser administrator or valid CLI credential. Covers key creation, reveal, rotation and deletion. |
| `password-admin-session` | Requires a password administrator session for reauthentication, plus configured MFA when applicable. |
| `oidc-flow`, `saml-flow` | Public sign-in entry points; reauthentication requires the corresponding administrator session and verified callback state. |
| `key-disclosure` | Browser key reads return summaries or metadata. Full list/detail key disclosure requires the host CLI credential. |
| `key-policy-fields` | Changes to account restrictions, blocked providers or access programs require administrator credentials even when login is optional. |
| `dashboard-password` | Configuration summary, backup and restore require dashboard password confirmation; encrypted backup and restore also require a separate backup password. |
| `security-action` | Requires a browser administrator session. Public API policy changes require recent authentication; MFA changes verify the applicable password or factor. |

Next invokes `GET` for an implicit `HEAD`, so both follow the same access checks. When `OPTIONS` is not exported, Next returns its automatic Allow response after proxy admission; it does not execute `GET`. Viewer read and activity routes do not grant viewers access to this automatic response. Gateway rewrites in [next.config.mjs](../../next.config.mjs) use the gateway policy for `/v1`, `/v1/v1`, `/v1beta`, `/codex`, `/responses` and `/systemone`. Non-file responses such as server actions and the Xiaomi login proxy remain governed by their own guards.

### Updating the inventory

1. Add or update the exact path and method entries in the matrix when changing a route handler. Name HTTP exports and re-exports explicitly; a wildcard re-export does not pass the audit.
2. Review the proxy policy and any handler authorization, including changes to response fields, recent authentication, CLI access, origin, host and local peer checks.
3. Run `cd tests && ./node_modules/.bin/vitest run unit/route-matrix.test.js`. This offline test scans current source, including untracked handlers, and reports unclassified or stale operations. It then checks the proxy decisions for anonymous, viewer, administrator, CLI, local and gateway requests. It does not invoke provider or management operations.

## Role assignment and session lifecycle

Local password authentication creates an administrator session. SSO role mapping uses configured administrator email and group lists; a user who does not match is not implicitly an administrator. OIDC email matching requires a verified email claim; group and SAML mapping use validated identity claims. Changing SSO role mappings or identity-provider settings revokes dashboard sessions; changing membership only at the identity provider does not automatically revoke an existing session. Revoke sessions when immediate enforcement is required.

Dashboard session revocation is separate from gateway API-key revocation and the CLI management credential. Password changes and global logout affect dashboard sessions. Restoring an old database and matching session-signing secret can restore old session state; revoke sessions after such a restore before reopening access.

**Do not disable required login when relying on role separation.** The unauthenticated administrative mode is not a viewer-only mode. A viewer cookie cannot protect a system that also permits anonymous administrative access. See `src/dashboardGuard.js` and `src/lib/auth/dashboardSession.js`.

## Viewer surface

The guard uses an explicit allowlist of exact read paths. Viewers can access selected provider, model, combo, notification and key summaries. Full provider accounts, key details, request logs, security settings and dashboard writes require administrative access. Logout and session activity are separate actions for the caller's own session.

| Dashboard area | Viewer behavior |
| --- | --- |
| Overview and endpoint | Key summary, not raw keys |
| Providers | Provider-level summary, not credential details |
| Combos and models | Restricted read-only summaries |
| Usage | Restricted summary metrics |
| Administrative pages | Administrator role required |

The dashboard hides administrative controls, but server-side checks are the security boundary. Coverage includes `tests/unit/dashboard-rbac.test.js` and `tests/unit/viewer-dashboard.test.js`.

## SSO mapping

`ssoAdminEmails` uses normalized exact email matches. For OIDC, administrator email mapping requires `email_verified` to be true in the validated identity token. `ssoAdminGroups` uses exact group matches from validated identity claims; group membership can grant the role independently of email. Empty administrator mappings do not grant SSO administrators. Other SSO users need a match in `ssoAllowedEmails`, `ssoAllowedDomains` or `ssoAllowedGroups` to receive the viewer role; otherwise sign-in is refused, unless `ssoAccess` is `anyone`. Configure and test an administrative recovery path before enforcing SSO.

## Viewer API examples

| Route | Viewer disclosure |
| --- | --- |
| `GET /api/keys?view=summary` | Safe key summary rather than the raw key or description |
| `GET /api/providers/summary` | Provider-level counts, not accounts or credentials |
| `GET /api/usage/stats` | Restricted aggregate totals |
| `GET /api/usage/chart` | Time-series aggregate measurements |
| `GET /api/usage/providers` | Provider identifiers and display names |
| `GET /api/models` | Selected model discovery fields |
| `GET /api/combos` | Restricted combination representation |
| `GET /api/notifications` | Restricted notification information |
| `GET /api/auth/status` | Current session and authentication status |

HEAD follows the same read authorization. `POST /api/auth/activity` refreshes the idle deadline of an existing session; it does not grant administrative access or extend the session's absolute deadline. See [dashboard session policy](dashboard-session-policy.md).
