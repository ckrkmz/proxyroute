# Release checks for 1.1.1

Review date: 2026-12-17. Scope: the five workflows under
`.github/workflows`, Dependabot and the local release helpers in `scripts/ops`.
The last observed [main run](https://github.com/ckrkmz/proxyroute/actions/runs/49733546084)
was for 5dfe40a (1.1.0). It passed only `gateway`. The new gate rejected
this run. It is not evidence for 1.1.1.

## Release blockers

1. Verify the historical review below before release. Keep the scanner
   active while reviewing. Do not paste source lines or raw reports into CI,
   tickets or pull requests.
2. Confirm the rules below are still active. Run all four jobs on the reviewed main commit. From a clean checkout
   run `bash scripts/ops/require-checks.sh ckrkmz/proxyroute "$(git rev-parse HEAD)"`.
   Record the returned run ID and attempt. Do not combine attempts.
3. Verify the draft, sign and repeat the installation rehearsal as described
   in [operations](../OPERATIONS.md). If any check fails, keep the draft
   private, stop image promotion and retain the last verified release and
   matching backup. Correct the cause and rerun all checks.

## GitHub settings

Checked on 2026-12-17: GitHub ruleset 29777484 requires a PR, resolved
threads and an up-to-date branch with gateway, security, docker and systemd
from the GitHub Actions app (15368). Force pushes and deletion are blocked.
Only one account has write access. Require one independent review and
dismiss stale approvals when a second maintainer is available.
Ruleset 29777506 blocks deletion and updates of existing v* tags.

## Historical scan review

Gitleaks 8.30.1: all 58 matches trace to the initial commit dccb070.
Review by Codex, 2026-12-17, expires 2027-06-17. The reviewed list
(`.github/reviewed-history.txt`) is limited to 58 exact fingerprints:
commit, file, rule and line. CI checks its hash and expiry. A new commit,
even at the same location, does not inherit the exception. Inline allow
comments are disabled. No credential was tried against a service.

| Context | Count | Evidence |
| --- | ---: | --- |
| Documentation | 31 | Local curl examples use placeholder key labels. |
| Bulk import UI | 6 | Truncated sample strings in two example records. |
| Unit tests | 5 | Three synthetic key fixtures, a JWT without a signature and a model name. |
| Anthropic header | 1 | Feature flag in ANTHROPIC_BETA_BASE. |
| Native Google clients | 10 | Shared public CLI client constants, identical registry, snapshot and test copies. See open-sse/providers/shared.js and [RFC 8252 section 8.5](https://www.rfc-editor.org/rfc/rfc8252#section-8.5). |
| Firebase | 2 | Same client-side project identifier for Windsurf sign-in. [Firebase API key semantics](https://firebase.google.com/docs/projects/api-keys). This does not verify upstream API restrictions. |
| iFlow OAuth | 2 | Old registry and snapshot string matched `package/bundle/iflow.js` in [@iflow-ai/iflow-cli 0.5.19](https://www.npmjs.com/package/@iflow-ai/iflow-cli/v/0.5.19). |
| Edge voice catalog | 1 | Old query parameter matched `edge_tts/constants.py` in [edge-tts 7.4.2](https://pypi.org/project/edge-tts/7.4.2/), an independent client. |

The last two comparisons used local byte equality against public archives
after checking npm SHA-512 integrity and PyPI SHA-256, without executing
the dependencies. This establishes prior public distribution, not authority
to use an upstream service. Both integration defaults were removed from the
candidate and the packaged files were checked for both literals. See
[configuration](../CONFIGURATION.md). No provider credentials were exercised.
Review new findings separately; follow [incident response](../../SECURITY.md)
for any private credential exposure.

## Pipeline assessment

The build is scripted and the source revision is recorded. There is no
verified SLSA Build L1 provenance for all release artifacts. The offline
SSH signature authenticates the archive checksum. It does not provide
hosted signed provenance (L2) or evidence of hardened isolation (L3).

| OWASP CI/CD | Status / priority | Evidence and remaining action |
| --- | --- | --- |
| CICD-SEC-1 Flow control | Partial / high | `scripts/ops/require-checks.sh:7` binds four jobs to one attempt; main is protected; independent approval requires a second maintainer. |
| CICD-SEC-2 Identity | Partial / high | `.github/workflows/release.yml:119` isolates draft writes. Verify who can publish drafts outside the helper. |
| CICD-SEC-3 Dependencies | Partial / medium | `.github/workflows/check.yml:94` pins scanner downloads and checks locks. Inspect shipped dependency inventory separately. |
| CICD-SEC-4 Pipeline execution | Partial / high | `.github/workflows/release.yml:115` downloads artifacts without executing them. Verify workflow-change review enforcement. |
| CICD-SEC-5 Permissions | Partial / medium | `.github/workflows/tray-binaries.yml:132` separates publishing. Docker builds still push by digest before promotion (`docker-publish.yml:188`). |
| CICD-SEC-6 Credentials | Partial / high | `.github/workflows/check.yml:105` scans history. Renew the time-limited review before expiry. |
| CICD-SEC-7 Configuration | Partial / medium | `.github/workflows/check.yml:8` grants read access. Confirm repository-wide defaults. |
| CICD-SEC-8 External services | Partial / medium | `.github/workflows/gitbook-pages.yml:45` deploys externally. Verify deploy key scope and rotation. |
| CICD-SEC-9 Artifact integrity | Partial / high | `scripts/ops/verify-draft.sh:10` checks the uploaded files. Verify the actual signed release and retain build provenance. |
| CICD-SEC-10 Visibility | Not evaluable from config | `.github/workflows/check.yml:6` schedules weekly checks. Verify audit retention and notification owners on GitHub. |

Ten controls reviewed: nine partial, one requiring platform evidence.
