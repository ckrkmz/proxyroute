# Operations

For installation and environment configuration, see [installation](INSTALL.md) and [configuration](CONFIGURATION.md). For key policies and recovery considerations, see the [administration guide](ADMINISTRATION.md).

## Signed releases and updates

The maintainer builds a release outside CI with `scripts/ops/pack-release.sh <version> [<commit>] [<output-dir>]`. The script requires a clean tracked checkout and records a local build manifest. Upload the resulting archive and checksum to the matching draft release, then run `scripts/ops/sign-release.sh <version>` on the same machine. It checks the draft target and downloaded assets against the local manifest, signs the checksum with an SSH signing key, and publishes. Keep the private signing key outside CI.

On a host, root can run `scripts/ops/install-updater.sh` once. It installs `/usr/bin/update`, the backup helper, trusted public signers and systemd units. Review the signer list before installation. Set the updater's `DATA_DIR` and adjust the path unit if needed: its default watch path is `/opt/proxyroute_data/update-request`. The updater reads `/etc/default/proxyroute-update` if present.

```sh
update --check
sudo update
sudo update --yes <version>
```

A dashboard update creates `DATA_DIR/update-request`; the path unit runs the updater, which ignores request contents and selects the latest release. The updater checks the SSH signature and SHA-256 checksum, tests offline installation before stopping the service, backs up by default, and checks health after restarting. If health fails, it attempts to reinstall the previously cached package. Latest-version updates do not downgrade; an explicit version is an operator decision. Updater backups omit secrets and are not complete recovery backups.

## Backup and restore

`scripts/ops/backup.py` uses SQLite's online backup API and checks integrity. Its default paths assume the packaged systemd installation; override them for your deployment:

```sh
sudo python3 scripts/ops/backup.py --data <data-dir> --unit <unit-file> --package <package-json> --parent <backup-directory>
sudo python3 scripts/ops/backup.py --data <data-dir> --unit <unit-file> --package <package-json> --parent <backup-directory> --no-secrets
```

The second form omits the encryption key, environment file, verifier pepper and machine identity, and scrubs provider credentials from the database copy. Restoring it requires reconnecting providers and reconfiguring authenticated proxies and provider header overrides. Keep a protected full backup and matching release artifact off-host; back up systemd drop-ins and reverse-proxy configuration separately. Only use a backup with its `COMPLETE` marker.

For recovery, stop traffic and the service. Preserve the existing data directory, including SQLite WAL/SHM files, separately. Restore `data.sqlite` to `DATA_DIR/db/data.sqlite` and the matching `key-encryption-key`, `.env`, `machine-id`, and any included `key-verifier-pepper` and catalog files to `DATA_DIR`. Do not combine the restored database with stale WAL/SHM files. Restore the matching package and service configuration, restrictive ownership and permissions, then start without external traffic and verify health and authentication. Reapply revocations and rotations made after the backup before reopening traffic. Test this procedure in isolation.

Migration backups under `DATA_DIR/db/backups/` are not full recovery backups and omit request details. Older snapshots can contain plaintext secrets. Legacy recovery files have plaintext gateway keys scrubbed after migration; keys restored from scrubbed files need rotation or reissue. Protect all backups and apply a retention policy.

## Logs and health

Request details capture metadata by default; body capture requires a privileged, time-limited debug session and is redacted. Disabling capture does not erase historical backups. Usage, request details and audit retention default to 90 days, subject to the `LOG_RETENTION_MAX_DAYS` ceiling. See [log privacy](architecture/log-privacy.md).

Check `systemctl status proxyroute.service`, `journalctl -u proxyroute.service`, disk capacity, and `GET /api/health` locally and through the proxy. Verify `/v1/models` using a valid key and confirm an invalid key is rejected when API-key enforcement is enabled. Keep credentials out of shell history and logs.

## Hardening and reverse proxy

Review `scripts/ops/harden-service.sh` in its default dry-run mode before root runs it with `--apply`; `--revert` restores its recorded configuration. Restrict the data directory and environment file, configure TLS at the proxy, and trust only actual proxy hops with `TRUSTED_PROXIES`. The proxy must overwrite incoming forwarding headers or append the actual peer as appropriate. Preserve the public `Host`, or overwrite forwarded host and protocol; session-authenticated dashboard writes are origin checked. Audit IPs identify the verified TCP peer, which may be the proxy. Disabling tunnel dashboard access also blocks proxied dashboard access; health and separately keyed inference remain available.

Private provider probes are blocked by default. `ALLOW_PRIVATE_PROVIDER_URLS=true` allows intentionally private provider destinations, but still blocks link-local and unspecified addresses. Enable only when administrators are trusted to reach private networks.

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

Provider discovery, custom-node registration and HTTP relay tests connect directly to validate destinations. To permit an intentional private provider, set `ALLOW_PRIVATE_PROVIDER_URLS=true` and restart; link-local and unspecified addresses remain blocked. A standard proxy pool can use a private proxy without this opt-in: its test uses a fixed public HTTPS destination and does not follow redirects.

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

Request-detail metadata and audit records, SQLite files and backups are sensitive. The default retention is 90 days, capped by `LOG_RETENTION_MAX_DAYS` (default 90; accepted range 1–3650). Retention covers usage history, daily aggregates, request details and audit entries. Disabling logging does not erase historical files or external backups. Consult [log privacy](architecture/log-privacy.md) for expiry, cleanup and limitations.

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
