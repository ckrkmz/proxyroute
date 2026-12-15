import { NextResponse } from "next/server";
import { getProviderConnectionById } from "@/models";
import { listConnectionModels, withModelCapabilities } from "@/lib/modelDiscovery/listConnectionModels.js";

export async function GET(request, { params }) {
  let connection;
  try {
    const { id } = await params;
    connection = await getProviderConnectionById(id);
    if (!connection) return NextResponse.json({ error: "Connection not found" }, { status: 404 });

    const { models, warning, error, status } = await listConnectionModels(connection);
    if (error) return NextResponse.json({ error }, { status: status || 500 });

    return NextResponse.json({
      provider: connection.provider,
      connectionId: connection.id,
      models: withModelCapabilities(connection.provider, models),
      ...(warning ? { warning } : {}),
    });
  } catch {
    console.warn("[provider models]", connection?.provider, 500);
    return NextResponse.json({ error: "Failed to fetch models" }, { status: 500 });
  }
}
