import { readUpdateStatus } from "../releaseUpdate.js";
import { FatalStartupError } from "./fatalStartupError.js";
import { finishKeyCleanup } from "./migrations/006-encrypted-gateway-keys.js";
import pkg from "../../../package.json" with { type: "json" };

// The installed updater rolls back only the binary. Keep the existing schema
// visible to other connections until that updater accepts the real health check.
// SQLite discards the uncommitted WAL on SIGTERM, crash or forced shutdown.
export function beginUpgradeHandoff(db, current) {
  if (![16, 17, 18].includes(current) || process.env.NODE_ENV !== "production") return false;
  const update = readUpdateStatus();
  if (update?.state !== "installing" || update.version !== pkg.version) return false;
  if (db.driver === "sql.js") throw new FatalStartupError("Managed updates require native SQLite");
  db.exec("PRAGMA synchronous=FULL");
  db.exec("BEGIN IMMEDIATE");
  globalThis.__proxyRouteHandoff = { db, started: Date.now() };
  return true;
}

export function afterUpgradeCommit(db, callback) {
  const pending = globalThis.__proxyRouteHandoff;
  if (pending?.db === db) pending.onCommit = callback;
  else callback();
}

export function cancelUpgradeHandoff(db) {
  const pending = globalThis.__proxyRouteHandoff;
  if (pending?.db !== db) return;
  clearTimeout(pending.timer);
  // Keep traffic and late startup calls blocked until the process shuts down.
  globalThis.__proxyRouteHandoff = { cancelled: true };
  try { db.exec("ROLLBACK"); } catch { /* committed cleanup will resume on restart */ }
}

// Called from instrumentation. Do not await in register(): Next must serve
// the updater's health probe while application traffic and jobs are paused.
export function finishUpgradeHandoff(startJobs) {
  const pending = globalThis.__proxyRouteHandoff;
  if (!pending) return startJobs();
  if (pending.cancelled || pending.timer) return;
  const { db, started } = pending;
  const poll = () => {
    try {
      const update = readUpdateStatus();
      if (update?.version === pkg.version && update.state === "done") {
        db.exec("COMMIT");
        db.exec("PRAGMA synchronous=NORMAL");
        finishKeyCleanup(db);
        pending.onCommit?.();
        delete globalThis.__proxyRouteHandoff;
        startJobs().catch(() => {
          console.error("[startup] Post-upgrade service initialization failed");
          process.exit(1);
        });
        return;
      }
      if (update?.state !== "installing" || update.version !== pkg.version || Date.now() - started > 180_000) {
        throw new Error("Update not confirmed");
      }
      pending.timer = setTimeout(poll, 100);
    } catch {
      cancelUpgradeHandoff(db);
      try { db.close(); }
      finally {
        console.error("[startup] Upgrade handoff failed; inspect updater status before restarting");
        process.exit(1);
      }
    }
  };
  poll();
}
