# Team server on a VPS

Run ProxyRoute on one server and open it to your team at `https://your-address`:

```text
Team clients   ── https://ADDRESS/v1 ──────┐
                                           ├─ HTTPS proxy ── ProxyRoute (127.0.0.1:20128)
Administrators ── https://ADDRESS/dashboard┘
```

`ADDRESS` is a domain name or the server's public IPv4 address. Both get a certificate that browsers and API clients trust.

- [Set up a new server](#set-up-a-new-server)
- [Give the team access](#give-the-team-access)
- [Use your own reverse proxy](#use-your-own-reverse-proxy): Nginx, Caddy, Zoraxy or a proxy on another machine
- [Check the setup](#check-the-setup)

## Set up a new server

You need an x86-64 Linux VPS with systemd (see the [full requirements](INSTALL.md#quick-install-on-a-new-linux-server)).

1. If you have a domain, point its `A` record to the server.
2. Allow inbound TCP **22, 80 and 443** in the hosting panel and the server firewall. Do **not** open 20128. Port 80 is needed to issue and renew the certificate.
3. Run the [team server command from the README](../README.md#team-server-on-a-vps) with your domain or public IPv4 address after `--publish`.
4. Choose the administrator password when asked.
5. Open `https://ADDRESS/dashboard`, sign in and turn on **Profile → Security → Two-step verification**. The sign-in page is open to the internet, so do this before you connect providers.

The command also publishes an existing installation made with the one-command installer. It changes no data, keys or settings. Run it again to change the address or replace the HTTPS proxy with the version pinned in the current installer.

### What it installs

The installer downloads a checksum-pinned [Caddy](https://caddyserver.com/) to `/opt/proxyroute-web`. It runs as `proxyroute-web.service` under its own unprivileged account and is configured in `/etc/proxyroute-web/Caddyfile`. ProxyRoute keeps listening on `127.0.0.1` only.

- Caddy requests and renews the certificate from Let's Encrypt. Certificates for a domain name appear in public certificate logs.
- An IP address gets a [short-lived certificate](https://letsencrypt.org/2026/01/15/6day-and-ip-general-availability) of about six days, renewed automatically. Keep port 80 open. If the provider changes your IP address, run the command again with the new one. A domain avoids this.
- Dashboard updates and `sudo update` do not update Caddy. After a ProxyRoute release that mentions a new Caddy version, run the current team server command again. `--upgrade` refreshes it too.
- To keep your own changes to the Caddyfile, replace its first line. The installer then leaves the file alone.
- To stop public access, run `sudo systemctl disable --now proxyroute-web`. Updates and `--upgrade` keep it stopped; only `--publish` starts it again. ProxyRoute stays available through an [SSH tunnel](INSTALL.md#first-sign-in-on-a-remote-host-or-in-docker).

### If the certificate does not arrive

The command waits 90 seconds, then stops with a message. ProxyRoute itself keeps running.

1. Check that the domain resolves to this server, and that ports 80 and 443 are open in **both** the hosting panel and the server firewall.
2. Read the reason with `sudo journalctl -u proxyroute-web.service -n 30`.
3. Run the same command again.

## Give the team access

1. Connect your providers in the dashboard.
2. Create one gateway key **per person**, so you can see usage by person and revoke one key without affecting the others.
3. Send each person their key over a private channel, with these client settings:

| Setting | Value |
| --- | --- |
| Base URL (OpenAI-compatible) | `https://ADDRESS/v1` |
| API key | The person's gateway key |

Members only need a key, not a dashboard account. For more administrators or read-only viewers, set up [SSO](ADMINISTRATION.md#dashboard-access-and-sso).

Some dashboard actions, such as enabling a tunnel, work only from the server itself. Use an SSH tunnel for those. If nobody needs the dashboard over the web, use the stricter [API-only mode](INSTALL.md#public-api-with-private-management) instead.

## Use your own reverse proxy

Any proxy works if it does these five things:

1. Serves HTTPS with a trusted certificate and redirects HTTP to it.
2. Keeps the original `Host`.
3. Sets `X-Forwarded-For` to the client address and `X-Forwarded-Proto` to `https`.
4. Passes streamed responses on immediately and allows long pauses. Reasoning models can be silent for minutes.
5. Accepts large requests. ProxyRoute itself accepts up to 128 MiB.

Never use a bare `proxy_pass` or TCP forwarding without these headers. ProxyRoute then takes every visitor for a local user: anyone can list your models without a key, and all visitors share one sign-in lockout.

### On the same machine

Leave ProxyRoute on `127.0.0.1` and `TRUSTED_PROXIES` unset. Use the [Nginx](INSTALL.md#nginx) or [Caddy](INSTALL.md#caddy) example.

### On another machine

This also applies to Zoraxy, Nginx Proxy Manager or Traefik in a container with its own address.

1. In `/etc/proxyroute.env`, set the address that ProxyRoute sees the proxy connect from. Use the exact address, not a whole network:

   ```sh
   HOSTNAME=0.0.0.0
   TRUSTED_PROXIES=192.168.1.10
   ```

2. Allow only the proxy to reach the application port. With `ufw`:

   ```sh
   sudo ufw allow from 192.168.1.10 to any port 20128 proto tcp
   sudo ufw deny 20128/tcp
   ```

   Remove any router or hosting panel rule that forwards 20128 from the internet.
3. Restart with `sudo systemctl restart proxyroute`.

The connection between the proxy and ProxyRoute is not encrypted. Keep it on a private network or a VPN.

### Zoraxy

Create a host rule for your domain with `SERVER_ADDRESS:20128` as the target, without TLS to the target. Add a certificate for the domain and turn on the HTTPS redirect. Zoraxy sends the required headers and streams without extra settings. Set `TRUSTED_PROXIES` to Zoraxy's address as above.

### Docker

`--publish` does not apply to containers. Keep the port published on `127.0.0.1`, run the proxy on the host, and set `TRUSTED_PROXIES` to the Docker gateway address, which the container log and Security Center show after the first request. Follow [Docker deployment](../DOCKER.md) for `AUTH_COOKIE_SECURE`.

## Check the setup

Open the dashboard at its public address and go to **Profile → Security → Security Center**:

| Check | "Review" means |
| --- | --- |
| Reverse proxy | An untrusted address sent forwarding headers, or the proxy hides the original host and client. |
| Trusted proxies | `TRUSTED_PROXIES` has an invalid entry, or one so wide that most of the internet is trusted. |
| Direct access | A public address reached the application port without the proxy. Close the port. |
| Password MFA | Two-step verification is off. |

"Unverified" for **Direct access** means ProxyRoute listens beyond this machine and cannot see your firewall. These checks cover the last 24 hours and start again after a restart. From a computer outside the server's network, confirm that `http://ADDRESS:20128` does **not** open.

| Sign-in message | Fix |
| --- | --- |
| "This server does not trust the reverse proxy yet" | Add the address from the server log (`journalctl -u proxyroute` or `docker logs proxyroute`) to `TRUSTED_PROXIES`, if it is your proxy. |
| "The reverse proxy does not forward the original host and client address" | Set `Host`, `X-Forwarded-For` and `X-Forwarded-Proto` in the proxy. |
| "The reverse proxy does not report HTTPS" | Open the `https://` address and set `X-Forwarded-Proto` to `https`. |
| "The initial password must be changed before remote access" | Run the team server command again in a terminal, or change it through an SSH tunnel. |
