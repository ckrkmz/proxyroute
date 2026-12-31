import { expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("redacts console arguments and substituted credentials before terminal and dashboard output", async () => {
  const { initConsoleLogCapture, getConsoleLogs } = await import("@/lib/consoleLogBuffer");
  const methods = ["log","info","warn","error","debug"];
  const originals = Object.fromEntries(methods.map(k => [k, console[k]]));
  const terminal = vi.fn();
  const dir = mkdtempSync(join(tmpdir(), "backup-log-"));
  try {
    vi.stubEnv("DATA_DIR", dir);
    const { makeBackupDir } = await import("@/lib/db/backup.js");
    const backupDir = makeBackupDir("schema-5-to-10");
    const backupLine = `[DB][migrate] pre-schema backup 5 → 10: ${backupDir}`;
    console.log = terminal;
    console.warn = terminal;
    initConsoleLogCapture();
    console.log(backupLine);
    console.log("%s/sk-example/eyJhbGciOiJub25lIn0.e30.signature", backupDir);
    console.warn("HTTP Bearer %s", "opaque-fixture");
    console.warn("request", { nested: [{ password: "private-fixture" }] });
    console.warn(new Error("unable to authenticate with sk-token-fixture"));
    console.log("model=%s responseId=%s", "https://fixture.invalid/console-model", "./console-id.json");
    console.log("POST %s → %s · FMT: openai", "../console-path", "ns/model:free(high)");
    console.log("pricing", { pricing: { ref: "ns/name@example.invalid" }, ["/tmp/console-key"]: 1 });
    for (const text of [JSON.stringify(terminal.mock.calls), JSON.stringify(getConsoleLogs())]) {
      expect(text).toContain(backupLine);
      expect(text).toContain(backupDir + "/[REDACTED]/[REDACTED]");
      expect(text).toContain("[REDACTED]");
      expect(text).not.toMatch(/opaque-fixture|private-fixture|sk-token-fixture/);
      expect(text).not.toMatch(/console-model|console-id|console-path|console-key|@example\.invalid/);
      expect(text).toContain("model=[REDACTED] responseId=[REDACTED]");
      expect(text).toContain("POST [REDACTED] → ns/model:free(high) · FMT: openai");
    }
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
    Object.assign(console, originals);
    delete global._consoleLogBufferState;
  }
});

it("redacts formatted SSE model labels before console capture is initialized", async () => {
  const logger = await import("@/sse/utils/logger.js");
  const print = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    logger.line("route", "▶", "POST <b>request-fixture</b> → provider//tmp/routed-fixture · FMT: openai");
    logger.errorLine("route", "✗", "ERROR 502 · provider/https://example.invalid/upstream-fixture · 15ms\n    Failed on https://example.invalid/upstream-fixture");
    logger.info("PROXY", "OPENAI | ../proxy-model-fixture | conn=account | url=https://proxy.invalid/route");
    logger.info("COMBO", "Trying model 1/2: ../combo-fixture");
    logger.line("route", "▶", "POST ns/model@preset (8192) → ns/model@20261221 · FMT: openai");
    const text = print.mock.calls.flat().join("\n");
    expect(text).not.toMatch(/request-fixture|routed-fixture|upstream-fixture|proxy-model-fixture|combo-fixture/);
    expect(text).toContain("POST ns/model@preset (8192) → ns/model@20261221");
    expect(text).toContain("url=https://proxy.invalid/route");
  } finally { print.mockRestore(); }
});

it("keeps all counts when sensitive object keys share a mask", async () => {
  const { redactLogValue } = await import("@/lib/observability/logPrivacy.js");
  const suffix = "fixture".repeat(3);
  const keys = ["lab/xoxb-" + suffix, "lab/embeddedghp_" + suffix, "/tmp/" + suffix, "[REDACTED] 1"];
  const clean = redactLogValue(Object.fromEntries(keys.map((key, i) => [key, i + 1])));
  expect(Object.values(clean)).toEqual([1, 2, 3, 4]);
  expect(JSON.stringify(clean)).not.toContain(suffix);
  expect(redactLogValue(`[STREAM] fixture | ${keys[2]} | blocked pipe: format`)).not.toContain(suffix);
  expect(redactLogValue({ rawModel: keys[2] }).rawModel).toBe("[REDACTED]");
});
