# Architecture

ProxyRoute combines a Next.js dashboard and API with the `open-sse` inference engine. The CLI package provides a launcher and management interface. Runtime settings and persistent records use SQLite; provider credentials and gateway keys must be treated as sensitive data.

## Inference flow

1. API route handlers under `src/app/api/v1/` accept inference requests. Chat requests pass to `src/sse/handlers/chat.js`.
2. The gateway resolves models, access, provider connections and routing policy. Budgeted requests take an additional admission and reservation path.
3. `open-sse/handlers/chatCore.js` handles the shared chat execution flow. Translators in `open-sse/translator/` adapt request and response formats; executors in `open-sse/executors/` call providers.
4. Observability code records request metadata and usage. Streaming responses remain streams; the lifecycle can end after the handler returns.

Other modalities have separate handlers under `src/sse/handlers/`. See [routing](architecture/routing.md), [budgeted inference](architecture/budget-inference.md), and [request correlation](architecture/request-correlation.md).

## Persistence

`src/lib/db/paths.js` places the database at `DATA_DIR/db/data.sqlite`. The adapter in `src/lib/db/driver.js` selects Bun SQLite on Bun, or better-sqlite3 then node:sqlite on Node. The sql.js fallback requires `ALLOW_SQLJS=1` in a release build. Migrations are in `src/lib/db/migrations/`; repositories in `src/lib/db/repos/` encapsulate settings, keys, usage and other records. Legacy JSON paths exist for migration; they are not the current primary store.

Gateway keys use encrypted storage and verifiers; key rotation and budget transactions require native SQLite. SQLite backups and operational recovery need to account for the database and its state; follow [operations](OPERATIONS.md) rather than copying a live database casually.

## Security and operations

Dashboard authentication and roles are separate from gateway API-key access. See [RBAC](architecture/rbac.md), [key connections](architecture/key-connections.md), [key rotation](architecture/key-rotation.md), and [log privacy](architecture/log-privacy.md). For configuration, deployment, backup and recovery see [configuration](CONFIGURATION.md), [installation](INSTALL.md), and [administration](ADMINISTRATION.md).

## Observability

[Live routes](architecture/live-routes.md) are process-local; [usage analytics](architecture/usage-analytics.md) derives reports from stored usage. [Notifications](architecture/notifications.md) have separate rules, storage and delivery components. [Headroom and catalog](architecture/headroom-catalog.md) describes optional compression and model metadata.

## System context and boundaries

```mermaid
flowchart LR
    Client[CLI or SDK] --> API[Compatibility API]
    Browser[Dashboard] --> Management[Management API]
    API --> Gateway[Gateway handlers]
    Gateway --> Core[Translation and execution core]
    Core --> Provider[Upstream providers]
    Gateway --> DB[(SQLite)]
    Management --> DB
    Core --> DB
```

The application owns local provider connections, routing policy, dashboard management and usage records. It does not control upstream provider availability or external clients. OAuth connections and API-key provider connections have different credential lifecycles from the gateway keys issued to clients.

## API map

Next.js rewrites compatibility routes to handlers in `src/app/api/v1/`. Dashboard and management routes are under `src/app/api/`. The public chat format is not the only supported client format.

| Area | Entry points |
| --- | --- |
| Chat | `src/app/api/v1/chat/completions/route.js`, `src/app/api/v1/messages/route.js`, `src/app/api/v1/responses/route.js` |
| Discovery | `src/app/api/v1/models/route.js`; dashboard model catalog under `src/app/api/models/` |
| Other inference | `src/app/api/v1/embeddings/`, `audio/`, `images/`, `videos/`, `search/`, and `web/` |
| Connections | `src/app/api/providers/`, `src/app/api/provider-nodes/`, and `src/app/api/oauth/` |
| Access | `src/app/api/keys/`, `src/app/api/auth/`, and `src/dashboardGuard.js` |
| Routing settings | `src/app/api/combos/`, `src/app/api/models/alias/`, and `src/app/api/pricing/` |
| Observability | `src/app/api/usage/`, `src/app/api/notifications/`, and `src/app/api/health/` |

