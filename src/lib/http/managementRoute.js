import { randomUUID } from "node:crypto";
import { InputError } from "./requestValidation.js";

export const managementJson = (body, status = 200) => Response.json(body, { status });
export const managementError = (message, status) => managementJson({ error: message }, status);

export function withManagementRoute(route, handler, { failureMessage = "Internal server error" } = {}) {
  return async (request, context) => {
    const requestId = randomUUID();
    // Use run inside a handler when it needs the safe result before recording an audit event.
    const run = async operation => {
      try {
        const response = await operation();
        if (response instanceof Response) return response;
      } catch (error) {
        if (error instanceof InputError) return managementError(error.message, error.status);
      }
      return managementError(failureMessage, 500);
    };
    const warn = event => console.warn("[management-api]", { route, requestId, event });
    const response = await run(() => handler(request, { requestId, run, warn }, context));
    if (response.status >= 500) {
      console.error("[management-api]", { route, requestId, status: response.status });
    }
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "no-store");
    headers.set("X-Request-Id", requestId);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  };
}
