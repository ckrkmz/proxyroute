# Operations

For installation and environment configuration, see [installation](INSTALL.md) and [configuration](CONFIGURATION.md). For key policies and recovery considerations, see the [administration guide](ADMINISTRATION.md).

## Signed releases and updates

Before packing, check the [release criteria and scan review](architecture/release-checks.md).
The latest main push for the exact commit must have a single completed attempt
with all four jobs successful: `gateway`, `security`, `docker`, `systemd`.
Use **Re-run all jobs** after a failure. Partial reruns cannot supply missing
jobs from a previous attempt. A new attempt during publication invalidates
the earlier result; review it and restart the affected release workflow.

The maintainer builds a release outside CI with `scripts/ops/pack-release.sh <version> [<commit>] [<output-dir>]`. The script requires a clean tracked checkout and records a local build manifest. Both CI and local packing test the candidate offline, restore a synthetic database, and verify an upgrade from the previous signed GitHub release. An unavailable or invalid baseline blocks packing. Run the checks on Linux with Node.js 24.22.1, Python 3.9+, OpenSSH, jq and GitHub CLI. If any installer component changes, rebuild with `python3 -I scripts/ops/build-installer.py /tmp/proxyroute-install.pyz` and update the SHA-256 in both READMEs before committing.

Upload the resulting archive, checksum and installer to the matching draft release, then run `scripts/ops/sign-release.sh <version>` on the same machine. It checks the exact main commit's Gateway checks, compares the archive with the local manifest, rebuilds the installer from the target revision and signs the checksum with an SSH signing key. After uploading the signature, it rechecks the same run and attempt and verifies all four remote SHA-256 digests before publishing by draft ID. Missing digests or extra assets stop publication. If verification fails, keep the draft private, inspect its target and assets and repeat verification from trusted files. Keep the private signing key outside CI. Existing installations still require only the original three release files. Never replace a published version to add the installer.

The Docker job tests a local build with two container starts, a shared test
volume and an image scan. The systemd job boots two disposable offline
Ubuntu guests. It adds a throwaway signer to an installer copy and serves
fixture downloads. The first VM checks clean and repeated installation.
The second starts with the signed 1.1.0 release, the original updater and
the legacy system-wide npm location. It withholds a valid health response
from the updater to force rollback, then retries via the dashboard API.
The guest uses a local SSE provider and synthetic keys. Nothing is installed
on the host. The separate latest-release test tracks the newest stable tag.

For the locally packed archive, use the Ubuntu and Node downloads specified
in `.github/workflows/check.yml`. Verify the Ubuntu checksum before booting.
With QEMU, xorriso and OpenSSH installed, run both tests against the same
archive and compare their printed SHA-256 with the local release manifest:

```sh
python3 -I scripts/ops/test-systemd.py noble.img node.tar.xz "$archive"
python3 -I scripts/ops/test-systemd.py noble.img node.tar.xz "$archive" --upgrade
```

Older helpers without an explicit backup package path assume
`/usr/lib/node_modules/proxyroute/package.json`. Verify the path on custom
hosts before the maintenance window. The one-command installer uses a
private prefix and its own matching updater. Do not copy the legacy helper
onto a new private-prefix host or disable backup to bypass a failed check.

On a host, root can run `scripts/ops/install-updater.sh` once. It installs `/usr/bin/update`, the backup helper, trusted public signers and systemd units. Review the signer list before installation. Set the updater's `DATA_DIR` and adjust the path unit if needed: its default watch path is `/opt/proxyroute_data/update-request`. The updater reads `/etc/default/proxyroute-update` if present.

```sh
sudo update --check
sudo update
sudo update --yes <version>
```

A dashboard update creates `DATA_DIR/update-request`; the path unit runs the updater, which ignores request contents and selects the latest release. The updater checks the SSH signature and SHA-256 checksum, tests offline installation before stopping the service, backs up by default, and checks health after restarting. If health fails, it attempts to reinstall the previously cached package. Latest-version updates do not downgrade; an explicit version is an operator decision. The new host helper records only diagnostic counts during updates. Keep full recovery archives separately.

## Update handoff and reset credits

