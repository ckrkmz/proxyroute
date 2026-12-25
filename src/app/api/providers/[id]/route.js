import { MaskedSecretError } from "@/lib/secretMasking.js";
import { BROKER_BINDING_ERROR, isBrokerKey, validBrokerConnection } from "open-sse/utils/credentialBroker.js";
import { withProviderAudit } from "@/lib/observability/providerAudit";
import { validWeight } from "@/shared/constants/accountRouting";
import { NextResponse } from "next/server";
import {
  getProviderConnectionById,
  getProxyPoolById,
  updateProviderConnection,
  deleteProviderConnection,
} from "@/models";
import { mergeProviderSpecificData, toProviderConnectionResponse, usesAwsCredentialForm } from "@/lib/providerConnectionResponse";
import { assertConnectionProviderUrls, providerUrlPolicyError, resolveProxyTarget } from "@/lib/network/providerUrlPolicy";

function normalizeProxyConfig(body, current) {
  const fields = {};
  if (Object.hasOwn(body, "connectionProxyEnabled")) fields.connectionProxyEnabled = body.connectionProxyEnabled === true;
  for (const key of ["connectionProxyUrl", "connectionNoProxy"]) {
    if (Object.hasOwn(body, key)) fields[key] = typeof body[key] === "string" ? body[key].trim() : "";
  }
  const { connectionProxyEnabled, connectionProxyUrl } = { ...current, ...fields };
  if (Object.keys(fields).length && connectionProxyEnabled && !connectionProxyUrl) {
    return { error: "Connection proxy URL is required when connection proxy is enabled" };
  }
  return { fields };
}

async function normalizeProxyPoolUpdate(proxyPoolIdInput) {
  if (proxyPoolIdInput === undefined) {
    return { hasProxyPoolField: false, proxyPoolId: null };
  }

  if (proxyPoolIdInput === null || proxyPoolIdInput === "" || proxyPoolIdInput === "__none__") {
    return { hasProxyPoolField: true, proxyPoolId: null };
  }

  const proxyPoolId = String(proxyPoolIdInput).trim();
  if (!proxyPoolId) {
    return { hasProxyPoolField: true, proxyPoolId: null };
  }

  const proxyPool = await getProxyPoolById(proxyPoolId);
  if (!proxyPool) {
    return { hasProxyPoolField: true, error: "Proxy pool not found" };
  }

  return { hasProxyPoolField: true, proxyPoolId };
}

function shouldMergeProviderSpecificData(existing, incoming, hasLegacyProxy, hasProxyPoolField) {
  return existing !== undefined || incoming !== undefined || hasLegacyProxy || hasProxyPoolField;
}

// GET /api/providers/[id] - Get single connection
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const connection = await getProviderConnectionById(id);

    if (!connection) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    return NextResponse.json({ connection: toProviderConnectionResponse(connection) });
  } catch (error) {
    console.log("Error fetching connection:", error);
    return NextResponse.json({ error: "Failed to fetch connection" }, { status: 500 });
  }
}

