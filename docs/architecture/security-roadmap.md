# ProxyRoute security and reliability plan

Planning baseline: 2026-12-16, commit `5dfe40a` (1.1.0). Checkboxes track full acceptance criteria.
This plan describes release requirements, not controls already deployed.

**1.1.1 candidate, local evidence:** the original host updater accepted the new
archive from a simulated GitHub endpoint after installing the actual signed
1.1.0 release. Login, provider routing, SSE, and active and disabled keys
survived. A separate clean installation recovered from a full snapshot into a
fresh data directory. npm trees and locks are independent. The installer has
rootless failure/retry tests. An offline Ubuntu 24.04 KVM guest passed the
bundled install, repeat install, restart, key permissions and systemd path
trigger with a test signer and fixture downloads. The local amd64 Docker
image passed setup and authentication on two successive containers sharing
one named volume, with no capabilities and a read-only root filesystem.
Checks now include security scanning, quota resets, routing and packaged upgrade
tests. CI jobs still require verification on GitHub. The [CI review](release-checks.md)
groups 58 historical Gitleaks matches; 55 exact reviewed fingerprints and
three unresolved historical matches are tracked separately. D-F now include
schema 17 provider encryption and schema 18 protection for private settings,
proxy pools and provider node metadata. Optional Vault Transit uses a token
file and versioned wrapped keys. The local HTTPS fixture covers file-to-Vault
rotation, restart, an untrusted certificate and outage. A live Vault deployment
and workload identity still need an operator rehearsal. The frozen updater
passed both a failed health check with rollback to the original package/schema
and a successful 16-to-18 handoff on loopback. The new package also passed
encrypted snapshot recovery and full GnuPG restore. A separate offline
Ubuntu 24.04 guest with real systemd verified the original updater on the
legacy npm prefix: signed 1.1.0, dashboard API trigger, rejected health
confirmation, rollback, retry and restart. Active and disabled gateway keys,
login and streaming worked across the transition. The tested candidate
archive SHA-256 was `5a63bd1326709c7b7ff7a1706c45a1cb7cb7a9095f9a996df8b27dfedd751e7c`.
The candidate used a test signer; repeat with the final packed bytes.
The dashboard now separates the sanitized
summary from encrypted configuration recovery. G has native SQLite process and restart tests.
H has normal CI regression tests for T01-T14 including pre-dispatch errors;
testing all live provider variants remains outside this local rehearsal.

## 1.1.1 release checklist

One of the seven work packages is open. These group the launch
criteria below; the original delivery estimates are not a progress counter.

- [x] Safe configuration summary (E): allowlisted metadata, reauthentication, audit, no-store and refusal on import. Verified by `encrypted-providers`, `dashboard-rbac` and packaged install, recovery and upgrade tests in `scripts/ops/test-upgrade.py`.
- [x] Import and panel permissions (E): local login, SSO and access requirements survive restore. Validated provider, pool and key references, masked edits and role/CLI responses. The packaged clean install and 1.1.0 upgrade both passed encrypted import, session invalidation and re-login. See `security-g5-metadata`, `dashboard-rbac`, `encrypted-providers` and `key-policy`. Final browser and deployment verification belongs to I.
- [x] Public ingress (C): opt-in single-host HTTPS profile, private local management, exact path/method checks and persistent login/key requirements. Tested with real Nginx on loopback using `scripts/ops/test-public-api.py`. Host firewall, SSH MFA, private SSO and external certificates need deployment verification in I.
- [x] Request controls (C): the Nginx fixture verifies 413, 429, active SSE delivery, deadline and slot release. Public output caps are validated before dispatch, including budget reservations. See `public-request-limits`, `budget-inference-routes` and `scripts/ops/test-public-api.py`. Confirm production sizing in I.
- [x] Key custody and recovery (D/F, local file backend): secret inventory, metadata-only historical backup inventory tool, authenticated manifest, separate key checks and clean directory restore followed by rotation. Wrong passphrase, wrong provider key and truncation refused. Live historical copies and optional Vault deployment must be checked by the operator in I.
- [ ] GitHub checks (A/B): local gate and draft integrity tests passed. Main and v* rulesets are active. Resolve three historical matches and verify all four hosted jobs on the release commit.
- [x] Local deployment rehearsal (U1/U2/I): clean install, signed baseline, systemd rollback, dashboard retry, restart, encrypted recovery and local HTTPS passed. Maintainer signing and live deployment remain separate operator steps.

