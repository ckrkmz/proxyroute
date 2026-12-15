import codexProvider from "../providers/registry/codex.js";

// Every Codex request (inference, model catalog, usage, reset credits) must
// present the same client identity and workspace binding.
export function getCodexAccountId(providerSpecificData) {
  const id = providerSpecificData?.workspaceId || providerSpecificData?.chatgptAccountId || providerSpecificData?.accountId;
  return typeof id === "string" && id ? id : null;
}

export function codexIdentityHeaders(providerSpecificData) {
  const headers = { ...codexProvider.transport.headers };
  const accountId = getCodexAccountId(providerSpecificData);
  if (accountId) headers["ChatGPT-Account-ID"] = accountId;
  return headers;
}
