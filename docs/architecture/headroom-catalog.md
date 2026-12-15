# Headroom and model catalog

Headroom is an optional compression integration. Its process and transport code lives in `src/lib/headroom/`, with management endpoints under `src/app/api/headroom/`. A healthy external service and a gateway-managed child are distinct states; management of a child depends on process ownership. The transport validates destinations rather than accepting arbitrary network targets.

Model metadata comes from the catalog and capability resolution code under `src/lib/modelCatalog/` and `open-sse/providers/`. Model discovery, connection eligibility and key access are separate concerns; a listed model is not proof that an inference request will succeed.

## Lifecycle and address validation

The management layer checks the configured Headroom health endpoint and distinguishes a gateway-owned child process from an external service. A remaining process after a gateway restart is not automatically a child the new process owns. Start, stop and restart operations are coordinated, and starting a child is not considered successful merely because a process exists; it must become healthy.

Headroom URLs pass the transport's destination policy. The local exception is limited to loopback names and addresses; external destinations are subject to SSRF checks. Do not infer that an arbitrary private network destination is allowed.

## Compression profiles

| Profile | Intent |
| --- | --- |
| `off` | Disable configured compression components |
| `chat` | Enable Headroom for conversational input |
| `agent` | Use tool-output compression and history compression |
| `dev` | Select eligible assistant prose while preserving code and tool content |
| `custom` | Use saved manual settings |

The profile does not create a new compression algorithm or change a configured proxy URL. The explicit Responses compact endpoint is separate from automatic profile selection. Consult `src/lib/headroom/` and `open-sse/services/compact.js` before relying on specific content-selection behavior.

## Model metadata

Catalog limits and capabilities can come from a valid override, catalog data or provider/model capabilities. The public and dashboard model APIs also apply their own access and connection filters. A model's advertised context or output limit is not an assurance that a provider account has quota.

## Operational checks

1. Inspect the configured Headroom URL and the service's health before enabling a profile.
2. Determine whether the gateway owns the process or is connecting to an external instance.
3. Confirm that the selected profile is appropriate for the client and content type.
4. Test representative requests, including tool and code-bearing messages if relevant.
5. Check model limits and account access independently; compression does not grant provider quota.

A failed or inaccessible health endpoint does not establish ownership. Gateway-managed child processes and external services have different lifecycle responsibilities. The application does not claim that the catalog lists every model available to every account.
