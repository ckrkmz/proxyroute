---
name: proxyroute-web-fetch
description: Fetch URL → markdown / text / HTML via ProxyRoute /v1/web/fetch using Ollama Cloud / Firecrawl / Jina Reader / Tavily Extract / Exa Contents / TinyFish. Use when the user wants to scrape a webpage, extract URL content, read article, or convert a URL to markdown.
---

# ProxyRoute — Web Fetch

Requires `PROXYROUTE_URL` (and `PROXYROUTE_KEY` if auth enabled). See [setup](../proxyroute/SKILL.md).

Examples are illustrative: substitute model IDs available to your configured provider and gateway key. Provider capabilities and request options may differ. Never send credentials to an untrusted gateway.

## Discover

```bash
curl $PROXYROUTE_URL/v1/models/web -H "Authorization: Bearer $PROXYROUTE_KEY" | jq '.data[] | select(.kind=="webFetch") | .id'
# Per-provider params
curl "$PROXYROUTE_URL/v1/models/info?id=firecrawl/fetch" -H "Authorization: Bearer $PROXYROUTE_KEY"
```

IDs end in `/fetch` (e.g. `firecrawl/fetch`, `jina-reader/fetch`). A web fetch combo created in the dashboard chains providers with auto-fallback; the JS example assumes one named `fetch-combo`.

## Endpoint

`POST $PROXYROUTE_URL/v1/web/fetch`

| Field | Required | Notes |
|---|---|---|
| `model` (or `provider`) | yes | provider ID or alias (e.g. `firecrawl` or `jina-reader`) or configured combo |
| `url` | yes | URL to extract |
| `format` | no | `markdown` (default) / `text` / `html`; an unsupported format returns 400, see below |
| `max_characters` | no | truncate output |

## Examples

### Jina Reader
```bash
curl -X POST $PROXYROUTE_URL/v1/web/fetch \
  -H "Authorization: Bearer $PROXYROUTE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"jina-reader","url":"https://example.com","format":"markdown"}'
```

### Exa
```bash
curl -X POST $PROXYROUTE_URL/v1/web/fetch \
  -H "Authorization: Bearer $PROXYROUTE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"exa","url":"https://example.com","format":"markdown","max_characters":0}'
```

### Firecrawl
```bash
curl -X POST $PROXYROUTE_URL/v1/web/fetch \
  -H "Authorization: Bearer $PROXYROUTE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"firecrawl","url":"https://example.com","format":"markdown","max_characters":0}'
```

### Tavily
```bash
curl -X POST $PROXYROUTE_URL/v1/web/fetch \
  -H "Authorization: Bearer $PROXYROUTE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"tavily","url":"https://example.com","format":"markdown","max_characters":0}'
```

### Ollama Cloud

Uses the API key from the existing `ollama` connection.

```bash
curl -X POST $PROXYROUTE_URL/v1/web/fetch \
  -H "Authorization: Bearer $PROXYROUTE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"ollama","url":"https://example.com","format":"markdown"}'
```


JS:

```js
const r = await fetch(`${process.env.PROXYROUTE_URL}/v1/web/fetch`, {
  method: "POST",
  headers: { "Authorization": `Bearer ${process.env.PROXYROUTE_KEY}`, "Content-Type": "application/json" },
  body: JSON.stringify({ model: "fetch-combo", url: "https://example.com", format: "markdown", max_characters: 5000 }),
});
const data = await r.json();
console.log(data.title, data.content.text.length);
```

## Response shape

```json
{
  "provider": "jina-reader",
  "url": "...",
  "title": "...",
  "content": { "format": "markdown", "text": "...", "length": 1234 },
  "links": ["https://example.com/related"],
  "metadata": { "author": null, "published_at": null, "language": null },
  "usage": { "fetch_cost_usd": 0 },
  "metrics": { "response_time_ms": 850, "upstream_latency_ms": 700 }
}
```

`links` is included when the upstream provider returns discovered page links (currently Ollama Cloud and TinyFish).

## Provider quirks

| Provider | Auth | Formats | Best for |
|---|---|---|---|
| `firecrawl` | Bearer | markdown, html, text | JS-rendered pages |
| `jina-reader` | Bearer | markdown, text, html | Plain markdown |
| `tavily` | Bearer | markdown, text | Article extraction |
| `exa` | `x-api-key` | text, markdown | Pre-indexed pages |
| `ollama` | Bearer | markdown | Page title and discovered links; uses the Ollama Cloud key |
| `tinyfish` | `x-api-key` | markdown, html | Page title and discovered links |

Model discovery uses virtual IDs ending in `/search` or `/fetch`. Submit the provider ID or alias, rather than appending the virtual suffix, to this endpoint. Provider URLs are subject to the gateway outbound URL policy.
