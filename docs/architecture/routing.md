# Inference routing

The gateway accepts compatible inference requests under `src/app/api/v1/`. Chat requests enter `src/sse/handlers/chat.js`, which resolves the requested model and provider connections before invoking `open-sse/handlers/chatCore.js`. The shared engine uses translators and provider-specific executors in `open-sse/translator/` and `open-sse/executors/`.

Routing can use configured models, combinations and eligible provider connections. Key access and connection restrictions affect eligibility; budgeted requests follow additional restrictions and accounting. Streaming and non-streaming responses use the relevant translation paths. Other modalities use their own handlers under `src/sse/handlers/`.

See [key connections](key-connections.md), [budgeted inference](budget-inference.md), and [request correlation](request-correlation.md).

## Selection and fallback

1. Resolve the requested model or combination and the key's permitted scope.
2. Filter provider connections by configured restrictions, active state, health and applicable quota or cooldown.
3. Apply the configured selection strategy among eligible accounts.
4. Execute through the provider adapter and translate the response.
5. Where a failure is eligible for fallback, try another eligible account or combination member according to the relevant policy.

Rate limits can impose a shared connection cooldown when an upstream supplies a meaningful reset or `Retry-After`; model-specific limits are not necessarily shared across every model. The router cannot infer that independent connection records share a provider organization quota. Some executors perform provider-specific retries. No universal retry promise applies to all error codes.

## Account strategies

The account selection implementation supports fill-first, sticky round-robin, least-connections and weighted selection. Provider-specific settings can override general settings. Least-connections and weighted state are process-local, so multiple workers do not provide a global fairness guarantee. Connection weights are stored with provider connection data and are validated by the application.

For streaming requests, a request remains active until completion or disconnect; retrying after output has reached the client risks duplication. Budgeted inference has a stricter retry and settlement contract; see [budgeted inference](budget-inference.md). Model and connection restrictions must also apply to fallback and nested routing.

## Investigating failures

Check the requested model and key permissions first, then eligible account status, upstream response and cooldown. Do not publish provider credentials or complete upstream request bodies. A request ID from an instrumented response can correlate metadata with logs and usage. Relevant tests include `tests/unit/inference-correlation.test.js` and `tests/unit/key-connections.test.js`.

## Strategy details

| Strategy | Selection behavior |
| --- | --- |
| Fill-first | Uses the configured priority order among eligible connections. |
| Sticky round-robin | Reuses a connection for the configured sticky count before advancing. |
| Least-connections | Prefers the eligible connection with the fewest tracked active requests. |
| Weighted | Distributes selections according to configured connection weights. |

Provider overrides take precedence over the general strategy. Connection weight is validated as an integer from 1 to 100; older records without a valid weight are interpreted using the default. Active request counts and weighted scheduling state are not shared between separate processes. A successful reauthentication can clear a persistent authentication failure, but does not make an otherwise restricted connection eligible for a key.

## Cooldown and stream boundaries

A rate-limited connection can have a provider-wide or model-specific cooldown depending on the upstream signal. `Retry-After` can represent a delay or a date; provider reset headers and provider-specific quota information can also affect scheduling. A later short failure must not be assumed to shorten an existing longer lock. Ordinary client errors, quota errors, transport errors and authentication errors are not interchangeable fallback signals.

When a streaming response has already delivered data, switching providers would risk combining two independent outputs. For budgeted calls, unconfirmed provider consumption cannot safely be refunded simply because a stream ended unexpectedly. Consult the implementation and tests before changing either behavior.

## Eligibility, reset and fallback details

The selector excludes disabled accounts and accounts blocked by applicable model locks, account cooldown, provider quota or persistent authentication state before applying priority, sticky choice or weighted scheduling. Provider-specific state such as known monthly account limits or model-family quotas can have a broader scope than one model. Unknown shared-organization quota is not inferred across independent connection records.

Ordinary malformed-request 400 responses generally do not justify trying another account; provider-specific credit or quota errors can have distinct handling. Where refresh fails, authentication errors, timeout and availability failures may be eligible for another connection. `Retry-After` and provider reset headers inform cooldown; a 503 need not have the same lock scope as a 429. Executor-specific behavior can retry before control returns to the account selector.

An allowed combination can route to its permitted members without granting an API key direct use of every member model outside that combination. Nested execution carries the original request's authorization context. Fusion and smart routing can invoke additional models, so their selection and cost are not equivalent to a single direct-model call. Review the current key access implementation when adding another nested path.

## Operational examples

| Observation | First checks |
| --- | --- |
| All accounts unavailable | Account enablement, cooldown, health and the key's allowed-connections selection. |
| One account repeatedly selected | Strategy, priority, sticky count and process-local state. |
| Requests uneven across workers | Each worker has its own load and weighted-selection state. |
| A model cannot be used through a key | Key model or combination permissions, provider restrictions and account eligibility. |
| Stream disconnects after output | Treat the response as incomplete; do not assume transparent retry or zero provider consumption. |
| Budgeted request rejected | Supported route and body shape, model binding, token ceiling, available balance and request windows. |

Connection weights are stored in `providerConnections.data.weight`; invalid or missing older weights use the default. Least-connections ties use the available priority order. The active count is held through response body consumption or stream completion/disconnect, not simply until response headers arrive. Test changes with synthetic provider responses as well as real stream readers; a health endpoint alone does not validate fallback.

## Historical Test Failures

The original report described 481 targeted passes and three targeted failures across 31 files; its full run reported 5,031 passes, 72 failures, 113 skips and one TODO. Tests used temporary data and simulated provider transport; the report did not describe an end-to-end dashboard browser run. These figures are retained from the old report and were not independently reproduced in this documentation pass.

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