Multi-instance expansion (J) is deferred beyond the single-process release.

**Product requirement:** a new user should be able to install a supported
Linux server with one documented command, then sign in and connect a provider.
An existing user should be able to choose **Update now** in the dashboard or
run `sudo update` and receive the next signed GitHub release. No reinstall,
manual database steps, build environment or new infrastructure service should
be required for a routine upgrade. Keep this true for every release.

The first deployment has one application process, local native SQLite and a
private management plane. Only explicitly selected inference routes can be
public. P0 blocks that launch. P1 blocks enabling the affected format pairs;
finish all 14 cases before advertising full compatibility. P2 blocks multiple
active instances, not the first single-instance deployment.

## Delivery order

| ID | Deliverable | Depends on | Estimate, engineer-days |
| --- | --- | --- | ---: |
| U1 | Freeze and test the existing GitHub update contract | - | 1-2 |
| A | Independent builds and pinned artifacts | - | 2-4 |
| B | Required checks on every release path | U1, A | 2-4 |
| C | Public ingress and restricted production defaults | A | 2-4 |
| U2 | One-command Linux install with signed updates enabled | U1, B, C | 3-5 |
| D | Key management and protected recovery | A, B | 4-7 |
| E | Masking, safe export, import and CLI compatibility | D | 3-5 |
| F | Automatic SQLite migration and rotation | U1, U2, D, E | 4-7 |
| G | Coordination for irreversible quota resets | B | 2-4 |
| H | Fourteen translation regressions | B | 5-9 |
| I | Operations documentation and deployment rehearsal | U1-U2, B-G, enabled pairs in H | 2-4 |
| J | Multi-instance deployment | I, measured demand | Separate estimate |

Each row is a reviewable work package, not necessarily one PR. Split D-F by
storage contract, writer, migration and recovery test; split H by format pair.
Start U1 before changing packaging. Use its fixtures throughout A-I. Start C
after A and G/H after B while D-F proceed in order. U2 and D can overlap.
The initial scope totals 30-55 engineer-days including all of H. Estimates
assume an available test environment and a local key backend. They exclude
external provisioning, additional findings, review wait and J. Re-estimate
after A and the first successful recovery drill.

For each PR record the baseline SHA, changed trust boundary, test results,
reviewer and rollback action. Require separate security review for key custody,
destructive migrations, release permissions and new external dependencies.
Use synthetic accounts and disposable data in CI. Never upload real database
files, tokens, private keys or request bodies as evidence.

## U1. Existing installations come first (P0, every release)

The [dashboard](../../src/shared/components/Sidebar.js) checks the
[version API](../../src/app/api/version/route.js). On hosts with the updater,
[Update now](../../src/app/api/version/update/route.js) creates a marker;
the [path unit](../../scripts/ops/systemd/update.path) starts the root-owned
[updater](../../scripts/ops/update.sh). The dashboard reports
[progress](../../src/app/api/version/update/status/route.js) across restarts.
Preserve this privilege boundary and user action. A new stable release should
be discoverable automatically, not installed without the administrator's
decision. A push to main, draft or prerelease is not a stable update.

- [ ] Freeze released updater, packaging and synthetic data fixtures **before**
  changing any of them. Start with v1.0.0 and the 1.1.0 source baseline,
  then include the last published stable version on every run. Never simulate
  an old installation by testing only the candidate updater against itself.
- [ ] Preserve `ckrkmz/proxyroute`, the configured repository override,
  GitHub `releases/latest`, `vX.Y.Z`, the npm package name `proxyroute` and
  the exact assets `proxyroute-X.Y.Z.tgz`, `.tgz.sha256`, `.tgz.sha256.sig`.
  Keep the existing signed checksum format, SSH identity and namespace
  `proxyroute-release`, offline installation with lifecycle scripts disabled,
  and standalone server path. New manifests or platform files are additive.
  Protect signing-key transitions with the existing trust root; never silently
  replace installed signers. Keep old assets available for recovery.
- [ ] Keep `update --check`, `sudo update`, `update-request`, `update-status.json`,
  the existing API fields, status names and dashboard reconnect behavior.
  The server must choose the target independently of marker contents.
  Make the actual installed version authoritative if a newer stable release
  appears between the notice and confirmation. A GitHub outage must not
  prevent normal startup or stop a healthy instance.
