import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { recoveryEvidence } from "./recoveryEvidence.js";
import { getDashboardSessionPolicy } from "../auth/dashboardSessionPolicy.js";
import { auditRetention, logRetentionDays } from "../db/logRetention.js";
import { activeSsoType } from "../auth/activeSsoType.js";
import { SSO_RESTRICTED } from "../auth/dashboardRoles.js";
import ingress from "../../../public-ingress.cjs";
import trustedProxies from "../../../trusted-proxies.cjs";

async function privatePath(file, directory) {
  if (process.platform === "win32") return null;
  try {
    const s = await lstat(file);
    return (directory ? s.isDirectory() : s.isFile() && s.nlink === 1) &&
      !(s.mode & 0o077) && s.uid === process.getuid();
  } catch { return null; }
}

// Application updates never replace the root-owned host updater. Releases up to
// 1.1.6 installed one that keeps no restorable copy of the database.
async function updaterKeepsDatabase(file) {
  if (process.platform !== "linux") return null;
  try {
    const script = await readFile(file, "utf8");
    return script.includes("proxyroute updater") ? script.includes("--restore-rollback") : null;
  } catch { return null; }
}

// Return only enumerated states, counts and timestamps. In particular never pass through
// settings, key references, hostnames, identity claims, audit targets or raw errors.
export async function securityOverview({ db, settings, directory, transport, env = process.env, now = Date.now(), updater = "/usr/bin/update",
  proxies = trustedProxies.proxyEvidence() }) {
  const publicMode = Boolean(env.PROXYROUTE_PUBLIC_HOST);
  const keyDir = env.PROXYROUTE_PROVIDER_KEY_DIR || path.join(directory, "provider-keys");
  const ref = db.get("SELECT value FROM _meta WHERE key='providerKek'")?.value ?? "";
  const version = Number(/^([1-9][0-9]{0,8}):/.exec(ref)?.[1]) || null;
  const vault = ref.endsWith(":vault");
  const [recovery, ...modes] = await Promise.all([
    recoveryEvidence(directory, now),
    privatePath(directory, true), privatePath(path.join(directory, "db"), true),
    privatePath(path.join(directory, "db/data.sqlite"), false),
    privatePath(path.join(directory, "key-encryption-key"), false),
    privatePath(keyDir, true),
    version ? privatePath(path.join(keyDir, "v" + version + (vault ? ".vault" : ".key")), false) : null,
  ]);
  const checks = [];
  function check(name, result, advice) {
    checks.push({ name, state: result == null ? "unknown" : result ? "ok" : "review", advice });
  }
  check("Dashboard login", settings.requireLogin === true, "Require sign-in before granting administrative access.");
  check("Gateway keys", settings.requireApiKey === true, "Require a gateway key for inference.");
  check("Password MFA", settings.adminFactor ? true : settings.authMode === "sso" ? null : false,
    "Enable two-step verification for passwords. Verify SSO factors with your identity provider.");
  check("SSO access", !activeSsoType(settings) || settings.ssoAccess === SSO_RESTRICTED,
    "Anyone your identity provider authenticates can read the dashboard. Limit access under Dashboard access.");
  check("Dashboard connection", transport === "https" || transport === "loopback",
    "Use HTTPS or a private loopback connection through SSH.");
  const recent = seen => seen?.at > now - 86_400_000;
  const missingTrust = recent(proxies.untrusted);
  check("Reverse proxy", missingTrust || recent(proxies.headerless) ? false : transport === "https" ? true : null,
    missingTrust ? (proxies.untrusted.ip
      ? `Forwarding headers from ${proxies.untrusted.ip} were ignored in the last 24 hours. If this is your reverse proxy, add it to TRUSTED_PROXIES and restart. Otherwise block its access to the application port.`
      : "Forwarding headers from a public address were ignored in the last 24 hours. Block direct access to the application port. If this is your reverse proxy, find its address in the server log.")
    : recent(proxies.headerless) ? "A local reverse proxy hides the original host and client. Set the Host, X-Forwarded-For and X-Forwarded-Proto headers."
    : "Open the dashboard through its public HTTPS address to check the proxy.");
  const proxyList = env.TRUSTED_PROXIES?.trim();
  check("Trusted proxies", !proxyList || (!trustedProxies.trustsAnyone(proxyList) &&
    !trustedProxies.parseTrustedProxies(proxyList).invalid.length),
    "TRUSTED_PROXIES has an invalid or very wide entry. List only the addresses of your reverse proxies.");
  check("Direct access", trustedProxies.isLoopbackIp(env.PROXYROUTE_BIND_HOST) ? true : recent(proxies.direct) ? false : null,
    recent(proxies.direct) ? "A public address reached the application port without the reverse proxy in the last 24 hours. Close the port in the firewall or listen on 127.0.0.1."
    : "The application may listen beyond this machine. Allow only the reverse proxy to reach its port.");
  check("Public API profile", publicMode ? !ingress.publicPolicyError(settings) &&
    !!env.PROXYROUTE_PEER_TOKEN && !!env.PROXYROUTE_BIND_HOST && !env.TRUSTED_PROXIES?.trim() : null,
    publicMode ? "Check local TLS proxy and public API settings." : "Private profile. Verify exposure at the firewall or reverse proxy.");
  check("TLS verification", env.NODE_TLS_REJECT_UNAUTHORIZED !== "0", "Enable outbound certificate checks.");
  check("Private destinations", env.ALLOW_PRIVATE_PROVIDER_URLS !== "true" &&
    !env.PROXYROUTE_PRIVATE_PROVIDER_ORIGINS && !env.PROXYROUTE_PRIVATE_PROXY_ORIGINS,
    "Review private provider and proxy exceptions with your operator.");
  check("Body capture", !(Date.parse(settings.debugBodyLoggingUntil) > now), "End debug logging after diagnostics.");
  check("Service account", process.getuid ? process.getuid() !== 0 : null, "Run under a dedicated unprivileged user.");
  check("Data and key permissions", modes.includes(false) ? false : modes.includes(null) ? null : true,
    "Review ownership and permissions on data, SQLite and key storage. Check ACLs separately.");
  check("Provider key storage", version ? vault || !isInside(directory, keyDir) : null,
    "Keep versioned provider keys outside data backups. Verify independent recovery.");
  check("Host updater", await updaterKeepsDatabase(updater),
    "Refresh the host updater once so that updates keep a restorable database copy. See the installation guide.");
  const gateway = db.get(`SELECT count(*) AS total, count(CASE WHEN key_ciphertext GLOB 'v1:*:*'
    AND length(key_verifier)=64 THEN 1 END) AS complete FROM apiKeys`);
  const providers = db.get(`SELECT count(*) AS total, count(CASE WHEN json_valid(data) THEN
    CASE WHEN json_extract(data, '$.sealed') GLOB ? THEN 1 END END) AS complete FROM providerConnections`,
    ["v1:" + version + ":?*"]);
  check("Gateway encryption metadata", gateway.total ? gateway.complete === gateway.total : null,
    gateway.total ? "Review legacy or incomplete gateway key records." : "No gateway keys stored.");
  check("Provider encryption metadata", providers.total ? !!version && providers.complete === providers.total : null,
    providers.total ? "Check the provider key version and migration status." : "No provider connections stored.");
  const { unfinished, ...activity } = db.get(`SELECT
    count(CASE WHEN action IN ('login','security.reauth','session.reauth') AND result='failure' THEN 1 END) AS failures,
    count(CASE WHEN action='key.rotate' AND result='success' THEN 1 END) AS rotations,
    count(CASE WHEN action IN ('db.export','db.import') AND result='success' THEN 1 END) AS transfers,
    count(CASE WHEN result='started' AND timestamp < ? THEN 1 END) AS unfinished
    FROM auditLog WHERE timestamp BETWEEN ? AND ?`, [new Date(now - 900_000).toISOString(), new Date(now - 86400000).toISOString(), new Date(now).toISOString()]);
  check("Audit records", !unfinished,
    unfinished ? "Some operations in the last 24 hours have no recorded outcome. Filter the audit log and verify them." : "Every operation in the last 24 hours has a recorded outcome.");
  return {
    checkedAt: now, checks, activity, recovery, session: getDashboardSessionPolicy(env),
    retentionDays: logRetentionDays(settings.auditRetentionDays), auditRetentionDays: auditRetention(db).days,
    providerVersion: version, providerMode: vault ? "Vault" : "File",
    brokerConfigured: Boolean(env.PROXYROUTE_BROKER_SOCKET),
    publicMode, transport: ["https","loopback"].includes(transport) ? transport : "unknown",
  };
}

function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}
