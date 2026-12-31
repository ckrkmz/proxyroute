# Usage analytics

Usage records and aggregation are implemented by repositories under `src/lib/db/repos/`, including `usageAnalyticsRepo.js`. `GET /api/usage/analytics` provides analytics and `GET /api/usage/export` supports CSV and JSON export. These dashboard endpoints require administrator access.

Reports reflect stored usage and pricing information, not necessarily complete upstream accounting. Missing usage should not be interpreted as zero measured consumption. Live in-flight metadata is separate and process-local; see [live routes](live-routes.md).

## Ranges and interpretation

Analytics and export default to `7d`. The panel, charts, analytics and export
use the server's local calendar for `today` and the last 7, 30 or 60 calendar
days, including today. These ranges start at local midnight and end at the
next local midnight after today. `1h`, `24h` and `90d` are rolling durations.
`1h` and `24h` include usage recorded in the current millisecond. Their
exclusive end is one millisecond after the report clock, so downloading the
same bounds preserves the result. The panel still shows 12 five-minute
buckets or 24 one-hour buckets.
`all` includes all retained usage. To specify an explicit interval, supply
both `from` and `to`. The interval includes the start and excludes the end.
Bare dates mean UTC midnight. Timestamps require a timezone. Duplicate
filters, mixed period and explicit range, invalid dates, reverse ranges and
ranges over two years are rejected.

```text
/api/usage/analytics?period=24h
/api/usage/export?format=csv&from=2026-11-01&to=2026-12-01
```

## Export behavior

Exports are scoped to a starting snapshot boundary and read in batches instead of holding a long-running read transaction. Concurrent deletion may remove rows during an export. Exported data excludes raw key values, account email and request bodies; CSV protects cells that could be interpreted as spreadsheet formulas. The implementation rejects an export above its row limit before sending the download. See `src/lib/usage/export.js`.

## Aggregation and export details

The analytics time series uses buckets appropriate to the selected range. Rankings and error summaries aggregate stored observations.

Exports reject more than 1,000,000 rows with 413 before streaming begins and page through up to 256 rows at a time. They exclude raw credentials, key fingerprints, free-form request bodies and endpoint query parameters. CSV formatting also protects spreadsheet formula-leading cells. Snapshot boundaries exclude later inserted rows but concurrent deletions can still make an export incomplete.

## Report semantics

The analytics endpoint groups persisted usage by provider, model, connection and key. The most active groups are limited to 20. Rotated gateway keys are grouped by their stable key identity through current and retired fingerprints; unassociated entries are reported without an identified key. Connection labels use a provider and shortened connection ID rather than an arbitrary account email. The reported error rate is a fraction between 0 and 1.

The heatmap uses UTC weekdays and hours (`0` is Sunday). Analytics time-series
buckets contain observed data. Named calendar ranges use the server's local
hours or days, including daylight-saving transitions. The response supplies
`range.bucketSeconds` with the nominal bucket size. Percentiles use the
nearest-rank method, `ceil(percentile × sample count)`. If no relevant
measurements were recorded, optional token or latency measures remain absent
or null. Requests without a provider still contribute to request totals and
appear in the panel's unknown provider group.

Measured totals exclude missing and estimated usage. A partial response keeps
the reported side. For example, 80 input tokens and 10 reasoning tokens leave
total output unknown. Under `measurements`, `partialUsage` counts partial
samples and `usageUnreported` counts requests with no measured sample.
`inputUnreported` and `outputUnreported` count missing directions independently.
A reported zero is a measurement.

Analytics adds stored costs and labels the result an estimate. Use the usage
and price coverage counters to interpret incomplete totals. The export
includes `usageKind` when recorded and leaves `cost` blank in CSV or null
in JSON for pending, unknown, partial, missing or estimated costs. It preserves
numeric zero for recorded free or zero costs. Estimated tokens
are excluded from measured-cost reconciliation. Subscription routes can use
an API-equivalent model price for reporting. Treat that figure as a reference
value for the model and consult the provider for subscription charges.