For the managed upgrade from schema 16 or 17 to 18, the app reads the host updater's
`installing` marker for its own version. SQLite holds the migration open while
the real health endpoint is available. Other requests return 503. The matching
`done` marker commits the change; stopping the new process before confirmation
discards the transaction. Keep the updater and service on the same data path,
with the default 120-second probe deadline. A stale marker or missing
confirmation can stop startup after 180 seconds. Check the service journal,
installed package, updater status and schema before a manual restart. Never
force a success marker. This protection requires the marker and native SQLite,
and does not cover manual upgrades, a missing marker or failures after commit.

Automatic reset remains off by default. For an unconfirmed reset in the quota
panel, disable automatic use for that account. Check the provider's reset
history and remaining grants before taking manual action. A timeout, crash or
missing response does not authorize a second request. Never clear claim records
to force a retry. The panel can show an in-flight attempt until it settles.
After a restore, keep automatic use disabled until provider activity since the
backup has been reconciled. A configuration export is not a reset ledger.

## Secret inventory and rotation

| Material | Location and reader | Recovery and rotation owner |
| --- | --- | --- |
| Provider keys, OAuth tokens, cookies, account metadata | Encrypted connection rows; executors and token refresh | Provider administrator revokes upstream access and reconnects accounts; key rotation alone does not revoke tokens. |
| Proxy passwords, relay secrets, endpoints, custom headers, OIDC secret and dashboard hash | Encrypted pools, nodes and private settings; routing, proxy and authentication services | Administrator replaces credentials at their issuer, redeploys relays and revokes sessions after compromise. |
| Provider wrapping keys | Separate versioned file directory or Vault Transit; startup and recovery | Host operator retains every version needed by unexpired backups, off-host and apart from the archive. |
| Gateway API keys and notification channel credentials | Encrypted SQLite rows; gateway and notification delivery | Administrator rotates individual client keys and channel secrets. Host operator protects the gateway KEK in the encrypted host archive. |
| JWT signing, verifier pepper, machine identity and local MITM key | Service environment or private data files; dashboard, CLI, verification and desktop integration | Host operator restores matching material, resets compromised secrets and revokes sessions; never publish an environment file. |
| Archive passphrase and Vault Agent token | Separate protected file and short-lived agent sink respectively | Recovery operator keeps the passphrase outside data and backup trees. Vault operator renews the token; never archive the token sink. |

## Provider key rotation

Schema 17 encrypts provider connections. Schema 18 protects proxy and node data and private settings automatically. New systemd hosts use `/var/lib/proxyroute-keys`; other deployments default to `DATA_DIR/provider-keys`. Back up this directory **separately** from database archives, including every retained version. A database copy alone is insufficient. Do not change the key directory without moving its contents. The gateway KEK and verifier pepper have a separate lifecycle.

1. Stop traffic, use a single application process, take a verified full backup and preserve the existing provider keys. Read the current version from the protected backup's `provider-key-version` file. The first version is 1.
2. Set `PROXYROUTE_PROVIDER_KEY_VERSION` to the next integer in the service environment. Local mode generates the new key. External mode requires the next 32-byte binary key file in advance (for example `v2.key`, mode 0600, readable by the service account). Never reuse key material.
3. Restart the service. Startup checks the old key, re-encrypts all rows and commits the new version in the same transaction. A failed transaction retains the previous version. Remove the override after success. Do not select an older version to undo a committed rotation.
4. Verify health and a synthetic inference request. Save the new key separately and test a new encrypted backup. Retain earlier keys until every dependent archive has expired or been replaced and tested. For a failed restart, inspect the journal and restore the matching key before retrying. Never regenerate a missing key.

### Optional Vault Transit

An ordinary install needs no Vault. For managed deployments, provision a
non-derived AES-256-GCM Transit key named `proxyroute` and a Vault Agent
using workload identity. Mount the token sink separately from backups and
arrange for the agent to start before ProxyRoute. Example policy:

```hcl
path "transit/datakey/wrapped/proxyroute" { capabilities = ["update"] }
path "transit/decrypt/proxyroute" { capabilities = ["update"] }
```

Configure `PROXYROUTE_PROVIDER_KEY_MODE=vault`, the HTTPS origin, key name,
token file and optional CA file from [configuration](CONFIGURATION.md).
Start a fresh database with no version override. For a file-backed installation,
first verify the upgrade using its existing mode. Then follow the rotation
procedure with mode `vault` and the next version together. Leave the old
`vN.key` available until the transaction succeeds; keep it in protected
offline storage for older snapshots. An interrupted attempt can reuse the
same staged `vN.vault`. Remove the version override after verification.

