# Budgeted inference

Budget enforcement uses the admission and ledger repositories in `src/lib/db/repos/keyAdmission.js` and `src/lib/db/repos/budgetLedger.js`, together with `src/sse/handlers/budgetInference.js`. Budgeted inference is restricted to supported text chat, Messages and Responses request shapes. The handler reserves against model limits and pricing before provider execution and reconciles against provider-reported usage when available.

Missing or incomplete usage can leave a reservation charged rather than inventing usage. Budgeted execution has stricter constraints than general inference; unsupported request shapes and routes must not be assumed to work with a budgeted key. See [administration](ADMINISTRATION.md) for administration and [routing](routing.md) for the general request path.

## Supported routes

| Request | Requirements |
| --- | --- |
| `POST /v1/chat/completions` | Text chat with an explicit positive `max_tokens` |
| `POST /v1/messages` | Text messages with explicit positive `max_tokens` |
| `POST /v1/responses` | Text or message input with explicit positive `max_output_tokens` |
| `GET /v1/models` | Subject to the key's discovery permissions; no inference reservation |

The corresponding `/api/v1/` routes are supported. Budgeted keys are not a general authorization for embeddings, image, audio, video, search, fetch or token-counting inference routes. Tool and multimedia requests, combo expansion and relay are outside the supported budgeted text contract. Messages and Responses are client formats, not separate pricing sources. See `src/shared/utils/keyBudget.js` and `src/sse/services/budgetFormats.js`.

## Admission and settlement

- The budget is tied to a configured provider and model. The request must satisfy the text-format and output-limit contract.
- Admission reserves against the configured input token ceiling and requested output ceiling using the dated rate. It does not rely on an estimated character count as a hard ceiling.
- Native SQLite admission coordinates policy, balance, request windows, token throughput and concurrency. A denied request does not consume an accepted-request slot.
- Valid upstream usage is used to reconcile once. An interrupted or unconfirmed stream may remain charged at its reservation rather than receiving an unearned refund.
- Retry is deliberately narrow: a clearly rejected pre-generation 401 or 429 can move to another eligible connection under the same reservation. Transport errors and partial streams cannot safely be replayed.

Relevant regression coverage includes `tests/unit/budget-inference-routes.test.js` and `tests/unit/budget-reservations.test.js`. Run the project's test command against these files when modifying this contract; historical passing counts are not a guarantee for the present checkout.

## Status and troubleshooting

Insufficient available budget and a full request window return 429. Invalid or expired credentials are an authentication problem, not evidence that a larger budget is needed. A model outside the configured budget cannot be made eligible merely by increasing its output limit. If a request is rejected, inspect the server response and the key's model, format, account and limit configuration without exposing the key itself.

The reserve-and-reconcile path uses the server request ID and the original tariff snapshot. A successful provider-reported usage record can settle the reservation and associate its exact budget cost with usage history. If the provider does not supply valid final usage or the stream is interrupted, the reserved amount remains the conservative accounting basis. Released concurrency capacity and a refunded balance are different outcomes.