Complete custom rates take precedence for the matched provider/model. Vendor
rates prefer LiteLLM, gateway rates prefer models.dev, and an eligible bundled
rate can serve as a fallback. The applied source and version are recorded when
known. The [pricing configuration](../CONFIGURATION.md#pricing-sources)
describes refresh and coverage status.

## Historical pricing and pending usage

New writers can supply the selected product as `pricingModel`, the
provider-local product sent by routing as `routedModel` when it differs, and
the request's UTC start as `pricingAt` with millisecond precision. The same
provider, time and service tier apply to both product IDs. Pricing checks the
selected product's custom tariff, the routed product's custom tariff, the
selected product's source tariff, then the routed product's source tariff.
A routing choice such as `gpt-qa-5(high)` can use the base product's tariff
when routing explicitly supplies `gpt-qa-5`. The thinking suffix does not
imply a billing service tier.

Before dispatch, chat, embeddings, System One and image generation capture
the applicable token tariffs and their versions for the selected and routed
products using local data. The capture
also records when there is no applicable tariff. Retries of the same product
reuse that capture. A fallback to another provider or routed product uses
its own first attempt time and takes its own capture before dispatch.
Response-reported service tier and measured
input tokens choose the service and context rates from those options. Client
fields cannot supply pricing evidence. A capture failure leaves usage cost
unverified and allows the provider request to proceed.

Embedding usage requires a positive integer input count equal to the
reported total and no output tokens. This allows zero output for an
embedding without inferring zero for other operations. In System One,
a missing output count leaves output unmeasured. An explicit zero counts
as a measurement. Estimates and incomplete measurements cannot establish
a final token charge. Image generation prices only measured tokens, even
when the usage callback runs at the end of a stream. Image counts and
dimensions do not generate charges. A settled budget remains authoritative.

Captured rows store `tariffBasis: "request-v1"` and keep the request's
`pricingAt` even if the system clock moves backward before completion.
The usage timestamp still controls reporting and daily attribution. The
response model remains in `resolvedModel`. Older writes without
`pricingModel` use the response model when present and otherwise use the
requested model. Older writes without `pricingAt` use the usage timestamp.
Invalid routed IDs are ignored. Invalid explicit `pricingModel` or
`pricingAt` leaves pricing unverified. Report and export redaction still
applies to published labels and pricing evidence.

Current custom overrides come from SQLite's `pricing` scope, with effective
intervals in `pricingHistory`. Updates, resets and configuration restores
record changed rates and removals at the time of the operation. A restore
updates current pricing and records its changes in the same transaction.
The saved configuration date has no effect on when a restored rate starts.
Rewriting the same rates preserves the existing effective time and revision.
An in-flight request retains the version and rates captured before a later
write, removal or restore, including when the operations share a timestamp.

A legacy writer can change current pricing without recording an interval.
If it supplies a valid effective date, the current override applies from
that date and earlier intervals still come from history. An undated
override can price a new usage write. When a legacy writer leaves an open
interval uncertain by editing or deleting its override without a date,
pending usage in that interval stays pending. Closed historical intervals
remain usable.

Automatic reconciliation processes pending rows with reported usage and
atomically updates existing daily coverage and any proven historical cost.
For captured rows it requires a source-supplied effective date on the
covering SQLite tariff version and proof received after capture. A linked
catalog alias needs proof for both the alias and its target. An observation
timestamp, a mirror file or a local
override cannot fill a captured gap. Older pending rows continue to use the
existing historical-interval and dated-override rules. Missing or estimated
usage, settled budgets and already priced or free rows are outside
reconciliation. The Pricing page previews pending costs using today's
tariff, leaving stored totals intact.

## Range examples

```text
/api/usage/analytics?period=7d
/api/usage/analytics?period=all
/api/usage/analytics?from=2026-11-01&to=2026-12-01
/api/usage/export?format=json&period=30d
```

Adjacent explicit date ranges share a single boundary without duplicating a
record. The special `project` filter is an exact project label and requires a
safe value.

## CSV and JSON export

Before streaming, the report takes a count and maximum row ID from the same filtered range. Later additions are outside that boundary; rows deleted concurrently can still be absent. Pages are ordered by the integer row ID and fetched on demand, so an open transaction is not held for the duration of a slow download.

CSV fields are quoted where necessary, embedded quotes are doubled, and cells that could begin a spreadsheet formula are prefixed for safety. JSON and CSV do not export the request body, free-form metadata, raw gateway key, fingerprint, account email or endpoint query parameters. Export still contains operational metadata and must be protected as a sensitive administrative artifact.

## Repricing CLI

`node scripts/ops/reprice-usage.mjs --help` lists the source-checkout tool's
options. The packaged CLI does not ship this script. Use Node 22.5 or newer
with built-in SQLite. Use `--experimental-sqlite` before Node 22.13 and
`--experimental-detect-module` before Node 22.7 if needed. The default
database is `DATA_DIR/db/data.sqlite`. Use `--db` to select a file,
`--provider` to narrow scope, and `--from` and `--to` for inclusive daily
dates. Match `TZ` to the server's timezone for rows without a stored usage day.

Preview is the default and can create SQLite sidecar files. It reports eligible
settlements, cost increases and skips. Eligibility requires an explicitly
pending zero-cost row, complete reported token measurements, a tariff proven
to apply at the pricing time, and usable existing daily counters. The CLI
requires explicit cache-read and cache-write counts, including zero counts.
A free or zero settlement additionally requires tracked pending coverage on
the usage row and a SQLite catalog tariff version covering the exact product
and pricing time. For captured rows, preview and apply both require the same
source effective-date proof as automatic reconciliation. Stored catalog
history takes precedence over local mirrors when history is available.

For older pending rows, automatic reconciliation can accept a dated custom
zero rate and treats absent cache counts as zero. The CLI leaves a row with
only that custom zero rate pending and skips rows without explicit cache
counts. These extra checks apply to both preview and write operations.

After reviewing a preview and verifying a separate [full backup](../OPERATIONS.md#backup-and-restore),
`--apply` creates a private mode-0600 database copy under its `backups`
directory before atomically updating eligible history and daily cost counters.
Stop a server using SQL.js before applying because it can overwrite external
writes from its in-memory copy.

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