The Transit master stays in Vault. ProxyRoute decrypts a wrapped 32-byte
application key at startup and holds it in process memory. Existing traffic
does not call Vault for each request. A cold start requires Vault access;
a missing token, untrusted certificate, wrong key or rejected request stops
startup. Do not switch back to file mode on an outage. Restore the original
Vault access and wrapped key files. Rotating the Transit master alone does
not rewrite existing wrapped files. Retain all necessary Transit versions
until older application backups have expired.

Full backups record `provider-key-backend` and `provider-key-version`. Save
the matching `vN.vault` files separately and retain the Transit key, policy
and mount configuration. Set the matching Vault environment for
`recover-snapshot.mjs` before opening a Vault-backed migration snapshot.
Use file mode for historical file-key snapshots, including those made just
before switching. Never include an agent token in the service environment.

## Backup and restore

In **Profile → General**, choose the file according to the job. Both downloads require the current dashboard password.

- **Export configuration summary** produces a JSON report of provider types, connection priorities and resource counts. Custom providers receive temporary IDs. It excludes credentials, names, addresses and free-form settings. The disabled connection entries are placeholders. This file cannot be restored.
- **Create encrypted backup** includes credentials and settings. Use an independent password of at least 16 characters and store it separately. **Restore encrypted backup** requires both the current dashboard password and the original file password. Older plaintext exports require isolated offline handling.
- **Full SQLite recovery** is required for a different gateway key set (including a new host), changed key permissions or pinned accounts, metered or rotated keys and financial or usage history. Keep a current full backup even if you download a configuration file.

Configuration restore replaces provider and routing settings and signs everyone out. Sign in again with the **current** dashboard credentials. Passwords for dashboard access, SSO configuration and roles, login and API key requirements, tunnel access and automatic reset and ping policies stay local. Debug body capture closes. The importer checks custom provider nodes, proxy pool references and pinned accounts before replacing configuration. Inconsistent files are rejected without invalidating sessions.

For matching gateway keys restore preserves disabled status, the earlier expiry and the tighter request limits. For each request window it keeps the newer period and the higher count within the same period. Review restored provider settings and access policies before reopening traffic.

The dashboard masks credentials in URLs and custom headers. URLs with a query or fragment appear as `***`. Leave a masked value unchanged to retain it, or enter the complete replacement. Manage custom headers on the provider page; saving an explicit empty list clears those overrides. The general settings form cannot replace them.

`scripts/ops/backup.py` uses SQLite's online backup API and checks integrity. Its default paths assume the packaged systemd installation; override them for your deployment:

```sh
sudo python3 scripts/ops/backup.py --data <data-dir> --unit <unit-file> --package <package-json> --parent <backup-directory> --passphrase-file <private-file>
sudo python3 scripts/ops/backup.py --data <data-dir> --unit <unit-file> --package <package-json> --parent <backup-directory> --no-secrets
```

The second form creates **diagnostic counts only**. Its SQLite file has a `diagnostics` table and the source schema number in `user_version`. It cannot restore an installation. A diagnostic run never clears an earlier backup failure. Keep a protected full backup and matching release artifact off-host; back up systemd drop-ins and reverse-proxy configuration separately. Only use a backup with its `COMPLETE` marker.

Full backup needs GnuPG 2.2+ and an independent file with one line of at least 32 random characters (mode 0600). Store that file separately. Use a private, encrypted temporary filesystem with sufficient space for the intermediate plaintext snapshot. The helper encrypts the tar stream with GnuPG AES-256 and verifies decryption before writing the external completion marker. The archive contains gateway key material and settings, but **not** the separate provider key files. The example uses the one-command installer layout; keep `/etc/proxyroute.env` root-only on restore.

```sh
sudo python3 -I /usr/local/lib/proxyroute-update/backup.py \
  --package /opt/proxyroute/lib/node_modules/proxyroute/package.json \
  --env-file /etc/proxyroute.env --parent <backup-directory> \
  --passphrase-file <private-file>
```

### Check archives before recovery

Use the matching trusted release's `scripts/ops/backup.py` if your existing host helper predates these commands. Updating the application does not replace privileged host helpers. Run on a private recovery host with room for the decrypted tar and extracted files on an encrypted temporary filesystem.

```sh
sudo python3 -I scripts/ops/backup.py --inventory /var/backups/proxyroute
sudo python3 -I scripts/ops/backup.py --verify /path/to/backup-directory \
  --passphrase-file /private/backup-passphrase \
  --provider-key-dir /private/recovered-provider-keys
```

