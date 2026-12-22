import { withAudit } from "@/lib/observability/auditRoute.js";
import { audit } from "@/lib/observability/audit";
import { getApiKeyById } from "@/lib/localDb";
import { noStoreJson, requireSensitiveKeyAccess } from "@/lib/auth/sensitiveKeyAccess";

async function postHandler(request, { params }) {
  try {
    const denied = await requireSensitiveKeyAccess(request);
    if (denied) return denied;
    const { id } = await params;
    const key = await getApiKeyById(id);
    if (!key) return noStoreJson({ error: "Key not found" }, 404);
    if (!key.key) return noStoreJson({ error: "The key could not be decrypted" }, 409);
    await audit(request, "key.reveal", { target: id });
    return noStoreJson({ key: key.key, keyVersion: key.keyVersion });
  } catch {
    return noStoreJson({ error: "Failed to reveal key" }, 500);
  }
}

export const POST = withAudit("key.reveal", postHandler);
