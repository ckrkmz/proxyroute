# Optional provider credential broker

On Linux, the gateway can store a reference such as `broker:team` for an
OpenAI compatible Chat Completions or Responses node or an Anthropic
compatible Messages node. The actual provider key stays in the credential
broker, which runs under a separate OS user. Ordinary API keys and OAuth
connections do not require the broker.

| Node transport | Endpoint suffix | `protocol` | Authentication set by the broker |
| --- | --- | --- | --- |
| OpenAI Chat Completions | `/chat/completions` | `openai-chat` | `Authorization: Bearer …` |
| OpenAI Responses | `/responses` | `openai-responses` | `Authorization: Bearer …` |
| Anthropic Messages | `/messages` | `anthropic-messages` | `x-api-key` and `anthropic-version: 2023-06-01` |

Each reference grants access to one exact HTTPS endpoint and a list of
upstream model IDs. The service accepts requests on a Unix socket, checks
the reference and endpoint before returning its model list, and checks the
model before sending inference. The endpoint determines which authentication
headers the broker builds. Gateway header overrides, proxies, relays, and
redirects do not participate in this transport. A missing socket, unknown
reference, endpoint mismatch, or model mismatch cannot switch the connection
to direct transport.

The broker drops upstream error bodies and upstream headers other than the
supported response content type. It aborts successful JSON or SSE responses
that echo the key literally or with ordinary JSON escaping. Configure only
trusted upstreams: an upstream receives its own key for authentication and can
return it in other forms that the filter cannot recognize. Use a key scoped to
inference. Any process able to connect to the socket can call the models in
the configured bindings; the socket does not enforce gateway user permissions.

## Install

Use the files from the matching trusted release checkout. These commands
assume the managed gateway group is `proxyroute` and Node 24 is installed
at `/usr/bin/node`. Adjust the service file for other locations.

```sh
sudo useradd --system --no-create-home --shell /usr/sbin/nologin proxyroute-broker
sudo install -D -m 0755 scripts/ops/credential-broker.mjs /usr/local/lib/proxyroute-broker/credential-broker.mjs
sudo install -m 0644 scripts/ops/credential-broker.service /etc/systemd/system/proxyroute-broker.service
sudo install -d -m 0700 /etc/proxyroute-broker
sudoedit /etc/proxyroute-broker/providers.json
sudo chmod 0600 /etc/proxyroute-broker/providers.json
```

Use a root-owned configuration file outside the gateway data directory.
Replace the example values in the editor. Never put a key in shell history.
Use a different reference for each endpoint. List the exact upstream model
IDs without the gateway prefix. The `protocol` field is optional; the broker
infers it from the endpoint suffix and rejects a conflicting explicit value.
Existing entries without `protocol` continue to work.

```json
{
  "team": {
    "url": "https://api.example.org/v1/chat/completions",
    "protocol": "openai-chat",
    "models": ["example-model"],
    "key": "replace-in-private-file"
  },
  "messages": {
    "url": "https://messages.example.org/v1/messages",
    "protocol": "anthropic-messages",
    "models": ["example-messages-model"],
    "key": "replace-in-private-file"
  }
}
```

1. Run `sudo systemctl daemon-reload` and `sudo systemctl enable --now proxyroute-broker`.
   systemd loads the credential into the service's private directory.
2. Set `PROXYROUTE_BROKER_SOCKET=/run/proxyroute-broker/api.sock` in
   `/etc/proxyroute.env` and restart ProxyRoute.
3. Add a node using the matching base URL and endpoint type. For the
   examples above, use `https://api.example.org/v1` with Chat Completions
   and `broker:team`, or `https://messages.example.org/v1` with Anthropic
   Messages and `broker:messages`. Enter only the reference in the API key
   field. Validation and model discovery read the local binding without
   making a provider call. Send a small inference to verify upstream access.
4. For migration, use a new upstream key, test it, then revoke the old key
   and remove its gateway connection. Historical backups may still contain
   the old credential. Protect the broker file in a separate encrypted
   backup. To rotate, update the file and restart the broker, then test
   before revoking the previous key. Schedule restarts outside active streams.

The optional service is managed separately from gateway updates. Repeat
the file installation and daemon reload if the release changes broker code.
Keep the gateway group restricted to the intended service user. Never point
the broker back at ProxyRoute or a server controlled by gateway users.
