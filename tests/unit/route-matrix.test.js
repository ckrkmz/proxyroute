import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { proxy } from "../../src/dashboardGuard.js";
import { routeMatrix } from "../../src/lib/authz/routeMatrix.js";
import { auditExemptions } from "../../src/lib/authz/auditExemptions.js";
import { declaredMethods, discoverRouteOperations } from "../../src/lib/authz/routeInventory.mjs";

const fixture = vi.hoisted(() => ({
  settings: vi.fn(),
  cli: "fixture-cli",
  key: "fixture-gateway-key",
  peer: "fixture-peer",
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: fixture.settings,
  validateApiKey: async key => key === fixture.key,
  admitApiKey: async key => ({ status: key === fixture.key ? 200 : 401 }),
}));
vi.mock("@/shared/utils/machineId", () => ({
  getConsistentMachineId: async () => fixture.cli,
}));
vi.mock("@/lib/auth/dashboardPassword", () => ({
  PASSWORD_SETUP_API: "/api/auth/change-password",
  PASSWORD_SETUP_PAGE: "/dashboard/profile/password",
}));
vi.mock("@/lib/auth/dashboardSession", () => ({
  getDashboardAuthSession: async token => {
    if (token === "initial") return { role: "admin", mustChangePassword: true };
    return ["admin", "viewer"].includes(token) ? { role: token } : null;
  },
}));

const root = fileURLToPath(new URL("../../", import.meta.url));
const baseline = { requireLogin: true, baseUrl: "https://router.example.test" };

// Outcomes at Proxy, before any handler checks the body, session or key again.
const callers = ["anonymous", "viewer", "admin", "cli", "optionalAnonymous", "localAdmin", "gatewayKey"];
const admission = {
  public:                   [200, 200, 200, 200, 200, 200, 200],
  "viewer-read":            [401, 200, 200, 200, 200, 200, 401],
  "viewer-key-summary":     [401, 200, 200, 200, 200, 200, 401],
  "viewer-activity":        [401, 200, 200, 200, 200, 200, 401],
  admin:                    [401, 403, 200, 200, 200, 200, 401],
  "admin-credential":       [401, 403, 200, 200, 401, 200, 401],
  "admin-local":            [403, 403, 403, 200, 403, 200, 403],
  "admin-local-credential": [403, 403, 403, 200, 403, 200, 403],
  gateway:                  [401, 401, 401, 200, 401, 200, 200],
  preflight:                [200, 200, 200, 200, 200, 200, 200],
};

function declaredMatrix() {
  const paths = new Map();
  for (const [path, methods, policy] of routeMatrix) {
    if (!Object.hasOwn(admission, policy)) throw new Error(`Unknown policy ${policy}: ${path}`);
    const entries = paths.get(path) ?? new Map();
    paths.set(path, entries);
    for (const method of methods.split(" ")) {
      if (entries.has(method)) throw new Error(`Duplicate classification: ${method} ${path}`);
      entries.set(method, policy);
    }
  }
  return paths;
}

function effectiveMatrix() {
  const paths = declaredMatrix();
  for (const methods of paths.values()) {
    // Next invokes GET for an implicit HEAD, including any handler checks.
    if (!methods.has("HEAD") && methods.has("GET")) methods.set("HEAD", methods.get("GET"));
    // Next's implicit OPTIONS has no handler side effects, but still goes through Proxy.
    if (!methods.has("OPTIONS")) {
      const policy = methods.values().next().value;
      methods.set("OPTIONS", policy.startsWith("viewer-") ? "admin" : policy === "gateway" ? "preflight" : policy);
    }
  }
  return paths;
}

function request(path, method, { token, cli, key, local = false, origin } = {}) {
  const base = local ? "http://localhost" : baseline.baseUrl;
  const headers = { host: new URL(base).host, origin: origin ?? base };
  if (token) headers.cookie = `auth_token=${token}`;
  if (cli) headers["x-pr-cli-token"] = cli;
  if (key) headers["x-api-key"] = key;
  if (local) Object.assign(headers, { "x-pr-real-ip": "127.0.0.1", "x-pr-peer-token": fixture.peer });
  return new NextRequest(base + path, { method, headers });
}

beforeEach(() => {
  vi.stubEnv("PROXYROUTE_PEER_TOKEN", fixture.peer);
  vi.stubEnv("PROXYROUTE_PUBLIC_HOST", "");
  vi.stubEnv("NEXT_PUBLIC_BASE_URL", "");
  vi.stubEnv("BASE_URL", "");
  fixture.settings.mockResolvedValue(baseline);
});

afterEach(() => vi.unstubAllEnvs());

it("requires explicit classifications for every route method in the working tree", () => {
  const actual = discoverRouteOperations(root);
  const classified = new Set([...declaredMatrix()].flatMap(([path, methods]) =>
    [...methods.keys()].map(method => `${method} ${path}`)));
  expect({
    unclassified: [...actual].filter(([operation]) => !classified.has(operation)),
    stale: [...classified].filter(operation => !actual.has(operation)),
  }).toEqual({ unclassified: [], stale: [] });
});