`GET /api/health` reports process health; it is not a comprehensive provider or database readiness test. The CLI launcher and its management functions are under `cli/`.

## Chat lifecycle

```mermaid
sequenceDiagram
    participant Client
    participant Route as V1 route
    participant Gateway as Chat handler
    participant Core as Chat core
    participant Executor
    participant Provider
    participant DB as SQLite
    Client->>Route: Chat request
    Route->>Gateway: Admission and routing
    Gateway->>DB: Resolve configuration and credentials
    Gateway->>Core: Execute selected model
    Core->>Executor: Translate and dispatch
    Executor->>Provider: Upstream request
    Provider-->>Core: JSON or stream
    Core-->>Client: Translated response
    Core->>DB: Record usage and metadata
```

The model resolver handles provider/model identifiers, aliases and combinations. The selection path considers eligible accounts and their status before dispatch. Account fallback and combo fallback are separate: exhausting one account does not imply all models in a combination are exhausted. Error handling and available retries vary by provider and error; after stream output begins, replaying a request would risk duplicate output. See [routing](architecture/routing.md).

`open-sse/translator/index.js` coordinates format converters in `open-sse/translator/request/` and `open-sse/translator/response/`. Supported formats include OpenAI chat and Responses, Claude and Gemini. Executors under `open-sse/executors/` include provider-specific implementations as well as `default.js`. Translation checks run before dispatch. Unsupported inputs return HTTP 400 with `error.code=unsupported_feature` and `error.param` pointing to the field. Use inline base64 for Kiro images. The Cursor text transport rejects images and explicit output limits. Claude opaque thinking requires a Claude transport. Streaming helpers and usage extraction are under `open-sse/utils/`; not all providers report the same usage fields.

## OAuth and provider connections

As of schema 17, `providerConnections.data` contains a `sealed` envelope and selected operational health fields for SQLite JSON queries. Row identity, provider, auth type, names, email and routing columns remain queryable. API keys, OAuth credentials, raw error details and provider-specific metadata are inside the envelope. Each write uses a random 256-bit data key and AES-GCM with fresh 96-bit nonces for both data and key wrapping. Authenticated context includes the format, key version, purpose, connection ID, provider and auth type. The database contains a version and key check in `_meta.providerKek`, never the wrapping key. Schema 18 uses the same envelope bound to table and row ID for `proxyPools.data`, `providerNodes.data` and the private part of `settings.data`. The operational fields used directly by SQL (session epoch, log policy and automatic reset configuration) remain queryable; other settings default to encrypted. This is not full-file encryption. With Vault Transit the key directory stores only the wrapped application key for each Vault-backed version; a verified HTTPS call unwraps it before SQLite migration begins.

Automatic quota resets use `kv` scope `reset-credit-claims`, keyed by provider and connection ID. A SQLite writer transaction checks the live opt-in, account and expiry window, then durably records the request ID and a unique owner before dispatch. A hashed grant ID identifies the credit when available; otherwise timestamps within 60 seconds are treated as one credit. Pending or ambiguous records remain blocked across restarts. Only a confirmed refusal permits a new request ID. This coordinates workers sharing one native SQLite database; it does not coordinate independent databases or manual provider actions.

Provider onboarding routes under `src/app/api/oauth/` implement provider-specific OAuth or device flows. Successful connections are stored through the database repositories. During inference, refreshable credentials may be refreshed and persisted; retry behavior depends on the provider and failure. Connection health and cooldowns affect subsequent routing decisions. Treat access and refresh tokens as secrets even if they are not gateway keys.

## SQLite layout and adapter behavior

| Item | Purpose |
| --- | --- |
| `DATA_DIR/db/data.sqlite` | Main SQLite database for settings, connections, keys and usage |
| `DATA_DIR/db/backups/` | Schema-related backup location; not a substitute for complete backups |
| `DATA_DIR/key-encryption-key` | Key-encryption material needed with encrypted gateway keys |
| `DATA_DIR/key-verifier-pepper` | Local verifier material when the configured secret is not used |
| `DATA_DIR/model-pricing.json` | Refreshed model pricing catalog |
| Legacy JSON files in `DATA_DIR` | Import/migration inputs; not the primary database |

