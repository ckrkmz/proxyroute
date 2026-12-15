# Live routes

`src/lib/observability/liveRoutes.js` keeps a process-local ring of request metadata and tracks lifecycle and provider attempts. `GET /api/usage/live` supplies an administrator-only server-sent event stream. The data is not a cluster-wide view: each process has its own ring. The records omit prompt and response bodies and raw API keys.

See [request correlation](request-correlation.md) and [usage analytics](usage-analytics.md) for related but distinct views.

## Event lifecycle

The stream sends an initial snapshot and batched start, update and end events, with periodic keepalives. It uses `Cache-Control: no-store` and cleans up its listener when a client disconnects. Attempts record selected provider, account and model metadata; usage tracing ends a record when accounting completes.

The ring holds up to 5,000 records for 15 minutes. Stale running records become aborted. Restarting the process loses this in-memory view; the durable usage history is a separate source. The dashboard uses `src/shared/utils/liveRoutes.js` for aggregation and presentation. Account identifiers are still sensitive even though request bodies are omitted.
