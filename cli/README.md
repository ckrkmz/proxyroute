# ProxyRoute CLI

The `proxyroute` npm package launches the bundled gateway and dashboard. It is separate from the root application package. Install the release artifact provided by your administrator; do not substitute an upstream package when updating an installation. See [installation](../docs/INSTALL.md) and [operations](../docs/OPERATIONS.md).

## Launch

The package requires Node.js 24, or at least 22.13 or 23.4, for built-in SQLite. To set up a Linux server for a team, use the [one-command installer](../docs/TEAM_SERVER.md) instead; it needs no preinstalled Node.js.

```bash
npm install -g "<proxyroute-package.tgz>"
proxyroute
proxyroute --help
```

The launcher defaults to port `20128` and binds `0.0.0.0`. Use `proxyroute --host 127.0.0.1` for local-only access. Its options include `--port` (`-p`), `--host` (`-H`), `--no-browser` (`-n`), `--log` (`-l`), `--tray` (`-t`), `--skip-update`, `--help`, and `--version`.

The interactive interface offers provider, combo, CLI tool, and settings management. `proxyroute connect <url>` configures supported local CLI tools against a remote gateway; `proxyroute show` displays their current configuration. `proxyroute xai video --help` describes the video subcommand. These subcommands do not start a local server.

## Password recovery

In the settings menu, **Reset Password** asks for confirmation and requests a new one-time dashboard password. Read `initial-password` from the server's data directory (`DATA_DIR` when configured); the CLI does not display the password. Protect that file and change the password after login. See [administration](../docs/ADMINISTRATION.md).

## Updates and tray

Release builds skip the launcher's upstream auto-update and dependency self-healing. The offline update process verifies a signed release before installation; see [operations](../docs/OPERATIONS.md) for prerequisites and procedure.

`--tray` runs without the interactive menu. The CLI skips the Unix tray runtime; Windows uses its native notification icon. If no tray icon is available, the server can continue running without one.

## Connecting remote tools

Already running ProxyRoute on another machine (for example, a [team server](../docs/TEAM_SERVER.md))? Point this machine's CLI tools at it — no local server is started:

```bash
proxyroute connect "https://<host>" --create-key          # first setup; pick tools interactively
proxyroute connect "https://<host>" --keep-local-key --tools claude,codex  # reconnect
proxyroute connect --reset --tools claude,codex                     # undo
```

On first setup use `--create-key` after dashboard login to issue a new key named `cli-<hostname>`, or pass an existing key with `--api-key`. No key is created implicitly. To apply new model settings later, add `--keep-local-key`. Every selected tool must already have the same key for this exact server; run separately for tools with different keys. The original config is backed up once as `*.bak-proxyroute`.

Supported tools: `claude`, `codex`, `opencode`, `droid`, `crush`, `kilo`, `cline`, `pi`, `omp`, or `all`.

### Models

Models come from the **server's own CLI-tools configuration**, so a client gets whatever the operator already picked on the dashboard. Nothing is hardcoded.

| Tool | Model taken from (first match wins) |
|---|---|
| `claude` | tier flag (`--opus` …) → server's Claude tier → *left unset* (Claude Code's own default) |
| others | `--model` → that tool's own model on the server → server's OpenCode model → *tool skipped* |

`kilo` has no readable model on the server, so it always uses `--model` or the OpenCode model. `omp` (Oh My Pi) needs no model: it uses proxy discovery, so every server model appears under `proxyroute` in `/model`. A Claude tier the server doesn't set is removed from your config rather than kept from an earlier run. A skipped tool makes the command exit `1`.

### Overriding models

Pass `--model` for non-Claude tools or `--fable`, `--opus`, `--sonnet`, and `--haiku` for Claude tiers. A model not listed by the server is written with a warning. Discover available IDs with `GET /v1/models` and select an ID from your installation.

### Checking the current config

`proxyroute show` prints what each CLI tool on this machine is currently set to — base URL, masked API key and models. It only reads local files and never contacts a server.

