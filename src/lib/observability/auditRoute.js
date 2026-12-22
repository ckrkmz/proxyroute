import { audit, beginAudit, finishAudit } from "./audit.js";

const unavailable = () => Response.json(
  { error: "The audit log is unavailable, so this change was not applied. Check disk space and database access.", code: "audit_unavailable" },
  { status: 503, headers: { "Cache-Control": "no-store" } });

/**
 * Record an administrative operation before it runs, then store its outcome.
 * If the entry cannot be written the handler never runs.
 * `required: false` is only for actions that reduce exposure (sign out, stop a tunnel):
 * a full disk must not keep them from working.
 * An audit() call inside the handler replaces the default action with a more specific one.
 */
export function withAudit(action, handler, { target, required = true } = {}) {
  return async (request, ...args) => {
    // Dynamic routes name the changed record in the path.
    const params = await args[0]?.params;
    const subject = target ?? params?.id ?? params?.connectionId;
    let entry;
    try { entry = await beginAudit(request, action, { target: subject }); }
    catch {
      console.warn("[audit] Event could not be recorded:", action);
      if (required) return unavailable();
    }
    let result = "failure";
    try {
      const response = await handler(request, ...args);
      if (response.status < 400) result = "success";
      return response;
    } finally {
      if (entry) await finishAudit(entry, request, result);
      else await audit(request, action, { target: subject, result });
    }
  };
}
