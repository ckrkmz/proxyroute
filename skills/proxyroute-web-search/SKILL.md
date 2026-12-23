---
name: proxyroute-web-search
description: Web and X search via ProxyRoute /v1/search using Tavily / Exa / Brave / Serper / SearXNG / Google PSE / Linkup / SearchAPI / You.com / Perplexity / Xquik. Use when the user wants to search the web, find articles, or search public X posts.
---

# ProxyRoute — Web Search

Requires `PROXYROUTE_URL` (and `PROXYROUTE_KEY` if auth enabled). See [setup](../proxyroute/SKILL.md).

Examples are illustrative: substitute model IDs available to your configured provider and gateway key. Provider capabilities and request options may differ. Never send credentials to an untrusted gateway.

## Discover

```bash
curl $PROXYROUTE_URL/v1/models/web -H "Authorization: Bearer $PROXYROUTE_KEY" | jq '.data[] | select(.kind=="webSearch") | .id'
# Per-provider params (searchTypes, maxResults, required options like cx for google-pse)
curl "$PROXYROUTE_URL/v1/models/info?id=tavily/search" -H "Authorization: Bearer $PROXYROUTE_KEY"
```

IDs end in `/search` (e.g. `tavily/search`). Web search combos created in the dashboard (`owned_by:"combo"`) chain providers with auto-fallback; the JS example assumes one named `search-combo`.

## Endpoint

`POST $PROXYROUTE_URL/v1/search`

| Field | Required | Notes |
|---|---|---|
| `model` (or `provider`) | yes | provider ID or alias (e.g. `tavily`) or configured combo |
| `query` | yes | search query |
| `max_results` | no | provider default if configured, otherwise 5 |
| `search_type` | no | `web` (default) / `news` / `x` for Xquik |
| `country`, `language`, `time_range`, `domain_filter` | no | provider-dependent |

## Examples

```bash
curl -X POST $PROXYROUTE_URL/v1/search \
  -H "Authorization: Bearer $PROXYROUTE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"tavily","query":"ProxyRoute open source","max_results":5}'
```

JS:

```js
const r = await fetch(`${process.env.PROXYROUTE_URL}/v1/search`, {
  method: "POST",
  headers: { "Authorization": `Bearer ${process.env.PROXYROUTE_KEY}`, "Content-Type": "application/json" },
  body: JSON.stringify({ model: "search-combo", query: "latest LLM benchmarks", max_results: 10 }),
});
console.log(await r.json());
```

X search with Xquik:

```bash
curl -X POST $PROXYROUTE_URL/v1/search \
  -H "Authorization: Bearer $PROXYROUTE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"xquik","query":"from:github release","max_results":10,"provider_options":{"queryType":"Latest"}}'
```

Add the Xquik API key in ProxyRoute's provider settings. Xquik usage reports provider credits per returned post. Continue a search by passing `pagination.next_cursor` as `provider_options.cursor`.

Xquik responses include provider pagination and credit usage:

```json
{
  "pagination": { "has_more": true, "next_cursor": "cursor-2" },
  "usage": { "queries_used": 1, "search_cost_usd": null, "provider_credits_used": 10 }
}
```

## Response shape

```json
{
  "provider": "tavily",
  "query": "ProxyRoute open source",
  "results": [
    {
      "title": "...", "url": "https://...", "display_url": "github.com/...",
      "snippet": "...", "position": 1, "score": 0.92,
      "published_at": null, "favicon_url": null, "content": null,
      "metadata": { "author": null, "language": null, "source_type": null, "image_url": null },
      "citation": { "provider": "tavily", "retrieved_at": "2026-...", "rank": 1 }
    }
  ],
  "answer": null,
  "usage": { "queries_used": 1, "search_cost_usd": 0.008 },
  "metrics": { "response_time_ms": 850, "upstream_latency_ms": 700, "total_results_available": 12 },
  "errors": []
}
```

## Provider quirks

All accept `query` + `max_results`. Optional fields vary:

| Provider | Supports | Required extras |
|---|---|---|
| `tavily` | country, domain_filter, news topic | — |
| `exa` | domain_filter (incl/excl), news category | — |
| `brave-search` | country, language | — |
| `serper` | country, language, news endpoint | — |
| `perplexity` | country, language, domain_filter | — |
| `linkup` | domain_filter, time_range | `depth: fast/standard/deep` (optional, in `provider_options`) |
| `google-pse` | country, language, time_range, offset | **`cx` required** (in `provider_options` or the connection settings) |
| `searchapi` | country, language, pagination | — |
| `youcom` | country, language, time_range, domain_filter, full_page | — |
| `searxng` | language, time_range | Self-hosted, **noAuth** |
| `xquik` | X/Twitter search operators, language, cursor pagination | `queryType: Latest/Top`, `cursor` (optional, in `provider_options`) |

Provider IS the model — `"provider":"tavily" ≡ "model":"tavily"`.

Model discovery uses virtual IDs ending in `/search` or `/fetch`. Submit the provider ID or alias, rather than appending the virtual suffix, to this endpoint. Provider URLs are subject to the gateway outbound URL policy.
