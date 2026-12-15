# Log privacy

`src/lib/observability/logPrivacy.js` provides redaction helpers used by `src/sse/utils/logger.js` and other logging paths. `open-sse/utils/logUrl.js` provides a URL logging helper that retains origin and path while omitting query and fragment data; sensitive values and structured fields receive additional redaction where those helpers are used.

Redaction is a defense in depth, not a guarantee that all logs or stored request details are safe to publish. Restrict access, follow retention policy, and review diagnostics before sharing them. See [operations](../OPERATIONS.md).

## Request detail capture

Request metadata and optional body capture are separate controls. The default is metadata-only; body capture is a privileged, temporary debug operation. Redaction does not make arbitrary prompt or response content suitable for public distribution. Treat the database, exports and backups as sensitive and apply an explicit retention policy.

The `redactLogValue` helper masks common secret-like fields and values. `redactDetails` replaces body fields in ordinary detail responses; `detailMetadata` selects a narrower metadata representation. These functions cannot guarantee that a secret in an unexpected format will be detected. `open-sse/utils/logUrl.js` avoids URL query and fragment disclosure when callers use it.

## Operational practice

- Restrict administrative access to logs and request details.
- Use the shortest practical debug window and inspect output before sharing.
- Do not paste bearer tokens, provider credentials, prompts or raw upstream error bodies into issue reports.
- Consider database backups and older client configuration when rotating or deleting a secret.
- Correlate safe metadata by request ID; it is not a substitute for access control.

See [request correlation](request-correlation.md) and [operations](../OPERATIONS.md).

## Debug capture and retention

An authenticated administrator or authorized CLI can request a time-limited body-debug window through `POST /api/settings/debug-logging`:

```json
{"minutes":15}
```

The accepted duration is an integer from 1 to 1440 minutes. `DELETE /api/settings/debug-logging` ends the window. The general settings API, environment variable and JSON import do not grant this debug permission. `ENABLE_REQUEST_LOGS` controls metadata collection rather than enabling body capture.

Captured bodies pass redaction before they enter the write queue, and the database setting and expiry are checked again at write time. Redaction is best effort and personal information may remain. The ordinary request-detail list does not reveal captured bodies. Expired body data is cleaned at startup and periodically; clearing a row is not forensic erasure of SQLite pages or external copies.

`auditRetentionDays` controls retention for usage history, daily aggregates, request details and audit records. The default is 90 days. `LOG_RETENTION_MAX_DAYS` can change the permitted upper bound; the cleanup job is bounded and does not delete budget reservations or quota counters. Review `src/lib/db/logRetention.js` before changing retention.

## Audit trail and disk pressure

Audit records cover authentication and session actions, key and provider management, settings, debug mode and data transfer. Settings events record field names rather than their values. The administrator-only `GET /api/audit-log` supports time, action and pagination filters. Audit history is not included in JSON export.

Disk-space monitoring can warn administrators and remove captured bodies early under severe pressure. Deleting records does not necessarily shrink the SQLite file immediately. Ensure adequate capacity and back up securely; do not rely on cleanup as a substitute for capacity monitoring.

## Metadata and queue behavior

New request-detail records use `detailMetadata` to select the request ID, UTC timestamp, provider, model, connection ID, status, numeric token and latency measurements, and an error category. The application does not treat a caller-provided free-form object as an automatically safe log record. A deliberately disabled observability setting remains disabled unless the metadata-only environment override is set.

The request-detail repository defaults to 200 records, batches 20 records or flushes after 5 seconds, and limits individual JSON fields to 5 KiB before its truncation representation is used. These are repository defaults, not a guarantee that every deployment uses them: the observability settings and environment variables can override them. Redaction occurs before truncation, including for nested arrays, structured values and JSON-encoded strings.

The debug endpoint returns `debugBodyLoggingUntil` in UTC. Queued body data is written only if its captured window is still the active window at transaction time. The body expiration is the active window's end plus 24 hours; stopping or changing a window changes the applicable expiry. Metadata retention and body retention are separate. Migration 008 strips unauthorized legacy bodies, but does not delete old log files, snapshots, exports or external backups.

## Retention configuration

| Setting | Behavior |
| --- | --- |
| `auditRetentionDays` | Applies to usage history, daily usage totals, request details and audit records. |
| Default | 90 days, subject to a lower configured ceiling. |
| `LOG_RETENTION_MAX_DAYS` | Sets the permitted maximum from 1 through 3650 days; invalid input falls back to 90. |
| Background cleanup | Runs in bounded batches; budget reservations and request quota counters are outside this cleanup. |
| Request-detail record cap | Defaults to 200 unless observability configuration overrides it. |

Raising the ceiling does not automatically extend the default retention. Reducing it below 90 limits both the default and existing effective setting. Cleanup at database initialization and periodically thereafter is row-level deletion or redaction, not secure physical erasure.

