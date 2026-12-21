import { createRequire } from "node:module";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { logText, redactDetails, redactLogValue } from "@/lib/observability/logPrivacy.js";
import { logUrl } from "open-sse/utils/logUrl.js";
import { createResponsesLogger } from "open-sse/transformer/responsesTransformer.js";
import { cleanMitmLogs } from "../../src/mitm/logFiles.cjs";

const mask = "[REDACTED]";
const require = createRequire(import.meta.url);

it("removes authority credentials while preserving path separators and literal @ in paths", () => {
  expect(redactLogValue("//user@secret@proxy.test:443/team/@member?token=hidden"))
    .toBe("//proxy.test:443/team/@member");
  expect(redactLogValue("https://user:pass@proxy.test")).toBe("https://proxy.test");
  expect(redactLogValue("/logs//archive")).toBe("/logs//archive");
});

it("scrubs credentials in structured headers, JSON arguments and URLs and preserves token metrics", () => {
  const source = {
    headers: new Headers({ "X-PR-CLI-Token": "private-cli", Cookie: "private-cookie", "content-type": "application/json" }),
    proxy: { connectionProxyUrl: new URL("socks5://private-user:private-pass@proxy.test:9050/connect?opaque=private-query#private-fragment"),
      proxyTokenEncrypted: "private-encrypted-token" },
    oauth: { code: "private-oauth", codeVerifier: "private-pkce" },
    tool: JSON.stringify({ recoveryCodes: ["private-recovery"], args: "report.txt", tokens: { output_tokens: 8 } }),
    tuples: [["X-PR-Peer-Token", "private-peer"], ["x-trace-id", "trace-001"]],
    tokenCount: 8,
    model: "gemini-2.5-flash",
    path: "/home/work/build-2026-12-15T00-00-00.123Z/report.txt",
  };
  const safe = redactLogValue(source);
  expect(JSON.stringify(safe)).not.toContain("private-");
  expect(safe).toMatchObject({
    headers: { "x-pr-cli-token": mask, cookie: mask, "content-type": "application/json" },
    proxy: { connectionProxyUrl: "socks5://proxy.test:9050/connect", proxyTokenEncrypted: mask },
    oauth: { code: mask, codeVerifier: mask },
    tuples: [["X-PR-Peer-Token", mask], ["x-trace-id", "trace-001"]],
    path: source.path, tokenCount: 8, model: source.model,
  });
  expect(JSON.parse(safe.tool)).toEqual({ recoveryCodes: mask, args: "report.txt", tokens: { output_tokens: 8 } });
  expect(safe).toEqual(redactLogValue(safe));
  expect(source.headers.get("cookie")).toBe("private-cookie");
});

it("scrubs text from URLs, pasted headers, recovery assignments and aggregated upstream errors", () => {
  const first = Object.assign(new Error("socket rejected https://name:hidden@proxy.test/http?anything=private-proxy#private-fragment"), {
    code: "ECONNRESET", config: { headers: { "proxy-authorization": "private-header" } },
  });
  const root = new AggregateError([first], "transport failed private_key='private-pem'", {
    cause: new Error("callback /auth/oidc/callback?%63ode=private-code"),
  });
  root.self = root;
  root.status = 502;
  root.counter = 8n;
  Object.defineProperty(root, "accessToken", { enumerable: true, get() { throw new Error("must not run"); } });
  const safe = redactLogValue(root);
  expect(safe).toMatchObject({
    name: "AggregateError", status: 502, self: "[Circular]", counter: "8",
    cause: { message: "callback /auth/oidc/callback" },
    errors: [{ name: "Error", code: "ECONNRESET", message: "socket rejected https://proxy.test/http" }],
  });
  expect(safe.stack).toContain("AggregateError");
  expect(JSON.stringify(safe)).not.toMatch(/private-(?:proxy|fragment|pem|header|code)|hidden@/);

  const text = "credentials recovery codes=[\"private-one\", \"private-two\"] | status=502; " +
    "Basic Zml4dHVyZTpmaXh0dXJl\nSet-Cookie: a=private-a; b=private-b\nstatus=502\n" +
    "otpauth://totp/private-label?secret=private-seed and 0123456789abcdef01234567";
  const redacted = logText(text);
  expect(redacted).not.toMatch(/private-|Zml4|0123456789abcdef/);
  expect(redacted).toContain("status=502");
  expect(logUrl("https://upstream.test/v1/token/%73k-private?q=private-query")).toBe("https://upstream.test/v1/token/[REDACTED]");
});

