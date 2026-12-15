# Usage analytics

Usage records and aggregation are implemented by repositories under `src/lib/db/repos/`, including `usageAnalyticsRepo.js`. `GET /api/usage/analytics` provides analytics and `GET /api/usage/export` supports CSV and JSON export. These dashboard endpoints require administrator access.

Reports reflect stored usage and pricing information, not necessarily complete upstream accounting. Missing usage should not be interpreted as zero measured consumption. Live in-flight metadata is separate and process-local; see [live routes](live-routes.md).

## Ranges and interpretation

Analytics and export default to `7d`. The range parser supports `1h`, `24h`, `7d`, `30d`, `60d`, `90d`, `today` and `all`. Alternatively supply both `from` and `to`; the interval includes the start and excludes the end. Bare dates mean UTC midnight; timestamps require a timezone. Duplicate filters, mixed period and explicit range, invalid dates, reverse ranges and ranges over two years are rejected.

```text
/api/usage/analytics?period=24h
/api/usage/export?format=csv&from=2026-11-01&to=2026-12-01
```

Missing usage or latency is not fabricated. Costs are based on recorded pricing information and may be estimates; historical pricing availability varies. Rotated keys retain a stable ID for attribution. Stored request history and in-process live routes have different retention and lifecycle semantics.

## Export behavior

Exports are scoped to a starting snapshot boundary and read in batches instead of holding a long-running read transaction. Concurrent deletion may remove rows during an export. Exported data excludes raw key values, account email and request bodies; CSV protects cells that could be interpreted as spreadsheet formulas. The implementation rejects an export above its row limit before sending the download. See `src/lib/usage/export.js`.

## Repricing historical usage

The source-checkout script can preview and, when explicitly requested, update eligible historical zero-cost usage. It does not rewrite settled budget records. Use a verified backup and review the preview first:

```sh
TZ=UTC DATA_DIR=/opt/proxyroute_data node scripts/ops/reprice-usage.mjs --provider codex
TZ=UTC DATA_DIR=/opt/proxyroute_data node scripts/ops/reprice-usage.mjs --provider codex --apply
```

Replace the example data path with the actual installation path. Set `TZ` to the server's timezone when reconciling daily counters. `--from` and `--to` select inclusive local dates; `--db` selects another database. The script uses native Node SQLite; check its runtime requirements before use. `--apply` creates a database backup and updates history and existing daily counters. Stop a server using sql.js before applying because its independent in-memory database can overwrite external changes. See the script and [operations](../OPERATIONS.md) before modifying live data.

## Aggregation and export details

The analytics time series uses buckets appropriate to the selected range. Only stored observations can contribute token or latency metrics; absent measurements should not be silently interpreted as measured zero. Rankings and error summaries are aggregations, not a replacement for examining individual incidents. Pricing metadata distinguishes known pricing from an unmatched rate.

Exports reject more than 1,000,000 rows with 413 before streaming begins and page through up to 256 rows at a time. They exclude raw credentials, key fingerprints, free-form request bodies and endpoint query parameters. CSV formatting also protects spreadsheet formula-leading cells. Snapshot boundaries exclude later inserted rows but concurrent deletions can still make an export incomplete.

The repricing preview can create normal SQLite WAL sidecars without changing history. Applying it saves a private database backup and updates qualifying history and existing daily cost counters together. Positive recorded costs and budget settlements are not repriced. The script is shipped in the source checkout; review its flags and Node version requirements before use.

## Report semantics

The analytics endpoint groups persisted usage by provider, model, connection and key. The most active groups are limited to 20. Rotated gateway keys are grouped by their stable key identity through current and retired fingerprints; unassociated entries are reported without an identified key. Connection labels use a provider and shortened connection ID rather than an arbitrary account email. The reported error rate is a fraction between 0 and 1.

The heatmap uses UTC weekdays and hours (`0` is Sunday). Time-series buckets contain observed data rather than invented zero-filled points, and the response supplies `range.bucketSeconds`. Percentiles use the nearest-rank method, `ceil(percentile × sample count)`. If no relevant measurements were recorded, optional token or latency measures remain absent or null rather than being inferred from unrelated fields.

Analytics reports estimated costs based on the value saved with each row. Pricing metadata identifies user prices, model catalog prices or the fallback source and its version when known. Historical rows without sufficient price metadata should not be assigned an invented historical tariff. A later price edit is not itself a retrospective recalculation of stored usage.

## Range examples

```text
/api/usage/analytics?period=7d
/api/usage/analytics?period=all
/api/usage/analytics?from=2026-11-01&to=2026-12-01
/api/usage/export?format=json&period=30d
```

`today` is based on UTC midnight. A period and an explicit date range cannot be combined, and both date endpoints are required for the latter. The interval is half-open, so adjacent exports do not duplicate a boundary record. `all` includes all retained usage, not records already deleted by retention. The special `project` filter is an exact project label and requires a safe value.

## CSV and JSON export

Before streaming, the report takes a count and maximum row ID from the same filtered range. Later additions are outside that boundary; rows deleted concurrently can still be absent. Pages are ordered by the integer row ID and fetched on demand, so an open transaction is not held for the duration of a slow download.

CSV fields are quoted where necessary, embedded quotes are doubled, and cells that could begin a spreadsheet formula are prefixed for safety. JSON and CSV do not export the request body, free-form metadata, raw gateway key, fingerprint, account email or endpoint query parameters. Export still contains operational metadata and must be protected as a sensitive administrative artifact.

## Repricing prerequisites and limits

The repricing tool uses Node's built-in SQLite support, available from Node 22.5. Earlier Node 22 builds may require `--experimental-sqlite`; before 22.7, module detection may also require `--experimental-detect-module`. The script and its source imports are in the checkout rather than the packaged CLI distribution.

The preview reports qualifying records, tokens and the estimated cost increase. It does not update history, although opening SQLite may create normal sidecar files. `--apply` takes a mode-0600 database backup under the database backup directory and updates eligible history and existing daily cost counters together. The report identifies missing daily rows. Positive-cost entries and budget settlements are left unchanged, as are the lifetime count, request details, budget data and audit records. This is not a substitute for a complete application backup.

## Historical Test Failures

The original report described 442 targeted passes across 38 files and a full run with 5,108 passes, 72 failures, 113 skips and one TODO. One historical local 200,000-row measurement reported 649 ms for analytics and 1,714 ms for analytics plus CSV, without claiming a memory ceiling or concurrent production performance. These figures are retained from the old report and were not independently reproduced in this documentation pass.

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

