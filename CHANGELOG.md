# Changelog

## 1.1.12

- Refresh model prices from LiteLLM and models.dev and retain the last verified rates when a source fails.
- Use the tariff available at request start for token costs, even when prices change before the response arrives.
- Distinguish missing, partial and estimated usage from reported zeroes and show requests awaiting pricing.

## 1.1.11

- Show reported Codex quota windows, balances and reset times per account. Distinguish missing measurements and sign-in errors from exhausted quotas.
- Separate cached and new input, requests and provider attempts in Analytics. Estimated API cost and subscription usage are displayed separately.
- Update node-forge to 1.5.0 in both the dashboard and CLI to address upstream security advisories.

## 1.1.10

- Mark the Codex accounts that are enrolled in Daybreak Blue under Providers → Codex → Edit. Once one is marked, Daybreak Blue keys list and use only marked accounts. Without a mark, nothing changes.
- Keep the access program that OpenAI reports in non-streamed Codex responses, so clients can verify Daybreak Blue. Streamed responses already carried it.

## 1.1.9

- Update Next.js to 16.5.3 and node-forge to 1.4.5, which contain upstream security fixes. In ProxyRoute, the published denial-of-service issue with `HEAD` requests to streaming endpoints needs a dashboard sign-in, unless dashboard login is disabled.
- Fix the dashboard Skills page. Its links pointed to a branch that does not exist, and eight of the nine skill files were missing from the repository. The video generation skill is now listed too.
- Correct outdated examples and provider lists in the agent skills.
- Report the correct web fetch endpoint, `/v1/web/fetch`, in `/v1/models/info`.

## 1.1.8

- Open a server to your team with one command: `--publish` followed by a domain name or public IPv4 address installs ProxyRoute if needed and serves the dashboard and API over HTTPS with automatic certificate renewal. The application port stays on loopback. See the [team server guide](docs/TEAM_SERVER.md).
- Explain sign-in failures that a reverse proxy causes: an untrusted proxy, missing forwarding headers or missing HTTPS. The server log names the untrusted address.
- Add Security Center checks for the reverse proxy, `TRUSTED_PROXIES` and direct access to the application port.
- Fix the Nginx example in the installation guide. It held back streamed responses, rejected requests over 1 MiB and closed streams after 60 silent seconds. **If you copied it, update your configuration.** Streamed responses now also ask Nginx not to buffer them.

## 1.1.7

