# Configuration

Development uses the repository's Next.js environment files; the packaged systemd service receives variables from its configured `EnvironmentFile`, while Docker receives them from its container environment or env file. The process environment takes precedence over Next.js env files. `NEXT_PUBLIC_*` values used by browser code are build-time values. The updater separately reads `/etc/default/proxyroute-update`; keep its data path and port aligned with the service. See [installation](INSTALL.md), [containers](../DOCKER.md), and [operations](OPERATIONS.md).

This is a summary of `.env.example` and runtime reads. Values in `.env.example` are examples, not necessarily code defaults. Protect all secret-bearing files. `Sensitive` below means changing or exposing the value affects security or credentials.

## Optional provider client settings

Only iFlow OAuth and the Edge TTS voice catalog need these settings. Set them
on the server at runtime, e.g. in the root-only `/etc/proxyroute.env`, then
restart the service. Keep them out of source control and browser variables.

- iFlow sign-in and refresh: set `PROXYROUTE_IFLOW_CLIENT_SECRET` and, for
  your own client registration, `PROXYROUTE_IFLOW_CLIENT_ID`. Without the
  secret, sign-in and refresh stop before contacting the token endpoint.
- Edge TTS voice listing: set `PROXYROUTE_EDGE_VOICES_TOKEN` only if you have
  an authorized value. Speech generation uses a separate session. Avoid
  logging outgoing query strings.

Do not reuse values from repository history. Existing users of these two
features must provision their own authorized values before upgrading.

## Minimum production configuration

Use unique random values, supplied by a protected environment file rather than committed to the repository. Set the bind host and proxy configuration for the deployment. `INITIAL_PASSWORD` can be omitted: the generated password is written to `DATA_DIR/initial-password` for local first login.

```dotenv
NODE_ENV=production
PORT=20128
DATA_DIR=/opt/proxyroute_data
JWT_SECRET=<long-random-secret>
INITIAL_PASSWORD=<unique-initial-password>
API_KEY_SECRET=<unique-random-secret>
MACHINE_ID_SALT=<unique-random-value>
```

## Server and network

