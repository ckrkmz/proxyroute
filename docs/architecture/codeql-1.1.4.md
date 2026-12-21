# CodeQL review for 1.1.4

Baseline: 1.1.3, commit d26fea6. GitHub reported 85 alerts across 20 rules.
The remaining local results below all concern `js/insufficient-password-hash`.
These operations do not store user passwords or validate password guesses.
The dashboard's password write path uses bcrypt in
`src/app/api/auth/change-password/route.js`. The findings below should be
reopened if the inputs or purposes change. No rule or source path is excluded.

| Alert | Code | Purpose and determination |
| --- | --- | --- |
| 32 | open-sse/executors/muse-web.js | Browser session cache index derived from a cookie. Not an authentication verifier. |
| 33 | open-sse/executors/opencode.js | Partitions upstream session state by credential, not a stored login. |
| 34 | open-sse/services/kimchiModels.js | Separates model cache entries by endpoint and credential identity. |
| 35 | open-sse/services/tokenRefresh/dedup.js | Tracks already rejected refresh tokens without retaining the raw value. |
| 36 | open-sse/shared/kiroIdentity.js | Stable per-account machine identifier for provider interoperability. |
| 37 | open-sse/utils/claudeCloaking.js | Deterministic account UUID formatting. |
| 38 | open-sse/utils/claudeCloaking.js | Device identifier derived for provider requests. |
| 39 | src/app/api/providers/validate/route.js | Provider validation session identifier. |
| 40 | src/lib/db/helpers/usageFingerprint.js | Reporting fingerprint, not used for authorization. |
| 41 | src/lib/network/relayAuth.js | HMAC authenticates a relay message with a shared key. |
| 42 | src/shared/utils/apiKey.js | Key format checksum using HMAC. A checksum is not by itself authorization. |
| 43 | src/sse/handlers/videoGeneration.js | Idempotency key scoped to gateway identity and client request. |
| 44 | tests/unit/gateway-key-rotation.test.js | Regression assertion for the expected keyed digest after rotation. |

Do not replace deterministic identifiers, integrity checks or request signatures
with password hashes. Treat stable identifiers as sensitive metadata. This
classification concerns only the password-storage rule, not a general
attestation about the handling of each credential.
