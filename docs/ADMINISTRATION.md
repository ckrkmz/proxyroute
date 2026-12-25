# Administration

This guide covers gateway key policy and recovery. For signed updates, backups, service hardening and reverse-proxy deployment, see [operations](OPERATIONS.md). For configuration, see [configuration](CONFIGURATION.md).

## Gateway API keys

Create and manage keys in the dashboard. Keys can be activated or revoked and may carry an expiration, model access restrictions, request quotas and an optional budget. Treat displayed key material as a secret. Configure API-key enforcement in dashboard settings when inference clients must authenticate.

Request quotas can limit requests per minute, hour, day and month. Limits and expiration are per key; an absent limit leaves that period unrestricted. Use native SQLite for limited requests: the SQL.js fallback cannot provide the required multi-process atomicity. See [key connections](architecture/key-connections.md) and [key rotation](architecture/key-rotation.md).

## Budgets and concurrency

Optional per-key total token and cost budgets reserve estimated usage before dispatch and record the outcome locally. Total budgets do not reset with time. Policy removal and re-enabling does not erase the key's previous ledger; usage while the policy is absent is not added to that ledger. Budgeted requests have supported-path and model restrictions: consult [budget inference](architecture/budget-inference.md) before rollout.

A budget can also include positive integer `tpmLimit` and `concurrencyLimit` values. An unset or null value imposes no corresponding limit. TPM capacity is reserved per minute; a request exceeding the entire minute's limit is rejected rather than delayed. Concurrency slots are released after completion, errors, cancellation or interrupted streams; crash recovery uses a timeout. `GET /api/keys/:id/budget` reports usage, remaining capacity and active slots. Insufficient budget, minute capacity or concurrency returns a policy error; clients should handle the response and retry guidance rather than blindly retrying.

## Daybreak Blue

A key can be assigned the `daybreak_blue` access program. This is a restricted path for Codex chat requests using `cx/gpt-6-sol` or `cx/gpt-6-luna`, not a general-purpose routing option. Unsupported requests fail rather than silently falling back to an ordinary key. Verify model and account availability before deploying it. Ordinary keys retain normal routing behavior.

OpenAI enrolls each account separately. In **Providers → Codex**, edit an enrolled account and select **Enrolled in Daybreak Blue**. The mark is a local setting; it neither enrolls the account nor checks its enrollment.

- While no Codex account is marked, a Daybreak Blue key can try every Codex account that it is allowed to use.
- Once an account is marked, Daybreak Blue keys list and use marked accounts only, even if the key also allows others. Pausing a marked account does not open the unmarked ones. Removing the last mark, or deleting the last marked account, does.
- The key's **Allowed accounts** still apply, so a key can use fewer accounts than are marked. Signing in to a Codex account again keeps its mark.

The management API sets the mark with `PUT /api/providers/:id` and `{"daybreakBlue": true}`.

## Local recovery and rollback

If the initial dashboard password was not supplied, read `DATA_DIR/initial-password` on the host, sign in locally and change it. The CLI **Reset Password** action creates a new initial password and revokes existing sessions. Restrict access to the data directory and the environment file.