```bash
proxyroute show                 # every supported tool
proxyroute show claude          # one tool
proxyroute show claude codex    # several
proxyroute show claude --json   # machine-readable (key still masked)
```

Tools not pointed at proxyroute are listed as `not configured`. For Codex, OpenCode and Cline it also warns when a proxyroute entry exists but another provider is the active one.

### Other options

| Option | Purpose |
|---|---|
| `--password <pw>` | Dashboard password (or `PROXYROUTE_PASSWORD`); prompted if omitted — preferred, keeps it out of shell history |
| `--save` | After a successful login, save the password for this server to `connect.env` in the CLI data directory (plain text, mode 600) so later runs skip the prompt. Delete the file to forget it |
| `--api-key <key>` | Use this key and skip login. The server's models can't be read without a login, so pass model flags |
| `--key-name <name>` | Name for lookup or explicit creation (default `cli-<hostname>`) |
| `--create-key` | Create after checking the name is unused, including paused keys |
| `--keep-local-key` | Validate and keep the configured key; incompatible with `--key-name` and `--print-env` |
| `--print-env` | Also print `OPENAI_BASE_URL` / `OPENAI_API_KEY` for other CLIs |
| `--reset` | Remove the proxyroute settings from the selected tools |

See `proxyroute connect --help` for the full list.

> Over plain `http://` the password and API key are sent unencrypted — use a trusted LAN/VPN or put HTTPS in front. The API key is stored in each tool's config file.


## Data and development

The application database is `db/data.sqlite` beneath the data directory; configure `DATA_DIR` to override its default. Back up the data directory and, separately, the provider key directory; without it provider accounts cannot be recovered. Protect both along with session secrets. See [backup and restore](../docs/OPERATIONS.md#backup-and-restore).

From the repository root, `npm run cli:pack` builds and packs the launcher. From `cli/`, `npm run dev` runs the watcher. Use [test instructions](../tests/README.md) for application tests.

## Launcher options

| Option | Effect |
|---|---|
| `--port`, `-p` | Set the server port. |
| `--host`, `-H` | Set the bind address. |
| `--no-browser`, `-n` | Do not open the dashboard automatically. |
| `--log`, `-l` | Show server logs. |
| `--tray`, `-t` | Run without the interactive menu. |
| `--skip-update` | Skip the launcher's update check; release builds skip it regardless. |
| `--version`, `-v` | Print launcher version. |
| `--help`, `-h` | Print options. |

The dashboard is at `http://localhost:20128/dashboard` with the default local port. For a remote server, use its actual HTTPS URL and configure clients with `/v1` as the API base path. `proxyroute connect` writes keys to the selected tools' configuration; protect those files and rotate exposed keys.

## Interactive menus

| Menu | Operations |
|---|---|
| Providers | Add and manage provider connections, including custom providers; test, rename or delete connections. |
| API Keys | Manage gateway API keys. Treat displayed and exported keys as secrets. |
| Combos | Manage named model combinations. |
| CLI Tools | Configure supported local tools. |
| Settings | Configure tunnel, RTK and Headroom settings, reset the dashboard password, or reset authentication mode to password. |

The settings menu's **Reset Auth Mode to Password** can recover access from a misconfigured OIDC login; it is separate from password reset. Both operations require confirmation. The password reset route is local-only, and the generated password is written to the server's data directory rather than returned to the CLI.

## Troubleshooting

- If the dashboard does not open, check the selected host and port, then try the dashboard URL manually. `--log` exposes server startup output.
- If an address is already in use, choose an unused port with `--port`.
- If a tool is skipped by `connect`, supply a model explicitly or configure one on the server, then rerun the command.
- If a remote login fails after `--save`, the stored password may be stale. Remove the saved `connect.env` from the CLI data directory or provide the current password securely.
- If the tray is unavailable on a Unix installation, use the terminal or a managed service instead; the server can remain running without a tray icon.
