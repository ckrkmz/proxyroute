# Translation Layer Tests

Tests for `open-sse/translator/`. Goals: (1) data-driven coverage of every provider/model, (2) expose bugs caused by using OpenAI as the intermediate format.

## 1. Translation layer structure (`open-sse/translator/`)

Pipeline uses **OpenAI as the intermediate format**:
- Request: `source → openai → target` (`translateRequest`)
- Response (SSE chunk): `target → openai → source` (`translateResponse`)
- If `source === target` → translation is skipped (passthrough).

Components:
- `index.js` — `translateRequest` / `translateResponse` / `register(from, to, requestFn, responseFn)` / registry.
- `formats.js` — `FORMATS` enum (openai, claude, gemini, gemini-cli, openai-responses, antigravity, kiro, cursor, commandcode, ollama, vertex).
- `request/<from>-to-<to>.js` — one-way request translation.
- `response/<from>-to-<to>.js` — one-way SSE response translation.
- `schema/` — pure data enums (no logic): `roles.js` (ROLE, GEMINI_ROLE), `blocks.js` (OPENAI_BLOCK, CLAUDE_BLOCK, RESPONSES_ITEM, valid-type lists), `finishReasons.js` (OPENAI_FINISH, CLAUDE_STOP, GEMINI_FINISH), `defaults.js` (MODEL_FALLBACK, DEFAULT_IMAGE_MIME). Import via `schema/index.js`.
- `concerns/` — cross-format translation LOGIC: `chunk.js`, `usage.js`, `reasoning.js`, `thinking.js` (effort↔budget/level), `toolCall.js`, `finishReason.js` (mapping fns), `image.js`, `json.js`.
- `formats/` — per-format logic: `openai.js` (filterToOpenAIFormat), `claude.js`, `gemini.js`, `responsesApi.js`, `maxTokens.js`.

**OpenAI-bridge pitfalls** (source of most bugs): going through OpenAI easily loses `thinking`/`reasoning`, image URLs (non-base64), `input_audio`, `is_error`; tool `id`/`index` become unstable (parallel tool calls), non-text system blocks, `tool_choice:"none"`.

## 2. Test layout

| File | Role |
|---|---|
| `matrix.js` | Reads `PROVIDER_MODELS` → builds matrix (alias, model, targetFormat, strip, upstreamId). DRY core. |
| `registerAll.js` | Imports every translator to run `register()` side-effects. **Required** (see §5). |
| `coverage-all-models.test.js` | Tier 1: every model translates without throwing; strip applied correctly. |
| `format-roundtrip.test.js` | Tier 2: tool id/system/parallel survive the bridge. |
| `bugs-openai-bridge.test.js` | Exposes concrete bugs (with source file:line). |

## 3. Running

Install dependencies as described in [test instructions](../README.md), then run from `tests/`:

```bash
npx vitest run translator/format-roundtrip.test.js
npx vitest run translator/coverage-all-models.test.js
```

`vitest.config.js` supplies the project aliases. Tests in `real/` can contact upstream providers, use credentials and incur costs; do not run them without authorization. Some live tests are gated by `RUN_REAL=1` and may read the SQLite database under the configured data directory.

## 4. Adding a new provider → tests cover it AUTOMATICALLY

Add a provider by adding a key to `open-sse/config/providerModels.js` `PROVIDER_MODELS` (e.g. `newprov: [{ id, targetFormat?, strip?, upstreamModelId? }]`) plus its config in `open-sse/config/providers.js`.

→ `coverage-all-models.test.js` **automatically** runs for the new models with **no test edits**. `matrix.js` reads config directly.

Only add a dedicated test when a provider has a special format that does not round-trip cleanly (see §7).

## 5. `registerAll.js` — why it is required

`translator/index.js` uses `require(...)` (bundler-only) to lazy-load translators. Under vitest/ESM, `require` **silently no-ops** → empty registry → `translateRequest` skips the translation step → **false pass** (data is lost but the test goes green by mistake).

→ Every test calling `translateRequest`/`translateResponse` MUST `import "./registerAll.js"` at the top of the file.

## 6. Bug-exposure convention — `it.fails`

- A bug confirmed in the app but NOT yet fixed → use `it.fails(...)`.
- `it.fails` **passes while the app still has the bug**, **turns red once the bug is fixed** → a reminder to update the test (switch `it.fails` → `it` and confirm correct behavior).
- Pattern for a new bug-exposure test: real input → assert the "should-be-kept" behavior → wrap in `it.fails` + a comment with the source `file:line`.

## 7. Special formats to watch

- `kiro` (binary AWS EventStream), `cursor` (protobuf ConnectRPC), `commandcode` (NDJSON) → responses do NOT round-trip cleanly through openai; test via their executors, not just the translator.
- Single-provider-two-formats (most fragile): `opencode-go` (minimax models → claude, others openai), `github` (escalates `/chat/completions` → `/responses` at runtime), `xiaomi-tokenplan` (claude alias).
- `gemini`/`gemini-cli`: only the LAST system message is kept → earlier system messages are lost.

## 8. Expected failures

Check the `it.fails` cases in the `bugs-*.test.js` files for the current list rather than relying on old line numbers. They cover image URL and error preservation, reasoning and audio conversion, tool choice, Responses input, Gemini system messages, and Cursor and Kiro translation behavior. Fixing a bug should turn its expected-failure test red; change that case to `it` and verify the intended result.

### Expected-failure cases to inspect

| Test file | Cases |
|---|---|
| `bugs-openai-bridge.test.js` | URL images and `tool_result.is_error` preservation. |
| `bugs-claudeCode-context.test.js` | Redacted thinking preservation. |
| `bugs-toClaude-context.test.js` | System prompt injection, reasoning, `tool_choice`, and audio. |
| `bugs-codexCli-responses.test.js` | Empty tool-call arrays and image `file_id` handling. |
| `bugs-gemini-cursor-commandcode.test.js` | Multiple system messages, images, and `max_tokens`. |
| `bugs-kiro.test.js` | Client `max_tokens` and remote image preservation. |

These are test expectations, not a guarantee that every format pair has the same behavior. Read each case and its implementation before changing a translator.
