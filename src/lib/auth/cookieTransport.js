export function shouldUseSecureCookie(request) {
  return process.env.AUTH_COOKIE_SECURE === "true" ||
    request?.headers?.get?.("x-forwarded-proto") === "https" ||
    request?.url?.startsWith("https://") === true;
}
