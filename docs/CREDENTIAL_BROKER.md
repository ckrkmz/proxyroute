# Optional provider credential broker

For Linux installations with OpenAI-compatible Chat Completions or Responses
nodes, the gateway can store a reference such as `broker:team` instead of
the actual provider key. The broker runs under another OS user. No additional
service is required for regular installations or OAuth connections.

The service only accepts a Unix socket. It matches the requested endpoint
against the exact configured HTTPS URL, restricts model IDs, and builds
the outbound headers itself. It does not follow redirects, accept gateway
proxy settings, or pass through upstream error bodies. Only trust providers
that do not echo credentials in successful responses. A process able to use
the socket can spend the configured provider allowance; this is not an
independent gateway authorization or budget service.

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
IDs, without the gateway prefix.

```json
{
  "team": {
    "url": "https://api.example.org/v1/chat/completions",
    "models": ["example-model"],
    "key": "replace-in-private-file"
  }
}
```

1. Run `sudo systemctl daemon-reload` and `sudo systemctl enable --now proxyroute-broker`.
   systemd loads the credential into the service's private directory.
2. Set `PROXYROUTE_BROKER_SOCKET=/run/proxyroute-broker/api.sock` in
   `/etc/proxyroute.env` and restart ProxyRoute.
3. Add an OpenAI-compatible node using the matching base URL
   (`https://api.example.org/v1` here) and endpoint type. In its API key
   field enter only `broker:team`. The validation button checks the local
   binding and model list. Send a small inference to check actual upstream
   access. The gateway does not fall back to using this reference as a
   remote bearer token for inference.
4. For migration, use a new upstream key, test it, then revoke the old key
   and remove its gateway connection. Historical backups may still contain
   the old credential. Protect the broker file in a separate encrypted
   backup. To rotate, update the file and restart the broker, then test
   before revoking the previous key. Schedule restarts outside active streams.

The optional service is managed separately from gateway updates. Repeat
the file installation and daemon reload if the release changes broker code.
Keep the gateway group restricted to the intended service user. Never point
the broker back at ProxyRoute or a server controlled by gateway users.