`--inventory` counts files by name and mode without opening them, printing their names or following symbolic links. Run it on each dedicated backup directory. Treat unknown files, SQLite sidecars, loose keys, old JSON exports and group/world permissions as review items. Restrict access, preserve old copies in encrypted storage and retire them only after a replacement restore succeeds. Counts do not certify encryption.

`--verify` never writes to the live database. It validates GnuPG integrity before parsing the archive, compares both completion markers and the encrypted manifest (release, schema, creation time, row counts, provider key reference and file hashes), checks SQLite integrity and foreign keys, and matches gateway and file-based provider keys to the database. Vault mode checks the wrapped file format only; verify actual Transit decryption by starting an isolated service. Older archives without a manifest require the manual offline procedure. Keep them until a verified replacement exists.

On an isolated recovery host with a private, empty working directory and `umask 077`, decrypt `snapshot.tar.gpg` with `gpg --output snapshot.tar --decrypt /path/to/snapshot.tar.gpg`. Use the stored passphrase when prompted. Only extract after successful integrity verification. Verify the inner `COMPLETE` and restore the matching provider key version to the configured directory before first boot. Retire any temporary plaintext copies after verification.

For recovery, stop traffic and the service. Preserve the existing data directory, including SQLite WAL/SHM files, separately. Restore `data.sqlite` to `DATA_DIR/db/data.sqlite` and the matching `key-encryption-key`, `.env`, `machine-id`, and any included `jwt-secret`, `mitm-sudo-key`, `key-verifier-pepper` and catalog files to `DATA_DIR`. Do not combine the restored database with stale WAL/SHM files. Restore the matching package and service configuration, restrictive ownership and permissions, then start without external traffic and verify health and authentication. Reapply revocations and rotations made after the backup before reopening traffic. Test this procedure in isolation.

Migration backups under `DATA_DIR/db/backups/` omit request details. Pre-migration snapshots containing connections, nodes, proxy pools or settings are sealed. Startup also checks recognized older snapshots and legacy `db.json` files for provider rows. Review cleanup warnings and inventory other backup locations, old exports and SQLite sidecars manually. Keep older full backups until a replacement restore succeeds.

**Rollback after committing schema 18:** an older binary rejects the newer schema. Keep traffic closed and restore the matching pre-upgrade full backup. For an encrypted lightweight snapshot, from a trusted matching checkout run `node scripts/ops/recover-snapshot.mjs /path/to/data.sqlite.enc /path/to/provider-keys /private/new.sqlite`. Use the original filename and a new private output path; `db.json.enc` is supported as well. Check SQLite integrity, version and matching secrets before recovery. The output contains plaintext credentials.

## Logs and health

Request details capture metadata by default; body capture requires a privileged, time-limited debug session and is redacted. Disabling capture does not erase historical backups. Usage and request details are kept for 90 days by default and the audit log for 365 days, subject to the `LOG_RETENTION_MAX_DAYS` ceiling. See [log privacy](architecture/log-privacy.md).

Check `systemctl status proxyroute.service`, `journalctl -u proxyroute.service`, disk capacity, and `GET /api/health` locally and through the proxy. Verify `/v1/models` using a valid key and confirm an invalid key is rejected when API-key enforcement is enabled. Keep credentials out of shell history and logs.

## Hardening and reverse proxy

Review `scripts/ops/harden-service.sh` in its default dry-run mode before root runs it with `--apply`; `--revert` restores its recorded configuration. Restrict the data directory and environment file, configure TLS at the proxy, and trust only actual proxy hops with `TRUSTED_PROXIES`. The proxy must overwrite incoming forwarding headers or append the actual peer as appropriate. Preserve the public `Host`, or overwrite forwarded host and protocol; session-authenticated dashboard writes are origin checked. Audit IPs identify the verified TCP peer, which may be the proxy. Disabling tunnel dashboard access also blocks proxied dashboard access; health and separately keyed inference remain available.

Private provider and proxy destinations are blocked by default. Add exact operator exceptions for intended private services before upgrading; see the [outbound URL policy](architecture/outbound-url-policy.md).

## Password and key rotation

