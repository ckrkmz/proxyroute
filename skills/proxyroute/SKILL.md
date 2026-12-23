---
name: proxyroute
description: Entry point for ProxyRoute — local/remote AI gateway with OpenAI-compatible REST for chat, image, video, TTS, STT, embeddings, web search, web fetch. Use when the user mentions ProxyRoute, PROXYROUTE_URL, or wants AI without writing provider boilerplate. This skill covers setup + indexes capability skills; read the relevant capability SKILL.md from the links below when needed.
---

# ProxyRoute

Local/remote AI gateway exposing OpenAI-compatible REST. One key, many providers, auto-fallback.

## Setup

```bash
export PROXYROUTE_URL="http://localhost:20128"      # or VPS / tunnel URL
export PROXYROUTE_KEY="<gateway-key>"                      # from Dashboard → Keys (only if requireApiKey=true)
```

All requests: `${PROXYROUTE_URL}/v1/...` with header `Authorization: Bearer ${PROXYROUTE_KEY}` (omit if auth disabled; video generation always needs a key).

Verify: `curl $PROXYROUTE_URL/api/health` → `{"ok":true}`

## Discover models

```bash
curl $PROXYROUTE_URL/v1/models                  -H "Authorization: Bearer $PROXYROUTE_KEY" # chat/LLM (default)
curl $PROXYROUTE_URL/v1/models/image            -H "Authorization: Bearer $PROXYROUTE_KEY" # image-gen
curl $PROXYROUTE_URL/v1/models/tts              -H "Authorization: Bearer $PROXYROUTE_KEY" # text-to-speech
curl $PROXYROUTE_URL/v1/models/embedding        -H "Authorization: Bearer $PROXYROUTE_KEY" # embeddings
curl $PROXYROUTE_URL/v1/models/web              -H "Authorization: Bearer $PROXYROUTE_KEY" # web search + fetch (entries have `kind` field)
curl $PROXYROUTE_URL/v1/models/stt              -H "Authorization: Bearer $PROXYROUTE_KEY" # speech-to-text
curl $PROXYROUTE_URL/v1/models/image-to-text    -H "Authorization: Bearer $PROXYROUTE_KEY" # vision
```

For chat and media, use a compatible `data[].id` as the `model` field. Search and fetch accept a provider ID or a configured combo as `provider` or `model`; their model listings expose virtual IDs such as `tavily/search`. Combos appear with `owned_by:"combo"`.

Response shape:
```json
{ "object": "list", "data": [
  { "id": "openai/gpt-5", "object": "model", "owned_by": "openai", "created": 1735000000 },
  { "id": "tavily/search", "object": "model", "kind": "webSearch", "owned_by": "tavily", "created": 1735000000 }
]}
```

## Capability skills

- [Chat](../proxyroute-chat/SKILL.md)
- [Embeddings](../proxyroute-embeddings/SKILL.md)
- [Image generation](../proxyroute-image/SKILL.md)
- [Speech transcription](../proxyroute-stt/SKILL.md)
- [Text to speech](../proxyroute-tts/SKILL.md)
- [Video generation](../proxyroute-video/SKILL.md)
- [Web search](../proxyroute-web-search/SKILL.md)
- [Web fetch](../proxyroute-web-fetch/SKILL.md)

## Errors

- 401 → set/refresh `PROXYROUTE_KEY` (Dashboard → Keys)
- 400 `Invalid model format` → check `model` exists in `/v1/models/<kind>`
- 503 `All accounts unavailable` → wait `retry-after` or add another provider account

Models, provider connectivity, key scopes and limits depend on the installation. Configure credentials in the dashboard and do not share gateway keys with untrusted services. See [administration](../../docs/ADMINISTRATION.md) for access policies.