it("records every dashboard write in the audit log or names the reason it does not", () => {
  const files = discoverRouteOperations(root);
  const unrecorded = [];
  for (const [path, methods] of declaredMatrix()) {
    for (const [method, policy] of methods) {
      if (!["POST", "PUT", "PATCH", "DELETE"].includes(method) || policy === "gateway") continue;
      const source = readFileSync(join(root, files.get(`${method} ${path}`)), "utf8");
      const recorded = new RegExp(`^export const ${method} = with(?:Provider)?Audit\\(`, "m").test(source);
      if (!recorded) unrecorded.push(`${method} ${path}`);
    }
  }
  // Equality also catches exemptions left behind after a route is recorded or removed.
  expect(unrecorded.sort()).toEqual(Object.keys(auditExemptions).sort());
});

it("discovers untracked route files and preserves dynamic segments in the URL template", () => {
  const directory = mkdtempSync(join(tmpdir(), "proxyroute-matrix-"));
  try {
    const handler = join("src", "app", "(dashboard)", "api", "fixture", "[[...slug]]");
    mkdirSync(join(directory, handler), { recursive: true });
    const file = join(handler, "route.ts");
    writeFileSync(join(directory, file), "export async function POST() {}");
    expect([...discoverRouteOperations(directory)]).toEqual([["POST /api/fixture/[[...slug]]", file]]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("distinguishes named aliases, re-exports, declarations, comments and type-only exports", () => {
  const source = `
    // export function DELETE() {}
    type HEAD = string;
    export type { HEAD };
    function handle() {}
    export { handle as GET };
    export { source as PATCH } from "./another-route";
    export async function
      PUT() {}
    export const OPTIONS = handle, dynamic = "force-dynamic";
    export default function POST() {}
  `;
  expect(declaredMethods(source, "route.ts")).toEqual(["GET", "OPTIONS", "PATCH", "PUT"]);
  expect(() => declaredMethods('export * from "./another-route";', "route.js")).toThrow(/re-exports explicitly/);
});

it.each(callers)("enforces the entire route matrix at Proxy for %s", async caller => {
  const auth = {
    viewer: { token: "viewer" },
    admin: { token: "admin" },
    cli: { cli: fixture.cli },
    localAdmin: { token: "admin", local: true },
    gatewayKey: { key: fixture.key },
  }[caller];
  if (caller === "optionalAnonymous") fixture.settings.mockResolvedValue({ ...baseline, requireLogin: false });
  for (const [path, methods] of effectiveMatrix()) {
    const resolved = path.replace(/\[\[\.\.\..+?\]\]|\[.+?\]/g, "matrix-fixture");
    for (const [method, policy] of methods) {
      const target = policy === "viewer-key-summary" && caller === "viewer" ? resolved + "?view=summary" : resolved;
      const response = await proxy(request(target, method, auth));
      expect(response.status, `${method} ${target} (${policy})`).toBe(admission[policy][callers.indexOf(caller)]);
    }
  }
});

it("keeps sensitive surfaces closed to viewers, including locally and with an invalid CLI token", async () => {
  fixture.settings.mockResolvedValue({ ...baseline, requireLogin: false });
  const viewer = { token: "viewer", cli: "invalid", local: true };
  const denied = [
    ["GET", "/api/settings/security/overview"], ["HEAD", "/api/settings/security/overview"],
    ["GET", "/api/audit-log"], ["GET", "/api/keys"],
    ["GET", "/api/keys?view=summary&view=full"], ["GET", "/api/keys?view=summary&extra=1"],
    ["GET", "/api/keys/matrix-fixture"], ["POST", "/api/keys/matrix-fixture/rotate"],
    ["POST", "/api/keys/matrix-fixture/reveal"], ["POST", "/api/settings/database"],
    ["PATCH", "/api/models"], ["PATCH", "/api/notifications"], ["GET", "/api/usage/request-logs"],
    ["POST", "/api/auth/sessions/revoke"], ["GET", "/api/auth/reauth"], ["POST", "/api/auth/reauth"],
  ];
  for (const [method, path] of denied) {
    expect((await proxy(request(path, method, viewer))).status, `${method} ${path}`).toBe(403);
  }
});

it("permits viewer activity only by exact POST with a same-origin session", async () => {
  const path = "/api/auth/activity";
  expect((await proxy(request(path, "POST", { token: "viewer" }))).status).toBe(200);
  for (const method of ["GET", "HEAD", "PATCH", "OPTIONS"]) {
    expect((await proxy(request(path, method, { token: "viewer" }))).status).toBe(403);
  }
  expect((await proxy(request(path + "/other", "POST", { token: "viewer" }))).status).toBe(403);
  expect((await proxy(request(path, "POST", { token: "viewer", origin: "https://other.example.test" }))).status).toBe(403);
  expect((await proxy(request(path, "POST", { token: "stale" }))).status).toBe(401);
  expect((await proxy(request(path, "POST", { token: "initial" }))).status).toBe(403);
  expect((await proxy(request("/api/auth/change-password", "POST", { token: "initial", local: true }))).status).toBe(200);
});
