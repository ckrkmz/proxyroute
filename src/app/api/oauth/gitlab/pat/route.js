import { withProviderAudit } from "@/lib/observability/providerAudit";
import { NextResponse } from "next/server";
import { createProviderConnection } from "@/models";
import { assertProviderBaseUrl, fetchProviderUrl, providerUrlPolicyError } from "@/lib/network/providerUrlPolicy";

const GITLAB_DEFAULT_BASE = "https://gitlab.com";

/**
 * POST /api/oauth/gitlab/pat
 * Authenticate GitLab Duo with a Personal Access Token (PAT)
 */
async function postHandler(request) {
  try {
    let body;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }

    const { token, baseUrl } = body;
    if (!token?.trim()) {
      return NextResponse.json({ error: "Personal Access Token is required" }, { status: 400 });
    }

    const rawBase = typeof baseUrl === "string" ? baseUrl.trim() || GITLAB_DEFAULT_BASE : baseUrl ?? GITLAB_DEFAULT_BASE;
    await assertProviderBaseUrl(rawBase);
    const base = rawBase.replace(/\/$/, "");

    // Verify token by fetching current user
    const userRes = await fetchProviderUrl(`${base}/api/v4/user`, {
      headers: { "Private-Token": token.trim(), Accept: "application/json" },
      redirect: "manual",
    });

    if (!userRes.ok) {
      await userRes.body?.cancel().catch(() => {});
      return NextResponse.json({ error: "GitLab token verification failed", upstreamStatus: userRes.status }, { status: 401 });
    }

    const user = await userRes.json();
    const email = user.email || user.public_email || "";

    await createProviderConnection({
      provider: "gitlab",
      authType: "oauth",
      accessToken: token.trim(),
      refreshToken: null,
      expiresAt: null,
      email,
      displayName: user.name || user.username || email,
      testStatus: "active",
      providerSpecificData: {
        username: user.username || "",
        email,
        name: user.name || "",
        baseUrl: base,
        authKind: "personal_access_token",
      },
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    const blocked = providerUrlPolicyError(error);
    if (blocked) return NextResponse.json({ error: blocked }, { status: 400 });
    return NextResponse.json({ error: "GitLab token verification failed" }, { status: 500 });
  }
}

export const POST = withProviderAudit(postHandler);
