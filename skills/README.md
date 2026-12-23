# Agent Skills

The [ProxyRoute skill](proxyroute/SKILL.md) teaches an AI agent how to reach the gateway: base URL, authorization, model discovery and common errors. Start with it, then choose a capability:

| Skill | Endpoint |
| --- | --- |
| [Chat](proxyroute-chat/SKILL.md) (OpenAI format) | `POST /v1/chat/completions` |
| [Chat](proxyroute-chat/SKILL.md) (Anthropic format) | `POST /v1/messages` |
| [Embeddings](proxyroute-embeddings/SKILL.md) | `POST /v1/embeddings` |
| [Image generation](proxyroute-image/SKILL.md) | `POST /v1/images/generations` |
| [Speech transcription](proxyroute-stt/SKILL.md) | `POST /v1/audio/transcriptions` |
| [Text to speech](proxyroute-tts/SKILL.md) | `POST /v1/audio/speech` |
| [Video generation](proxyroute-video/SKILL.md) | `POST /v1/videos/generations` |
| [Web search](proxyroute-web-search/SKILL.md) | `POST /v1/search` |
| [Web fetch](proxyroute-web-fetch/SKILL.md) | `POST /v1/web/fetch` |

The gateway also serves the OpenAI Responses format at `POST /v1/responses`, which has no separate skill.

Configure a provider connection in the dashboard. API-key enforcement, provider support, and model availability depend on the installation; do not share gateway keys with untrusted services.

## Setup

The gateway defaults to port `20128` when started by the launcher. On a [team server](../docs/TEAM_SERVER.md), use its HTTPS address instead. Set the URL and a key from your own installation:

```bash
export PROXYROUTE_URL="http://localhost:20128"
export PROXYROUTE_KEY="<gateway-key>"
curl "$PROXYROUTE_URL/api/health"
```

Use the `Authorization: Bearer` header when API-key enforcement is enabled. Video generation always needs a key. Discover models from the gateway instead of assuming an example model is configured. Web and media requests can be subject to outbound URL restrictions.

## More information

- [Project overview](../README.md) and [installation](../docs/INSTALL.md).
- [Configuration](../docs/CONFIGURATION.md), [operations](../docs/OPERATIONS.md), and [administration](../docs/ADMINISTRATION.md).
- [CLI launcher](../cli/README.md).

## Using the skills

1. Start the gateway and connect an appropriate upstream provider in the dashboard.
2. Read the [entry skill](proxyroute/SKILL.md) for discovery commands and authorization.
3. Open the capability skill matching the request and inspect the model list for the installation.
4. Replace illustrative model IDs with an available ID and use the correct request format.
5. Handle provider errors and limitations instead of assuming every option is supported everywhere.

The gateway routes chat and media requests to configured accounts; the examples do not supply provider credentials. Gateway keys, budgets, model restrictions and expiration can independently prevent access. Keep credentials out of prompts, logs, and shared configuration files.
