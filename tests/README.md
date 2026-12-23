# Tests

The `tests/` directory is a separate Vitest package. Install root dependencies first because tests also import application code, then install test dependencies:

```bash
npm ci
cd tests
npm ci
npx vitest run
```

The test lockfile uses the peer resolution setting in `tests/.npmrc`. Run a focused test from `tests/`:

```bash
npx vitest run unit/capabilities.test.js
```

`vitest.config.js` resolves the `@/` and `open-sse/` aliases. ProxyRoute requires a native SQLite driver unless explicitly allowed to use the less durable SQL.js fallback. For a test environment that needs this fallback, prefix the test command with `ALLOW_SQLJS=1`.

Pull requests run a selected set of tests instead of the full suite. To run the same set together with the installer, backup and updater checks, use `scripts/ops/check.sh` from the repository root.

## Baselines and live tests

The full suite has known failures; do not interpret a failing raw run alone as a new regression. `__baseline__/known-fails.txt` records known assertions. `unit/embeddings.cloud.test.js` references a cloud worker absent from this repository, and real-provider tests need credentials and may contact external services. Avoid running live tests without authorization.

To compare assertion failures, generate a Vitest JSON report, then run the baseline verifier from the repository root:

```bash
cd tests
npx vitest run --reporter=json --outputFile=/tmp/proxyroute-test-results.json
cd ..
node tests/__baseline__/verify-no-regression.mjs /tmp/proxyroute-test-results.json
```

The verifier compares assertion names to the known-fails list; inspect collection errors and environment-dependent failures separately. Other baseline scripts verify provider, alias, and OAuth URL snapshots. Snapshot-generating tests or scripts may modify tracked snapshots: inspect the diff and revert only changes you generated when they are not intended for the task. Never overwrite another person's changes.

## Test inventory

The suite covers more than embeddings, including provider capabilities, routing, API policies, SQLite, security and translators. `unit/embeddingsCore.test.js` exercises embedding body, URL and header construction, input validation, response handling and credential refresh. `unit/embeddings.cloud.test.js` references the missing cloud worker and cannot run here as written.

Translator tests include data-driven model coverage, round-trip cases and the 14 regression contracts in `translator/bugs-*.test.js`. Unsupported requests must return structured errors before dispatch; see [translator guidance](translator/AGENTS.md). The configuration also excludes dependencies, nested worktrees and built output from discovery.

## Other baseline checks

The `__baseline__/verify-providers.mjs`, `verify-alias.mjs`, and `verify-oauth-urls.mjs` scripts compare provider, alias and OAuth URL data against committed snapshots. Inspect their output after related registry changes. The no-regression verifier compares named assertions only and derives paths by splitting on `/app/`; on checkouts with a different path layout its matching can misclassify failures, so inspect results manually as well.

## Embedding coverage

`unit/embeddingsCore.test.js` includes cases for:

- String and array input, default encoding, and provider-specific dimensions.
- URL construction and custom base URLs, including trailing-slash normalization.
- Authentication and provider-specific headers.
- Invalid input, successful responses and usage, upstream failures, and token refresh.

Run that file in isolation from `tests/`:

```bash
npx vitest run unit/embeddingsCore.test.js
```

Do not treat the old cloud worker test as coverage for authentication: the referenced worker source is absent. Use the gateway's own API and security tests for the paths under `src/`.