- [ ] Preserve the actual data path, ports, service name, local overrides,
  proxy configuration, identities, signing trust, encryption material,
  provider connections, client keys, combos, limits, history and balances.
  Do not rotate secrets, reset the password, re-run onboarding, or create an
  empty fallback DB during upgrade. New setup defaults apply to fresh installs.
  Report incompatible settings with an actionable explanation.
- [ ] Treat the installed host updater as independently versioned: the app
  tarball cannot replace it. GitHub latest can skip releases. Every candidate
  must support a direct jump with the old helper, not assume an intermediate
  release ran. Preflight native modules, runtime, free disk, recovery and key
  access before changing live data. Stage incompatible schema work on a copy;
  preserve a recoverable old state across interruptions and the old helper's
  health timeout. Prove rollback with that unchanged helper. Block promotion
  if recovery requires a helper the installed fleet does not have.

**Release test matrix:** use an isolated service host, a GitHub fixture and
throwaway signing keys. Exercise the real candidate archive, old scripts,
systemd handoff and restart, not just the mocked shell checks. Bind results
to the tested artifact digest. Never modify the operator's running instance.

| Scenario | Required result |
| --- | --- |
| Current and older supported install to candidate, including skipped versions | Dashboard and terminal both discover it; one action upgrades; no source checkout, npm registry, re-login to providers or client edits. |
| Custom data directory, port, unit and repository | Watcher, updater, service and health probe agree; no defaults overwrite local configuration. |
| Same version, duplicate requests, stale latest, interrupted download, offline GitHub or invalid signature | No duplicate run, unrequested downgrade, unverified install or loss of the working service. |
| Backup failure, wrong key, migration crash or failed restart | Old data and version remain usable or are restored together before traffic resumes; UI reports failure or rollback. |
| Successful upgrade, reboot and another release | Original API key works with a local provider fixture; revoked keys stay revoked. Verify settings, usage and balances, then update again using the panel. |

**Release order:** increase root and CLI versions together; run B and the
matrix on the candidate; verify the final archive against the tested digest;
[sign the draft offline](../../scripts/ops/sign-release.sh) and publish as
latest only when all three assets verify. If an already published build needs
correction, issue a higher signed patch version. Do not replace published
assets or rely on moving latest backwards.

## U2. First install without manual configuration (P0)

The primary quick start targets supported Linux/systemd hosts. Keep the
[manual procedure](../INSTALL.md) as a recovery path. The interface below
is a design target; do not publish a runnable command until U2 passes.

1. **Install.** Provide one copyable invocation in both READMEs. Authenticate
   a versioned bootstrap before privileged execution using an independently
   trusted signer or pinned digest. Do not pipe a mutable remote script into
   a root shell. Check OS, architecture, port, space and system prerequisites;
   provision supported dependencies from trusted sources or explain exactly
   what is missing. Fetch and verify the stable release using U1. No Git,
   source build or manual dependency installation on the normal path.
2. **Configure automatically.** Create a dedicated service identity, private
   data directory, protected environment and independent random secrets once.
   Run the standalone service on loopback port 20128. Provision the local
   key backend from D when available. Install the verified host helpers,
   signer trust, backup helper and matching systemd watcher in the same
   operation. Do not overwrite an unrelated `/usr/bin/update` or existing
   installation. On rerun, detect the deployment, preserve data and offer a
   non-destructive repair or the normal signed upgrade path.
3. **Sign in.** Show the installed version, exact local dashboard address,
   private first-password location and, for a remote server, a ready-to-copy
   SSH forwarding instruction. Keep initial password setup local. Guide the
   user through changing it, connecting a provider and creating a scoped
   gateway key. No passwords in installer output, URLs or logs. Opening the
   public inference endpoint is a separate deliberate action under C.

| Installation type | Update experience |
| --- | --- |
| Existing or new Linux service with host updater | Same dashboard action and `sudo update`; no installer rerun for normal releases. |
| Existing Linux service missing the updater | Offer one-time setup that detects its real settings and installs only missing trusted components; do not tell users to run a nonexistent command. |
| Docker / Compose | Show the matching verified image update for the GitHub version. Provide one host-side operation to select the new digest, recreate, verify and preserve volumes and secrets. No Docker socket in the web app. |
| Standalone CLI or source checkout | Show the appropriate signed archive or source upgrade instructions. Never substitute the public npm latest package or run the service installer implicitly. |

