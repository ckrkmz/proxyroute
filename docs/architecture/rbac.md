# Dashboard roles and gateway keys

Dashboard sessions distinguish `admin` and `viewer` roles in `src/lib/auth/dashboardRoles.js`. Dashboard guards in `src/dashboardGuard.js` enforce access on protected routes. Administrative operations such as gateway-key rotation require administrator credentials. SSO and local dashboard sessions are implemented in `src/lib/auth/`.

Gateway API keys are a separate authorization mechanism for inference. Their model, account, quota, expiry and budget policies do not turn a key into a dashboard administrator session. Consult the individual route guards before assuming a viewer can access a given endpoint; see [administration](ADMINISTRATION.md).

## Role assignment and session lifecycle

Local password authentication creates an administrator session. SSO role mapping uses configured administrator email and group lists; a user who does not match is not implicitly an administrator. OIDC email matching requires a verified email claim; group and SAML mapping use validated identity claims. Changing SSO role mappings or identity-provider settings revokes dashboard sessions; changing membership only at the identity provider does not automatically revoke an existing session. Revoke sessions when immediate enforcement is required.

Dashboard session revocation is separate from gateway API-key revocation and the CLI management credential. Password changes and global logout affect dashboard sessions. Restoring an old database and matching session-signing secret can restore old session state; revoke sessions after such a restore before reopening access.

**Do not disable required login when relying on role separation.** The unauthenticated administrative mode is not a viewer-only mode. A viewer cookie cannot protect a system that also permits anonymous administrative access. See `src/dashboardGuard.js` and `src/lib/auth/dashboardSession.js`.

## Viewer surface

The guard uses an explicit allowlist of read-only endpoints. The viewer can access selected safe summaries, including provider counts, model and combo summaries, notification summaries, and key summaries. Full provider accounts, full key details, request logs, administrative settings and write operations are not viewer surfaces. Logout is a separate own-session action. Consult the current guard for exact path and method matching; a new endpoint is not automatically safe for viewer access.

| Dashboard area | Viewer behavior |
| --- | --- |
| Overview and endpoint | Key summary, not raw keys |
| Providers | Provider-level summary, not credential details |
| Combos and models | Restricted read-only summaries |
| Usage | Restricted summary metrics |
| Administrative pages | Administrator role required |

The dashboard hides administrative controls, but server-side checks are the security boundary. Coverage includes `tests/unit/dashboard-rbac.test.js` and `tests/unit/viewer-dashboard.test.js`.

## SSO mapping

`ssoAdminEmails` uses normalized exact email matches. For OIDC, administrator email mapping requires `email_verified` to be true in the validated identity token. `ssoAdminGroups` uses exact group matches from validated identity claims; group membership can grant the role independently of email. Empty administrator mappings do not grant SSO administrators. Configure and test an administrative recovery path before enforcing SSO.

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

HEAD follows the same read authorization. The precise allowlist and handling of query parameters are implemented in `src/dashboardGuard.js`; management writes remain protected even if a browser hides a control.