The CLI's **Reset Password** action generates a new `DATA_DIR/initial-password` and revokes sessions. Sign in locally and change it. Preserve the data encryption key and environment secrets for recovery; losing the matching encryption key prevents access to encrypted data. Rotate or revoke gateway keys in the dashboard; see [key rotation](architecture/key-rotation.md) and the [admin guide](ADMINISTRATION.md).

## Service layout and runtime

A systemd deployment should explicitly configure the service account, environment file, `DATA_DIR` and `PORT` in `proxyroute.service`. Limit direct access and place a trusted TLS reverse proxy in front of the dashboard. Port `20128` is the packaged updater's default health-check port, not a universal application default. Check that the updater and the service agree on the port.

```sh
sudo systemctl start proxyroute.service
sudo systemctl status proxyroute.service
sudo journalctl -u proxyroute.service
```

The database is `DATA_DIR/db/data.sqlite`; SQLite may also maintain WAL and SHM sidecars. Encryption material, machine identity and catalog files are also associated with the data directory. Store environment secrets securely and retain the matching values alongside protected recovery material. Verify available disk space and permissions before a release or restore.

The CLI can use built-in SQLite on Node 22.5 or later. It does not fetch SQLite or Unix tray packages at startup. The signed release contains the browser automation package and HTTP client native bindings for its build platform; provision any browser executable needed by a provider separately. `ALLOW_SQLJS=1` opts into a less durable fallback; it can lose writes after a crash and does not provide the atomicity required for limited requests.

## Proxy trust details

The server normally uses the TCP peer as the client address. Loopback peers are trusted; configure any additional trusted proxy hops as comma-separated IPv4/IPv6 addresses or CIDRs in `TRUSTED_PROXIES`. `TRUST_PROXY` is no longer read. Never trust arbitrary client networks.

For a trusted peer, the forwarded chain is examined from right to left until the first untrusted hop. `X-Real-IP` is considered only when `X-Forwarded-For` is absent. Untrusted peers cannot supply client identity through forwarding headers. An unusable forwarding chain yields an unknown client address rather than blindly accepting a header.

The proxy immediately connecting to ProxyRoute must be trusted for its headers to be considered. If a CDN precedes it, the proxy must resolve the client address itself or the trusted chain must include the appropriate CDN hops. Otherwise, rate limits and login lockouts may combine users under the proxy address. Audit events intentionally record the verified TCP peer, so their address can differ from the inferred client address.

For nginx, appending the actual peer with `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` works with a properly configured trusted-hop list. A proxy forwarding only `X-Real-IP` must overwrite any incoming value with the address it observed. Verify the behavior using two controlled clients; one client's rate limit or login lockout should not affect the other.

For session-authenticated dashboard writes, the request origin must match the public host or configured `NEXT_PUBLIC_BASE_URL`. Preserve the public `Host`, or replace `X-Forwarded-Host` and `X-Forwarded-Proto` with the correct values. Configure secure cookies for HTTPS. SAML requires HTTPS outside localhost development; send its start and assertion requests to the same server process. SAML request IDs expire after ten minutes and are lost when that process restarts.

Provider discovery, custom node registration, and proxy probes apply the [outbound URL policy](architecture/outbound-url-policy.md). A forward proxy test uses a fixed public HTTPS destination by default and never follows redirects.

## Update checklist

1. Verify a recent full recovery backup and the matching installed release artifact. A backup made by the updater omits secrets.
2. Confirm the signer file and the service/updater data directory and port. If `DATA_DIR` differs from the path-unit default, configure both the path unit and updater environment.
3. Check the release with `update --check`. The dashboard path trigger requests the latest release, not a version supplied in the request file.
4. The updater verifies the signature and checksum and tests installation with an empty npm cache before stopping the service. Installation is offline with lifecycle scripts disabled.
5. Verify health, authentication, and service logs after restart. On failed health the updater attempts to reinstall the previous package; rollback requires that package to be available and installable offline. Retain a separate recovery artifact, especially when upgrading from an older release without bundled dependencies.

## Restore checklist

The backup helper accepts `--data`, `--unit`, `--package`, `--parent` and `--no-secrets`. Defaults correspond to the packaged layout; pass explicit values if the unit, package or data directory differs. A successful output directory contains `COMPLETE`, whose contents identify the package version. A full backup is sensitive even when stored locally; move an encrypted or otherwise protected copy off-host and test it.

