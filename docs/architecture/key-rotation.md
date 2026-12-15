# Gateway key rotation

`POST /api/keys/[id]/rotate` requires dashboard administrator credentials and a positive integer `keyVersion`. The operation replaces the encrypted key and verifier, increments the version and records the retired fingerprint. A stale version returns 409; rotation requires native SQLite and returns 503 with sql.js. The successful response contains the new key and must be protected.

Rotation changes credentials, so clients must be updated with the new key. See `src/lib/db/repos/keyRotation.js` and `src/app/api/keys/[id]/rotate/route.js` for the implementation and [administration](ADMINISTRATION.md) for administration.

## Rotation API

Read the current version from the authorized key detail response, then supply it in the rotate request body:

```json
{"keyVersion":1}
```

Missing or invalid version returns 400; an absent key returns 404. A concurrent change returns 409. Success returns the key ID, new key and new `keyVersion` with `Cache-Control: no-store`. Full authorized management responses can expose the current key again; the viewer summary does not. Do not put these responses in logs or tickets. Rotation does not update client configuration files: distribute the new key securely and update clients.

## Encryption and verifier

Migration 006 replaces the plaintext gateway-key column with AES-256-GCM ciphertext and an HMAC-SHA256 verifier. Ciphertext is bound to key ID and version. `DATA_DIR/key-encryption-key` is independent of `API_KEY_SECRET`; encrypted records cannot be recovered without the matching encryption key. Startup fails rather than inventing replacement key material if an existing encrypted database requires missing or mismatched material.

The verifier uses the configured secret or local verifier pepper according to the implementation in `src/lib/db/helpers/keyVerifier.js`. A verifier change requires coordinated configuration across processes. Gateway key IDs and policy remain stable across rotation; retired fingerprints support attribution of historical usage. Fingerprints are not bearer credentials.

## Backups and rollback

A complete recovery requires a consistent SQLite backup and matching encryption material. Migration snapshots can omit request details and old snapshots may contain plaintext keys. Restoring a pre-rotation snapshot can reactivate an older key; review revocations before accepting traffic. Migration 006 is not a transparent downgrade to a version expecting the old plaintext column. Protect old JSON exports, client configuration and filesystem snapshots as well as the live database.

On startup the current release scrubs plaintext gateway keys from managed schema-migration and legacy JSON backups. Keys restored from a scrubbed backup are randomized and disabled and must be reissued. This does not sanitize independent copies, older exports, client files or filesystem snapshots.

Authorized JSON export can contain current secrets and is not a substitute for a complete budget ledger and rotation history. See `scripts/ops/backup.py`, [operations](../OPERATIONS.md), `tests/unit/encrypted-gateway-keys.test.js`, and `tests/unit/gateway-key-rotation.test.js`.

## Ownership metadata

Key records can carry an optional description, owner and project. The full administrative view and restricted summary have different disclosure rules. Ownership metadata is not itself an authentication credential or a substitute for model and provider restrictions.

## Migration and recovery details

Migration 006 requires a pre-change SQLite backup and migrates legacy key records to encrypted storage. It also replaces historical raw gateway-key identifiers in usage records with fingerprints. The migration and subsequent cleanup need adequate disk space and write access. A failed prerequisite is an operational error to investigate, not a reason to delete the only backup.

Restoring a pre-migration database is a security-sensitive rollback: it can contain plaintext credentials and represent an earlier set of active keys. A successful database restore alone is not enough for current encrypted records; retain the matching key-encryption key and any verifier pepper. The standalone backup tooling documents its own secret-inclusion options; test the chosen recovery path in isolation.

## Ciphertext and verifier contract

Each gateway key is sealed using AES-256-GCM with a fresh 12-byte nonce and a 16-byte authentication tag. The persisted representation is `v1:<base64 nonce>:<base64 ciphertext-and-tag>`. The associated data binds the ciphertext to its key ID and version, so copying it to a different record or version does not produce a valid key. The verifier is an HMAC-SHA256 digest used for indexed lookup; a verifier is not the plaintext key.

`DATA_DIR/key-encryption-key` contains 32 random bytes. It is created with private directory and file modes when no encrypted data requires an existing key. For existing encrypted keys or notification channels, startup verifies that the key-encryption material matches the stored check. Missing, unreadable, malformed or mismatched material is a fatal startup condition: restore the matching file rather than generating a replacement.

The verifier uses a non-default `API_KEY_SECRET` when configured and otherwise uses `DATA_DIR/key-verifier-pepper`. The pepper is independent of the encryption key. The verifier-secret check in `_meta` lets startup recompute readable key verifiers transactionally if the verifier secret changes; unreadable entries cannot acquire a valid verifier. Coordinate the configured secret across all processes.

## Concurrency and client cutover

The version provided to rotation is compared inside the database transaction. Two callers using the same version cannot both win: after one succeeds, the other receives 409 and must reread the current record. The old and new fingerprints remain related to the same stable key ID for reporting. Policy, quotas, reservations and ownership are associated with that ID rather than requiring a new key record.

Existing clients do not learn the new bearer automatically. Deploy the replacement through the appropriate secret-management process and update each consumer. A stream already admitted can remain in flight and settle under its existing reservation; rotating the bearer is not a way to undo an already issued response.

## Migration safety

Migration 006 requires a lightweight pre-schema backup and checks foreign-key consistency before committing the replacement table. The native SQLite cleanup performs `VACUUM` and a WAL checkpoint after the schema transaction; a cleanup marker causes a later startup to retry if that work was interrupted. Schedule enough free disk and avoid assuming an old backup or an external filesystem snapshot was sanitized by cleanup of the live database.

The local schema-backup directory is not a complete disaster-recovery archive: request details can be omitted and the encryption-key file is separate. Backup, restore, rotation and downgrade all require coordinated handling of database state and key material. Current startup scrubbing removes gateway plaintext from managed migration and legacy JSON backups; it cannot reach independent exports or copies.

## Optional ownership fields

`description`, `owner` and `project` are optional key metadata. Their limits are 500, 120 and 120 characters respectively. Omission on update preserves the old value; empty text or `null` can clear it. These fields do not replace an access policy, and sensitive labels are excluded from restricted summaries. The usage analytics and export `project` filter uses the current key project for matching historical key usage, including retired fingerprints.
