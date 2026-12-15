# Agent Skills

These local skills describe the gateway API. Start with [ProxyRoute setup](proxyroute/SKILL.md), then choose a capability:

- [Chat](proxyroute-chat/SKILL.md)
- [Embeddings](proxyroute-embeddings/SKILL.md)
- [Image](proxyroute-image/SKILL.md)
- [Speech transcription](proxyroute-stt/SKILL.md)
- [Text to speech](proxyroute-tts/SKILL.md)
- [Video](proxyroute-video/SKILL.md)
- [Web search](proxyroute-web-search/SKILL.md)
- [Web fetch](proxyroute-web-fetch/SKILL.md)

Configure a provider connection in the dashboard. API-key enforcement, provider support, and model availability depend on the installation; do not share gateway keys with untrusted services.

## Setup

The gateway defaults to port `20128` when started by the launcher. Set the URL and a key from your own installation:

```bash
export PROXYROUTE_URL="http://localhost:20128"
export PROXYROUTE_KEY="<gateway-key>"
curl "$PROXYROUTE_URL/api/health"
```

Use the `Authorization: Bearer` header when API-key enforcement is enabled. The skills include endpoint, request, and provider-specific guidance; discover models from the gateway instead of assuming an example model is configured. Web and media requests can be subject to outbound URL restrictions.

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