The native adapter uses SQLite WAL; the `-wal` and `-shm` files are part of an active database's operational state. `src/lib/db/migrate.js` and `src/lib/db/migrations/` apply schema changes. `src/lib/db/repos/` contains repositories for connections, keys, settings, pricing, combos, usage, audits and notifications. The `src/lib/localDb.js` and `src/lib/usageDb.js` compatibility modules expose database functionality to older callers.

Key ciphertext and verifier material are distinct from usage fingerprints. Migration backups can omit request details and older snapshots can contain secrets. Restore a consistent database with its matching encryption material and review revoked credentials before reopening traffic. See [key rotation](architecture/key-rotation.md) and [operations](OPERATIONS.md).

## Security boundaries

- Dashboard sessions and gateway API keys are distinct. The dashboard guard enforces administrator and viewer roles.
- When no initial password is configured, the application generates one under `DATA_DIR/initial-password`; protect that file.
- Gateway key policies can restrict models, provider connections, quotas, expiration and budgets.
- Provider and media outbound destinations are subject to relevant URL and SSRF checks; configurations still need careful review.
- Request details are metadata-only by default; privileged temporary debug capture and retention require special care.
- Reverse proxies, TLS termination, backup storage and upstream provider accounts remain deployment responsibilities.

## Usage, pricing and observability

Usage and daily aggregates are persisted in SQLite. Model pricing can use a user override, a catalog price, or bundled provider pricing. The model catalog refresh writes its local pricing snapshot; see `src/lib/modelCatalog/sync.js` and `open-sse/providers/catalogPricingFile.js`.

`src/lib/observability/requestContext.js` assigns request IDs to instrumented inference, and live routes track requests within one process. Dashboard analytics and export query persisted usage, not the live ring. Debug logs and backups may still contain sensitive information even when redaction is enabled. See [usage analytics](architecture/usage-analytics.md), [request correlation](architecture/request-correlation.md), and [log privacy](architecture/log-privacy.md).

## Deployment checks

Use the installation and operations guides for supported service setup and recovery. Before exposing a deployment, confirm dashboard authentication, the intended listening interface, trusted reverse proxy configuration, persistent `DATA_DIR`, and a restorable backup. Verify provider connectivity separately from the health endpoint. Test a client with the actual configured base URL and a gateway key, without posting that key in logs or documentation.

See [installation](INSTALL.md), [configuration](CONFIGURATION.md), [container deployment](../DOCKER.md), and [administration](ADMINISTRATION.md).

## Module reference

| Module | Responsibility |
| --- | --- |
| `src/sse/services/model.js` | Gateway-side model resolution |
| `src/sse/services/auth.js` | Provider credential selection |
| `src/sse/services/accountLoad.js` | In-process account load tracking |
| `open-sse/services/accountFallback.js` | Account fallback decisions |
| `open-sse/services/provider.js` | Provider and format configuration |
| `open-sse/translator/formats.js` | Translation format constants |
| `open-sse/utils/stream.js`, `open-sse/utils/streamHandler.js` | Streaming and transformation helpers |
| `open-sse/utils/usageTracking.js` | Usage normalization and tracking |
| `src/lib/db/repos/apiKeysRepo.js` | Gateway key persistence |
| `src/lib/db/repos/budgetLedger.js` | Budget reservations and settlement |
| `src/lib/db/repos/usageAnalyticsRepo.js` | Usage reporting queries |
| `src/lib/db/repos/notificationsRepo.js` | Notification persistence |
| `src/lib/observability/liveRoutes.js` | Process-local inference lifecycle |

## Data relationships

A gateway key has a stable ID, encrypted key material, verifier, policy and optional connection restrictions. Retired fingerprints associate previous key versions with the same key ID. A budget reservation belongs to a key and uses a request ID for correlation. Usage history can record a request ID, connection and cost. These are logically associated data, not a claim that every relationship has a declared SQLite foreign key.

Provider connections store provider account configuration and credentials. Combinations define model routing choices. Aliases and pricing settings are managed separately. Audit and notification records have their own repositories and retention rules. See `src/lib/db/schema.js` and the numbered migrations for the exact schema rather than assuming a static diagram covers every release.

