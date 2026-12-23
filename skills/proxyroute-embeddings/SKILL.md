---
name: proxyroute-embeddings
description: Generate vector embeddings via ProxyRoute /v1/embeddings using OpenAI / Gemini / Mistral / Voyage / Nvidia / GitHub embedding models for RAG, semantic search, similarity. Use when the user wants embeddings, vectors, RAG, semantic search, or to embed text.
---

# ProxyRoute — Embeddings

Requires `PROXYROUTE_URL` (and `PROXYROUTE_KEY` if auth enabled). See [setup](../proxyroute/SKILL.md).

Examples are illustrative: substitute model IDs available to your configured provider and gateway key. Provider capabilities and request options may differ. Never send credentials to an untrusted gateway.

## Discover

```bash
curl $PROXYROUTE_URL/v1/models/embedding -H "Authorization: Bearer $PROXYROUTE_KEY" | jq '.data[].id'
# Per-model dimensions
curl "$PROXYROUTE_URL/v1/models/info?id=openai/text-embedding-3-small" -H "Authorization: Bearer $PROXYROUTE_KEY"
```

## Endpoint

`POST $PROXYROUTE_URL/v1/embeddings`

| Field | Required | Notes |
|---|---|---|
| `model` | yes | from `/v1/models/embedding` |
| `input` | yes | string OR array of strings |
| `encoding_format` | no | `float` (default) / `base64` |
| `dimensions` | no | provider-dependent; supported by some OpenAI and Gemini models |

## Examples

```bash
curl -X POST $PROXYROUTE_URL/v1/embeddings \
  -H "Authorization: Bearer $PROXYROUTE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"openai/text-embedding-3-small","input":["hello","world"]}'
```

JS:

```js
const r = await fetch(`${process.env.PROXYROUTE_URL}/v1/embeddings`, {
  method: "POST",
  headers: { "Authorization": `Bearer ${process.env.PROXYROUTE_KEY}`, "Content-Type": "application/json" },
  body: JSON.stringify({ model: "gemini/text-embedding-004", input: "RAG chunk text" }),
});
const { data } = await r.json();
console.log(data[0].embedding.length);  // dimension
```

## Response shape

```json
{ "object": "list", "model": "openai/text-embedding-3-small",
  "data": [
    { "object": "embedding", "index": 0, "embedding": [0.0123, -0.045, ...] },
    { "object": "embedding", "index": 1, "embedding": [...] }
  ],
  "usage": { "prompt_tokens": 5, "total_tokens": 5 } }
```

## Provider quirks

| Provider | Notes |
|---|---|
| `openai`, `openrouter`, `mistral`, `voyage-ai`, `fireworks`, `together`, `nebius`, `github`, `nvidia`, `jina-ai` | Native OpenAI shape — `dimensions` support depends on the model and provider |
| `gemini`, `google_ai_studio` | Server auto-converts to `embedContent`/`batchEmbedContents` — send OpenAI shape |
| `openai-compatible-*`, `custom-embedding-*` | Custom `baseUrl` from credentials |

Batch input is supported; some providers cap batch size.
