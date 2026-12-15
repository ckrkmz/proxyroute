# Request correlation

`src/lib/observability/requestContext.js` creates a server-side request ID and tracks request lifecycle metadata. `src/lib/observability/inferenceRoute.js` attaches `X-Request-Id` to instrumented inference responses. Usage tracing and [live routes](live-routes.md) use request context to correlate execution and recorded metadata.

A response ID is useful for troubleshooting but does not imply provider-side correlation or successful persistence. Avoid including credentials or prompt contents in support reports; see [log privacy](log-privacy.md).

## IDs and lifecycle

The server always creates its own request ID. A valid client-supplied `x-request-id` can be retained separately as client metadata; it does not replace the server ID. Attempt count, fallback count, selected connection and latency are recorded in request context when available. These identifiers are different from key IDs, connection IDs and provider-side IDs.

The response header applies to instrumented inference handlers, not necessarily every management route. Usage persistence or an upstream response can fail even when an ID was assigned. A streaming response can remain active after response headers are sent, so a header alone does not prove successful completion.

## Connection health

Provider health tracks conditions such as unavailable, rate-limited and reauthentication-required, informing later account selection. Retry and cooldown behavior is provider and error dependent. See [routing](routing.md), `src/lib/db/repos/providerHealthRepo.js`, and `tests/unit/inference-correlation.test.js`.

## Finding associated records

The server response ID can be used with `/api/usage/history?requestId=<request-id>` and, when details were recorded, `/api/usage/request-details?requestId=<request-id>`. Instrumented handlers attempt to record usage for responses even when they fail; persistence can still fail. Historical rows from before the request-ID migration may have no ID.

The trace can include a validated client request ID, attempt and fallback counts, final connection, elapsed time and error category. Correlation data must not be treated as proof of a provider-side request ID or as a complete request body.

## Scope and interpretation

The common inference wrapper covers chat, Messages, Responses, embeddings, image and video generation, speech, search, fetch and other instrumented inference routes. Model and voice discovery, and a video job's status request, are not equivalent to a new inference generation. The wrapper tracks a streaming body as it is consumed and does not first buffer the entire SSE response.

Attempts refer to observable dispatches and fallbacks in the request context. An executor's internal transport retries need not appear as separate attempts. Fusion can produce multiple billable member requests that share a request context; aggregate costs accordingly rather than assuming one server ID means one upstream charge. Media providers may not report token usage, so token cost cannot always be derived.

Migration 007 added an indexed request ID column to usage history. Earlier rows may have `NULL` in that column. Attempts, fallbacks, final connection, latency and failure category are carried in trace metadata. Budget reservations correlate by request ID and preserve the tariff used for settlement. When usage is not confirmed, the conservative budget reservation policy still applies.

## Provider connection health

`GET /api/providers/health` requires dashboard administrator access and returns `Cache-Control: no-store`. It reports health from recorded state; it does not perform a fresh upstream provider probe merely because the endpoint is read. The safe connection label uses provider identity and a shortened connection identifier rather than an arbitrary user-entered name. Credentials and free-form error text are not intended for this summary.

A persistent OAuth failure can mark a connection as needing reauthentication without deleting the connection. A known provider quota and a local cooldown are different signals; lack of observed quota is represented as unknown rather than as unlimited. The 24-hour statistics come from recorded usage. Success rates are fractions, and average and nearest-rank p95 latency use measured samples only; a missing sample does not imply zero latency. Usage for a request that falls back can be attributed to the final connection, while earlier error observations remain connection health information.

## Investigation steps

1. Record the `X-Request-Id` without copying the request's credentials or body.
2. Search authorized usage history by that ID; absence may mean the request did not produce the expected usage record.
3. If detail capture was enabled, inspect the corresponding authorized request metadata.
4. Compare the final connection and the attempt/fallback counts with the provider health view.
5. Inspect upstream status and reset information using the logging privacy guidance.
6. For budgeted inference, distinguish a settled reservation from unconfirmed consumption before taking corrective action.

These views are aids for correlation, not a complete distributed trace across all upstream systems. See [log privacy](log-privacy.md), [routing](routing.md), and [budgeted inference](budget-inference.md).

## Historical Test Failures

The original report described 715 targeted passes and three targeted failures across 64 files; its full run reported 5,006 passes, 72 failures, 113 skips and one TODO. It described Node 24, temporary data, synthetic providers and SQLite-backed JSON/SSE checks; it did not establish production behavior. These figures are retained from the old report and were not independently reproduced in this documentation pass.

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