**Pass:** on a clean supported VM, one command reaches a healthy private
service with the updater active, no env editing and no additional database,
Vault or Redis service. Complete first login and a fixture request, rerun
without changes, reboot and upgrade via the dashboard. Test partial install,
unsupported host, port collision and repair. **Rollback:** remove only
resources created by the failed run; preserve existing services, data and trust.

## A. Independent builds (P0)

- [ ] Record the working Node/npm versions and dependency tree. Replace only
  the checkout's `node_modules` and `tests/node_modules` symlinks; never
  delete their targets. Remove the blanket lockfile exclusion in `.gitignore`.
  Commit independent npm locks at root, `cli/`, `tests/` and `gitbook/`.
  Resolve or document the tests' peer-dependency setting consistently.
- [ ] Use `npm ci` in checks, releases, local packaging, Docker build stages
  and the docs pipeline. Lock the separately installed optional runtime as
  well. Review lifecycle scripts before allowing them. Keep offline tarball
  installation distinct from source dependency installation.
- [ ] Pin base and deployment images (including Headroom) by version and
  digest. Pin Actions by reviewed commit SHA. Enable Dependabot updates for
  npm, Docker and Actions; review publisher, transitive tree, integrity, license
  and generated CycloneDX or SPDX SBOM changes before merging updates.
- [ ] Make production load approved bundled dependencies only. Cover
  `open-sse/services/lazyRuntime.js`, PXPIPE, CLI hooks, optional binaries
  and updater entry points. Missing optional packages disable that feature
  with a clear error. Keep signed offline updates available.

**Pass:** build the app, docs, CLI and images from a clean checkout without
the sibling project. Reinstall without lockfile drift. With registry access
disabled at runtime, exercise bundled and missing optional features. Test
each shipped architecture. **Rollback:** restore the previous verified
artifact and matching lockfiles; do not relink a sibling checkout.

## B. Required CI and release checks (P0)

Extend [Gateway checks](../../.github/workflows/check.yml) and the
[offline suite](../../scripts/ops/check.sh). Add the corresponding tests in
the same PR as each feature below. Keep live-provider tests out of this suite.

| Required job | Assertions and evidence |
| --- | --- |
| Install and upgrade | U1 direct upgrade and rollback matrix; U2 clean install, rerun and upgrade. Every shipped installer must match the tested artifacts. |
| Unit and integration | Routing, fallback, combos, session revocation, SSO roles, CSRF, trusted peers, SSRF, API key access, rotation, expiry, quotas, budget settlement and truncated SSE. Include `budget-inference-routes` and `reset-credit-auto-use`. |
| Data protection | Fresh and upgraded DB, failed migration, masking, authenticated export/import, key rotation, old backup inventory, clean-host restore and rollback. |
| Translation | Model matrix, request and response round trips, JSON and SSE, tool identity and explicit errors. Track 14 expected failures by exact names; only permit the list to shrink. Zero for released pairs. |
| Secret and dependency checks | Gitleaks on PR changes, full commit history on main and all refs weekly; OSV-Scanner on all locks and shipped dependencies; inspect provenance, licenses and SBOM. Redact reports. |
| Container and package | Trivy on final image digests for each platform; verify archive contents, signatures, offline install and absence of local data. Exclude all local env variants from Docker context. |
| Production smoke | Build standalone, run [HTTP smoke](../../scripts/ops/http-smoke.py) against a local fake provider, then verify the actual packaged CLI and container behind a test proxy. Check SSE completion, denials, limits, restart and recovery. |

- [ ] Fail on missing or skipped required jobs, collection errors, confirmed
  secrets, critical findings, known exploited dependencies and unresolved high
  risks. Scanner failures are not clean results. Document false positives with
  scope, reviewer, evidence and expiry. Never silently expand known-fail lists.
- [ ] Bind results to the exact reviewed commit and artifact digest. Require
  the same checks for automatic and manual [CLI releases](../../.github/workflows/release.yml),
  [Docker tag and manual releases](../../.github/workflows/docker-publish.yml)
  and local signing. A rebuilt tarball must pass artifact checks again.
  Keep signing keys offline. Restrict write tokens to publication jobs.
- [ ] Test with a deliberately failing fixture and stale SHA in a non-publishing
  workflow: no draft, signature, public image, release tag promotion or
  `latest` update. Promote only the tested bytes after every required job passes.