| Variable | Default | Required | Description |
| --- | --- | --- | --- |
| `PORT` | Depends on launcher | No | Listening port; `.env.example` sets 20128; npm `start` passes 20127. |
| `HOSTNAME` | Depends on launcher | No | Server bind hostname. |
| `BASE_URL`, `NEXT_PUBLIC_BASE_URL` | Context-dependent | No | Base URLs used by application components; the public value also participates in dashboard origin checks. |
| `TRUSTED_PROXIES` | Loopback peers only | No | Comma-separated trusted proxy IPs/CIDRs. Security-sensitive; configure actual proxy hops only. |
| `PROXYROUTE_PUBLIC_HOST` | Unset | No | Lowercase DNS name for the [single-host public API](INSTALL.md#public-api-with-private-management). Requires a loopback listener and a local HTTPS proxy. |
| `PROXYROUTE_PUBLIC_TIMEOUT_SECONDS` | Unset | No | Overrides Profile → Security for public traffic. 0 disables the deadline, 1–86400 sets total seconds including streaming. No deadline by default. |
| `PROXYROUTE_BROKER_SOCKET` | Unset | No | Absolute Unix socket path for [brokered credentials](CREDENTIAL_BROKER.md). |
| `PROXYROUTE_H2C_MAX_BODY_SIZE` | `1mb` | No | Body limit for HTTP/2 cleartext upgrades, bounded by the Next.js proxy body limit; at most 16 body-bearing upgrades can buffer per process. |

## Security and secrets

| Variable | Default | Required | Description |
| --- | --- | --- | --- |
| `JWT_SECRET` | Local-only fallback | For non-loopback binding | Sensitive signing secret; use a long random value. |
| `INITIAL_PASSWORD` | Generated | No | Sensitive initial dashboard password; otherwise generated into `DATA_DIR/initial-password`. |
| `API_KEY_SECRET` | Legacy example value | No | Sensitive API key secret; verifier uses a generated persisted pepper if unset or left at the legacy default. Preserve the configured value for recovery. |
| `MACHINE_ID_SALT` | Legacy example value | No | Sensitive machine-ID salt; configure a deployment-specific value. |
| `AUTH_COOKIE_SECURE` | Not forced | No | `true` forces secure cookies; HTTPS requests also select secure cookies. |

## Authentication and SSO

| Variable | Default | Required | Description |
| --- | --- | --- | --- |
| `OIDC_ALLOWED_HOSTS` | Empty | No | Exact internal OIDC host allowlist; loopback, link-local and unspecified destinations remain blocked. |

SSO provider configuration and inference-key enforcement are managed in the dashboard. `REQUIRE_API_KEY` appears in `.env.example` but is not read by application runtime.

### Provider and configuration encryption (schemas 17 and 18)

| Variable | Behavior |
| --- | --- |
| `PROXYROUTE_PROVIDER_KEY_DIR` | Absolute directory outside the SQLite directory. New systemd installs use `/var/lib/proxyroute-keys`; existing hosts use `DATA_DIR/provider-keys` unless explicitly configured. Keep it on a separate persistent volume in production. |
| `PROXYROUTE_PROVIDER_KEY_MODE` | `local` creates private 32-byte key files on provisioning or rotation. `external` requires existing regular files named `v1.key`, `v2.key`, etc., readable by the service user only. `vault` obtains wrapped keys directly from Vault Transit. No automatic backend fallback. |
| `PROXYROUTE_VAULT_ADDR` | HTTPS origin only, e.g. `https://vault.example.org:8200`. No credentials, query string or path. |
| `PROXYROUTE_VAULT_KEY` | Pre-created Transit key name using letters, digits, underscores and hyphens. Mount: `transit`. |
| `PROXYROUTE_VAULT_TOKEN_FILE` | Absolute path to a private regular token file from Vault Agent, readable only by the service user (0400 or 0600). |
| `PROXYROUTE_VAULT_CA_FILE` | Optional PEM CA bundle to authenticate a private Vault endpoint. Defaults to the Node trust store. |
| `PROXYROUTE_PROVIDER_KEY_VERSION` | Normally unset. Only the current version or its immediate successor is valid. Follow [the rotation procedure](OPERATIONS.md#provider-key-rotation). |

Do not point an existing encrypted database at an empty key directory. Copy its matching keys first, with the service stopped. Keep the directory outside source checkouts, Docker build contexts, and the database backup set.

## Data and storage

| Variable | Default | Required | Description |
| --- | --- | --- | --- |
| `DATA_DIR` | Platform-specific user data directory | No | SQLite database, encryption material, identity and other state. Set explicitly for services. |
| `ALLOW_SQLJS` | Disabled by default | No | `1` opts into SQL.js fallback; in-memory operation risks lost writes on crash and does not support atomic multi-process quota enforcement. |

## Proxy, outbound and SSRF

| Variable | Default | Required | Description |
| --- | --- | --- | --- |
| `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` | Unset | No | Outbound proxy settings; lowercase equivalents are supported. URLs may contain sensitive credentials. |
| `PROXYROUTE_ALLOWED_PROVIDER_ORIGINS`, `PROXYROUTE_ALLOWED_PROXY_ORIGINS` | Unset | No | Optional comma separated exact origins for configurable providers and proxies. |
| `PROXYROUTE_PRIVATE_PROVIDER_ORIGINS`, `PROXYROUTE_PRIVATE_PROXY_ORIGINS` | Unset | No | Explicit origin exceptions for intended private services and proxies. |
| `PROXYROUTE_MCP_PROBE_URLS` | Empty | No | Comma-separated exact MCP URLs approved by the operator in addition to the marketplace registry. Local servers need an explicit entry and a local caller. Do not include credentials. Other targets must resolve to public addresses. Redirects are never followed. |
| `ALLOW_INSECURE_TLS_FALLBACK` | Disabled | No | `1` permits insecure TLS fallback; can expose provider credentials. Security-sensitive. |
| `SEARXNG_URL` | `http://localhost:8888/search` | No | SearXNG search endpoint. |

See the [outbound URL policy](architecture/outbound-url-policy.md) for private origin exceptions, TLS rules, and support for forward proxies and relays.

## Inference JSON body limits

| Variable | Default | Routes |
| --- | --- | --- |
| `PROXYROUTE_CHAT_MAX_BODY_SIZE` | `128mb` | Chat, messages, responses (including compact), Ollama and Gemini chat |
| `PROXYROUTE_COUNT_TOKENS_MAX_BODY_SIZE` | `128mb` | Messages token counting |
| `PROXYROUTE_EMBEDDINGS_MAX_BODY_SIZE` | `8mb` | Embeddings |
| `PROXYROUTE_FETCH_MAX_BODY_SIZE` | `1mb` | Web fetch |
| `PROXYROUTE_IMAGE_MAX_BODY_SIZE` | `1mb` | Image generation |
| `PROXYROUTE_SEARCH_MAX_BODY_SIZE` | `1mb` | Web search |
| `PROXYROUTE_SYSTEMONE_MAX_BODY_SIZE` | `1mb` | SystemOne |
| `PROXYROUTE_TTS_MAX_BODY_SIZE` | `1mb` | Speech and native Gemini TTS |

Caps accept bytes or `b`, `kb`, `mb` and `gb` suffixes (powers of 1024). Requests over the cap return HTTP 413. Keep proxy limits at least as large as these caps if clients should receive the API's JSON error. STT and video retain their separate limits.

## Logging and privacy

| Variable | Default | Required | Description |
| --- | --- | --- | --- |
| `ENABLE_REQUEST_LOGS` | Unset | No | Overrides metadata logging; does not independently enable body capture. |
| `OBSERVABILITY_ENABLED` | Enabled | No | `false` disables default observability unless overridden by settings or `ENABLE_REQUEST_LOGS`. |
| `LOG_RETENTION_MAX_DAYS` | 90 | No | Maximum configurable retention, 1–3650 days. When set, it also caps audit log retention, which otherwise defaults to 365 days. |
| `AUDIT_LOG_STDOUT` | Unset | No | `true` copies every completed audit event to stdout as one JSON line. See [audit trail](architecture/log-privacy.md#audit-trail). |
| `LOG_LEVEL`, `LOG_USAGE_VERBOSE` | See source | No | Logging verbosity controls; avoid disclosing sensitive information. |
| `OBSERVABILITY_MAX_RECORDS`, `OBSERVABILITY_BATCH_SIZE` | 200, 20 | No | Request detail buffer limits, overridden by dashboard settings. |
| `OBSERVABILITY_FLUSH_INTERVAL_MS`, `OBSERVABILITY_MAX_JSON_SIZE` | 5000, 5 | No | Flush interval in milliseconds and maximum JSON size in KiB; dashboard settings take precedence. |

## Updates

| Variable | Default | Required | Description |
| --- | --- | --- | --- |
| `PROXYROUTE_UPDATE_REPO` | Repository configured in source | No | Release repository for signing and updating. |
| `PROXYROUTE_UNIT`, `PROXYROUTE_PORT` | `proxyroute.service`, `20128` | No | Updater service and health-check port. |
| `PROXYROUTE_UPDATE_CACHE`, `PROXYROUTE_UPDATE_LIB` | `/var/cache/proxyroute-update`, `/usr/local/lib/proxyroute-update` | No | Updater cache and helper directories. |
| `PROXYROUTE_UPDATE_SIGNERS` | `/etc/proxyroute-update/allowed_signers` | No | Trusted SSH signing identities; security-sensitive. |
| `UPDATE_BACKUP`, `UPDATE_HEALTH_TIMEOUT`, `UPDATE_KEEP_BACKUPS` | `1`, `120`, `3` | No | Database copy before updates, health timeout in seconds and retained copies. With `UPDATE_BACKUP=0` a failed update cannot restore a changed database. |
| `PROXYROUTE_UPDATE_BACKUPS` | `/var/backups/proxyroute-update` | No | Root-only directory for these copies. |
| `RELEASE_SIGNING_KEY` | User SSH signing-key path | For non-default signing key | Sensitive private key for the maintainer's signing script; never place it on the host or in CI. |
| `XDG_STATE_HOME` | Platform user state directory | No | Parent for the local release manifest. |

## Limits

| Variable | Default | Required | Description |
| --- | --- | --- | --- |
| `STREAM_STALL_TIMEOUT_MS`, `STREAM_FIRST_CHUNK_TIMEOUT_MS` | 360000, 200000 | No | Stream stall and first-chunk timeouts. |
| `EMPTY_PEEK_DEADLINE_MS`, `FETCH_CONNECT_TIMEOUT_MS`, `FETCH_KEEPALIVE_TIMEOUT_MS` | 45000, 60000, 4000 | No | Empty-stream peek deadline, connection timeout and keepalive timeout. |
| `GEMINI_NATIVE_TTS_FETCH_TIMEOUT_MS` | 45000 | No | Native Gemini TTS fetch timeout. |
| `CODEX_MODEL_UNAVAILABLE_COOLDOWN_MS` | 21600000 | No | Codex model catalog unavailability cooldown. |

Per-key quotas, budgets and concurrency are dashboard policies, not environment variables. See [administration](ADMINISTRATION.md).

## Pricing sources

An exact custom tariff with valid input and output rates in USD per million
tokens takes precedence.
For model vendors and subscription routes, ProxyRoute then prefers LiteLLM
over models.dev. For gateways it prefers models.dev over LiteLLM. Lookup stays
within the matched provider or vendor and model. The bundled snapshot is the
last fallback for a matching rate. On subscription routes, catalog pricing
uses the model vendor's API-equivalent rate for reporting.

Automatic refresh is enabled by default. The first check is normally scheduled
one minute after startup and the regular interval is 58 minutes. Discovery or
missing-price events can request an early check, with at least 15 minutes
between starts.
Each source has a 60-second fetch timeout and retries independently, starting
with a 15-minute backoff that grows to four hours. A source's `Retry-After`
on HTTP 429 or 503 can extend that delay up to 24 hours. Set
`MODEL_CATALOG_SYNC=off` to disable automatic refresh. Administrators can
still use **Sync now** or `POST /api/models/catalog-sync`.

Model discovery runs separately, first after two minutes and then hourly by
default. Set `MODEL_DISCOVERY=off` to disable scheduled discovery or use
`MODEL_DISCOVERY_INTERVAL_HOURS` to set the interval (1–168 hours).

ProxyRoute keeps the last valid local prices when a source is unreachable or
its payload is rejected. It stores versioned tariffs in SQLite and mirrors
current catalogs to `DATA_DIR/model-pricing.json` and
`DATA_DIR/litellm-pricing.json`. When a few entries are missing or incomplete,
valid updates can proceed while affected entries retain their last good rates.
The source reports `degraded` with `coverageLoss`. A 304 response or restart
does not clear this warning. Widespread loss blocks publication for that source.
A separate `not-verified-24h` warning indicates that `lastVerifiedAt` is absent
or at least 24 hours old. See [usage analytics](architecture/usage-analytics.md)
for the rules that govern historical costs.

## Development and testing

| Variable | Default | Required | Description |
| --- | --- | --- | --- |
| `NODE_ENV` | Runtime-dependent | No | Selects production/development behavior. |
| `PROXYROUTE_INSTALL_TYPE` | Auto-detected | No | `community-scripts` marks a managed installation; detection also checks the managed service layout. |
| `INSTANCE_NAME` | Unused | No | Retained as a reference in `.env.example`; application runtime does not read it. |
| `CLOUD_URL`, `NEXT_PUBLIC_CLOUD_URL` | Context-dependent | No | Legacy compatibility values still read by some code; their presence does not enable cloud synchronization. |

## Additional runtime and integration variables

The following source-indexed inventory includes runtime, provider, CLI, framework, operating-system and internal process variables read in the requested source trees. They are not necessarily supported deployment knobs: many are set by the launcher or consumed only by a specific provider or debug path. Unless noted above, consult the linked source for conditional defaults, accepted values, precedence and whether a credential is sensitive. A blank/unset value is not always equivalent to `false`. Entries marked `*` do not appear in `.env.example`.

| Variable | Default | Required | Description |
| --- | --- | --- | --- |
| `__NEXT_PRIVATE_STANDALONE_CONFIG` * | See source | Conditional | Read in [src/instrumentation.js](../src/instrumentation.js). |
| `all_proxy` * | See source | Conditional | Read in [open-sse/utils/proxyFetch.js](../open-sse/utils/proxyFetch.js). |
| `ALL_PROXY` | See source | Conditional | Read in [open-sse/utils/proxyFetch.js](../open-sse/utils/proxyFetch.js). |
| `ALLOW_INSECURE_TLS_FALLBACK` | See source | Conditional | Read in [open-sse/utils/proxyFetch.js](../open-sse/utils/proxyFetch.js). |
| `ALLOW_SQLJS` | See source | Conditional | Read in [src/lib/db/driver.js](../src/lib/db/driver.js). |
| `API_KEY_SECRET` | See source | Conditional | Read in [src/shared/utils/apiKey.js](../src/shared/utils/apiKey.js). |
| `APPDATA` * | See source | Conditional | Read in [cli/src/cli/api/client.js](../cli/src/cli/api/client.js). |
| `AUDIT_LOG_STDOUT` | See source | Conditional | Read in [src/lib/observability/auditStream.js](../src/lib/observability/auditStream.js). |
| `AUTH_COOKIE_SECURE` | See source | Conditional | Read in [src/lib/auth/cookieTransport.js](../src/lib/auth/cookieTransport.js). |
| `AZURE_API_VERSION` * | See source | Conditional | Read in [open-sse/executors/azure.js](../open-sse/executors/azure.js). |
| `AZURE_DEPLOYMENT` * | See source | Conditional | Read in [open-sse/executors/azure.js](../open-sse/executors/azure.js). |
| `AZURE_ENDPOINT` * | See source | Conditional | Read in [open-sse/executors/azure.js](../open-sse/executors/azure.js). |
| `AZURE_ORGANIZATION` * | See source | Conditional | Read in [open-sse/executors/azure.js](../open-sse/executors/azure.js). |
| `BASE_URL` | See source | Conditional | Read in [src/lib/auth/saml.js](../src/lib/auth/saml.js). |
| `BG_REFRESH_DELAY_MS` * | See source | Conditional | Read in [src/sse/services/backgroundTokenRefresh.js](../src/sse/services/backgroundTokenRefresh.js). |
| `BG_REFRESH_GOOGLE_DELAY_MS` * | See source | Conditional | Read in [src/sse/services/backgroundTokenRefresh.js](../src/sse/services/backgroundTokenRefresh.js). |
| `CLAUDE_CLI_VERSION` * | See source | Conditional | Read in [open-sse/utils/claudeCliVersion.js](../open-sse/utils/claudeCliVersion.js). |
| `CLI_DEVIN_AGENT_TYPE` * | See source | Conditional | Read in [open-sse/executors/devin-cli.js](../open-sse/executors/devin-cli.js). |
| `CLI_DEVIN_BIN` * | See source | Conditional | Read in [open-sse/executors/devin-cli.js](../open-sse/executors/devin-cli.js). |
| `CLOUD_URL` | See source | Conditional | Read in [src/lib/db/repos/settingsRepo.js](../src/lib/db/repos/settingsRepo.js). |
| `CLOUDFLARED_PROTOCOL` * | See source | Conditional | Read in [src/lib/tunnel/cloudflare/cloudflared.js](../src/lib/tunnel/cloudflare/cloudflared.js). |
| `CODESPACES` * | See source | Conditional | Read in [cli/cli.js](../cli/cli.js). |
| `CODEX_CLI_VERSION` | See source | Conditional | Read in [open-sse/providers/registry/codex.js](../open-sse/providers/registry/codex.js). |
| `CODEX_MODEL_UNAVAILABLE_COOLDOWN_MS` | See source | Conditional | Read in [open-sse/config/errorConfig.js](../open-sse/config/errorConfig.js). |
| `COMMAND_CODE_API_BASE_URL` * | See source | Conditional | Read in [open-sse/services/usage/commandcode.js](../open-sse/services/usage/commandcode.js). |
| `COMPUTERNAME` * | See source | Conditional | Read in [src/lib/oauth/providers/xiaomi-mimo.js](../src/lib/oauth/providers/xiaomi-mimo.js). |
| `CURSOR_EMPTY_TURN_MAX_RETRIES` * | See source | Conditional | Read in [open-sse/executors/cursor.js](../open-sse/executors/cursor.js). |
| `CURSOR_EMPTY_TURN_RETRY_DELAY_MS` * | See source | Conditional | Read in [open-sse/executors/cursor.js](../open-sse/executors/cursor.js). |
| `CURSOR_PROTOBUF_DEBUG` * | See source | Conditional | Read in [open-sse/utils/cursorProtobuf.js](../open-sse/utils/cursorProtobuf.js). |
| `CURSOR_STREAM_DEBUG` * | See source | Conditional | Read in [open-sse/executors/cursor.js](../open-sse/executors/cursor.js). |
| `CURSOR_TAIL_ONLY_THRESHOLD` * | See source | Conditional | Read in [open-sse/executors/cursor.js](../open-sse/executors/cursor.js). |
| `DATA_DIR` | See source | Conditional | Read in [cli/src/cli/api/client.js](../cli/src/cli/api/client.js). |
| `DEBUG_BACKGROUND_TOKEN_REFRESH` * | See source | Conditional | Read in [custom-server.js](../custom-server.js). |
| `DEBUG_MITM` * | See source | Conditional | Read in [src/mitm/handlers/base.js](../src/mitm/handlers/base.js). |
| `DEVIN_MCP_RESULTS` * | See source | Conditional | Read in [open-sse/executors/devin-cli.js](../open-sse/executors/devin-cli.js). |
| `DEVIN_MCP_SERVERS` * | See source | Conditional | Read in [open-sse/executors/devin-cli.js](../open-sse/executors/devin-cli.js). |
| `DEVIN_MCP_TOOLS` * | See source | Conditional | Read in [open-sse/executors/devin-cli.js](../open-sse/executors/devin-cli.js). |
| `DEVIN_PERMISSION_MODE` * | See source | Conditional | Read in [open-sse/executors/devin-cli.js](../open-sse/executors/devin-cli.js). |
| `DISABLE_BACKGROUND_TOKEN_REFRESH` * | See source | Conditional | Read in [src/sse/services/backgroundTokenRefresh.js](../src/sse/services/backgroundTokenRefresh.js). |
| `DISPLAY` * | See source | Conditional | Read in [cli/src/cli/tray/autostart.js](../cli/src/cli/tray/autostart.js). |
| `EAGER_PROJECT_ID_REFRESH` * | See source | Conditional | Read in [src/sse/services/tokenRefresh.js](../src/sse/services/tokenRefresh.js). |
| `EMPTY_PEEK_DEADLINE_MS` * | See source | Conditional | Read in [open-sse/config/runtimeConfig.js](../open-sse/config/runtimeConfig.js). |
| `ENABLE_REQUEST_LOGS` | See source | Conditional | Read in [src/app/api/settings/route.js](../src/app/api/settings/route.js). |
| `ENABLE_TRANSLATOR` * | See source | Conditional | Read in [src/app/api/settings/route.js](../src/app/api/settings/route.js). |
| `FETCH_CONNECT_TIMEOUT_MS` * | See source | Conditional | Read in [open-sse/providers/schema.js](../open-sse/providers/schema.js). |
| `FETCH_FRESH_RETRY` * | See source | Conditional | Read in [open-sse/config/runtimeConfig.js](../open-sse/config/runtimeConfig.js). |
| `FETCH_KEEPALIVE_TIMEOUT_MS` * | See source | Conditional | Read in [open-sse/config/runtimeConfig.js](../open-sse/config/runtimeConfig.js). |
| `GEMINI_NATIVE_TTS_FETCH_TIMEOUT_MS` * | See source | Conditional | Read in [open-sse/config/runtimeConfig.js](../open-sse/config/runtimeConfig.js). |
| `GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN` * | See source | Conditional | Read in [cli/cli.js](../cli/cli.js). |
| `HEADROOM_URL` * | See source | Conditional | Read in [src/lib/db/repos/settingsRepo.js](../src/lib/db/repos/settingsRepo.js). |
| `HOME` * | See source | Conditional | Read in [src/lib/pxpipe/install.js](../src/lib/pxpipe/install.js). |
| `HOSTNAME` * | See source | Conditional | Read in [custom-server.js](../custom-server.js). |
| `http_proxy` * | See source | Conditional | Read in [open-sse/utils/proxyFetch.js](../open-sse/utils/proxyFetch.js). |
| `HTTP_PROXY` | See source | Conditional | Read in [open-sse/utils/proxyFetch.js](../open-sse/utils/proxyFetch.js). |
| `https_proxy` * | See source | Conditional | Read in [open-sse/utils/proxyFetch.js](../open-sse/utils/proxyFetch.js). |
| `HTTPS_PROXY` | See source | Conditional | Read in [open-sse/utils/proxyFetch.js](../open-sse/utils/proxyFetch.js). |
| `INITIAL_PASSWORD` | See source | Conditional | Read in [src/lib/auth/dashboardPassword.js](../src/lib/auth/dashboardPassword.js). |
| `JWT_SECRET` | See source | Conditional | Read in [custom-server.js](../custom-server.js). |
| `KIMI_CODING_OAUTH_CLIENT_ID` * | See source | Conditional | Read in [src/lib/oauth/constants/oauth.js](../src/lib/oauth/constants/oauth.js). |
| `KIMI_OAUTH_CLIENT_ID` * | See source | Conditional | Read in [src/lib/oauth/constants/oauth.js](../src/lib/oauth/constants/oauth.js). |
| `KIRO_CREATE_RESPONSE` * | See source | Conditional | Read in [open-sse/executors/kiro.js](../open-sse/executors/kiro.js). |
| `KIRO_INTEGRITY_GATE` * | See source | Conditional | Read in [open-sse/executors/kiro.js](../open-sse/executors/kiro.js). |
| `KIRO_TOOL_CALL_REPAIR` * | See source | Conditional | Read in [open-sse/executors/kiro.js](../open-sse/executors/kiro.js). |
| `LOCALAPPDATA` * | See source | Conditional | Read in [src/app/api/cli-tools/devin-settings/route.js](../src/app/api/cli-tools/devin-settings/route.js). |
| `LOG_LEVEL` * | See source | Conditional | Read in [src/sse/utils/logger.js](../src/sse/utils/logger.js). |
| `LOG_RETENTION_MAX_DAYS` | See source | Conditional | Read in [src/lib/db/logRetention.js](../src/lib/db/logRetention.js). |
| `LOG_USAGE_VERBOSE` * | See source | Conditional | Read in [open-sse/utils/usageTracking.js](../open-sse/utils/usageTracking.js). |
| `MACHINE_ID_SALT` | See source | Conditional | Read in [src/shared/utils/machineId.js](../src/shared/utils/machineId.js). |
| `MIMO_PLATFORM_URL` * | See source | Conditional | Read in [src/lib/oauth/constants/oauth.js](../src/lib/oauth/constants/oauth.js). |
| `MINIMAX_DESKTOP_DATA_DIR` * | See source | Conditional | Read in [open-sse/services/minimaxCodeLease.js](../open-sse/services/minimaxCodeLease.js). |
| `MITM_ROUTER_BASE` * | See source | Conditional | Read in [src/mitm/handlers/base.js](../src/mitm/handlers/base.js). |
| `MITM_SERVER_PATH` * | See source | Conditional | Read in [src/shared/services/initializeApp.js](../src/shared/services/initializeApp.js). |
| `NEXT_PHASE` * | See source | Conditional | Read in [src/instrumentation.js](../src/instrumentation.js). |
| `NEXT_PUBLIC_BASE_URL` | See source | Conditional | Read in [src/dashboardGuard.js](../src/dashboardGuard.js). |
| `NEXT_PUBLIC_CLOUD_URL` | See source | Conditional | Read in [src/app/(dashboard)/dashboard/cli-tools/components/ClaudeToolCard.js](../src/app/%28dashboard%29/dashboard/cli-tools/components/ClaudeToolCard.js). |
| `NEXT_RUNTIME` * | See source | Conditional | Read in [src/instrumentation.js](../src/instrumentation.js). |
| `PROXYROUTE_API_KEY` * | See source | Conditional | Read in [cli/src/cli/commands/xaiVideo.js](../cli/src/cli/commands/xaiVideo.js). |
| `PROXYROUTE_NO_PROXY` * | See source | Conditional | Read in [src/lib/network/outboundProxy.js](../src/lib/network/outboundProxy.js). |
| `PROXYROUTE_PASSWORD` * | See source | Conditional | Read in [cli/src/cli/commands/connect.js](../cli/src/cli/commands/connect.js). |
| `PROXYROUTE_PROXY_MANAGED` * | See source | Conditional | Read in [src/lib/network/outboundProxy.js](../src/lib/network/outboundProxy.js). |
| `PROXYROUTE_PROXY_URL` * | See source | Conditional | Read in [src/lib/network/outboundProxy.js](../src/lib/network/outboundProxy.js). |
| `PROXYROUTE_BIND_HOST` * | See source | Conditional | Read in [custom-server.js](../custom-server.js). |
| `PROXYROUTE_BROWSER_POOL` * | See source | Conditional | Read in [open-sse/services/obscura.js](../open-sse/services/obscura.js). |
| `PROXYROUTE_BUNDLED_RUNTIME` * | See source | Conditional | Read in [open-sse/services/lazyRuntime.js](../open-sse/services/lazyRuntime.js). |
| `PROXYROUTE_CLI_APP_DIR` * | See source | Conditional | Read in [cli/scripts/buildMitm.js](../cli/scripts/buildMitm.js). |
| `PROXYROUTE_KIRO_CREATE_RESPONSE` * | See source | Conditional | Read in [open-sse/executors/kiro.js](../open-sse/executors/kiro.js). |
| `PROXYROUTE_PEER_TOKEN` * | See source | Conditional | Read in [custom-server.js](../custom-server.js). |
| `PROXYROUTE_TLS_ECDH_CURVE` * | See source | Conditional | Read in [open-sse/utils/proxyFetch.js](../open-sse/utils/proxyFetch.js). |
| `PROXYROUTE_UPDATE_REPO` * | See source | Conditional | Read in [src/lib/releaseUpdate.js](../src/lib/releaseUpdate.js). |
| `no_proxy` * | See source | Conditional | Read in [open-sse/utils/proxyFetch.js](../open-sse/utils/proxyFetch.js). |
| `NO_PROXY` | See source | Conditional | Read in [open-sse/utils/proxyFetch.js](../open-sse/utils/proxyFetch.js). |
| `NODE_ENV` | See source | Conditional | Read in [src/instrumentation.js](../src/instrumentation.js). |
| `npm_command` * | See source | Conditional | Read in [cli/hooks/postinstall.js](../cli/hooks/postinstall.js). |
| `npm_package_version` * | See source | Conditional | Read in [open-sse/config/appConstants.js](../open-sse/config/appConstants.js). |
| `OBSCURA_BIN` * | See source | Conditional | Read in [open-sse/services/obscura.js](../open-sse/services/obscura.js). |
| `OBSCURA_CDP_ENDPOINT` * | See source | Conditional | Read in [open-sse/services/obscura.js](../open-sse/services/obscura.js). |
| `OBSCURA_PORT` * | See source | Conditional | Read in [open-sse/services/obscura.js](../open-sse/services/obscura.js). |
| `OBSERVABILITY_BATCH_SIZE` * | See source | Conditional | Read in [src/lib/db/repos/requestDetailsRepo.js](../src/lib/db/repos/requestDetailsRepo.js). |
| `OBSERVABILITY_ENABLED` | See source | Conditional | Read in [src/lib/db/repos/requestDetailsRepo.js](../src/lib/db/repos/requestDetailsRepo.js). |
| `OBSERVABILITY_FLUSH_INTERVAL_MS` * | See source | Conditional | Read in [src/lib/db/repos/requestDetailsRepo.js](../src/lib/db/repos/requestDetailsRepo.js). |
| `OBSERVABILITY_MAX_JSON_SIZE` * | See source | Conditional | Read in [src/lib/db/repos/requestDetailsRepo.js](../src/lib/db/repos/requestDetailsRepo.js). |
| `OBSERVABILITY_MAX_RECORDS` * | See source | Conditional | Read in [src/lib/db/repos/requestDetailsRepo.js](../src/lib/db/repos/requestDetailsRepo.js). |
| `OIDC_ALLOWED_HOSTS` | See source | Conditional | Read in [src/lib/auth/oidc.js](../src/lib/auth/oidc.js). |
| `ONBOARD_MAX_ATTEMPTS` * | See source | Conditional | Read in [open-sse/services/projectId.js](../open-sse/services/projectId.js). |
| `ONBOARD_RETRY_DELAY_MS` * | See source | Conditional | Read in [open-sse/services/projectId.js](../open-sse/services/projectId.js). |
| `OPENAI_API_KEY` * | See source | Conditional | Read in [open-sse/executors/azure.js](../open-sse/executors/azure.js). |
| `PATH` * | See source | Conditional | Read in [open-sse/services/obscura.js](../open-sse/services/obscura.js). |
| `PORT` | See source | Conditional | Read in [src/app/api/models/test/ping.js](../src/app/api/models/test/ping.js). |
| `ProgramFiles` * | See source | Conditional | Read in [src/lib/pxpipe/install.js](../src/lib/pxpipe/install.js). |
| `QODER_CONTEXT_TIER` * | See source | Conditional | Read in [open-sse/shared/qoder/contextTier.js](../open-sse/shared/qoder/contextTier.js). |
| `QODER_MODEL_QUEUE_MAX_WAIT_MS` * | See source | Conditional | Read in [open-sse/shared/qoder/queue.js](../open-sse/shared/qoder/queue.js). |
| `ROUTER_API_KEY` * | See source | Conditional | Read in [src/mitm/handlers/base.js](../src/mitm/handlers/base.js). |
| `SEARXNG_URL` | See source | Conditional | Read in [open-sse/providers/registry/searxng.js](../open-sse/providers/registry/searxng.js). |
| `SHUTDOWN_SECRET` * | See source | Conditional | Read in [src/app/api/shutdown/route.js](../src/app/api/shutdown/route.js). |
| `STREAM_FIRST_CHUNK_TIMEOUT_MS` * | See source | Conditional | Read in [open-sse/config/runtimeConfig.js](../open-sse/config/runtimeConfig.js). |
| `STREAM_STALL_TIMEOUT_MS` * | See source | Conditional | Read in [open-sse/config/runtimeConfig.js](../open-sse/config/runtimeConfig.js). |
| `STRICT_SSL` * | See source | Conditional | Read in [open-sse/utils/proxyFetch.js](../open-sse/utils/proxyFetch.js). |
| `SystemRoot` * | See source | Conditional | Read in [src/mitm/manager.js](../src/mitm/manager.js). |
| `TRAE_STREAM_TIMEOUT_MS` * | See source | Conditional | Read in [open-sse/executors/trae.js](../open-sse/executors/trae.js). |
| `TRAY_MODE` * | See source | Conditional | Read in [cli/cli.js](../cli/cli.js). |
| `TRUSTED_PROXIES` | See source | Conditional | Read in [custom-server.js](../custom-server.js). |
| `TUNNEL_TRANSPORT_PROTOCOL` * | See source | Conditional | Read in [src/lib/tunnel/cloudflare/cloudflared.js](../src/lib/tunnel/cloudflare/cloudflared.js). |
| `TUNNEL_WORKER_URL` * | See source | Conditional | Read in [src/lib/tunnel/cloudflare/config.js](../src/lib/tunnel/cloudflare/config.js). |
| `UPDATER_APP_PORT` * | See source | Conditional | Read in [src/lib/updater/updater.js](../src/lib/updater/updater.js). |
| `UPDATER_LINGER_MS` * | See source | Conditional | Read in [src/lib/updater/updater.js](../src/lib/updater/updater.js). |
| `UPDATER_PKG_NAME` * | See source | Conditional | Read in [src/lib/updater/updater.js](../src/lib/updater/updater.js). |
| `UPDATER_PORT` * | See source | Conditional | Read in [src/lib/updater/updater.js](../src/lib/updater/updater.js). |
| `UPDATER_RELAUNCH` * | See source | Conditional | Read in [src/lib/updater/updater.js](../src/lib/updater/updater.js). |
| `UPDATER_RELAUNCH_ARGS` * | See source | Conditional | Read in [src/lib/updater/updater.js](../src/lib/updater/updater.js). |
| `UPDATER_RELAUNCH_CMD` * | See source | Conditional | Read in [src/lib/updater/updater.js](../src/lib/updater/updater.js). |
| `UPDATER_RETRIES` * | See source | Conditional | Read in [src/lib/updater/updater.js](../src/lib/updater/updater.js). |
| `UPDATER_RETRY_DELAY_MS` * | See source | Conditional | Read in [src/lib/updater/updater.js](../src/lib/updater/updater.js). |
| `UPDATER_SCRIPT_PATH` * | See source | Conditional | Read in [src/lib/appUpdater.js](../src/lib/appUpdater.js). |
| `UPDATER_TAIL_LINES` * | See source | Conditional | Read in [src/lib/updater/updater.js](../src/lib/updater/updater.js). |
| `UPDATER_WAIT_CHECK_MS` * | See source | Conditional | Read in [src/lib/updater/updater.js](../src/lib/updater/updater.js). |
| `UPDATER_WAIT_MAX_MS` * | See source | Conditional | Read in [src/lib/updater/updater.js](../src/lib/updater/updater.js). |
| `UPDATER_WAIT_MIN_MS` * | See source | Conditional | Read in [src/lib/updater/updater.js](../src/lib/updater/updater.js). |
| `VIDEO_FETCH_TIMEOUT_MS` * | See source | Conditional | Read in [open-sse/handlers/videoCore.js](../open-sse/handlers/videoCore.js). |
| `XDG_CONFIG_HOME` * | See source | Conditional | Read in [cli/src/cli/commands/connectTools.js](../cli/src/cli/commands/connectTools.js). |
| `XDG_DATA_HOME` * | See source | Conditional | Read in [src/lib/oauth/utils/zedCredentials.js](../src/lib/oauth/utils/zedCredentials.js). |
