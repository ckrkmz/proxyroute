# Dashboard sessions and API key access

ProxyRoute 1.1.6 stores a server-side record for each browser session. Sign in
again after upgrading: older cookies have no corresponding record. Dashboard
settings that revoke sessions, including password and SSO policy changes, still
invalidate existing sessions. Signing out removes only the current session. A
copied session cookie no longer works after logout or revocation. Host CLI
credentials are separate from dashboard sessions.

## Configure expiry

Set these environment variables on the ProxyRoute server and restart it. Values
are integer seconds.

| Environment variable | Default | Accepted range |
| --- | ---: | ---: |
| `DASHBOARD_SESSION_ABSOLUTE_SECONDS` | 86,400 (24 hours) | 60–604,800 |
| `DASHBOARD_SESSION_IDLE_SECONDS` | 1,800 (30 minutes) | 30–604,800 |
| `DASHBOARD_SESSION_REAUTH_SECONDS` | 300 (5 minutes) | 15–900 |

Invalid values use the defaults. The idle window cannot exceed the absolute
window, and the recent authentication window cannot exceed either. The Security
Center can import `getDashboardSessionPolicy(env = process.env)` from
`src/lib/auth/dashboardSessionPolicy.js`. Its response contains only the effective
`absoluteSeconds`, `idleSeconds`, and `reauthSeconds` durations.

Dashboard input reports activity via authenticated, same-origin
`POST /api/auth/activity`. The server validates the session and updates the idle
deadline; polling, prefetch, and reading auth status do not reset it. Clients
using a browser session cookie directly can send the same request before the
idle deadline, with the dashboard's `Origin`. Activity cannot extend a session
past its absolute deadline. Restoring an old SQLite snapshot can restore old
session records; revoke dashboard sessions or rotate the dashboard signing
secret after restoring a snapshot.

## Transport

Remote sign-in requires HTTPS. Dashboard cookies are host only and use
`HttpOnly`, `Secure`, and `SameSite=Lax` on HTTPS. With TLS termination, a trusted
proxy must forward `X-Forwarded-Proto: https`. Configure `TRUSTED_PROXIES` for
trusted proxy peers that are not loopback. For SSH local port forwarding, open
ProxyRoute on `http://localhost:<port>`; a direct, verified loopback request can
use an HTTP cookie. `AUTH_COOKIE_SECURE=true` requires HTTPS even on loopback.
SAML's cross-site response uses a separate short-lived, ACS-scoped
`SameSite=None; Secure` cookie, so SAML reauthentication needs HTTPS.

## Sensitive API key actions

Browser list, detail and update responses contain key metadata. Use
`POST /api/keys/:id/reveal` to retrieve the current key. Reveal, create, rotate
and delete require a real admin session with recent authentication, even if
dashboard login is optional. A stale session receives
`403 { "code": "reauth_required", ... }` before the operation is executed.
The gateway's local host CLI credential remains supported, including the CLI's
full key listing. A remote CLI with a fresh password and MFA sign-in can still
create a key within that recent authentication window.

The dashboard prompts for the password and, if configured, an authenticator
or unused recovery code. OIDC reauthentication requests `prompt=login` and
`max_age=0` and requires a fresh, verified `auth_time`; SAML requests
`ForceAuthn` and checks the verified assertion's `AuthnInstant`. Use the same
IdP account in the verification tab. A SAML IdP using transient NameIDs needs
to assert a stable email attribute for account binding. The verification result
binds to the original live session and does not issue a new session or extend
its absolute deadline. IdPs must enforce their own MFA policy.

When adding a dashboard key consumer, fetch metadata on load. Call the reveal
route after the user asks to load a stored key. The dashboard's verification
dialog can retry explicit operations that were refused before execution.