| Backup item | Restore location or action |
| --- | --- |
| `data.sqlite` | `DATA_DIR/db/data.sqlite` |
| `key-encryption-key` | `DATA_DIR/key-encryption-key`, matching the database |
| `.env`, `machine-id` | Same names under `DATA_DIR` |
| `service.env` when using `--env-file` | Original external environment path (installer: `/etc/proxyroute.env`), root-only |
| `key-verifier-pepper`, catalog files | Same names under `DATA_DIR`, when present |
| Unit file | Original systemd unit location; restore drop-ins and proxy configuration separately |

1. Close external traffic, stop the service, and confirm the process and listener have stopped.
2. Preserve the existing data directory as a restricted recovery copy, including WAL/SHM. Restore into a clean directory; never pair the restored database with old sidecars.
3. Verify SQLite integrity and foreign keys on the backup. Restore files with restrictive permissions and ownership appropriate to the service account. Restore the release matching the `COMPLETE` marker.
4. If the unit or its drop-ins changed, run `sudo systemctl daemon-reload`. Start the service while external traffic remains blocked.
5. If encrypted data cannot be opened, check the matching encryption key. Do not create a replacement key for an existing encrypted database: restore the matching key and retry.
6. Verify `GET /api/health`, valid and invalid inference credentials with enforcement enabled, and expected account/key counts without displaying secret values. Reapply changes to key revocations and rotations made after the backup, and reconcile later usage, before allowing traffic.

A migration snapshot is a lightweight manual recovery aid, not a replacement for this procedure. Earlier snapshots can contain plaintext credentials and need restricted access and deliberate retention. Restoring old state can re-enable previously revoked keys.

## Hardening and troubleshooting

Run the hardening script with no flag or `--dry-run` to preview changes. Root can apply or revert them:

```sh
sudo scripts/ops/harden-service.sh --dry-run
sudo scripts/ops/harden-service.sh --apply
sudo scripts/ops/harden-service.sh --revert
```

The script configures a dedicated service user, adjusts data ownership, preserves `DATA_DIR/.env` as root-owned mode `0600`, and installs a systemd drop-in including `NoNewPrivileges` and `ProtectSystem=strict`. It attempts rollback if the health check fails. Revert reports skipped hard links and special files and still attempts a restart; inspect reported paths before retrying. Restricted service accounts can prevent desktop-oriented MITM and CLI-tool features that write to a user's dotfiles; use those features in their intended desktop context.

If startup fails, inspect the journal, ensure the service can access its configured data directory and matching key material, and check the SQLite driver. If proxied dashboard writes fail, inspect the public origin, forwarded headers, and trusted hops. If sign-in fails after a restore, check whether secrets and the database came from the same backup. If health succeeds but key calls fail, check key enforcement, expiry, model permissions and the recovery-time revocation list.

Request-detail metadata and audit records, SQLite files and backups are sensitive. Usage history, daily aggregates and request details are kept for 90 days by default, capped by `LOG_RETENTION_MAX_DAYS` (default 90; accepted range 1–3650). Audit entries are kept for 365 days unless changed separately. If the database cannot store an audit entry, for example on a full disk, dashboard changes return `503` until space is freed. Set `AUDIT_LOG_STDOUT=true` to forward audit events to a separate system. Disabling logging does not erase historical files or external backups. Consult [log privacy](architecture/log-privacy.md) for expiry, cleanup and limitations.

From a development checkout, `scripts/ops/check.sh` runs the focused regression suite with isolated temporary home and data directories. Do not use production data or credentials for tests.

## Routine review

Use the following checklist when handing a service to another operator:

- Confirm the service and updater use the intended data directory and port.
- Check that the current package is the expected release.
- Confirm the trusted signer file is root-managed and the release-signing private key is not on the host.
- Inspect the systemd unit, drop-ins and effective environment-file permissions.
- Confirm TLS, forwarding-header behavior and the trusted-proxy list at every hop.
- Confirm dashboard password recovery is available locally and current operators can reach it.
- Verify a recent full off-host backup, matching encryption material and matching package artifact.
- Rehearse restore without connecting the recovered instance to production providers.
- Review free disk space, service health, request-detail retention and audit visibility.
- Review expired or unused keys and reapply revocations after any recovery.

If the updater rejects a release, inspect the signer identity, downloaded checksum, configured release repository and locally installed signer list before changing trust. Never bypass signature verification to force an installation. If the application is healthy only when connected directly, check proxy routing, dashboard tunnel-access settings and header rewriting before changing the application bind address.