**Rollback:** suspend publishing and redeploy the last verified artifact.
Keep the required checks in place while repairing the pipeline.

## C. Public ingress and production policy (P0)

- [ ] Replace the all-interface port in [Compose](../../docker-compose.yml)
  with a loopback bind for a host proxy, or internal networking for a container
  proxy. Expose HTTPS only. Deny by default; allow exact methods and routes
  needed by clients. Keep dashboard, management APIs, health, unused aliases
  and optional tools private. Require VPN or identity-aware access and MFA for
  administrators. Test SSO callbacks on the private origin.
- [ ] Verify persisted `requireLogin` and `requireApiKey` on startup; do not
  rely on `REQUIRE_API_KEY`. Restrict trusted proxy hops, overwrite forwarding
  headers, require secure cookies and strict TLS, keep debug bodies, automatic
  tunnels, desktop integrations and private upstream exceptions off by default.
  Align dashboard proxy access with the chosen private access path.
- [ ] Set request-body, request-rate, concurrency, stream timeout and output
  limits for each enabled route. Test with real client payload sizes using
  fixtures. Verify streaming is not buffered. Keep hard spend caps at the
  provider where possible. For keys requiring a budget, reject unsupported
  routes, models, combos or unpriced traffic before dispatch. The current
  [budget contract](budget-inference.md) is restricted to supported text chat.
- [ ] Test valid, missing, expired and revoked credentials through the edge.
  Verify private paths and direct app port are unreachable from the public
  side. Check that a denied call makes zero upstream calls and that logs omit
  query credentials and sensitive headers. Exercise emergency key revocation.

**Rollback:** close the public listener while retaining private recovery access.

## D. Key custody and recovery before migration (P0)

- [ ] Inventory every reader and writer: provider credentials, cookies, nested
  provider settings, OIDC, relays, proxy URLs, custom headers, notification
  channels, gateway keys, CLI, OAuth refresh, imports and backups. Document
  who needs cleartext, retention, revocation and rotation owner per secret.
- [ ] Default to an automatically provisioned, access-controlled local key
  outside the database volume and backup set for new standalone installs.
  Offer managed KMS or Vault Transit with workload identity as an optional
  backend. Keep existing key material readable during upgrades; never require
  manual key migration. Never silently fall back when a backend is unavailable.
  Keep JWT signing, key verification, encryption and backup keys independent.
- [ ] Extend [the existing encryption helper](../../src/lib/db/helpers/keyEncryption.js)
  with a versioned envelope: algorithm, format version, key ID, wrapped data
  key, nonce, ciphertext and tag. Use authenticated AES-256-GCM with a fresh
  data key and random 96-bit nonce per seal. Authenticate purpose, schema
  format, immutable record ID, provider and field group as associated data.
  Re-encrypt on identity changes. Preserve existing gateway and channel reads
  during migration. Fail closed on missing keys or invalid authentication.
- [ ] Build authenticated, encrypted backups of consistent SQLite snapshots.
  Review [schema snapshots](../../src/lib/db/backup.js), legacy JSON copies
  and [host backups](../../scripts/ops/backup.py). Protect backup keys
  separately; never ship a usable key beside the data it unlocks. Record
  schema, build, key references, creation time and integrity in the protected
  manifest. Write a completion marker only after verification.
- [ ] Inventory prior copies without printing credentials. Restrict access,
  encrypt retained copies, validate recovery, then retire expired copies under
  the retention policy. Never destroy the last recoverable copy. The updater's
  `--no-secrets` snapshot is not a full recovery point.

**Pass:** restore on an isolated clean host without provider network access.
Verify integrity, expected row counts, synthetic credential use, revocations,
budget balances and audit continuity. Wrong key, swapped fields, tampered
archive and partial write must fail without changing the source. Measure
recovery time and data loss against agreed RTO/RPO. **Rollback:** keep the
previous key backend and verified backup readable until the drill passes.

## E. Panel, export and import (P0)

- [ ] Use explicit response field allowlists on the server. Extend
  [provider masking](../../src/lib/providerConnectionResponse.js) to all
  settings and nested data. Show only masked identifiers by default. Missing
  fields mean unchanged; clearing a secret must be explicit. Never persist
  mask strings. Test viewer, administrator, CLI and password/SSO flows.
