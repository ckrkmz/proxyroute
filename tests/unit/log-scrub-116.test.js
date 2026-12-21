import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { cleanLogs, DAY_MS } from "@/lib/db/logRetention.js";
import initial from "@/lib/db/migrations/001-initial.js";

vi.mock("@/lib/diskSpace.js", () => ({ getDiskLevel: () => "ok" }));

it("scrubs missing or invalid expiry and damaged JSON while preserving active bodies and attribution", () => {
  const sqlite = new DatabaseSync(":memory:");
  const db = {
    exec: sql => sqlite.exec(sql),
    run: (sql, params = []) => sqlite.prepare(sql).run(...params),
    get: (sql, params = []) => sqlite.prepare(sql).get(...params),
  };
  try {
    initial.up(db);
    const now = Date.parse("2026-12-21T00:00:00.000Z");
    const utc = ms => new Date(ms).toISOString();
    const bodies = JSON.stringify({ model: "gemini-2.5-flash", status: "ok", request: null,
      providerRequest: { content: "request" }, providerResponse: { content: "upstream" }, response: "response" });
    for (const [id, expiry, data] of [
      ["orphan", null, bodies], ["broken-expiry", "not-an-expiry", bodies],
      ["expired", utc(now), bodies], ["bad-json", utc(now + DAY_MS), '{"response":"invalid"'],
      ["active", utc(now + DAY_MS), bodies],
    ]) {
      db.run("INSERT INTO requestDetails(id, timestamp, bodyExpiresAt, data) VALUES (?, ?, ?, ?)", [id, utc(now), expiry, data]);
    }
    cleanLogs(db, now);
    for (const id of ["orphan", "broken-expiry", "expired"]) {
      const row = db.get("SELECT * FROM requestDetails WHERE id=?", [id]);
      expect(row.bodyExpiresAt).toBeNull();
      expect(JSON.parse(row.data)).toEqual({ model: "gemini-2.5-flash", status: "ok" });
    }
    expect(db.get("SELECT data, bodyExpiresAt FROM requestDetails WHERE id='bad-json'"))
      .toEqual({ data: "{}", bodyExpiresAt: null });
    expect(db.get("SELECT data, bodyExpiresAt FROM requestDetails WHERE id='active'"))
      .toEqual({ data: bodies, bodyExpiresAt: utc(now + DAY_MS) });
  } finally { sqlite.close(); }
});

it("clearing console logs also clears lines queued for dashboard streaming", async () => {
  const methods = ["log", "info", "warn", "error", "debug"];
  const originals = Object.fromEntries(methods.map(key => [key, console[key]]));
  const output = vi.fn();
  const lines = vi.fn();
  vi.useFakeTimers();
  try {
    const { initConsoleLogCapture, getConsoleEmitter, getConsoleLogs, clearConsoleLogs } = await import("@/lib/consoleLogBuffer.js");
    console.warn = output;
    initConsoleLogCapture();
    getConsoleEmitter().on("lines", lines);
    console.warn("redirect %s", "https://example.test/callback?session=private-session");
    expect(output).toHaveBeenCalledWith("redirect https://example.test/callback");
    clearConsoleLogs();
    vi.advanceTimersByTime(100);
    expect(getConsoleLogs()).toEqual([]);
    expect(lines).not.toHaveBeenCalled();
  } finally {
    Object.assign(console, originals);
    delete global._consoleLogBufferState;
    vi.useRealTimers();
  }
});
