# Outbound URL policy

ProxyRoute checks configurable upstream URLs before it sends provider credentials. By default, configured providers must use HTTPS and resolve only to public addresses. Forward proxy endpoints must also resolve to public addresses by default. The server process environment can narrow those choices or authorize specific local services.

## Operator configuration

| Variable | Effect |
| --- | --- |
| `PROXYROUTE_ALLOWED_PROVIDER_ORIGINS` | Optional list of origins permitted for configurable providers. When unset, public HTTPS origins are permitted. Listing a public HTTP origin explicitly enables cleartext to that origin. |
| `PROXYROUTE_PRIVATE_PROVIDER_ORIGINS` | Origin exceptions that allow private or loopback addresses. Entries also authorize cleartext HTTP if that is the explicitly listed scheme. |
| `PROXYROUTE_ALLOWED_PROXY_ORIGINS` | Optional list of permitted forward proxy and relay origins. When unset, supported public proxy origins are permitted. |
| `PROXYROUTE_PRIVATE_PROXY_ORIGINS` | Origin exceptions that allow private or loopback proxy endpoints, independently of provider exceptions. |

Each value is a comma separated list of exact origins: scheme, hostname and port. Omit paths, queries, fragments and credentials from these lists. Default ports are normalized; wildcards and CIDRs are unsupported. An origin in a private list is admitted even when the corresponding public list is set. A public allowlist entry alone never grants private address access. Add credentials to the saved proxy URL or the existing outbound proxy variable as before.

For example, with a remote Ollama service on the LAN and a local CONNECT proxy:

```sh
PROXYROUTE_PRIVATE_PROVIDER_ORIGINS=http://192.168.1.10:11434
PROXYROUTE_PRIVATE_PROXY_ORIGINS=http://127.0.0.1:8080
HTTPS_PROXY=http://127.0.0.1:8080
```

Add only origins you control and use `NO_PROXY` when private providers should be reached directly. A private exception permits requests to any path on its origin. Connect through HTTPS with a certificate trusted by Node, including a private CA installed with `NODE_EXTRA_CA_CERTS` when needed. An HTTP provider sends its payload and credentials without TLS. An HTTP proxy can tunnel HTTPS upstream traffic, but its own connection and proxy credentials are unencrypted.

The old `ALLOW_PRIVATE_PROVIDER_URLS=true` switch has no effect. Before upgrading, replace it with exact origins, including any private environment, dashboard or pool proxies. The built-in Ollama, self-hosted STT, self-hosted TTS and SearXNG defaults remain usable on the host without entries: the fixed localhost origins and ports are checked as loopback only and contacted directly. Any configured replacement URL uses the regular policy. Client supplied search endpoints can use public addresses only; they do not inherit the operator's private exceptions.

## Enforcement and coverage

- Custom provider nodes, configurable connection bases (including Azure and Kimchi catalog URLs), compatible model discovery, saved credential tests and administrative probes use the same origin and address rules. Checks run again on network use, including for imported records. Public catalog and media fetches use public address checks independently of the configurable provider lists.
- The resolver checks every returned IPv4 and IPv6 address. Direct transports apply the same check inside the socket's DNS callback. DNS errors abort the request; registration can store a syntactically valid URL whose name does not resolve yet. Metadata, link-local, unspecified, multicast and other reserved destinations stay blocked even for an explicitly allowed private origin.
- Forward proxies can use HTTP, HTTPS or SOCKS5. HTTPS proxy certificates and guarded upstream certificates are verified even when legacy insecure TLS fallback is enabled. HTTP(S) CONNECT uses a checked numeric upstream address for customizable destinations, while upstream TLS and HTTP Host keep the original identity. DNS for the proxy itself is checked at connect time. SOCKS5 peers use a checked IPv4 address. A configurable SOCKS5 destination must be an IPv4 literal, because the dispatcher delegates DNS to the proxy; use HTTP(S) CONNECT for named or IPv6 upstreams. A forward proxy probe defaults to a fixed public HTTPS target. An explicit test URL goes through the provider policy.
- Hosted relay endpoints require verified HTTPS and the proxy origin rules. A signed hosted relay can serve configurable public HTTPS IP literals with a matching certificate. Custom hostnames are refused because the relay runtime cannot bind its connection to the gateway's DNS check. Use direct or HTTP(S) CONNECT transport for them. Built-in upstreams can still use their existing relay transport.
- Guarded inference and probes never follow redirects. Public media reads can follow bounded redirects with address checks at each hop. They reject HTTPS to HTTP redirects and drop caller headers on a cross-origin redirect. Fixed built-in upstreams and other subsystems with their own explicit transports retain their separate policies.

Offline coverage: `tests/unit/outbound-url-policy.test.js` exercises exact origins, private ranges, socket DNS checks, CONNECT, relay/SOCKS restrictions, TLS, redirects, stock loopback and proxy probes. The relevant provider and relay route tests exercise validation with mocked DNS and network transports.
