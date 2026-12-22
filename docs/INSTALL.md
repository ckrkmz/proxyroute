# Installation

Choose a signed Linux release, a source checkout, or Docker. The host updater does not update source checkouts or container images.

## Quick install on a new Linux server

Use the [verified command in the README](../README.md#quick-install-on-linux) when the latest stable GitHub release includes `proxyroute-install.pyz`. For earlier releases, follow Path A. A checksum mismatch means stop and obtain the matching command from a trusted source. Never skip verification or pipe a download into a root shell.

The installer targets x86-64 Linux with systemd, glibc 2.28+, Python 3.9+, OpenSSH with `ssh-keygen -Y verify`, curl, tar, xz, Bash, flock, standard account tools and at least 1 GiB free in /opt. It fetches a checksum-pinned Node.js runtime from nodejs.org and verifies the GitHub release signature before installing offline. It needs no global Node.js installation or npm registry access. Existing accounts, custom services, data or an unrelated `/usr/bin/update` block first installation.

The service runs as `proxyroute`, listens on `127.0.0.1:20128`, and keeps application files under `/opt/proxyroute`, persistent data in `/opt/proxyroute_data` and random secrets in root-only `/etc/proxyroute.env`. Use an [SSH tunnel](#first-sign-in-on-a-remote-host-or-in-docker) for a remote server. Read the first password locally with `sudo cat /opt/proxyroute_data/initial-password`, change it at the dashboard, connect a provider and create a gateway key. Re-running a completed installation does not regenerate credentials.

## Updating an existing installation

- **Linux service with signed updater:** choose **Update now** or run `sudo update`. Check first with `sudo update --check`. Keep the original service, data directory, secrets and updater. The [1.1.1 Nginx migration](#public-api-limits) needs one host helper refresh on old public installations. Application updates do not replace the host's Node.js runtime or updater; maintain those separately.
- **Linux service without updater:** verify your npm prefix, unit, port and data location and follow [Enable signed updates](#enable-signed-updates) once. Do not install a second service.
- **Manual CLI:** verify the new archive as in Path A, stop the service, install offline in the same npm prefix and restart with the original environment.
- **Docker:** follow the [Compose upgrade steps](../DOCKER.md#compose). **Source:** check out the reviewed revision, run `npm ci` and rebuild before restarting. Preserve the original data directory and secret files.

Back up first using [the correct paths for your installation](OPERATIONS.md#backup-and-restore). Before updating to 1.1.6, review [dashboard transport and private origin changes](architecture/security-center.md). Check health, access restrictions and provider connectivity after the upgrade.

## Requirements

| Requirement | Details |
| --- | --- |
| Operating system | The Node application and CLI are cross-platform. Host service and updater instructions require Linux with systemd. |
| Node.js and npm | The source package declares Node.js `>=20.18.1`. The CLI package (`proxyroute`) requires Node.js `>=22.5` because it ships without `better-sqlite3` and uses `node:sqlite`. |
| Storage | A writable persistent `DATA_DIR` with space for the database, logs and backups. Preserve matching secrets securely. |
| Host tools | systemd, Bash, Python 3, `curl`, npm, `ssh-keygen`, `sha256sum`, `flock`, and standard Linux utilities are needed for the corresponding service and updater steps. |
| Network | Provider requests and release checks need appropriate connectivity. Release assets can be transferred separately. |

### SQLite driver matrix

| Runtime | Driver selection | Notes |
| --- | --- | --- |
| Node 20.18.1 through 22.4 | `better-sqlite3` | Optional native npm dependency must load unless the fallback is explicitly allowed. |
| Node 22.5 through 23 | `better-sqlite3`, then `node:sqlite` | Built-in driver is available if the native addon is not. |
| Node 24 and later | `node:sqlite` | The adapter deliberately skips `better-sqlite3` on Node 24 and later. |
| Bun | `bun:sqlite` | Built-in driver is tried first. |
| No native driver | `sql.js` with `ALLOW_SQLJS=1` | Explicit opt-in; it holds the database in memory and can lose writes on a crash. |

Check startup logs for the actual driver. Do not enable `ALLOW_SQLJS` merely to hide an unexpected native-driver failure. See [configuration](CONFIGURATION.md).

## Path A: signed release on Linux

This example uses a dedicated `proxyroute` account, `proxyroute.service`, `/opt/proxyroute_data`, port `20128`, and a loopback bind. Run administrative commands on the intended host.

### 1. Verify the release

Obtain the release tarball and its `.sha256` and `.sha256.sig` files from the release, plus a trusted copy of `scripts/ops/release-signers` obtained independently. Check the signer file out of band; do not trust a signer downloaded alongside an otherwise untrusted release. In the directory containing the three release files, substitute the exact version in these commands:

```sh
VERSION='<version>'
ARCHIVE="proxyroute-${VERSION}.tgz"
ssh-keygen -Y verify -f /etc/proxyroute-update/allowed_signers \
  -I proxyroute-release -n proxyroute-release \
  -s "$ARCHIVE.sha256.sig" < "$ARCHIVE.sha256"
sha256sum -c "$ARCHIVE.sha256"
```

The example assumes the independently trusted signer file has been installed at `/etc/proxyroute-update/allowed_signers`. Replace the quoted version placeholder. Only install after both checks succeed and the signed checksum names the expected archive. The signature authenticates the checksum; the checksum validates the archive. The signed updater also validates the expected archive name and tests an offline install.

### 2. Install the package

```sh
sudo npm install -g --offline --ignore-scripts "./$ARCHIVE"
sudo npm root -g
command -v node
```

Record the global npm root and Node executable for the service unit. The package's standalone server is under `proxyroute/app/custom-server.js` in that root. A user-managed Node installation may not be accessible to root, systemd or the service account. The updater resolves its global npm root as root: align the installation and updater environments.

### 3. Create the service account

If the account does not already exist, create it and the private data directory:

```sh
sudo useradd --system --user-group --home-dir /opt/proxyroute_data --shell /usr/sbin/nologin proxyroute
sudo install -d -o proxyroute -g proxyroute -m 0700 /opt/proxyroute_data
```

Adjust the account command for the distribution if needed. Verify an existing account rather than recreating it. The service account needs to traverse the Node and package paths and write to the data directory.

### 4. Create a private environment file

For a new installation, create the file and edit it privately:

```sh
sudo install -o root -g root -m 0600 /dev/null /etc/proxyroute.env
sudoedit /etc/proxyroute.env
```

Do not run the first command over an existing environment file. Add the following values, replacing the placeholders with three different long random secrets:

```dotenv
DATA_DIR=/opt/proxyroute_data
PORT=20128
HOSTNAME=127.0.0.1
NODE_ENV=production
JWT_SECRET=<unique-random-secret>
API_KEY_SECRET=<different-random-secret>
MACHINE_ID_SALT=<different-random-salt>
```

Optionally set `INITIAL_PASSWORD` before first launch. Otherwise, a random initial password is written to the data directory. Keep the secrets stable and back them up securely. systemd reads the root-only environment file as the service manager; the application user need not read it directly. See [configuration](CONFIGURATION.md).

### 5. Start the service and sign in

Continue with the [Linux systemd service](#linux-systemd-service) section to create the unit, start it, verify health and read the first password. Complete those steps before exposing the host or enabling updates.

## Path B: from source

Obtain a checkout of this repository, prepare its environment and install dependencies:

```sh
git clone https://github.com/ckrkmz/proxyroute.git
cd proxyroute
git checkout main
cp .env.example .env
npm ci
```

Replace the example secrets and set a writable `DATA_DIR` in `.env`. The example data directory is an absolute Linux path that may not be writable by your user. Protect `.env` and do not commit it.

### Development

```sh
npm run dev
```

Both this command and `npm run dev:webpack` explicitly use port `20127`. Development mode is for local development, not a production service.

### Production build

```sh
npm run build
npm start
```

The source `npm start` script passes port `20127`, unlike the packaged CLI's default `20128`; setting `PORT=20128` alone does not override that explicit argument. After building, use the custom server directly to choose another port:

```sh
HOSTNAME=127.0.0.1 node custom-server.js --port 20128
```

The custom server passes `HOSTNAME` to `next start` if no hostname argument is supplied. The packaged CLI uses `--host` and `--port` options and passes them to its standalone server. The standalone systemd service reads `HOSTNAME` and `PORT` from the environment. To build a CLI archive from source, run `npm run cli:pack`; a local archive is not automatically a signed release.

## Path C: Docker

Build the Dockerfile and persist `/app/data`. The image defaults to port `20128`, `HOSTNAME=0.0.0.0`, and `DATA_DIR=/app/data`; configure `JWT_SECRET` and the other unique secrets. The supplied Compose file references a published image, so select the image you built before deploying. See [Docker](../DOCKER.md) for the build, run, volume, Compose and Headroom procedures.

## First run

1. Set a writable `DATA_DIR`. On Unix the default is `.proxyroute` under the service user's home; an inaccessible configured directory can fall back there, so check startup logs.
2. Set `JWT_SECRET`, `API_KEY_SECRET`, and `MACHINE_ID_SALT` to strong unique values and preserve them securely. The code requires a configured `JWT_SECRET` when binding a non-loopback address; the other two have legacy defaults that should not be used in production. See [configuration](CONFIGURATION.md).
3. Optionally set a unique `INITIAL_PASSWORD` before first startup. Otherwise, read the generated one-time password from `DATA_DIR/initial-password` on the host. Protect the file; it is removed when the password changes.
4. For an interactive installation, start the packaged CLI with `proxyroute --host 127.0.0.1` and open `http://localhost:20128/dashboard`. For the systemd installation, start the service using the next section instead; do not run both on the same port. The default CLI bind address is `0.0.0.0`; choose the host deliberately. Generated and legacy default passwords require a password change; change any initial password promptly.
5. Verify `curl http://localhost:20128/api/health` returns `{"ok":true}`. Source installations use port `20127` unless configured differently.

### First sign-in on a remote host or in Docker

A generated or legacy default password can only be changed from a browser on the ProxyRoute host itself: the request must come from a loopback peer, with a loopback `Host` and `Origin`. Remote sign-in is refused until it is changed. Choose one of these paths:

- **SSH tunnel (Linux service or CLI).** Forward the port to your workstation and open the dashboard through the tunnel, so the server sees a loopback peer:

  ```bash
  ssh -L 20128:127.0.0.1:20128 <user>@<server>
  ```

  Then open `http://localhost:20128/dashboard`, sign in with the one-time password from `DATA_DIR/initial-password`, and change it. Do not use a reverse proxy for this step: proxied requests are not treated as local.
- **Docker 1.1.1 and later:** run `docker exec -it proxyroute node setup-password.mjs` once on a fresh container without an explicit initial password. Then sign in from the browser.
- **Unique `INITIAL_PASSWORD` (older Docker images or unattended setup).** Inside a container, requests arrive from the Docker bridge, not loopback, even through an SSH tunnel. Set a strong, unique `INITIAL_PASSWORD` before the first start; it is not a default password, so it can be used from a remote browser without the local change step. Change it after the first sign-in and remove it from the environment. Docker also needs `JWT_SECRET`, because the container binds `0.0.0.0`.

### Provider sign-in on a remote host

Browser OAuth for some providers returns to a callback on `127.0.0.1` of the machine running ProxyRoute. When the dashboard is opened from another computer, that callback cannot be reached and the dialog keeps waiting. Use these paths instead:

- **Trae, Windsurf:** in the connection dialog choose **Paste token** instead of **Sign in with browser**. Trae takes the `Cloud-IDE-JWT` value from an authenticated trae.ai request; Windsurf takes the `sk-ws-...` key shown by the IDE command "Windsurf: Provide Auth Token".
- **Xiaomi MiMo:** browser OAuth needs the callback on the ProxyRoute host and has no paste fallback. On a remote host, add the connection with an API key from the MiMo platform console instead.
- Providers whose dialog offers a callback URL field (for example Codex) work remotely: copy the final URL from the browser address bar into that field.

## Linux systemd service

For Path A, install the verified package and prepare the dedicated user, data directory and root-only environment file as described above. Find the absolute Node path with `command -v node` and the package root with `sudo npm root -g`.

Create `/etc/systemd/system/proxyroute.service`, replacing the placeholders with those absolute paths:

```ini
[Unit]
Description=ProxyRoute
After=network.target

[Service]
Type=simple
User=proxyroute
Group=proxyroute
EnvironmentFile=/etc/proxyroute.env
WorkingDirectory=<global-npm-root>/proxyroute/app
ExecStart=<node-path> <global-npm-root>/proxyroute/app/custom-server.js
Restart=on-failure
UMask=0077

[Install]
WantedBy=multi-user.target
```

| Directive | Purpose |
| --- | --- |
| `Description` | Human-readable service name. |
| `After=network.target` | Orders startup after that target; it does not guarantee external connectivity. |
| `Type=simple` | Runs the Node process as the main process. |
| `User`, `Group` | Use the dedicated account and group. |
| `EnvironmentFile` | Supplies the root-protected service environment. |
| `WorkingDirectory` | Selects the installed standalone application directory. |
| `ExecStart` | Runs the custom server directly to retain client-IP handling. |
| `Restart=on-failure` | Restarts the service after failure. |
| `UMask=0077` | Restricts default permissions for created files. |
| `WantedBy=multi-user.target` | Enables startup in the normal multi-user boot target. |

Then start the service and confirm health:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now proxyroute.service
systemctl status proxyroute.service
curl http://localhost:20128/api/health
```

Inspect startup problems with `sudo journalctl -u proxyroute.service -n 100 --no-pager`. The health endpoint returns `{"ok":true}` when responding; it does not test provider credentials. After startup, read the generated password, if applicable, with `sudo cat /opt/proxyroute_data/initial-password`. Treat its output as secret. Generated and explicitly configured legacy default passwords require a change; change any unique configured initial password promptly too. The generated file is removed when the password changes.

### Data layout

| Path under `DATA_DIR` | Purpose |
| --- | --- |
| `db/data.sqlite` | Main database; SQLite may also use WAL and SHM files. |
| `db/backups/` | Migration backups. |
| `initial-password` | Generated initial or reset password until changed. |
| `update-request` | Dashboard request watched by the host updater. |
| `update-status.json` | Updater state and message. |

Other identity, configuration and runtime files can exist. Legacy JSON files may remain after migration; SQLite is the current primary store. An unwritable configured data directory can cause fallback to the service user's default directory; check startup warnings.

The hardening script expects an existing service and reads `DATA_DIR` and `PORT` from its environment file; it defaults to `proxyroute.service`, user `proxyroute`, and `/opt/proxyroute_data` if no data directory is configured.

From a trusted checkout, review the plan, then apply it as root:

```sh
sudo scripts/ops/harden-service.sh --dry-run
sudo scripts/ops/harden-service.sh --apply
systemctl status proxyroute.service
```

Use `--service NAME.service`, `--user NAME`, or `--data-dir DIR` for non-default installations. The script uses `harden-data.py` to inspect and adjust data ownership and permissions, installs a systemd hardening drop-in, and checks service health. `--revert` restores the previous configuration and recorded permissions; see [operations](OPERATIONS.md) for recovery details.

The default `--dry-run` mode does not make changes. On apply, the script creates the account if needed, stops the service, snapshots ownership and modes under `/var/backups/proxyroute/harden/`, sets directories to `0700` and regular files to `0600`, writes a managed drop-in, reloads systemd, restarts and waits for health. `harden-data.py` does not follow symlinks and rejects unsafe hard-linked or set-ID files; a `DATA_DIR/.env` file receives special root-owned treatment. The drop-in sets the identity, restrictive umask and sandbox controls, including a writable data path.

```sh
sudo scripts/ops/harden-service.sh --revert
systemctl status proxyroute.service
```

Use the same selection flags for revert. It removes the managed drop-in, restores recorded ownership and permissions where possible, and restarts the service. Unsafe entries can be skipped and reported; inspect errors. It does not delete the account.

## Enable signed updates

On the host, review `scripts/ops/release-signers` and establish trust in its signing key independently. From the trusted scripts directory run:

```sh
sudo scripts/ops/install-updater.sh
sudo update --check
```

The installer installs `/usr/bin/update`, the allowed signers and systemd updater units. The dashboard can request the latest signed release through the path unit. Its default watch path is `/opt/proxyroute_data/update-request`; if `DATA_DIR` differs, configure the path unit and updater environment to match. Align the updater's service and port with the actual deployment. The updater verifies the signed checksum, tests offline installation, records diagnostic counts by default, and attempts rollback on failed health checks when a suitable previous package is available. See [operations](OPERATIONS.md) for settings, backups and rollback limitations.

| Installed path | Purpose |
| --- | --- |
| `/usr/bin/update` | Release updater; an existing executable is saved as `/usr/bin/update.before-proxyroute-updater`. |
| `/usr/local/lib/proxyroute-update/backup.py` | Backup helper. |
| `/usr/local/lib/proxyroute-update/migrate-nginx.py` | Root-owned 1.1.1 public profile migration. |
| `/etc/proxyroute-update/allowed_signers` | Locally installed trusted release signers. |
| `/etc/systemd/system/proxyroute-update.service` | One-shot privileged updater service. |
| `/etc/systemd/system/proxyroute-update.path` | Watcher enabled and started by the installer. |

The installer overwrites the installed signer file with the trusted scripts copy; verify the signing key before reinstalling it. The updater reads optional overrides from `/etc/default/proxyroute-update`; defaults include `DATA_DIR=/opt/proxyroute_data`, `PROXYROUTE_UNIT=proxyroute.service`, and `PROXYROUTE_PORT=20128`. If the data directory differs, configure both the watcher and updater, then reload systemd. See [operations](OPERATIONS.md) for settings.

`sudo update --check` reports versions without installing. `sudo update` asks before installation; `sudo update --yes` selects the latest without an interactive prompt. A dashboard request writes `DATA_DIR/update-request`; the updater ignores its contents and chooses the latest release. Automatic latest updates refuse downgrades. Explicit version selection is a separate host-operator action.

### Update status

`DATA_DIR/update-status.json` contains `state`, `version`, `message`, and `at`. Depending on the path taken, states include:

| State | Meaning |
| --- | --- |
| `checking` | Looking up the latest release. |
| `up_to_date` | The selected release is already installed. |
| `downloading` | Retrieving release assets. |
| `backing_up` | Creating a pre-update backup. |
| `installing` | Installing and restarting the service. |
| `done` | Update and health check succeeded. |
| `rolled_back` | New version failed health checks and the previous package restarted successfully. |
| `failed` | An operation failed; inspect the message and journal. |

```sh
sudo cat /opt/proxyroute_data/update-status.json
systemctl status proxyroute-update.path
sudo journalctl -u proxyroute-update.service -n 100 --no-pager
```

Older updaters can leave `checking` after `--check`; that alone does not indicate an active installation. The updater's diagnostic file cannot be restored.

## Reverse proxy

### Public API with private management

The standard Linux installation stays on loopback. This optional profile is
for one systemd host with Nginx terminating TLS on the same machine. Do not
apply it to the Docker listener, a CDN chain or an existing dashboard proxy.
The app checks the original request before routing; only these paths may
reach the public API, with no query string or trailing slash:

| Method | Path |
| --- | --- |
| GET | `/v1/models` |
| POST | `/v1/chat/completions`, `/v1/messages`, `/v1/responses` |

1. Complete first sign-in locally. Enable **Require login** and **Require API key**. Disable tunnels, desktop interception and body capture. Create a scoped client key. Keep private provider URL exceptions off.
2. Keep management on an SSH forward with MFA: `ssh -N -L 20128:127.0.0.1:20128 user@server`. Use `http://localhost:20128/dashboard` for administration and **Update now**. Do not expose port 20128. Keep SSO callbacks on the private origin and test them before relying on SSO.
3. In the root-only `/etc/proxyroute.env`, keep `HOSTNAME=127.0.0.1`, leave `TRUSTED_PROXIES` unset and set `PROXYROUTE_PUBLIC_HOST=api.example.com` to your DNS name. Keep the installer's random JWT secret. Run `sudo systemctl restart proxyroute` and check local `GET /api/health`. If startup refuses the stored settings, remove the new variable, restart privately and correct the settings.
4. With public traffic still closed, install [the Nginx configuration](../scripts/ops/public-api.nginx.conf) in the Nginx HTTP context. Replace all occurrences of `api.example.com` and both certificate paths. Avoid other catch-all proxy locations to this application. Check `sudo nginx -t` before `sudo systemctl reload nginx`. The template forwards selected headers only; send a Bearer token or `X-Api-Key`. Browser preflight and URL keys are not supported.
5. Verify TLS, an authenticated stream, 401 without a key and 404 on the public dashboard and health routes. Confirm request and spend limits before allowing client traffic on TCP 443. To roll back, close the public listener **before** removing the application setting.

### Public API limits

A new installation bounds what public traffic can take from the host. Local and
private traffic is not affected. The values leave room for long streams and
large contexts:

| Setting | Default | Why this value |
| --- | --- | --- |
| Request size | 64 MiB | Fits OpenAI's documented 50 MB of files per request after base64 encoding (about 67 MB), and a one-million-token text prompt is far smaller (estimated 4 to 12 MB). It halves the parser's 128 MiB ceiling. The native Claude API accepts up to 128 MB; raise the value if clients send such requests. |
| Total duration | 14400 s (4 hours) | Reclaims slots from streams that never end. *Estimate:* 384,000 output tokens at 27 tokens per second take about 4 hours. Stalled streams already end earlier through the idle timers. |
| Requests / second per IP | 20 | *Estimate.* With the two-second burst, one address can open 40 requests at once, so the concurrency limit binds first for an agent fan-out. |
| Requests / second | 100 | *Estimate.* Five addresses at their full rate. |
| Concurrent requests per IP | 32 | *Estimate.* An office or application server behind one address with many parallel agents. |
| Concurrent requests | 128 | *Estimate.* One address can hold at most a quarter of the capacity. Check memory and file descriptors under your own load. |
| Default and maximum output | Off | A maximum truncates long answers and disables smart and fusion combos. Use key quotas or budgets to bound usage. |

Estimates are not measurements of your traffic. Review 429 and 413 responses after
opening the API. If one server sends requests for many users, raise the per-IP
values first. Sources: [OpenAI file inputs](https://developers.openai.com/api/docs/guides/file-inputs)
and [Claude request size limits](https://platform.claude.com/docs/en/api/errors#request-size-limits),
checked December 2026.

New gateway keys also start with [default request quotas](ADMINISTRATION.md#request-quotas).
Client parameters, provider limits, explicit key budgets, quotas, expiry and access
rules still apply. A budgeted request must specify its output limit for the
reservation. Translations to protocols that require a token count use the model
capacity when known, otherwise a compatibility default. The JSON parser keeps its
own memory safety limit (128 MiB for chat by default); `PROXYROUTE_CHAT_MAX_BODY_SIZE`
changes it and the lower of the two limits applies. GET requests cannot have a body.
Network connection and idle timers remain, including Nginx's one hour between reads.

Change any value in **Profile → Security → Public API**. Blank or 0 turns a limit
off. Save to apply to new public requests without restarting. **Use recommended
limits** then **Save** restores the table above. **Clear limits** then **Save**
turns every limit off and keeps key policies unchanged.
Uncheck **Accept public requests** and save to pause new external requests;
this does not change DNS, TLS, existing streams or private management.

**Upgrading an existing installation:** the first start after the upgrade records
the policy once, and later starts do not change it.

| Before the upgrade | After the upgrade |
| --- | --- |
| Public API settings were saved in the dashboard | Unchanged, including limits set to 0 |
| Public API active with at least one gateway key, settings never saved | Limits stay off so clients keep working. Startup logs a warning and Security Center shows **Public API limits** as **Review**. Select **Use recommended limits** when ready. |
| Private installation, or no gateway keys | The defaults are recorded and apply once `PROXYROUTE_PUBLIC_HOST` is set |

Existing gateway keys keep their quotas. Security Center flags active keys that
have neither a quota nor a budget.

- Rates use a token bucket with a two-second burst. Rates and concurrency
  apply across the four public routes in one process. Excess returns 429.
- A default output only fills an omitted value. A maximum also acts as the
  default if none is set. Excess returns 400. A strict maximum requires one
  foreground generation with a verifiable output field; smart/fusion and
  unsupported specialized transports cannot be used with that maximum.
- Body size and total duration can be lowered independently. A deadline
  closes the connection; incomplete SSE is not success. Check provider
  usage before retrying. An explicit `PROXYROUTE_PUBLIC_TIMEOUT_SECONDS`
  takes precedence over the dashboard, including zero.

**Upgrading the 1.1.1 public Nginx profile:** on an existing managed host use
the one-time [verified installer command with `--upgrade`](../README.md#quick-install-on-linux)
once 1.1.2 is published. The original updater cannot replace itself and package
scripts are disabled. The command checks the stock updater and signer file,
refreshes only the updater and migration helper, then runs the signed update.
It also handles an already updated application. Hosts without this profile
can use the ordinary dashboard update. For a manual service installation
install the trusted [updated host helpers](#enable-signed-updates) before
updating from 1.1.1, or run `sudo python3 -I /usr/local/lib/proxyroute-update/migrate-nginx.py 20128`
after the upgrade, using your actual backend port.

The refreshed updater migrates on a successful update from 1.1.1 to stable
1.1.2 or later. Set `UPDATE_NGINX=0` in `/etc/default/proxyroute-update`
before updating to keep the old profile. The migration requires the matching
`PROXYROUTE_PUBLIC_HOST` in `/etc/proxyroute.env` and one active, root-owned
standalone profile in `/etc/nginx/conf.d/*.conf` or `/etc/nginx/sites-enabled/`
(including normal links to sites-available). It preserves the domain,
certificate paths and backend port. Custom, ambiguous or unrecognized files
stay untouched and their old limits can still apply. For those configurations
compare with the new template and check `sudo nginx -t` before reloading.
An explicit timeout in the service environment still takes precedence.

The migration saves a private copy under `/var/backups/proxyroute-nginx-*/`,
replaces the file atomically, runs `nginx -t` and reloads Nginx. If validation
or reload fails it restores the original and reports the issue in the updater
journal or terminal. The healthy application stays installed. To revert manually,
copy the backup over the original file (the target of any sites-enabled link),
preserve file permissions, test the configuration and reload Nginx.
To retain previous defaults, set 5/40 requests per second and 4/32 concurrent
requests (IP/total), 8 MiB, 4096/8192 tokens and 300 seconds before switching.
Rate burst behavior differs from the previous Nginx rules.

### Administrator verification

Under **Profile → Security → Two-step verification**, enter the current
password, add the displayed key to a TOTP app (SHA-1, six digits, 30 s),
store all eight recovery codes offline and verify within ten minutes.
Enabling or disabling signs out all dashboard sessions. Wait for the next
code to sign in. Each recovery code works once with the password. Keep
the host clock synchronized. If you lose the device, use one code to log in
and another to disable verification before enrolling a new device. Password
reset does not remove the second factor. Enforce MFA at the IdP for SSO.
Two-step verification and public policy stay local on configuration import;
keep an encrypted full host backup for disaster recovery.

Notifications track five failed login or reauthentication attempts in ten
minutes, recovery-code use, disabling verification and public policy changes.
Configure channels under Notifications. Alerts group repeated events and
resolve after ten quiet minutes; review the audit log for individual events.

### Private networks only

The general proxy examples below can serve the dashboard. Never use them as
the public ingress. Leave `PROXYROUTE_PUBLIC_HOST` unset for this topology.

Bind the application to loopback when a local reverse proxy handles external traffic. Only loopback proxy peers are trusted by default; configure `TRUSTED_PROXIES` with the exact proxy IPs or CIDRs for other trusted hops. The proxy must overwrite or safely append the observed client address in `X-Forwarded-For`, or overwrite `X-Real-IP` with it. The custom server discards untrusted forwarding information and derives a client address using trusted hops. With `tunnelDashboardAccess` disabled, proxied dashboard pages and dashboard APIs are blocked, except `/api/health`; plan administration access accordingly. Configure HTTPS and secure cookies for remote access; see [configuration](CONFIGURATION.md).

The custom server strips incoming internal client-IP headers and evaluates a trusted `X-Forwarded-For` chain from right to left, skipping trusted hops. If that header is absent, it can use an overwritten `X-Real-IP`. Do not trust arbitrary client networks, and restrict direct access to the application. `TRUST_PROXY` is not read by this version.

The following examples assume the proxy is the direct edge and the application listens on `127.0.0.1:20128`. Replace `example.com` and certificate placeholders with your own values. For additional proxy hops, adjust forwarding and trust to the actual topology.

### nginx

```nginx
server {
    listen 443 ssl;
    server_name example.com;
    ssl_certificate <certificate-file>;
    ssl_certificate_key <private-key-file>;

    location / {
        proxy_pass http://127.0.0.1:20128;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Real-IP $remote_addr;
    }
}
```

Configure certificates and an HTTP-to-HTTPS redirect separately. Do not use this direct-edge header policy unchanged behind another load balancer.

### Caddy

```caddyfile
example.com {
    reverse_proxy 127.0.0.1:20128 {
        header_up X-Forwarded-Host {host}
        header_up X-Forwarded-Proto https
        header_up X-Forwarded-For {remote_host}
        header_up X-Real-IP {remote_host}
    }
}
```

Provision DNS and certificates for your deployment. With `AUTH_COOKIE_SECURE=true`, use HTTPS for browser access; secure cookies are not sent over ordinary HTTP. When `tunnelDashboardAccess` is disabled, proxied server actions are also blocked; retain a safe local administrative access path. Dashboard writes check `Origin` or `Referer`; ensure the trusted proxy supplies the correct external host and scheme.

## Post-install checklist

1. Confirm the application runs under the intended user and `DATA_DIR` is private and persistent.
2. Set unique secrets and keep a protected recovery copy separate from the host.
3. Change the initial password and confirm any generated file is removed.
4. Verify local health and, if used, proxy health and HTTPS.
5. Configure a provider and gateway key; test an authorized request without exposing the key in logs or shell history.
6. Verify trusted proxy hops, client-IP behavior and administrative access from intended networks.
7. Back up complete data and matching secrets with a SQLite-consistent procedure; test restoration.
8. If using host updates, verify the signer independently and check the watcher, updater settings and journal.

## Upgrade, rollback and uninstall

For host updates, use the signed updater; for source or containers, rebuild and redeploy using the appropriate method. Before upgrading, preserve a protected full backup of data and matching secrets, unit and proxy configuration, and a known-good artifact. SQLite migrations may make an old binary incompatible with newer data: reinstalling an old package alone is not a database rollback. The current updater's diagnostic file contains counts only; recovery requires the independent full backup. See [operations](OPERATIONS.md) for backup and restore procedures.

To uninstall, stop and disable `proxyroute.service` and, if installed, `proxyroute-update.path`; then remove the global package with `sudo npm uninstall -g proxyroute`. Review the unit files, updater files and any saved `/usr/bin/update.before-proxyroute-updater` before making further changes. Preserve `DATA_DIR`, secrets, release artifacts, and configuration until backups and recovery are verified. Removing data or volumes permanently deletes stored state.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Port already in use | Inspect the listening process and service status; stop the conflict or change the port consistently in the service, proxy, updater and health checks. |
| Startup rejects SQLite | Use Node 22.5 or newer, install `better-sqlite3`, or explicitly accept the `ALLOW_SQLJS=1` durability tradeoff. |
| Startup rejects a non-loopback bind | Set a strong `JWT_SECRET` in the service environment. |
| Password not found | Confirm the actual `DATA_DIR` and service user; check whether `INITIAL_PASSWORD` was set and whether a prior password already exists. The CLI Settings menu can reset the password and create a new one-time file; see [administration](ADMINISTRATION.md). |
| "The initial password must be changed before remote access" | Change it through an SSH tunnel, or run the container setup command (Docker); see [First sign-in on a remote host or in Docker](#first-sign-in-on-a-remote-host-or-in-docker). |
| Provider browser sign-in keeps waiting on a remote host | Use the paste-token or API key path; see [Provider sign-in on a remote host](#provider-sign-in-on-a-remote-host). |
| Dashboard returns 403 behind a proxy | Check `tunnelDashboardAccess` and proxy trust configuration. |
| Dashboard writes fail with origin error | Verify the browser origin, external host and scheme, and trusted `X-Forwarded-Host` and `X-Forwarded-Proto`. Do not disable origin protection as a workaround. |
| Update signature or checksum fails | Stop; do not install. Independently verify the signer, version and matching assets, then inspect the updater journal. |
| Dashboard update does not start | Check `proxyroute-update.path`, its watched path, and the updater's `DATA_DIR` and service settings. |
| Data appears missing | Inspect startup logs for an unwritable `DATA_DIR` and fallback to the service user's default directory. |
| Service fails after hardening | Inspect the journal and hardening output; use `--revert` with the same selection flags if appropriate, and review permission-restore warnings. |
