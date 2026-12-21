const positiveSeconds = (value, fallback, min, max) => {
  if (!/^\d+$/.test(value ?? "")) return fallback;
  const seconds = Number(value);
  return Number.isSafeInteger(seconds) && seconds >= min && seconds <= max ? seconds : fallback;
};

// Safe for a security settings response: this exposes no session or credential material.
export function getDashboardSessionPolicy(env = process.env) {
  const absoluteSeconds = positiveSeconds(env.DASHBOARD_SESSION_ABSOLUTE_SECONDS, 86400, 60, 604800);
  const idleSeconds = Math.min(absoluteSeconds,
    positiveSeconds(env.DASHBOARD_SESSION_IDLE_SECONDS, 1800, 30, 604800));
  const reauthSeconds = Math.min(absoluteSeconds, idleSeconds,
    positiveSeconds(env.DASHBOARD_SESSION_REAUTH_SECONDS, 300, 15, 900));
  return { absoluteSeconds, idleSeconds, reauthSeconds };
}
