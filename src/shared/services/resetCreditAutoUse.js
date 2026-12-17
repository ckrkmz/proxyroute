// Spends a Codex/Claude limit-reset credit shortly before it would expire unused (opt-in).
import "open-sse/index.js";

import { getAdapter } from "@/lib/db/driver.js";
import { claimReset, settleReset, SAME_CREDIT_MS } from "@/lib/db/repos/resetClaims.js";
import { createHash } from "node:crypto";
import { getSettings, getProviderConnections, updateProviderConnection } from "@/lib/db/index.js";
import { getClaudeUsage, consumeClaudeResetGrant } from "open-sse/services/usage/claude.js";
import { getCodexRateLimitResetCredits, consumeCodexRateLimitResetCredit } from "open-sse/services/usage/codex.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { refreshAndUpdateCredentials } from "@/app/api/usage/[connectionId]/route.js";
import { audit } from "@/lib/observability/audit";
import {
  RESET_CREDIT_AUTO_USE_KEY,
  hasAnyAutoUseEnabled,
  isAutoUseEnabled,
  normalizeAutoUseConfig,
  supportsResetCredits,
} from "@/shared/services/resetCreditAutoUseConfig";

const TICK_MS = 60_000;
const DISCOVERY_MS = 30 * 60_000;   // how often to look for newly granted credits
const RETRY_MS = 5 * 60_000;        // longest wait after repeated failed reads
const ACCOUNT_TIMEOUT_MS = 45_000;  // below TICK_MS, so stuck accounts never delay the next tick
const KEEP_ATTEMPT_MS = 24 * 60 * 60_000; // how long after its expiry a credit's attempt is remembered
// Replies that prove nothing was spent. Anything else (409 in progress, 5xx, unknown codes) may
// hide a spend, so it keeps the request id.
const CODEX_REFUSALS = new Set(["no_credit", "nothing_to_reset"]);
const KNOWN_CODES = new Set([...CODEX_REFUSALS, "reset", "already_redeemed"]);

export const handlers = {
  codex: {
    async listCredits(accessToken, proxyOptions, connection) {
      const { unreadable, credits } = await getCodexRateLimitResetCredits(accessToken, proxyOptions, connection.providerSpecificData);
      if (unreadable) throw Object.assign(new Error("Codex reset credits reply was unreadable"), { code: "UNREADABLE_REPLY" });
      return credits.filter((credit) => credit.status === "available").map(({ expiresAt }) => ({ expiresAt }));
    },
    async consume(accessToken, _credit, requestId, proxyOptions, connection, beforeSpend) {
      if (!(await beforeSpend())) return { ok: false, aborted: true };
      const result = await consumeCodexRateLimitResetCredit(accessToken, requestId, proxyOptions, connection.providerSpecificData);
      // "already_redeemed": an earlier attempt with this request id went through.
      const answered = result.status >= 200 && result.status < 300;
      return {
        // An error status proves nothing, whatever its body says.
        ok: result.ok || (answered && result.code === "already_redeemed"),
        refused: answered && CODEX_REFUSALS.has(result.code),
        code: result.code,
        status: result.status,
      };
    },
  },
  claude: {
    async listCredits(accessToken, proxyOptions) {
      const usage = await getClaudeUsage(accessToken, proxyOptions, { force: true, ignoreCooldown: true });
      // null = account has no grants; undefined = the read fell back or failed.
      if (usage?.resetCredits === undefined) throw Object.assign(new Error("Claude reset grants are unavailable right now"), { code: "GRANTS_UNAVAILABLE" });
      return (usage.resetCredits?.grants || [])
        .filter((grant) => grant.endsAt && grant.resetsLeft > 0 && !grant.paused && !(Date.parse(grant.startsAt) > Date.now()))
        .map((grant) => ({ expiresAt: grant.endsAt, grantId: grant.id }));
    },
    async consume(accessToken, credit, requestId, proxyOptions, _connection, beforeSpend) {
      const result = await consumeClaudeResetGrant(accessToken, credit.grantId, proxyOptions, requestId, beforeSpend);
      if (result.aborted) return result;
      // Claude's refusal codes are undocumented, so no reply is trusted as proof that nothing was spent.
      return { ok: result.ok, refused: false, code: result.reason || result.result, status: result.status };
    },
  },
};

// Survive Next.js hot reload and keep one scheduler per server process.
const g = (global.__resetCreditAutoUse ??= { interval: null, running: false, accounts: {} });

// Upstream text can carry credentials: only known codes and HTTP statuses are stored, shown or logged.
function toSafeCode(code, status) {
  if (KNOWN_CODES.has(code)) return code;
  return Number.isInteger(status) ? `http_${status}` : "unknown_response";
}

// Same rule for exceptions: an HTTP status or a constant-style code (ECONNRESET), never the message.
function describeError(error) {
  if (Number.isInteger(error?.status)) return `http_${error.status}`;
  return /^[A-Z][A-Z_]{2,39}$/.test(error?.code || "") ? error.code : "request_failed";
}