- [x] Replace default cleartext [database export](../../src/lib/db/index.js)
  with a schema-versioned, sanitized configuration export. Do not decrypt
  secrets just to redact them. Mark the file as configuration only; disable
  connections that need new credentials. Keep full recovery separate in D.
  Require fresh admin authentication or a scoped local recovery operation,
  audit the result and set no-store. Review CLI consumers before changing
  [the HTTP contract](../../src/app/api/settings/database/route.js).
- [ ] Validate format, size, references and integrity before import. Stage
  and validate before atomically replacing anything. Prevent reset of budget
  reservations, rotated identities, request counters and session revocations.
  Support legacy plaintext input only through an explicit offline migration.

**Pass:** synthetic markers never appear in default HTTP responses, rendered
HTML, browser storage, logs, errors or sanitized files. Creation/rotation
returns new gateway credentials only to the authorized caller. Verify masked
edits, credential refresh, CLI setup and failed import with no partial writes.
**Rollback:** disable export/import until repaired; never re-enable plaintext
export as a fallback.

## F. Automatic migration and rotation (P0)

- [ ] Add the next numbered migration (017 if still available) to
  [the registry](../../src/lib/db/migrations/index.js). Update schema and
  backup version handling. Before changing existing storage, fence writes and
  require a verified recovery point from D. Abort on low disk, backup failure
  or unavailable key service. Fresh installs write encrypted records only.
- [ ] Encrypt the sensitive payload separately from routing metadata.
  Route [connection writes](../../src/lib/db/repos/connectionsRepo.js),
  settings, proxy pools, direct SQL writers, legacy import and OAuth refresh
  through the same contract. Stage network-dependent wrapping outside SQLite
  write transactions; verify record revisions before committing. Checkpoint
  resumable work without allowing plaintext writes or serving mixed state.
- [ ] Verify every migrated record before marking completion. Account for
  SQLite free pages, WAL, temporary files, legacy JSON and pre-schema copies.
  Use a maintenance window and a validated clean database copy if needed.
  No silent downgrade, key regeneration or credential deletion on failure.
- [ ] Separate wrapping-key rotation from credential replacement. New writes
  use the active key ID. Resume rewrapping after interruption, verify coverage
  and retain old keys for retained backups until tested rewrap or expiry.
  For compromise, re-encrypt affected data and revoke exposed upstream secrets.

**Pass:** test a new DB, previous schema, skipped releases and legacy JSON,
interrupted/repeated migration, concurrency, missing/wrong keys, rotation
mid-restart, old-backup recovery and absence of synthetic plaintext markers
in retained database files. Verify both supported native Node drivers.

**Rollback:** before traffic, restore the matching build, recovery snapshot
and key versions together. After traffic, stop writes and prefer forward
repair; reconcile later usage, holds, revocations and resets before reopening.
Prevent the [updater](../../scripts/ops/update.sh) from reverting only the
binary across an incompatible schema change.

## G. Irreversible reset credits (P0 before enabling)

- [x] Keep automatic use off by default. Extend
  [the scheduler](../../src/shared/services/resetCreditAutoUse.js) with a
  persistent, atomic claim per provider, account and credit. Prefer a stable
  provider grant ID; document fallback matching for expiry jitter. Persist a
  stable request ID before dispatch. Use non-expiring ownership and fencing for
  late workers; recheck account, opt-in and expiry immediately before use.
- [x] When a response is ambiguous, reconcile with the provider before retry.
  If idempotency or reconciliation cannot be guaranteed, hold for operator
  review. A lease expiring does not prove a credit was unused.

**Pass:** run two processes on the same native SQLite file, including crash
after dispatch, restart, timeout, delayed success and opt-out. Verify one
confirmed use per credit and no blind replay. **Rollback:** stop the scheduler,
retain claims and reconcile outstanding attempts before resuming.

## H. Translation compatibility (P1; required for each exposed pair)

Map supported input/output fields by model and transport first. Prefer native
passthrough, then a direct translator for lossy pairs, then a tested bridge.
Use [the translator registry](../../open-sse/translator/index.js). Do not
invent signatures, expose opaque reasoning as user text or fetch arbitrary
media. When a feature cannot be represented, reject it with a stable 4xx
code and field path before dispatch; never silently relax a tool or token
restriction. Check pre-translation normalization and executor payloads too.