## Failures and recovery

| Failure | Boundary |
| --- | --- |
| Provider unavailable or rate limited | Eligibility, cooldown and fallback depend on the provider and failure |
| Expired provider token | Refresh is attempted where supported; reauthentication may still be necessary |
| Incomplete stream | Client output and budget settlement may already have started; replay is not generally safe |
| Missing provider usage | Analytics may be incomplete; budget settlement follows its conservative reservation contract |
| SQLite migration failure | Startup must not be assumed healthy; inspect errors and recover using a verified backup |
| Lost key-encryption material | Encrypted gateway keys cannot be recovered from SQLite alone |
| Gateway process stopped | Its own notifications and process-local live-route stream are unavailable |

## Configuration boundaries

`DATA_DIR` determines local data placement. `JWT_SECRET` and dashboard login configuration affect sessions; gateway key verifier configuration is separate. `TRUSTED_PROXIES` affects reverse-proxy trust, while standard outbound proxy environment variables affect provider traffic. `ALLOW_SQLJS=1` is an explicit fallback opt-in, not a replacement for native SQLite features. For definitions, defaults and deployment-specific cautions, see [configuration](CONFIGURATION.md).

A source build is available through `npm run build`. Build success does not prove upstream provider connectivity, correct reverse-proxy trust or restore readiness. Use a disposable environment for a restore rehearsal and validate the result before relying on the backup in production.

## Security controls

| Control | Scope |
| --- | --- |
| Dashboard initialization | A random initial password is written to the data directory when no password is configured; changing it removes the file. |
| CSRF | State-changing dashboard API requests use origin or referer checks, with separate treatment for gateway, CLI-token and SSO callback paths. |
| Provider destinations | Provider URL probes and configured nodes use guarded fetch; private provider targets require explicit configuration. |
| Media inputs | Remote image fetching applies destination, size and timeout checks; upload handlers enforce modality-specific limits. |
| API key controls | Model access, allowed accounts, expiry, request windows and budget limits are distinct checks. |
| Daybreak Blue | Access-program keys have program-specific model restrictions; context variants can be unavailable even when a base model is listed. |
| Video polling | Video jobs are tied to the creating key and recorded connection; later polls recheck authorization. |
| Backups | Startup scrubs plaintext gateway keys from managed historical backups; unrelated external copies still need protection. |
| Updates | The updater verifies a signed release and validates installation before service replacement. |

These controls do not remove the need to secure the host, protect the data directory and ensure that upstream accounts are appropriately authorized. Details and procedures belong in [administration](ADMINISTRATION.md) and [operations](OPERATIONS.md).

## Paths, ports and local development

The default data directory is `~/.proxyroute` on Unix and `%APPDATA%/proxyroute` on Windows; `DATA_DIR` overrides it. If the configured location is unusable, `src/lib/dataDir.js` can fall back to the default, so check startup logs and verify the actual data location. The source development and start scripts use port `20127`; the packaged CLI and deployment configuration may use a different port. Always use the port configured for the installation rather than assuming both are identical.

The application can run behind a reverse proxy or as a local process. Reverse-proxy trust, TLS termination, filesystem permissions and service management are operational choices rather than properties automatically supplied by the inference engine. See [installation](INSTALL.md) and [configuration](CONFIGURATION.md).

## Deployment review checklist

1. Identify the installed build, runtime, service unit and actual data directory.
2. Verify required login, administrator recovery, role mappings and proxy trust.
3. Protect SQLite, its key-encryption material and all backup destinations.
4. Create a consistent backup and rehearse restoration before applying migrations.
5. Confirm expected model access, account eligibility and budget policies with a test key.
6. Check both non-streaming and streaming clients using a provider account intended for testing.
7. Verify monitoring outside the gateway process and review notification destinations.
8. For managed updates, verify signer authorization and the host-specific rollback procedure.

## Compatibility Route Inventory

These are source handlers, not a promise that every HTTP method or key policy is supported by every handler. Check the exported methods and the relevant authorization wrapper before calling or modifying a route.