function buildProxyOptions(cfg) {
  return {
    connectionProxyEnabled: cfg.connectionProxyEnabled === true,
    connectionProxyUrl: cfg.connectionProxyUrl || "",
    connectionNoProxy: cfg.connectionNoProxy || "",
    vercelRelayUrl: cfg.vercelRelayUrl || "",
    ...(cfg.relaySecret != null && { relaySecret: cfg.relaySecret }),
    strictProxy: false,
    // The spending request is never resent on its own: a retry must pass beforeSpend again.
    singleAttempt: true,
  };
}

// A credit is identified by the expiry first seen for it; later reads only have to come close.
function isSameCredit(key, expiresMs) {
  return Math.abs(Date.parse(key) - expiresMs) <= SAME_CREDIT_MS; // false for a missing key
}

// Same credit + same refusal count => same id, so a retry after a lost response cannot
// spend a second credit, even across restarts.
function buildRequestId(connectionId, creditKey, refusals) {
  const hex = createHash("sha256").update(`${connectionId}|${creditKey}|${refusals}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("timed out"), { code: "TIMED_OUT" })), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function processConnection(conn, leadMs, deps, account, state, isCurrent) {
  // Outlive state.accounts and the account timeout: a late reply must still see newer results.
  const attemptsById = (state.attempts ??= {});

  const proxyOptions = buildProxyOptions(await deps.resolveConnectionProxyConfig(conn.providerSpecificData));
  const handler = deps.handlers[conn.provider];
  let connection = conn;
  if (conn.authType === "oauth") {
    ({ connection } = await deps.refreshAndUpdateCredentials(conn, false, proxyOptions));
  }

  // Always decide on a fresh list: the credit may have been used by hand or elsewhere.
  const now = deps.now();
  const listed = (await handler.listCredits(connection.accessToken, proxyOptions, connection))
    .map((credit) => {
      const expiresMs = Date.parse(credit.expiresAt);
      // Rebuilt, not passed through: upstream text must not reach storage, logs or the API.
      return { ...credit, expiresMs, expiresAt: Number.isNaN(expiresMs) ? null : new Date(expiresMs).toISOString() };
    });
  // Timed out meanwhile: a newer attempt may know more, so this one must neither plan nor spend.
  if (!isCurrent()) return;
  const credits = listed
    .filter((credit) => credit.expiresMs > now)
    .sort((a, b) => a.expiresMs - b.expiresMs);

  // One { key, refusals, used } per credit, so a late result can only change its own credit's record.
  const attempts = (attemptsById[conn.id] ??= structuredClone(connection.autoResetCredit?.attempts || []));
  const isUsed = (expiresMs) => attempts.some(({ key, used }) => used && isSameCredit(key, expiresMs));
  // One reset per expiry time: a second one minutes later would refill nothing.
  const next = credits.find((credit) => !isUsed(credit.expiresMs));
  account.nextExpiresAt = next?.expiresAt || null;
  // A credit without a readable expiry may be about to expire: look again soon.
  const unclear = listed.some((credit) => Number.isNaN(credit.expiresMs));
  account.nextCheckAt = now + (unclear ? Math.min(RETRY_MS, leadMs / 2) : DISCOVERY_MS);
  // A credit seen earlier but missing now was used, or this reply is incomplete: keep looking inside
  // its window. Spending still needs a list that shows it.
  const seen = account.known
    .filter((ms) => !credits.some((credit) => isSameCredit(credit.expiresAt, ms)));
  account.known = [...new Set([...credits.map((credit) => credit.expiresMs), ...seen])].filter((ms) => ms > now && !isUsed(ms));
  account.nextCheckAt = Math.min(account.nextCheckAt, ...account.known.map((ms) => ms - leadMs));
  if (!next || now < next.expiresMs - leadMs) return;

  let attempt = attempts.find(({ key }) => isSameCredit(key, next.expiresMs));
  if (!attempt) {
    attempt = { key: next.expiresAt, refusals: 0, used: false };
    attempts.push(attempt);
  }
  const save = (result) => {
    const recent = attempts.filter(({ key }) => Date.parse(key) > now - KEEP_ATTEMPT_MS);
    return deps.updateProviderConnection(connection.id, {
      autoResetCredit: { ...connection.autoResetCredit, ...result, attempts: structuredClone(recent) },
    });
  };

  account.nextCheckAt = 0; // still inside the window: look again on the next tick
  // Lookups can be slow. Asked right before the spending request: honor a switch-off, a deactivated
  // account, a shorter lead, an expiry or another attempt's success that happened meanwhile.
  const db = await deps.getAdapter();
  let claim;
  const beforeSpend = async () => {
    const active = (await deps.getProviderConnections({ isActive: true })).some(({ id }) => id === conn.id);
    // Read last, so a switch-off during the account lookup still counts.
    const config = normalizeAutoUseConfig((await deps.getSettings())?.[RESET_CREDIT_AUTO_USE_KEY]);
    const current = deps.now();
    if (claim || !isCurrent() || !active || !isAutoUseEnabled(config, conn.id) || attempt.used ||
        current >= next.expiresMs || current < next.expiresMs - config.leadMinutes * 60_000) return false;
    claim = claimReset(db, conn, next, requestId, deps.now);
    return !!claim;
  };

  // Only the durable claim authorizes a spend. The account summary is informational.
  const requestId = buildRequestId(connection.id, attempt.key, attempt.refusals);

  let result;
  try {
    result = await handler.consume(connection.accessToken, next, requestId, proxyOptions, connection, beforeSpend);
  } catch (error) {
    console.warn(`[AutoReset] ${conn.provider}:${conn.id}: ${describeError(error)}`);
    result = { ok: false, failed: true };
  }
  if (claim && !settleReset(db, claim, result)) return;
  if (result.aborted) return;
  if (result.ok) attempt.used = true;
  else if (attempt.used) return; // an overlapping attempt already succeeded
  // Only a definite refusal may use a fresh id.
  else if (claim && result.refused) attempt.refusals += 1;

  const message = result.failed ? "request_failed" : toSafeCode(result.code, result.status);
  await save({ at: new Date(deps.now()).toISOString(), ok: result.ok, expiresAt: next.expiresAt, message });
  await deps.audit(null, "reset-credit.auto-use", {
    identity: { actor: "scheduler", actorRole: "system" },
    target: connection.id,
    result: result.ok ? "success" : "failure",
  });
  if (result.ok) console.log(`[AutoReset] ${conn.provider}:${conn.id}: reset credit used before expiry ${next.expiresAt}`);
  else console.warn(`[AutoReset] ${conn.provider}:${conn.id}: reset not applied: ${message}`);
}

function createDefaultDeps() {
  return {
    now: Date.now,
    getAdapter,
    handlers,
    getSettings,
    getProviderConnections,
    updateProviderConnection,
    resolveConnectionProxyConfig,
    refreshAndUpdateCredentials,
    audit,
  };
}

export async function runResetCreditAutoUseTick(deps = createDefaultDeps(), state = g) {
  if (state.running) return;
  state.running = true;
  try {
    const config = normalizeAutoUseConfig((await deps.getSettings())?.[RESET_CREDIT_AUTO_USE_KEY]);
    const leadMs = config.leadMinutes * 60_000;
    // A changed lead time invalidates every planned check.
    if (state.leadMs !== leadMs) {
      state.leadMs = leadMs;
      for (const account of Object.values(state.accounts)) account.nextCheckAt = 0;
    }

    const connections = await deps.getProviderConnections({ isActive: true });
    const targets = connections.filter((conn) => supportsResetCredits(conn) && isAutoUseEnabled(config, conn.id));
    const targetIds = new Set(targets.map((conn) => conn.id));
    for (const id of Object.keys(state.accounts)) if (!targetIds.has(id)) delete state.accounts[id];

    // All at once: with a queue, a few stuck accounts could hold a healthy one past its expiry.
    const due = targets.filter((conn) => !(state.accounts[conn.id]?.nextCheckAt > deps.now()));
    await Promise.all(due.map(async (conn) => {
      const account = (state.accounts[conn.id] ??= {
        nextCheckAt: 0,
        nextExpiresAt: null,
        // After a restart, unfinished attempts are known before the first read, which may fail.
        known: (conn.autoResetCredit?.attempts || []).filter(({ used }) => !used).map(({ key }) => Date.parse(key)),
      });
      // The timeout does not stop the work behind it, so it revokes that attempt's right to spend.
      let current = true;
      try {
        await withTimeout(processConnection(conn, leadMs, deps, account, state, () => current), ACCOUNT_TIMEOUT_MS);
        account.failures = 0;
      } catch (error) {
        current = false;
        // Never back off past the start of a known expiry window. An unknown credit may be about to
        // expire: retry on the next tick first, then often enough to land inside any window.
        account.failures = (account.failures || 0) + 1;
        const retryAt = deps.now() + (account.failures === 1 ? 0 : Math.min(RETRY_MS, leadMs / 2));
        account.nextCheckAt = Math.min(retryAt, ...account.known.filter((ms) => ms > deps.now()).map((ms) => ms - leadMs));
        console.warn(`[AutoReset] ${conn.provider}:${conn.id}: ${describeError(error)}`);
      }
    }));
  } catch (error) {
    console.warn("[AutoReset] tick error:", describeError(error));
  } finally {
    state.running = false;
  }
}

export function getAutoUseNextExpiry(connectionId) {
  return g.accounts[connectionId]?.nextExpiresAt || null;
}

export function configureResetCreditAutoUse(settings, { immediate = true } = {}) {
  if (!hasAnyAutoUseEnabled(settings)) {
    if (g.interval) clearInterval(g.interval);
    g.interval = null;
    g.accounts = {};
    return;
  }
  if (immediate) runResetCreditAutoUseTick().catch(() => {});
  if (g.interval) return;
  g.interval = setInterval(() => { runResetCreditAutoUseTick().catch(() => {}); }, TICK_MS);
  g.interval.unref?.();
  console.log("[AutoReset] scheduler started");
}