- Copy the database before every signed update and restore it with the previous package if the new release fails after changing the schema. Updates stop before any change if the copy, its space or key check, the rollback package or the service's Node.js is not usable. **Hosts installed with 1.1.1 to 1.1.6 need a one-time [updater refresh](docs/INSTALL.md#refresh-the-host-updater)**; Profile → Security shows whether it is due.
- Full backups can write provider keys to a second archive with its own passphrase. Without it, the helper and the dashboard now warn that provider accounts cannot be recovered. `backup.py --restore` rebuilds a new data and key directory from both archives.
- Prune only backups that ProxyRoute made. Directories that an operator places beside them are kept.
- Require Node.js 22.13 or 23.4 for the packaged release. Earlier 22.x and 23.x versions hide built-in SQLite behind a flag; the server now says so at startup instead of failing on its first database access.
- Document encrypted backup and restore for Docker volumes.
- Limit who can sign in to the dashboard with SSO by email, email domain or group. New installations admit only SSO administrators and listed users. Installations already using SSO keep admitting everyone the identity provider authenticates until an administrator restricts access in Profile → Security → Dashboard access; Security Center marks this for review.
- Refuse to turn off password sign-in while no SSO administrator is configured.
- **Audit log:** record SSO administrators with their email address and identity provider ID instead of a masked address. This is personal data; see [audit trail](docs/architecture/log-privacy.md#audit-trail).
- Record every dashboard change, including combos, proxy pools, provider nodes, model aliases, pricing, CLI tools, tunnels and updates. Entries are stored before the operation runs. If that fails, the change is refused with `503`; signing out, revoking sessions and stopping services still work.
- Keep audit entries for 365 days by default, separately from usage logs. Periods below 90 days set in earlier releases are kept, with a new minimum of 30 days.
- Show the client address behind a trusted proxy, filter by actor, and report operations without a recorded outcome in Settings → Security.
- Add `AUDIT_LOG_STDOUT=true` to copy audit events to journald, Docker logging drivers or a SIEM agent.
- Load no web analytics in the dashboard by default. Earlier releases always loaded the project's Google Analytics tag. To opt in, set `NEXT_PUBLIC_GA_ID` to your own measurement ID when building from source.
- Send security headers with every response: block framing and MIME sniffing, limit referrers and turn off camera, microphone and location access. Pages that embed the dashboard in a frame stop working.
- Update the pinned checkout, Node.js setup and Docker login actions in the release workflows.

## 1.1.6

- Sign in again after updating. Browser sessions expire on inactivity and have a fixed maximum lifetime. Sensitive gateway key operations and public API policy changes need recent verification. Key lists hide secrets.
- Review [upgrade requirements](docs/architecture/security-center.md) before upgrading: use HTTPS or a direct loopback connection for dashboard login. Replace broad private network access with explicit provider and proxy origins. Inference limits remain optional.
- Add administrator checks and alerts for security events, full backups, archive verification and recovery drills in Profile → Security.
- Expand credential broker support, classify route access, validate management requests, and redact additional logs.
- Harden Docker and systemd deployment. Link release and container builds to dependency inventories and recovery records.

## 1.1.5

- Simplify Devin CLI tool-call streaming so CodeQL can analyze the entire executor without changing the OpenAI event format.
- Installations on 1.1.3 can update directly to 1.1.5. The update includes the 1.1.4 security fixes.

## 1.1.4

- Clear legacy CLI key presets when the dashboard opens, mask custom entries and stop saving keys in browser storage. Re-enter custom keys when needed.
- Restrict profile file operations, Hermes configuration edits, outbound requests and error responses. Verify local health certificates.
- MiniMax Code uses the authenticated plan endpoint only. Credits and membership details may be absent if not provided by that endpoint.
- Require CodeQL results on the release commit and no unresolved code scanning alerts before drafting and publishing.

## 1.1.3

- Use Headroom 0.46.0 on Compose loopback without publishing port 8787. Managed local starts require a verified CLI version of at least 0.43.0. Stop and upgrade older external instances separately; see [Headroom](DOCKER.md#headroom-sidecar).
- Restrict the environment passed to Headroom and disable its MCP file reader and telemetry for managed starts.
- Refresh the release notice on open dashboards, retry temporary lookup failures and retain the last known release.
- Update React Flow, jose, PostCSS, Next third-party integrations and five pinned build actions. Group weekly minor and patch updates separately from security fixes.

## 1.1.2

- Make public usage limits optional in Profile → Security. Preserve per-key quotas, budgets and access restrictions. Migrate the stock 1.1.1 Nginx profile with backup and rollback. Existing public installations need a [one-time host updater refresh](docs/INSTALL.md#public-api-limits).
- Add optional authenticator verification, one-time recovery codes and security notifications.
- Support an optional [local credential broker](docs/CREDENTIAL_BROKER.md) for OpenAI-compatible inference.
- Preserve large client output requests during translation and omit unnecessary Kiro and Gemini output defaults.

## 1.1.1

- Remove bundled iFlow OAuth and Edge voice catalog credentials. Users of these optional features must configure the server settings in [configuration](docs/CONFIGURATION.md) before upgrading.
- Add encrypted host manifests, offline backup verification and a metadata-only inventory command. The updater's diagnostic snapshot now contains counts only; use a full encrypted backup for recovery.
- Limit public API traffic by IP and server capacity, including streaming requests. Validate requested output before provider dispatch. Public mode requires a supported single-generation transport; see the installation guide for limits.
- Add optional single-host public API mode with a local Nginx TLS configuration. Keep management and health private, enforce stored login and key requirements, and allow only four inference and model routes.
- Keep dashboard credentials, SSO roles, access requirements and automatic reset settings local during configuration restore. Reject inconsistent provider references and changed gateway permissions. Mask sensitive metadata in dashboard and CLI settings responses.
- Require offline systemd installation and Docker persistence checks before release. The container runs as UID 1000 and no longer changes ownership of bind mounts. Use `docker exec -it proxyroute node setup-password.mjs` on first boot without an explicit password.
- Hold the managed schema 16 upgrade until the existing host updater confirms health. Before confirmation a failed restart can revert to the old package and schema together.
- Persist automatic quota reset attempts before dispatch and flag uncertain outcomes for review instead of replaying them.
- Cover 14 translation regressions in CI. Preserve supported media, tool errors, instructions and output limits; reject unrepresentable inputs with a field-specific 400.
- SQLite migrations 17 and 18 encrypt provider credentials, proxy pools, node metadata and private settings. Optional Vault Transit support keeps the master key in Vault. Back up the separate provider key directory. Older releases require their matching database on rollback.
- Separate the credential-free dashboard summary from password-encrypted configuration backups. Restore keeps disabled gateway keys, stricter request limits, earlier expiry and current usage counters. Changed gateway identities require full SQLite recovery. Full host backups now require GnuPG and a separate passphrase file.
- Add a verified first-install helper for x86-64 systemd hosts and rehearse signed upgrades with the original updater.
- Lock dependencies, pin container images, restrict production runtime downloads and bind Compose ports to loopback by default.
- Require all four checks on the same commit and run attempt. Verify the archive and installer before drafting and all four remote file hashes before publishing. Exercise packaged installs, backup recovery and upgrades from the last signed stable release.

## 1.1.0

- Quota tracker: optionally use Codex and Claude limit-reset credits shortly before they expire (5 minutes by default), for all accounts or per account.

## 1.0.0

Initial ProxyRoute release: an OpenAI-compatible routing gateway with multi-provider
format translation, combo and account fallback, OAuth/API-key credential management,
usage tracking and security controls (SSO, RBAC, audit, signed offline updates).