- `src/app/api/v1/api/chat/route.js`
- `src/app/api/v1/audio/speech/route.js`
- `src/app/api/v1/audio/transcriptions/route.js`
- `src/app/api/v1/audio/voices/route.js`
- `src/app/api/v1/chat/completions/route.js`
- `src/app/api/v1/embeddings/route.js`
- `src/app/api/v1/images/generations/route.js`
- `src/app/api/v1/messages/count_tokens/route.js`
- `src/app/api/v1/messages/route.js`
- `src/app/api/v1/models/[...model]/route.js`
- `src/app/api/v1/models/info/route.js`
- `src/app/api/v1/models/route.js`
- `src/app/api/v1/responses/compact/route.js`
- `src/app/api/v1/responses/route.js`
- `src/app/api/v1/route.js`
- `src/app/api/v1/search/route.js`
- `src/app/api/v1/systemone/route.js`
- `src/app/api/v1/videos/[id]/route.js`
- `src/app/api/v1/videos/edits/route.js`
- `src/app/api/v1/videos/extensions/route.js`
- `src/app/api/v1/videos/generations/route.js`
- `src/app/api/v1/web/fetch/route.js`

## Gemini-Compatible Route Inventory

These are source handlers, not a promise that every HTTP method or key policy is supported by every handler. Check the exported methods and the relevant authorization wrapper before calling or modifying a route.

- `src/app/api/v1beta/models/[...path]/route.js`
- `src/app/api/v1beta/models/route.js`

## Database Migration Inventory

These versioned migration files are applied through the migration runner. Their presence does not prove that a particular installation has applied them.

- `src/lib/db/migrations/001-initial.js`
- `src/lib/db/migrations/002-key-policy.js`
- `src/lib/db/migrations/003-key-budgets.js`
- `src/lib/db/migrations/004-calendar-request-quotas.js`
- `src/lib/db/migrations/005-key-verifiers.js`
- `src/lib/db/migrations/006-encrypted-gateway-keys.js`
- `src/lib/db/migrations/007-request-id.js`
- `src/lib/db/migrations/008-log-privacy.js`
- `src/lib/db/migrations/009-notifications.js`
- `src/lib/db/migrations/010-key-ownership.js`
- `src/lib/db/migrations/011-key-connections.js`
- `src/lib/db/migrations/012-key-blocked-providers.js`
- `src/lib/db/migrations/013-request-body-expiry-index.js`
- `src/lib/db/migrations/014-key-access-program.js`
- `src/lib/db/migrations/015-video-jobs.js`
- `src/lib/db/migrations/index.js`

## Repository Inventory

Repositories encapsulate domain-specific database operations. Some operations require native SQLite; check the individual implementation before changing its concurrency assumptions.

- `src/lib/db/repos/aliasRepo.js`
- `src/lib/db/repos/apiKeysRepo.js`
- `src/lib/db/repos/auditRepo.js`
- `src/lib/db/repos/budgetLedger.js`
- `src/lib/db/repos/combosRepo.js`
- `src/lib/db/repos/connectionsRepo.js`
- `src/lib/db/repos/disabledModelsRepo.js`
- `src/lib/db/repos/keyAdmission.js`
- `src/lib/db/repos/keyConnectionsRepo.js`
- `src/lib/db/repos/keyRotation.js`
- `src/lib/db/repos/nodesRepo.js`
- `src/lib/db/repos/notificationsRepo.js`
- `src/lib/db/repos/pricingRepo.js`
- `src/lib/db/repos/providerHealthRepo.js`
- `src/lib/db/repos/proxyPoolsRepo.js`
- `src/lib/db/repos/requestDetailsRepo.js`
- `src/lib/db/repos/requestWindowSql.js`
- `src/lib/db/repos/settingsRepo.js`
- `src/lib/db/repos/usageAnalyticsRepo.js`
- `src/lib/db/repos/usageRepo.js`
- `src/lib/db/repos/usageReportSql.js`
- `src/lib/db/repos/videoJobsRepo.js`

## Executor Source Inventory

This is a source-file inventory, including shared executor helpers, not a guarantee that every file is a selectable provider. Provider registration and dispatch determine which executor is used.

