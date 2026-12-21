# Supply chain evidence

Gateway checks, Release, and Build and Push Docker Image store inventories as
GitHub Actions artifacts. Artifact names include the complete source commit and
the run attempt. The four required jobs remain `gateway`, `security`, `docker`
and `systemd`. Release and Docker promotion require all four to pass on the same
main push attempt for the exact commit.

## What is inventoried

| Artifact | Contents |
| --- | --- |
| `source-evidence-<commit>-<attempt>` | Four CycloneDX 1.5 npm SBOMs and `source-evidence.json`: SHA-256 of each SBOM and the uncompressed `git -c tar.umask=0002 archive --format=tar <commit>`, plus the Git tree ID and workflow run identity. |
| `docker-candidate-<commit>-<attempt>` | Trivy CycloneDX SBOM and digest evidence for the built Linux amd64 candidate, after the persistent volume restart test and vulnerability scan. A local candidate has a Docker configuration digest. |
| `release-evidence-<commit>-<attempt>` | The four npm SBOMs, a recovery receipt, and `release-evidence.json`: source, run and SBOM data plus the exact main check run and attempt, and SHA-256 of the tested release tarball and installer. |
| `docker-sbom-<commit>-<attempt>-<arch>` | Trivy CycloneDX SBOM and digest evidence for each scanned and smoke tested GHCR platform image. The evidence records the source and Dockerfile commits, platform, registry manifest digest, local configuration digest and SBOM hash. |

The npm inventories describe the root gateway, CLI, tests and GitBook lockfiles
individually. They include development, optional, platform specific, nested and
bundled entries. A component is keyed by its location within the tree, so two
copies of the same package have separate references. Each component has an npm
package URL. Edges use npm's nested or hoisted placement and distinguish missing
optional peers from missing required dependencies. Supplier, license and other
fields absent from the lock are not inferred. A lock's declared license, when
available, is recorded as supplied and does not establish license compliance.

The lock inventories do not describe the exact standalone CLI payload or Docker
filesystem. The CLI includes its own bundled tree and the traced Next standalone
app. The release stages verify both trees can install and resolve runtime
dependencies offline. The Docker SBOM inventories the actual runtime image,
including Alpine and npm components. Neither view fully accounts for minified or
vendored code without package metadata, separately downloaded tray binaries, or
operator supplied additions. Track separate shipped binaries with their source,
version and pinned digest under their existing build and download procedure.

## Dependency review and exceptions

- Commit the corresponding npm manifest and lockfile together. Review new
  direct and transitive dependencies, scope and origin, install scripts,
  inherited vulnerabilities, and license obligations. Review the resulting lock
  SBOM diff when a change modifies the dependency set. Dependabot checks the
  four npm directories weekly; OSV scans all four locks and Trivy blocks high
  and critical findings in candidate and publishing images.
- The inventory accepts independent npm v3 trees and exact public npm registry
  tarballs with SHA-512 integrity. Local, linked, Git, arbitrary URL and unhashed
  dependencies fail inventory generation. For npm bundled child entries with
  no independent tarball, the tool requires the lock's `inBundle` flag, a nested
  location, and a checked ancestor tarball. The existing example is the
  `@tailwindcss/oxide-wasm32-wasi` bundle in the gateway and GitBook trees. The
  child links to the containing archive; it does not inherit a misleading
  package hash.
- There are no accepted vulnerability exclusions for these checks. Resolve a
  finding by updating or removing the dependency before release. If a future
  exception is necessary, require maintainer review in a PR and record the
  advisory ID, exact affected package versions and surfaces, evidence of
  reachability or mitigation, owner, expiry and removal plan. Any approved
  scanner exception must be committed, fail on expiry, and match only the reviewed
  finding. Do not use severity downgrades, inline ignore comments, broad package
  patterns or failed scans as evidence of a clean release.

## Verify a release

Actions artifacts are retained for up to 90 days, subject to repository policy.
Archive the evidence with the verified release if it is needed afterward. Use a
successful workflow from the expected repository, commit and run attempt. The
draft links to its evidence artifact. Fetch it separately from the release
assets. From a clean checkout of that commit:

```sh
# Generate and verify the lock inventory locally, without installs or network.
node scripts/ops/lock-sbom.mjs generate /tmp/proxyroute-lock-sbom
node scripts/ops/lock-sbom.mjs verify /tmp/proxyroute-lock-sbom

# Verify the downloaded release evidence against the source and release files.
# Obtain commit and each run-id:attempt from trusted GitHub Actions metadata.
python3 -I scripts/ops/release-evidence.py verify-release \
  "$commit" "$release_run" "$evidence_dir" "$assets_dir" "$version" "$gateway_run"
```

For a source artifact alone, use
`python3 -I scripts/ops/release-evidence.py verify-source "$commit" "$gateway_run" "$evidence_dir"`.
Verification regenerates each npm SBOM in memory and rehashes the source
archive and expected release assets. The recovery receipt is created only
after the existing isolated rehearsal passes for those tarball bytes: encrypted
configuration restore, session revocation and gateway key checks, separate
provider key verification, rejection of a wrong key and truncated backup,
SQLite restore into a new directory with a wrong password check, and provider
key rotation retaining the old key. No fixture secrets, databases, snapshots
or raw recovery logs are uploaded. The separate signed baseline and Ubuntu VM
rehearsals still gate the release through their existing workflow steps.

Docker promotion validates both evidence files from the current attempt and
checks that the final GHCR version manifest contains the corresponding amd64 and
arm64 digests. For a local inspection use `docker-evidence.py verify` with the
downloaded platform artifact, source commit, publishing workflow commit, run
identity and GHCR repository. The recipe is recorded separately because older
tags may be rebuilt with the current publishing Dockerfile.

The draft still contains the tarball, checksum and installer. The maintainer's
signing helper adds the signature as the fourth release asset. Continue
verifying that signature as described in [operations](../OPERATIONS.md).
The evidence is a CI record; it is not a signed attestation. If a
locally packed replacement diverges from the CI tarball or installer, the
CI evidence does not verify it. Preserve that build's separate provenance and
rehearsal before signing it. Starting in 1.1.6, `pack-release.sh` writes four
lock inventories and the recovery receipt to a private directory next to the
local manifest, named `<version>-<commit>-<tarball-sha256>`. Keep it with the
manifest. The signing preflight verifies these against the reviewed source and
the exact draft bytes. They are local records, not additional release assets.
To repeat the recovery check independently, use
`release-evidence.py record-recovery "$local_archive" "$version" "$local_evidence/recovery.json"`
from the matching source to record an independent rehearsal for the replacement
archive. The fixture confirms recovery with synthetic data; deployment still
needs its own backup and restore rehearsal.
