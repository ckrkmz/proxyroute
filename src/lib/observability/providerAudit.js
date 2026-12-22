import { AsyncLocalStorage } from "node:async_hooks";
import { auditActor, auditRow } from "./audit.js";
import { streamAuditEntry } from "./auditStream.js";
import { writeAuditEntry } from "../db/repos/auditRepo.js";

// Scope user-initiated connection changes (including OAuth callbacks/imports).
// Health probes and background token refreshes must not masquerade as admin edits.
const context = new AsyncLocalStorage();
export const withProviderAudit = handler => (request, ...args) =>
  context.run({ request }, () => handler(request, ...args));

/**
 * Prepare to record connection changes made by the current request.
 * Call write() inside the transaction that changes the connection, so neither is saved
 * without the other, and committed() after it.
 */
export async function connectionAudit() {
  const ctx = context.getStore();
  if (!ctx) return { write() {}, committed() {} };
  ctx.identity ??= auditActor(ctx.request);
  const base = await auditRow(ctx.request, "provider.update", { identity: await ctx.identity });
  const rows = [];
  return {
    write(db, action, target) {
      const row = { ...base, timestamp: new Date().toISOString(), action: "provider." + action, target };
      writeAuditEntry(db, row);
      rows.push(row);
    },
    committed() { rows.forEach(streamAuditEntry); },
  };
}