- `open-sse/executors/antigravity.js`
- `open-sse/executors/azure.js`
- `open-sse/executors/base.js`
- `open-sse/executors/bedrock.js`
- `open-sse/executors/browserExecutableCheck.js`
- `open-sse/executors/chatgpt-web/adapter.js`
- `open-sse/executors/chatgpt-web/attachments.js`
- `open-sse/executors/chatgpt-web/browserSession.js`
- `open-sse/executors/chatgpt-web/chatHttp.js`
- `open-sse/executors/chatgpt-web/deltaV1.js`
- `open-sse/executors/chatgpt-web/firstParty.js`
- `open-sse/executors/chatgpt-web/imageGen.js`
- `open-sse/executors/chatgpt-web/imageGenHttp.js`
- `open-sse/executors/chatgpt-web/imageSniff.js`
- `open-sse/executors/chatgpt-web/sentinel.js`
- `open-sse/executors/chatgpt-web.js`
- `open-sse/executors/chatgptWebTools.js`
- `open-sse/executors/codebuddy-cn.js`
- `open-sse/executors/codebuddy-intl.js`
- `open-sse/executors/codex.js`
- `open-sse/executors/commandcode.js`
- `open-sse/executors/cursor.js`
- `open-sse/executors/deepseek-web/pow.js`
- `open-sse/executors/deepseek-web/stream-format.js`
- `open-sse/executors/deepseek-web-done-terminator.js`
- `open-sse/executors/deepseek-web.js`
- `open-sse/executors/default.js`
- `open-sse/executors/devin-cli.js`
- `open-sse/executors/gemini-cli.js`
- `open-sse/executors/gemini-web/browserLease.js`
- `open-sse/executors/gemini-web/capabilities.js`
- `open-sse/executors/gemini-web/domCapture.js`
- `open-sse/executors/gemini-web/imageGen.js`
- `open-sse/executors/gemini-web/modeSelection.js`
- `open-sse/executors/gemini-web.js`
- `open-sse/executors/github.js`
- `open-sse/executors/grok-cli.js`
- `open-sse/executors/grok-web-tools.js`
- `open-sse/executors/grok-web.js`
- `open-sse/executors/iflow.js`
- `open-sse/executors/index.js`
- `open-sse/executors/kimchi.js`
- `open-sse/executors/kiro.js`
- `open-sse/executors/mimo-free.js`
- `open-sse/executors/minimax-code.js`
- `open-sse/executors/muse-web/dom.js`
- `open-sse/executors/muse-web/prompt.js`
- `open-sse/executors/muse-web/session.js`
- `open-sse/executors/muse-web.js`
- `open-sse/executors/ollama-local.js`
- `open-sse/executors/opencode-go.js`
- `open-sse/executors/opencode-zen.js`
- `open-sse/executors/opencode.js`
- `open-sse/executors/perplexity-web.js`
- `open-sse/executors/qoder.js`
- `open-sse/executors/trae.js`
- `open-sse/executors/uc-web.js`
- `open-sse/executors/veoaifree-web.js`
- `open-sse/executors/vertex.js`
- `open-sse/executors/windsurf.js`
- `open-sse/executors/xiaomi-mimo.js`
- `open-sse/executors/xiaomi-tokenplan.js`
- `open-sse/executors/zed.js`

## Runtime and data lifecycle

A typical process initializes configuration, resolves the data directory and selects an SQLite adapter before handling persistent state. Schema initialization runs migrations and checks gateway encryption material. A failure in required key material is not equivalent to an empty database: replacing the key file would make existing encrypted values unreadable. The application also starts periodic maintenance for retained usage and request details.

For a newly provisioned dashboard without an explicit initial password, the generated initial password is delivered through the data directory. Protect both directory and file permissions and complete the initial password change. Dashboard sessions, provider credentials, gateway bearer keys, notification channel secrets and the encryption key have different purposes; revoking one does not necessarily revoke all the others.

A provider connection may be enabled but unusable due to reauthentication, an active cooldown, lack of quota, or key-level connection restrictions. A model may appear in discovery but still fail for a particular account or policy. Troubleshooting therefore needs both the request context and current connection state, without sending sensitive credentials to an issue tracker.