## Disk pressure and audit access

The administrator disk-space endpoint is `GET /api/settings/database/disk-space`. The warning level is below 15% available or 2 GiB available; critical is below 5% or 512 MiB. At critical level the maintenance job removes stored debug bodies even if their normal expiry has not yet passed. SQLite may reuse pages without shrinking its file immediately.

An authorized administrator can filter the audit trail by action, dates and page. Example request target:

```text
/api/audit-log?startDate=2026-11-01T00:00:00Z&endDate=2026-12-01T00:00:00Z&action=key.rotate&page=1&pageSize=25
```

The date boundaries are inclusive; results are ordered newest first with the ID as a tie-breaker. Page size is 1–100. JSON configuration export does not carry the audit history, and import preserves the local history. If an audit insert fails, the application emits a warning rather than changing the underlying action's result. Review the response and protection of the audit store independently of the action itself.

The audit IP uses the verified TCP peer supplied by `custom-server.js`; it does not blindly trust an `X-Forwarded-For` header as the audit address. Behind a local reverse proxy the recorded peer can therefore be the proxy. A request lacking the server's authenticated peer metadata has no verified peer address.

## Historical Test Failures

The original report described 174 targeted passes across 10 files and a full run with 5,119 passes, 72 failures, 113 skips and one TODO. It reported testing synthetic credentials, retention, body expiry, access control and SQLite migration. It did not report browser visual acceptance or a standalone deployment. These figures are retained from the old report and were not independently reproduced in this documentation pass.

The previous project report recorded the following full-suite failures. This is historical evidence, not the result of a new run or a claim about the current checkout. Test names are retained to make comparison with future test reports possible. The previous report also noted collection or hook failures; consult a fresh run for their current status.

`translator/golden-url-header.test.js`

- GOLDEN buildHeaders (default executor providers) cline → headers (apiKey / oauth)
- GOLDEN buildHeaders (default executor providers) clinepass → headers (apiKey / oauth)
- GOLDEN buildHeaders (default executor providers) codebuddy-cn → headers (apiKey / oauth)
- GOLDEN buildHeaders (default executor providers) codebuddy-intl → headers (apiKey / oauth)
- GOLDEN buildHeaders (default executor providers) kimi → headers (apiKey / oauth)
- GOLDEN buildHeaders (default executor providers) minimax-code → headers (apiKey / oauth)
- GOLDEN buildHeaders (default executor providers) minimax-code-global → headers (apiKey / oauth)

`unit/claude-header-forwarding.test.js`

- proxyAwareFetch — api.anthropic.com routing routes api.anthropic.com to gotScraping (non-streaming) and returns ok response
- proxyAwareFetch — api.anthropic.com routing falls back gracefully when got-scraping throws on non-streaming path
- proxyAwareFetch — api.anthropic.com routing does NOT route non-Anthropic hosts through gotScraping

`unit/cli-launcher-process.test.js`

- port helpers isPortInUse is true for a listening port and false once closed
- port helpers waitForPortFree resolves immediately when the port is already free
- port helpers waitForPortFree resolves as soon as the port is released
- port helpers waitForPortFree gives up after the timeout

`unit/cli-xai-video.test.js`

- run (against a mock gateway) creates, polls to done, downloads the MP4, and exits 0
- run (against a mock gateway) exits non-zero when the job fails, without leaving files
- run (against a mock gateway) exits non-zero when polling exceeds the timeout
- run (against a mock gateway) reports a helpful error when no xAI account is connected
- downloadToFile downloads via .part and renames atomically
- downloadToFile follows redirects
- downloadToFile removes the .part file when the download fails

`unit/codex-refresh-token.test.js`

- Codex Refresh Token refreshCodexToken should return new refresh_token when server provides one (token rotation)
- Codex Refresh Token refreshCodexToken should keep old refresh_token when server does not return new one
- Codex Refresh Token CodexExecutor credential lifecycle should refresh Codex credentials and preserve omitted id_token
- Codex Refresh Token CodexExecutor credential lifecycle should de-duplicate concurrent refreshes for the same Codex connection

`unit/codex-stt-persisted-refresh.test.js`

- uses the real persisted refresh service before sending expired-account OAuth audio

`unit/codex-stt-transport.test.js`

- converts real stereo 48k WAV to mono24k PCM16 and removes temporary files
- rejects malformed and overlong audio and cleans up
- sends only the converted file and projects upstream metadata out of the response through a local relay

`unit/combo-autoswitch.test.js`

- detectRequiredCapabilities web_search tool -> search
- reorderByCapabilities keeps order when no model matches

`unit/combo-credit-fallback.test.js`

- combo credit fallback routes a 400 response correctly: Bad request