Schema migrations create local backups, but these omit request details and are not substitutes for tested full backups. Settings JSON export does not contain the budget ledger; import is rejected when budgeted keys or ledger entries exist. Restore the full matching SQLite backup and encryption material for accounting recovery. Older binaries may not understand the encrypted database or enforce current policies, so rolling back a package alone is not a safe policy rollback. Restoring an older backup can resurrect revoked keys and lose later usage; reconcile revocations and accounting before reopening traffic. Follow the [backup and restore procedure](OPERATIONS.md#backup-and-restore).

## Creating and changing keys

In **Endpoint → API Keys**, create a key with a name. Minute, hour, day and month request quotas and an expiration time are optional. Empty quota fields mean unlimited; an empty expiration means no expiration. A key created with a past expiration is rejected on use without consuming its quota. If a browser cannot confirm a creation response, inspect the key list before retrying to avoid inadvertently creating another key.

Model/combo restrictions can be selected during creation. An enabled restriction with an empty allow list grants no targets. A combo permission permits its members through that combo; direct access to a member requires separately allowing that model. The management API accepts an access object such as:

```json
{"name":"team","monthlyRequestLimit":500,"access":{"restricted":true,"allow":["TeamChat"]}}
```

Invalid access policy is rejected with HTTP 400. Omitting the access restriction retains unrestricted model access for a new key. Check the actual configured model and combo identifiers before using the example.

The dashboard displays and edits expiration in the browser's local time zone; the API stores the instant in UTC. Ambiguous or nonexistent local times around clock transitions are rejected. To specify a particular repeated instant, use an explicit UTC value in the management API. Clearing expiration removes the expiry but does not change activation, model restrictions or quotas.

## Request quotas

Create with `POST /api/keys`, or change a key with `PUT /api/keys/:id`. For example:

```json
{
  "rpmLimit": 10,
  "hourlyRequestLimit": 100,
  "dailyRequestLimit": 500,
  "monthlyRequestLimit": 5000
}
```

Each limit must be a positive safe integer or `null`. In a partial update, an omitted field is retained and `null` removes that limit. Changing a policy does not reset its existing counter; requests are not counted for a period while its limit is disabled. The dashboard can display and edit limits and refresh remaining capacity.

Windows are fixed UTC calendar minutes, hours, days and months. Enabled counters increment together when an inference POST is admitted. For an unbudgeted key, subsequent body validation failure can still consume a request; for a budgeted key, admission and reservation occur in one transaction. Internal provider retries do not re-enter admission, but a new client POST does. GET and OPTIONS do not consume request quotas.

When any window is exhausted, no window is incremented. HTTP 429 identifies exhausted `windows`, and `Retry-After` indicates the time until all blocking windows clear. `GET /api/keys/:id/request-quotas` reports each window's `limit`, `used`, `remaining` and UTC `resetsAt`; `remaining` is null for an unlimited window.

## Configuring a total budget

Budget policy is optional and uses an explicitly configured provider/model and tariff. The example values illustrate units; they are not a provider price:

```json
{
  "budget": {
    "provider": "openai-compatible-chat-example",
    "model": "example-model",
    "tokenLimit": 500000,
    "costLimitMicros": 2000000,
    "inputTokenCeiling": 32000,
    "inputRate": 1000000,
    "outputRate": 2000000,
    "tariffDate": "2026-11-23",
    "tpmLimit": 100000,
    "concurrencyLimit": 3
  }
}
```

Set `provider` to the actual OpenAI-compatible chat node ID and `model` to its upstream model name. One USD is one million micro-USD; input and output rates are micro-USD per million tokens. This is a local two-rate estimate, not an invoice: discounts, tool fees and variable tariffs are not represented. `inputTokenCeiling` must be the provider's real enforced input ceiling, not an average prompt size or client estimate.

A budgeted key supports single-model text requests on `/v1/chat/completions`, `/v1/messages` and `/v1/responses`. Supply an explicit output limit: `max_output_tokens` for Responses and `max_tokens` for the other two. Combo, tool/multimedia and relay requests are not supported in this path; the normal chat translation and prompt-transformation pipeline is bypassed. Unbudgeted keys retain ordinary routing. See [budget inference](architecture/budget-inference.md) for scope and reconciliation details.

Before dispatch, the server atomically reserves the input ceiling plus the requested output ceiling and their estimated cost, rounding per request. A different connection may be tried with the same reservation after an explicit 401 or 429 provider rejection. Each accepted request has its own `X-Request-Id`; a fresh POST after a network failure is a new request, not an automatic replay of that admission.

A complete JSON usage report or complete streaming usage and `[DONE]` permits one reconciliation against actual usage. Missing or incomplete responses, cancellations, timeouts and ambiguous failures do not turn the reservation into certain spend; reserved capacity remains unavailable. A crash can leave an entry pending, with no automatic timeout refund. There is no operator reconciliation interface based on provider confirmation. If reported usage exceeds the configured ceilings, actual usage is recorded and subsequent requests under that policy fail with 503; an incorrect upstream ceiling cannot undo a cost already incurred.

`GET /api/keys/:id/budget` separates pending and settled tokens and micro-USD, request counts, and remaining budget. If either total limit cannot cover the reservation, admission returns 429 before provider dispatch. Total limits do not renew over time. Removing and re-enabling the policy preserves the key's existing ledger; requests while the policy is disabled do not enter it.

## TPM and concurrency details

Optional `tpmLimit` and `concurrencyLimit` belong to the complete budget object and must be positive integers. Omission or `null` disables the relevant limit.

| Condition | Response | Operator or client action |
| --- | --- | --- |
| Remaining minute capacity is insufficient | HTTP 429, `key_tpm_limit`, `Retry-After` until the next UTC minute | Wait or change policy. |
| One reservation exceeds the entire minute limit | HTTP 422, `request_exceeds_tpm_limit` | Reduce the output ceiling or raise the policy limit. |
| All concurrency slots are occupied | HTTP 429, `key_concurrency_limit`, `Retry-After: 1` | Retry according to application policy. |
| Total budget is insufficient | HTTP 429, `insufficient_key_budget` | Review the budget rather than waiting for the minute to reset. |

The fixed UTC minute is the minute when the reservation starts. A stream continuing into the next minute is not charged a second time to that next minute. Unknown usage holds the original minute's capacity; the total reservation does not disappear when the minute changes. Active slots are released on completion, error, cancellation or incomplete stream. Following a process crash, the five-minute gateway timeout plus a 30-second grace period permits slot recovery; it does not count upstream background work or refund money. The budget endpoint includes `minuteTokens`, `remainingMinuteTokens`, `minuteResetsAt`, `activeRequests` and `availableSlots`; null remaining capacity indicates an absent limit.

## Migration and recovery planning

Older keys migrate with unlimited request policies and no expiration or budget. Request quota migrations preserve the minute counter while adding longer windows. Settings JSON export includes request policies and counters but not the budget ledger. Importing older JSON without counters starts those counters from zero; JSON import is deliberately rejected when budgeted keys or a ledger exist. Use a complete SQLite image and its matching encryption material to recover accounting state.

Before a migration, verify the exact package artifact, a full backup and separately managed unit/proxy configuration. Rehearse the [restore procedure](OPERATIONS.md#restore-checklist) in an isolated environment without production provider credentials. Determine how usage and revocations after the backup will be reconciled. A downgrade to an older binary alone does not restore enforcement of policies that binary does not understand.

## Local development and regression checks

The operations scripts support a local, isolated standalone build and synthetic HTTP smoke test. Use a separate checkout and never import production provider credentials into it:

```sh
npm install --ignore-scripts --no-audit --no-fund
npm --prefix tests install --ignore-scripts --legacy-peer-deps --no-audit --no-fund
scripts/ops/check.sh
(umask 077; mkdir -p .scratch/home .scratch/data; env -i PATH="$PATH" HOME="$PWD/.scratch/home" DATA_DIR="$PWD/.scratch/data" NEXT_TELEMETRY_DISABLED=1 ENABLE_REQUEST_LOGS=false npm run build)
python3 scripts/ops/http-smoke.py
python3 scripts/ops/local-dev.py
```

The local launcher runs the built standalone server in the foreground with separate data and home directories at port `21128`. It generates local secrets under `.scratch/gateway/local-secrets.json`; protect that file and do not share it. It does not inherit the production environment. The smoke test uses a temporary home, SQLite data and a mock local SSE provider, and cleans up its own process. Rebuild and restart the local process after changes. Test results and dependency audit results are point-in-time evidence, not a substitute for a current regression run, Node compatibility check or security review.

## CLI-tool credential preservation

Several dashboard CLI-tool cards offer **Keep the key for this endpoint**. Select a key during first setup. For a model-only edit, keeping the same destination and leaving that selection in place preserves its existing key; changing the destination without explicitly selecting a key is rejected. Support varies by tool card. Codex reset removes managed TOML settings without deleting its separate session file. Before changing a Claude configuration's destination, review any independently configured key, custom authentication headers or credential provider.

## Dashboard access and SSO

Local-password access, OIDC and SAML are dashboard authentication methods; gateway API keys are separate inference credentials. Protect both independently. Dashboard sessions carry either the `admin` or `viewer` role. SSO administrators are selected by configured email or group membership. Other SSO users need an entry in the allowed emails, email domains or groups and then receive the viewer role; everyone else is refused after the identity provider returns them. Review role mappings before relying on SSO for administration. A local password recovery route is especially important when the identity provider or its configuration is unavailable.

Manage both sets of lists in **Profile > Security > Dashboard access**:

- New installations admit only SSO administrators and listed users. With empty lists nobody can sign in with SSO, so add an administrator first. ProxyRoute refuses to turn password sign-in off while no SSO administrator is configured.
- An installation where SSO was already in use before this setting existed keeps admitting everyone the identity provider authenticates. Security Center marks **SSO access** for review until you add the people who need access and choose **Only administrators and listed users**. Administrator lists keep working without changes.
- Domains match exactly: `example.com` does not include `eu.example.com`. Group names are case sensitive.
- OIDC emails and domains count only when the ID token contains `email_verified: true`. Some providers, including Microsoft Entra ID, may omit that claim; use groups from the `groups` claim instead. SAML uses the configured email attribute, never the NameID.
- Changing these rules signs everyone out. If you lose access, choose **Reset Auth Mode** in the CLI settings on the host and sign in with the password.

OIDC hosts normally require public HTTPS. `OIDC_ALLOWED_HOSTS` permits exact configured internal hosts over HTTP or HTTPS, but does not permit loopback, link-local or unspecified addresses. Configure only hosts you trust. SAML uses `/api/auth/saml/acs` as the assertion endpoint; see [proxy trust details](OPERATIONS.md#proxy-trust-details) for TLS and process-affinity requirements. Dashboard session-authenticated writes are subject to origin checks, so correct the proxy's public host and protocol headers rather than disabling security checks.

## Policy troubleshooting

| Symptom | Check |
| --- | --- |
| A new or existing key returns 401 | Confirm it is active, has not expired, and is presented correctly; avoid printing the key. |
| A restricted key cannot use a model | Check the model's allow-list entry. A combo permission does not automatically grant direct access to its members. |
| A limited request returns 503 on a fallback database | Use an available native SQLite driver instead of relying on SQL.js for atomic limited-request admission. |
| A quota returns 429 | Inspect `GET /api/keys/:id/request-quotas`, exhausted windows and `Retry-After`. |
| A budget request is rejected before reaching the provider | Check supported route and request shape, model/provider, output ceiling, total budget, TPM and concurrency. |
| A budget remains reserved after a failed stream | Inspect pending amounts; incomplete or ambiguous usage is deliberately not automatically refunded. |
| An old key works after recovery | The restored snapshot may predate revocation; close traffic and reapply the revocation before reopening. |
| Sign-in fails after restore | Check matching database, encryption material, environment secrets and service permissions. |

Keep test credentials and synthetic providers separate from production. The focused test script and HTTP smoke test are useful regression checks, but they do not replace a restore rehearsal or provider-specific validation.
