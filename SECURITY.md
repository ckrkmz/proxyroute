# Security

Report suspected vulnerabilities privately through this repository's GitHub
security advisories. Include the affected release or commit, installation
method, expected and observed behavior, and a minimal reproduction with
synthetic data. Omit credentials, database copies, request bodies, logs with
headers, and private keys. Do not test against other people's deployments.

## Deployment boundary

Keep the dashboard private. Use a loopback bind and SSH forwarding or a
private management network. Expose only the required inference endpoints
through TLS, enforce client keys, review the default public limits and key quotas, and verify
both allowed and rejected requests. Use a single application process per
SQLite data directory. See [installation](docs/INSTALL.md) and
[configuration](docs/CONFIGURATION.md).

Treat the database, exports, historical snapshots and environment files as
credentials. The dashboard encrypts configuration exports under an independent
password; older downloads may contain plaintext keys. The updater's scrubbed
snapshot is insufficient for a full restore. Protect and test a separate
encrypted recovery copy and preserve the provider key directory separately. See
[operations](docs/OPERATIONS.md) and the [security roadmap](docs/architecture/security-roadmap.md).

[Two-step verification](docs/INSTALL.md#administrator-verification) protects
local password sign-in. Use IdP MFA for SSO. Optional [brokered connections](docs/CREDENTIAL_BROKER.md)
keep supported provider keys in a separate service account. Review security
notifications and audit events on the private dashboard.

## Incident response

1. Restrict ingress, pause affected routes and background jobs, and isolate
   the affected host. Record the time, release digest and affected accounts.
   Preserve restricted evidence without copying sensitive content into issues.
2. From a trusted host, revoke affected provider tokens and gateway keys.
   Invalidate dashboard sessions, rotate exposed credentials and review
   account access, usage, budget reservations and upstream charges.
3. If signing trust may be compromised, pause updates and publication.
   Independently verify the trusted signer before installing any replacement.
4. Recover a verified release and matching data on an isolated host. Reapply
   revocations and reconcile usage after the recovery point. Verify authentication,
   denied requests, budget enforcement and routing before restoring traffic.
5. Notify affected operators privately, monitor for repeat activity and record
   the remediation, owner and follow-up checks. Retire old recovery material
   only after validating the replacement.
