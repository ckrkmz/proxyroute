export function activeSsoType(settings) {
  const { authMode, ssoType } = settings;
  if (!["sso", "saml", "oidc", "both"].includes(authMode)) return null;
  const type = ssoType || (authMode === "saml" ? "saml" : "oidc");
  return type === "saml" || type === "oidc" ? type : null;
}