## Operational separation of concerns

| Concern | Local application responsibility | Deployment responsibility |
| --- | --- | --- |
| Dashboard authorization | Session verification, roles and protected handlers | Configure login, identity provider, proxy trust and recovery access. |
| Gateway authorization | Key verification, access policy and configured admission limits | Issue least-privilege keys and distribute or revoke them securely. |
| Provider execution | Translate and dispatch through configured adapters | Maintain upstream credentials, account permissions and capacity. |
| Data persistence | SQLite records, schema migration and retention | Protect persistent storage, key material, backups and restore procedures. |
| Notifications | Evaluate configured rules and deliver to configured channels | Test channels and run independent monitoring for a stopped gateway. |
| Release updates | Verify and install using the release scripts when configured | Provision authorized signers, service ownership and rollback processes. |
| Network boundaries | Validate supported outbound target classes and enforce application guards | Configure TLS, firewall, DNS, ingress limits and network access. |

## Request-format boundaries

- A client can send different compatible request formats; source format is identified and translated for the chosen provider.
- Translator code operates on request and response representations, while executors own provider-specific transport behavior.
- Streaming and non-streaming requests use different response handling; an HTTP response header does not mean an SSE body completed.
- Provider model naming and advertised capabilities do not guarantee identical capabilities for all upstream accounts.
- A tool-capable or multimodal request is not automatically eligible for a key with the restricted budgeted-text contract.
- Non-chat modalities have dedicated handlers; do not assume all chat fallback, usage or format rules apply to them.

## Backup and rollback boundary

The live database, SQLite sidecars, gateway encryption key and verifier material must be treated as a coordinated state. The backup tool provides a supported means to capture a consistent copy; follow its actual options in [operations](OPERATIONS.md). A scrubbed or secrets-excluded backup can require key reissue or provider reconnection. Migration snapshots and arbitrary copies of the live main database alone are not guaranteed complete restores.

A rollback to an application that expects an older schema can require restoring a compatible pre-migration database. That can also restore an earlier security state, including older credentials and sessions. Restore in isolation, verify what was restored, rotate or revoke as needed, then reopen traffic. Keep external copies and client configuration under the same retention and secrecy review as the primary data directory.

## Compatibility and provider-specific behavior

`src/lib/localDb.js` and `src/lib/usageDb.js` are compatibility entry points over the SQLite implementation. The application should not be described as using a JSON file as its active database merely because the migration code recognizes legacy JSON input. `src/app/api/v1/route.js` is also not a substitute for the main model discovery route in `src/app/api/v1/models/route.js`.

Some provider integrations require behavior beyond generic OpenAI-compatible request translation. For example, `open-sse/utils/opencodeFingerprint.js` prepares the OpenCode free-tier tool fingerprint. When caller tool names collide with the fingerprint names, the code either uses a compatible definition or aliases the caller's tool and restores its name on the response path. The bundled fingerprint tool descriptions are fixed captured definitions, so their wording is not a statement about the operating system of the client using the gateway.

Provider credential refresh is also provider-specific. An account can need reauthentication even when its stored connection still exists. Do not assume that reconnecting a gateway client or rotating a gateway key refreshes provider OAuth credentials.

## Debugging a request across layers

1. Verify the client base URL, route and request format.
2. Identify the gateway key's model, account, expiry and quota policy without exposing the key.
3. Confirm the selected model resolves to the intended provider or combination.
4. Review eligible account health, quota observations and cooldowns.
5. Use the instrumented response's request ID to search authorized usage records.
6. Distinguish an upstream error from a translation, authentication or local admission error.
7. For streams, distinguish response headers, first output and clean stream completion.
8. For a budgeted key, inspect reservation and settlement separately from display estimates.
9. If reproducing with body debugging, use a short authorized window and follow retention guidance.
10. Redact credentials, sensitive content and endpoint query strings before sharing findings.

The same process applies to a failed request even if the lightweight health endpoint succeeds. For systematic details see [request correlation](architecture/request-correlation.md), [routing](architecture/routing.md), [budgeted inference](architecture/budget-inference.md), and [log privacy](architecture/log-privacy.md).
