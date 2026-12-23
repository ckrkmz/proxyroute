# ProxyRoute

ProxyRoute is a self-hosted AI routing gateway and dashboard. Connect provider accounts, route requests through a common API, and manage access and usage locally.

![ProxyRoute dashboard](docs/images/readme/dashboard.png)

Clients such as Claude Code, Codex, Cursor and Cline can be configured to use the gateway instead of managing each provider connection separately. The dashboard provides the operator's view of account health, access policy and usage.

## What is included

- Provider connections, model routing and an OpenAI-compatible `/v1` gateway.
- One-command team server with automatic HTTPS on a domain or public IPv4 address.
- SQLite persistence with encrypted provider credentials and gateway keys.
- Dashboard authentication with optional two-step verification, SSO (OIDC and SAML), roles, session revocation and CSRF checks.
- Audit log of dashboard changes, and a Security Center that reviews the deployment.
- Per-key budgets, rate and concurrency limits, expiration, and Daybreak Blue access keys.
- Usage analytics, live routes and notifications; upstream URL logs omit query strings.
- Signed release updates with rollback, encrypted backups and Linux service hardening tools.

## Features

### Live visibility

![Live Routes](docs/images/readme/live-routes.png)

- Live Routes presents in-flight activity across accounts, models, clients and sessions.
- Dashboard health and recent-request views help identify failing traffic.
- The provider attention badge highlights connections with expired credentials or failed tests.
- Request correlation connects gateway activity with downstream logs and upstream attempts. See [request correlation](docs/architecture/request-correlation.md).

Live Routes is process-local rather than a cluster-wide view. It records request metadata rather than prompt and response bodies or raw gateway keys. See [Live Routes](docs/architecture/live-routes.md).

### Usage and quotas

![Usage details](docs/images/readme/usage-details.png)

- Explore requests, tokens, estimated costs and latency; export usage analytics as CSV or JSON.
- Pricing data includes cached-token rates and a snapshot sourced from models.dev. Estimates are not a substitute for provider billing; see [usage analytics](docs/architecture/usage-analytics.md).
- Subscription quota tracking and optional auto-ping help manage provider usage windows.
- **Auto-use of expiring resets:** Codex and Claude accounts can hold limit-reset credits that expire if unused. Turn on **Auto-reset** in the quota tracker and ProxyRoute uses such a credit 5 minutes before it expires. Enable it for all accounts or per account, and set the lead time from 2 to 60 minutes. It is off by default because a used credit cannot be restored.

### Keys and policy

![API keys](docs/images/readme/endpoint-keys.png)

- Assign a key an owner, expiration date and request limits per minute, hour, day or month.
- Configure token and cost budgets, tokens-per-minute and concurrent-request caps. Enforcement covers gateway aliases as well as `/v1` routes.
- Restrict keys to particular provider connections or block providers for individual keys.
- Keys use encrypted storage and HMAC verifiers; rotation is available in the dashboard and CLI. See [key connections](docs/architecture/key-connections.md) and [key rotation](docs/architecture/key-rotation.md).
- Daybreak Blue is a distinct access program. Its keys cannot request `[1m]` model variants.

### Routing and token saving

![Combos](docs/images/readme/combos.png)

- Combos expose an ordered list of models under one name for fallback.
- Account selection supports round-robin, weighted and least-connections strategies.
- The gateway translates between OpenAI, Claude, Gemini and provider formats; see [routing](docs/architecture/routing.md).
- RTK can reduce noisy tool output. Headroom is an optional external token-saving service; see [Docker](DOCKER.md) for sidecar configuration.

### Administration and security