// PUT /api/providers/[id] - Update connection
async function putHandler(request, { params }) {
  try {
    const { id } = await params;
    const body = await request.json();
    if (body.weight !== undefined && !validWeight(body.weight)) {
      return NextResponse.json({ error: "Weight must be an integer from 1 to 100" }, { status: 400 });
    }
    const {
      name,
      priority,
      globalPriority,
      defaultModel,
      isActive,
      apiKey,
      testStatus,
      lastError,
      lastErrorAt,
      providerSpecificData
    } = body;

    const existing = await getProviderConnectionById(id);
    if (!existing) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    if (body.daybreakBlue !== undefined && (typeof body.daybreakBlue !== "boolean" || existing.provider !== "codex")) {
      return NextResponse.json({ error: "daybreakBlue must be true or false on a Codex account" }, { status: 400 });
    }

    const proxyConfig = normalizeProxyConfig(body, { ...existing.providerSpecificData, ...providerSpecificData });
    if (proxyConfig.error) {
      return NextResponse.json({ error: proxyConfig.error }, { status: 400 });
    }

    const proxyPoolResult = await normalizeProxyPoolUpdate(body.proxyPoolId);
    if (proxyPoolResult.error) {
      return NextResponse.json({ error: proxyPoolResult.error }, { status: 400 });
    }

    const updateData = {};
    if (name !== undefined) updateData.name = name;
    if (body.weight !== undefined) updateData.weight = body.weight;
    // Kept outside providerSpecificData, which a new Codex sign-in replaces.
    if (body.daybreakBlue !== undefined) updateData.daybreakBlue = body.daybreakBlue;
    if (priority !== undefined) updateData.priority = priority;
    if (globalPriority !== undefined) updateData.globalPriority = globalPriority;
    if (defaultModel !== undefined) updateData.defaultModel = defaultModel;
    if (isActive !== undefined) updateData.isActive = isActive;
    if (apiKey && existing.authType === "apikey") {
      if (typeof apiKey !== "string" || apiKey.trim() === "***") throw new MaskedSecretError("Enter a new API key");
      updateData.apiKey = apiKey;
    }
    if (testStatus !== undefined) updateData.testStatus = testStatus;
    if (lastError !== undefined) updateData.lastError = lastError;
    if (lastErrorAt !== undefined) updateData.lastErrorAt = lastErrorAt;

    if (
      shouldMergeProviderSpecificData(
        existing.providerSpecificData,
        providerSpecificData,
        Object.keys(proxyConfig.fields).length > 0,
        proxyPoolResult.hasProxyPoolField
      )
    ) {
      const incomingProviderSpecificData = { ...providerSpecificData, ...proxyConfig.fields };
      const isAwsCredential = usesAwsCredentialForm(existing.provider);
      // The edit form cannot read the stored token back. An empty password field means
      // keep the saved credential; null explicitly removes it.
      if (isAwsCredential && incomingProviderSpecificData.sessionToken === "") {
        delete incomingProviderSpecificData.sessionToken;
      }
      updateData.providerSpecificData = mergeProviderSpecificData(
        existing.providerSpecificData, incomingProviderSpecificData
      );
      await assertConnectionProviderUrls(existing.provider, updateData.providerSpecificData);
      if (updateData.providerSpecificData.connectionProxyEnabled) {
        await resolveProxyTarget(updateData.providerSpecificData.connectionProxyUrl, { requireResolution: false });
      }
      if (isAwsCredential && incomingProviderSpecificData.sessionToken === null) {
        delete updateData.providerSpecificData.sessionToken;
      }

      if (proxyPoolResult.hasProxyPoolField) {
        if (proxyPoolResult.proxyPoolId === null) {
          delete updateData.providerSpecificData.proxyPoolId;
        } else {
          updateData.providerSpecificData.proxyPoolId = proxyPoolResult.proxyPoolId;
        }
      }
    }

    const reference = updateData.apiKey ?? existing.apiKey;
    const oldData = existing.providerSpecificData;
    const nextData = updateData.providerSpecificData ?? oldData;
    const editsBinding = updateData.apiKey !== undefined || nextData?.baseUrl !== oldData?.baseUrl ||
      nextData?.apiType !== oldData?.apiType || isActive === true;
    if ((isBrokerKey(apiKey) && existing.authType !== "apikey") ||
        (editsBinding && isBrokerKey(reference) && (existing.authType !== "apikey" ||
        !validBrokerConnection(reference, nextData, existing.provider)))) {
      return NextResponse.json({ error: BROKER_BINDING_ERROR }, { status: 400 });
    }
    const updated = await updateProviderConnection(id, updateData);

    return NextResponse.json({ connection: toProviderConnectionResponse(updated) });
  } catch (error) {
    if (error instanceof MaskedSecretError) return NextResponse.json({ error: error.message }, { status: 400 });
    const blocked = providerUrlPolicyError(error);
    if (blocked) return NextResponse.json({ error: blocked }, { status: 400 });
    console.log("Error updating connection:", error);
    return NextResponse.json({ error: "Failed to update connection" }, { status: 500 });
  }
}

// DELETE /api/providers/[id] - Delete connection
async function deleteHandler(request, { params }) {
  try {
    const { id } = await params;

    const deleted = await deleteProviderConnection(id);
    if (!deleted) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    return NextResponse.json({ message: "Connection deleted successfully" });
  } catch (error) {
    console.log("Error deleting connection:", error);
    return NextResponse.json({ error: "Failed to delete connection" }, { status: 500 });
  }
}

export const PUT = withProviderAudit(putHandler);
export const DELETE = withProviderAudit(deleteHandler);