`unit/custom-server-peer-headers.test.js`

- Dosya/hook: Hook timed out in 10000ms.

`unit/db-benchmark.test.js`

- Dosya/hook: Cannot find package 'lowdb' imported from tests/unit/db-benchmark.test.js

`unit/econnreset-repro.test.js`

- Dosya/hook: Hook timed out in 10000ms.

`unit/embeddings.cloud.test.js`

- Dosya/hook: Cannot find module '/cloud/src/handlers/embeddings.js' imported from tests/unit/embeddings.cloud.test.js

`unit/headroom-responses-format.test.js`

- compressWithHeadroom openai-responses format (#1998) skips Responses tool/reasoning history instead of collapsing it into a message (#2132)

`unit/kiro-external-idp.test.js`

- Kiro external_idp (CLIProxyAPI) import and refresh refreshes Microsoft external_idp tokens with form-encoded OAuth body

`unit/lazy-runtime-esm-entry.test.js`

- lazyRuntime runtime-dir fallback keeps named exports exposes a named export from a CJS package installed in the runtime dir

`unit/mimo-free.live.test.js`

- MiMo Free bootstrap (live) bootstrap returns 200 with JWT
- MiMo Free anti-abuse gate (live) chat WITH Chrome User-Agent → 200

`unit/nvidia-params.test.js`

- Dosya/hook: No test suite found in file tests/unit/nvidia-params.test.js

`unit/oauth-cursor-auto-import.test.js`

- GET /api/oauth/cursor/auto-import returns not-found when no macOS cursor db paths are accessible
- GET /api/oauth/cursor/auto-import returns descriptive error if macOS db file exists but cannot be opened
- GET /api/oauth/cursor/auto-import extracts tokens using exact keys
- GET /api/oauth/cursor/auto-import unwraps JSON-encoded string values
- GET /api/oauth/cursor/auto-import falls back to fuzzy key matching on macOS when exact keys are missing
- GET /api/oauth/cursor/auto-import returns login-prompt error when tokens are missing even after fallback
- GET /api/oauth/cursor/auto-import linux uses single hardcoded path and original error message
- GET /api/oauth/cursor/auto-import unsupported platform returns 400

`unit/openai-to-claude.test.js`

- openaiToClaudeResponse omits empty Read pages tool argument before emitting Claude input deltas

`unit/qoder-proxy-replay.test.js`

- Qoder signed inference transport does not replay a signed POST after proxy response loss (null)
- Qoder signed inference transport does not replay a signed POST after proxy response loss ({"strictProxy":false})
- Qoder signed inference transport generates a fresh COSY identity when the caller retries after transport failure
- Qoder signed inference transport still supports successful inference with proxy=true
- Qoder signed inference transport still supports successful inference with proxy=false
- Qoder signed inference transport preserves caller cancellation without replaying the request

`unit/runtime-install-scope.test.js`

- runtime install scope (#5443) installs locally with inherited npm global=true
- runtime install scope (#5443) installs locally with inherited npm global=false
- runtime install scope (#5443) installs locally with inherited npm global=undefined

`unit/token-refresh-generic.test.js`

- refreshAccessToken — config-driven profiles iflow: Basic Auth header from clientId:clientSecret, form body keeps client_secret
- refreshAccessToken — config-driven profiles github: omits client_secret when config has none
- refreshAccessToken — config-driven profiles kimi: merges X-Msh-* headers from credentials.providerSpecificData.deviceId
- refreshAccessToken — config-driven profiles claude: JSON body, client_id only (no client_secret)
- refreshAccessToken — config-driven profiles dedupes concurrent calls with same refresh token (same dedupKey)
- Cline refresh uses the extension JSON refresh contract

`unit/translator-request-normalization.test.js`

- request normalization claudeToOpenAIRequest flattens text-only content arrays into string
- request normalization filterToOpenAIFormat flattens text-only arrays to string
- request normalization translateRequest keeps /v1/messages Claude->OpenAI text payloads string-safe
- request normalization parseSSELine supports provider raw NDJSON stream lines

`unit/xai-oauth-service.test.js`

- xai/oauth service generates dashboard auth data with CLIProxyAPI PKCE size and discovered endpoints
- xai/oauth service exchanges dashboard codes against the discovered xAI token endpoint

`unit/zed-native-auth.test.js`

- criterion 1 — Zed proxy starts binds 127.0.0.1 and reports a usable callback URL
- criterion 2 — stray callback MUST NOT kill session bare GET / leaves session pending and proxy listening
- criterion 2 — stray callback MUST NOT kill session GET /callback with unrelated params leaves session pending
- criterion 3 — real callback completes session + saves connection user_id + access_token → done, decrypted token persisted
- criterion L — decrypt failure errors the session but keeps the server wrong-key token → session error, listener survives for the live attempt