- Admin and viewer roles limit dashboard capabilities. SAML and OIDC are supported alongside password authentication, which can require an authenticator code. New installations admit only SSO administrators and listed users, domains or groups. Installations that used SSO before 1.1.7 keep admitting everyone the identity provider authenticates until you [restrict access](docs/ADMINISTRATION.md#dashboard-access-and-sso). Relevant SSO configuration changes revoke existing sessions.
- Every dashboard change is recorded in an audit log, kept for 365 days by default. A change that cannot be recorded is refused; signing out, revoking sessions and stopping services still work. Set `AUDIT_LOG_STDOUT=true` to copy events to journald or a SIEM agent. See [audit trail](docs/architecture/log-privacy.md#audit-trail).
- **Profile → Security → Security Center** checks sign-in, reverse proxy, backup and update settings, and marks what needs review. See [Security Center](docs/architecture/security-center.md).
- Request-body capture is off by default and requires a time-limited debug session; logs retain only upstream URL origins and paths, not query strings. See [log privacy](docs/architecture/log-privacy.md).
- Notifications include quota, expiry, provider health and operational alerts, with dashboard, webhook and Telegram delivery. See [notifications](docs/architecture/notifications.md).
- Client IP handling trusts forwarding headers only from trusted proxy hops. Sensitive provider/media fetches have SSRF protections.
- The dashboard loads no web analytics by default and refuses to be embedded in a frame.
- The dashboard supports English and Turkish, a searchable key list and provider connection settings.


Notification rules include key quota at 80% and 100%, impending key expiry, provider reauthentication and availability, high error rates, failed health checks, critical disk usage and failed backups. Delivery depends on configured channels and the scheduler; it does not replace independent monitoring.

## Get started

### Quick install on Linux

For new **x86-64 Linux, glibc 2.28+, systemd and Python 3.9+** hosts. Use this command from a trusted README when the [latest stable release](https://github.com/ckrkmz/proxyroute/releases/latest) includes `proxyroute-install.pyz`. Otherwise use the [installation guide](docs/INSTALL.md).

```bash
(set -eu; d=$(mktemp -d); trap 'rm -f "$d/install.pyz"; rmdir "$d"' EXIT; curl -qfsSL --proto '=https' https://github.com/ckrkmz/proxyroute/releases/latest/download/proxyroute-install.pyz -o "$d/install.pyz"; echo "6222e5979d5af246c075c619cdb909682cae9596e19f72a6955fbf1030e3a66c  $d/install.pyz" | sha256sum -c -; sudo python3 -I "$d/install.pyz")
```

The installer provisions Node.js, the signed application and the updater. Open the [local dashboard](http://127.0.0.1:20128/dashboard), read the initial password with `sudo cat /opt/proxyroute_data/initial-password` and change it. For a remote server, first run `ssh -N -L 20128:127.0.0.1:20128 USER@SERVER` on your workstation. The service listens on loopback only.

### Team server on a VPS

Open the dashboard and API to your team at one HTTPS address. Point a domain to the server, or use its public IPv4 address. Allow inbound TCP 80 and 443, but not 20128. Replace `ai.example.com` and run:

```bash
(set -eu; d=$(mktemp -d); trap 'rm -f "$d/install.pyz"; rmdir "$d"' EXIT; curl -qfsSL --proto '=https' https://github.com/ckrkmz/proxyroute/releases/latest/download/proxyroute-install.pyz -o "$d/install.pyz"; echo "6222e5979d5af246c075c619cdb909682cae9596e19f72a6955fbf1030e3a66c  $d/install.pyz" | sha256sum -c -; sudo python3 -I "$d/install.pyz" --publish ai.example.com)
```

It installs ProxyRoute if needed, asks for the administrator password, and sets up HTTPS with automatic renewal. Then turn on two-step verification and create one key per person. Clients use `https://ai.example.com/v1`. See the [team server guide](docs/TEAM_SERVER.md), which also covers Zoraxy, Nginx and other proxies.

### Updates

Use **Update now** in the dashboard or `sudo update` on the host. Do not reinstall. Docker and source checkouts have [separate upgrade procedures](docs/INSTALL.md).

The updater verifies the release signature and copies the database before it changes anything. If the new release fails its health check, the previous package is reinstalled, together with the database copy if the schema had changed. This copy is not a full backup; see [backup and restore](docs/OPERATIONS.md#backup-and-restore).

**Installed with 1.1.1 to 1.1.6:** the updater on the server cannot replace itself and keeps no restorable database copy. Run this verified command **once** on a managed Linux server instead of the usual dashboard update. It refreshes the stock updater and installs the latest signed release. It also works if the dashboard already installed the release. [Details](docs/INSTALL.md#refresh-the-host-updater), [custom public Nginx profiles](docs/INSTALL.md#public-api-limits).

```bash
(set -eu; d=$(mktemp -d); trap 'rm -f "$d/install.pyz"; rmdir "$d"' EXIT; curl -qfsSL --proto '=https' https://github.com/ckrkmz/proxyroute/releases/latest/download/proxyroute-install.pyz -o "$d/install.pyz"; echo "6222e5979d5af246c075c619cdb909682cae9596e19f72a6955fbf1030e3a66c  $d/install.pyz" | sha256sum -c -; sudo python3 -I "$d/install.pyz" --upgrade)
```

### Manual installation

Use Node.js 24, or at least 22.13 or 23.4, for the built-in SQLite driver. The CLI package requires it; the source package minimum is Node.js 20.18.1. See the [installation guide](docs/INSTALL.md) for SQLite alternatives, signed release verification and service setup.

1. Obtain and verify a signed release tarball and its checksum as described in the installation guide.
2. Install the verified archive: `npm install -g --offline --ignore-scripts ./proxyroute-<version>.tgz`.
3. Configure secrets and a writable `DATA_DIR`, then run `proxyroute --host 127.0.0.1`.
4. Open `http://localhost:20128/dashboard`. Sign in using `INITIAL_PASSWORD` if set, or the generated `initial-password` file in `DATA_DIR`; change the password when prompted.

The launcher defaults to binding all interfaces. Restrict access, configure a strong `JWT_SECRET`, and review [configuration](docs/CONFIGURATION.md) before exposing the service. For container deployment, see [Docker](DOCKER.md).

### Connect a client

1. Add a provider connection in the dashboard.
2. Create a gateway key and choose its access policy and limits.
3. Point an OpenAI-compatible client at `http://localhost:20128/v1`, or `https://ai.example.com/v1` on a team server, and provide the gateway key through the client's credential configuration.
4. Select a configured model or combo. Inspect usage and request details in the dashboard.

Gateway credentials are sensitive: do not include them in issues, logs or shell history. Provider calls leave the host for their configured upstreams; protect provider credentials and any downstream observability systems.

### Build from source

Obtain a checkout of this repository and select the `main` branch:

```sh
git clone https://github.com/ckrkmz/proxyroute.git
cd proxyroute
git checkout main
```

Then install dependencies and build:

```sh
cp .env.example .env
npm ci
npm run build
npm start
```

Replace the example secrets before starting. The source `npm start` script explicitly uses port `20127`; the CLI and container default to `20128`. To produce a CLI archive from a built checkout, run `npm run cli:pack`; see the [installation guide](docs/INSTALL.md) for signed releases and verification.

### Essential settings

| Setting | Purpose |
| --- | --- |
| `INITIAL_PASSWORD` | Optional initial dashboard password; otherwise read `initial-password` in `DATA_DIR`. |
| `JWT_SECRET` | Signs dashboard sessions; required for a non-loopback bind. |
| `API_KEY_SECRET` | Protects gateway key verification; replace the example value. |
| `MACHINE_ID_SALT` | Salt for machine identifiers; replace the example value. |
| `DATA_DIR` | Persistent data directory; defaults to `.proxyroute` under the Unix user's home. |
| `TRUSTED_PROXIES` | Optional comma-separated IPs or CIDRs for trusted proxy hops. |

SQLite stores its main database at `DATA_DIR/db/data.sqlite`; migrations run at startup. Back up the data and matching secrets before upgrading. Provider keys live in a separate directory and need their own archive; without them, provider accounts cannot be recovered. See [backup and restore](docs/OPERATIONS.md#backup-and-restore).

### Reverse proxy checklist

The team server command above sets up the first four items. For your own proxy, use the [Nginx, Caddy and Zoraxy instructions](docs/TEAM_SERVER.md#use-your-own-reverse-proxy) and check:

1. Restrict direct access to the application and terminate TLS at a trusted proxy.
2. Configure `TRUSTED_PROXIES` for non-loopback proxy hops; do not trust arbitrary clients.
3. Have the proxy append the observed client address to `X-Forwarded-For` or replace the header; overwrite `X-Real-IP` if using it alone. Keep the original `Host` and set `X-Forwarded-Proto` to `https`.
4. Pass streamed responses on without buffering, allow long silent periods and accept request bodies up to 128 MiB.
5. Verify login and rate-limiting behavior for different clients. `TRUST_PROXY` is not read by this version.
6. Review `tunnelDashboardAccess` before relying on proxied dashboard administration.
7. Open Security Center at the public address and resolve its reverse proxy, trusted proxies and direct access checks.

For signed updates, installation of the host updater and dashboard-triggered updates, see [installation](docs/INSTALL.md) and [operations](docs/OPERATIONS.md). Containers are updated by rebuilding and redeploying their image instead.

## Documentation

- [Team server on a VPS](docs/TEAM_SERVER.md)
- [Installation](docs/INSTALL.md) and [configuration](docs/CONFIGURATION.md)
- [Operations and recovery](docs/OPERATIONS.md) and [administration](docs/ADMINISTRATION.md)
- [Architecture](docs/ARCHITECTURE.md) and [project status](docs/PROJECT_STATUS.md)
- [Current request flow](docs/architecture/current-state.md), [RBAC](docs/architecture/rbac.md), and [budget inference](docs/architecture/budget-inference.md)
- [CLI](cli/README.md) and [tests](tests/README.md)
- [Changelog](CHANGELOG.md), [engine conventions](open-sse/AGENTS.md), and [developer guidance](CLAUDE.md)
- [Türkçe](README.tr.md)

## Security reports

Report vulnerabilities privately through the repository's security advisory mechanism rather than a public issue. Never publish provider credentials, gateway keys or sensitive logs.

## License and credit

MIT; see [LICENSE](LICENSE). Releases use `<major>.<minor>.<patch>` versions.