it("selects metadata at the dashboard boundary even when a legacy record has extra fields", () => {
  const [result] = redactDetails([{
    id: "request-1", provider: "example", model: "gemini-2.5-flash", timestamp: "2026-12-21T00:00:00.000Z",
    status: "error", errorCategory: "unknown", tokens: { output_tokens: 17 }, latency: { total: 42 },
    response: "private-body", password: "private-password", extra: { content: "private-field" },
  }]);
  expect(result).toMatchObject({ id: "request-1", tokens: { output_tokens: 17 }, latency: { total: 42 }, response: { redacted: true } });
  expect(JSON.stringify(result)).not.toMatch(/private-|password|extra/);
});

it("sanitizes request, error and stream logging before console capture", async () => {
  const print = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const logger = await import("@/sse/utils/logger.js");
    logger.request("POST", "/api/callback?otp=private-otp | gemini-2.5-flash", { output_tokens: 12 });
    logger.stream("refreshToken=private-stream", new Error("failure code_verifier=private-pkce"));
    logger.error("proxy", "authorization:", "private-split");
    logger.errorLine("route", "x", "https://private-user:private-pass@proxy.test/route");
    const text = print.mock.calls.flat().join("\n");
    expect(text).not.toContain("private-");
    expect(text).toContain("/api/callback | gemini-2.5-flash");
    expect(text).toContain('"output_tokens":12');
    expect(text).toContain("failure");
    expect(text).toContain("https://proxy.test/route");
  } finally { print.mockRestore(); }
});

it("retains MITM diagnostic metadata briefly, scrubs known legacy files, and disallows independent body logging", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "proxyroute-log-"));
  vi.stubEnv("DATA_DIR", dataDir);
  const pathsModule = require.resolve("../../src/mitm/paths.js");
  const loggerModule = require.resolve("../../src/mitm/logger.js");
  try {
    delete require.cache[pathsModule];
    delete require.cache[loggerModule];
    const { dumpRequest, createResponseDumper } = require(loggerModule);
    const req = { method: "POST", url: "/intercept?access_token=private-query",
      headers: { host: "upstream.test", "content-type": "application/json", authorization: "private-header" } };
    const file = dumpRequest(req, Buffer.from("private-request-content"));
    const response = createResponseDumper(req);
    response.writeHeader(401, { "content-type": "text/plain", "set-cookie": "private-cookie" });
    response.writeChunk(Buffer.from("private-response-content"));
    response.end();
    const requestMeta = JSON.parse(readFileSync(file, "utf8"));
    expect(requestMeta).toMatchObject({ url: "/intercept", headers: { "content-type": "application/json" }, bodyBytes: 23 });
    const responseMeta = readFileSync(response.file, "utf8");
    expect(responseMeta).toContain("STATUS: 401");
    expect(responseMeta).toContain("BODY BYTES: 24");
    expect(responseMeta + JSON.stringify(requestMeta)).not.toContain("private-");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);

    const now = Date.now();
    const dir = join(dataDir, "logs", "mitm");
    const legacy = join(dir, "2026-12-21T00-00-00-000Z_raw_opaque.req.json");
    const unrelated = join(dir, "notes.txt");
    writeFileSync(legacy, "legacy contents");
    writeFileSync(unrelated, "unrelated");
    utimesSync(file, new Date(now - 25 * 3600000), new Date(now - 25 * 3600000));
    cleanMitmLogs(dataDir, { now });
    expect(existsSync(file)).toBe(false);
    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(response.file)).toBe(true);
    expect(readFileSync(unrelated, "utf8")).toBe("unrelated");
    const before = readdirSync(join(dataDir, "logs"));
    expect(createResponsesLogger("test-model", dataDir)).toBeNull();
    expect(readdirSync(join(dataDir, "logs"))).toEqual(before);
  } finally {
    delete require.cache[pathsModule];
    delete require.cache[loggerModule];
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")("does not use a symlinked diagnostic directory as a cleanup target", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "proxyroute-log-link-"));
  try {
    const outside = join(dataDir, "unrelated");
    mkdirSync(outside);
    chmodSync(outside, 0o700);
    const file = join(outside, "kiro-debug.log");
    writeFileSync(file, "keep");
    mkdirSync(join(dataDir, "logs"));
    symlinkSync(outside, join(dataDir, "logs", "mitm"), "dir");
    cleanMitmLogs(dataDir, { clear: true });
    expect(readFileSync(file, "utf8")).toBe("keep");
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});