| ID | Fixture | Required behavior |
| --- | --- | --- |
| T01 | [Claude to OpenAI](../../tests/translator/bugs-openai-bridge.test.js) | Preserve remote image URL using the supported image representation. |
| T02 | Same | Preserve tool failure semantics and the corresponding call ID. |
| T03 | [Claude Code to OpenAI](../../tests/translator/bugs-claudeCode-context.test.js) | Preserve opaque redacted thinking only on compatible transports; otherwise reject. |
| T04 | [OpenAI to Claude](../../tests/translator/bugs-toClaude-context.test.js) | Avoid injecting a Claude Code system prompt into generic compatible requests. |
| T05 | Same | Map supported reasoning to valid thinking blocks without fabricating signatures. |
| T06 | Same | Keep `tool_choice: none` effective; never replace with auto. |
| T07 | Same | Preserve supported input audio or report unsupported audio. |
| T08 | [Responses to OpenAI](../../tests/translator/bugs-codexCli-responses.test.js) | Do not emit empty assistant tool call arrays when all names are missing. |
| T09 | Same | Keep image file IDs distinct from URLs; require a supported resolution path. |
| T10 | [OpenAI to Gemini](../../tests/translator/bugs-gemini-cursor-commandcode.test.js) | Preserve all system instructions in order. |
| T11 | OpenAI to Cursor, same file | Preserve supported image content. |
| T12 | OpenAI to Cursor, same file | Enforce the requested output cap or reject before dispatch. |
| T13 | [OpenAI to Kiro](../../tests/translator/bugs-kiro.test.js) | Enforce the requested output cap or reject before dispatch. |
| T14 | Same | Preserve a remote image as an image, never as plain text. |

**Pass:** convert each `it.fails` into a positive contract test when fixed.
Where unsupported, assert the explicit error and zero provider calls. Verify
parallel tool IDs, original input on retries, JSON, SSE, model matrix, usage
and cancellation. No skipped or weakened cases. **Rollback:** disable the
affected pair or optional capability until the contract is met.

## I. Documentation and launch rehearsal (P0)

- [ ] Generate the version in [project status](../PROJECT_STATUS.md) from the
  root manifest. Check CLI parity and fail CI on stale generated sections.
  Update [architecture](../ARCHITECTURE.md), data flow, schema, key versions
  and supported transport matrix alongside implementation PRs.
- [ ] Add root `SECURITY.md` with private reporting, supported releases and
  response policy. Update [installation](../INSTALL.md), [configuration](../CONFIGURATION.md)
  and [operations](../OPERATIONS.md) with production defaults, network
  boundaries, secret provisioning, rotation, backup verification and recovery.
- [ ] Write an incident procedure: restrict traffic, isolate affected
  accounts, preserve redacted audit evidence, revoke/rotate keys and sessions,
  reconcile spending, notify affected owners and verify before reopening.
- [ ] Rehearse an upgrade and recovery with synthetic traffic. Test direct
  and proxied access, MFA, request denial, fallback, budget holds, alarm
  delivery and rollback. Monitor externally for failed logins, 429/5xx spikes,
  abnormal spend, disk exhaustion, key-service failure and stale backups.
  Process liveness alone is not readiness.

**Launch decision:** record the tested SHA and digest, enabled route/model
allowlist, restore time, alert evidence, approver and rollback target. Start
with a limited key set and spend caps. If any required check fails, keep
ingress closed. If G is unfinished, force automatic reset off. If H is
unfinished, deny unverified pairs including nested combo paths.

## J. Multi-instance expansion (P2)

Start when high availability is required or measured peak latency, queueing
or SQLite writer contention exceeds the agreed service targets. Collect those
measurements during I. Do not share a live SQLite file over a network volume.

1. Define transaction boundaries and port repositories to PostgreSQL. Keep
   budget reservations, settlements, revocations and irreversible claims
   durable. Rehearse migration with a write freeze, compare counts and
   balances, and test concurrent settlement and failover before cutover.
2. Move shared rate limits, weighted scheduling and active-account tracking
   to Redis with atomic updates, expirations and explicit outage behavior.
   Reject metered traffic if required admission state is unavailable.
3. Use Redis Streams for replayable live events or Pub/Sub for best-effort
   views. Minimize metadata. Coordinate timers with durable claims and
   fencing. Revisit session, SSO callback and OAuth refresh coordination.
4. Load-test two or more instances, worker loss, network interruption and
   recovery. Verify no double settlement, unauthorized fallback, duplicate
   credit use or stale session acceptance. Roll back to one writer on the
   authoritative store; never point traffic at a stale SQLite snapshot.
