import { createNodeSqliteAdapter } from "../../src/lib/db/adapters/nodeSqliteAdapter.js";
import { pendingReset } from "../../src/lib/db/repos/resetClaims.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeAutoUseConfig, isAutoUseEnabled, hasAnyAutoUseEnabled } from "@/shared/services/resetCreditAutoUseConfig";

vi.mock("open-sse/index.js", () => ({}));
vi.mock("@/lib/db/index.js", () => ({}));
vi.mock("@/lib/network/connectionProxy", () => ({}));
vi.mock("@/app/api/usage/[connectionId]/route.js", () => ({}));
vi.mock("@/lib/observability/audit", () => ({}));
const upstream = vi.hoisted(() => ({ fetch: null }));
vi.mock("open-sse/utils/proxyFetch.js", async (importOriginal) => ({
  ...(await importOriginal()),
  proxyAwareFetch: (...args) => upstream.fetch(...args),
}));

const { runResetCreditAutoUseTick, handlers: realHandlers } = await import("@/shared/services/resetCreditAutoUse");

const MIN = 60_000;
const T0 = Date.parse("2026-12-20T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();

describe("auto-use of expiring reset credits", () => {
  let now, conn, credits, handler, deps, state, settings;
  const tick = () => runResetCreditAutoUseTick(deps, state);

  let db;
  afterEach(() => db.close());
  beforeEach(async () => {
    db = await createNodeSqliteAdapter(":memory:");
    db.exec(`CREATE TABLE settings(id INTEGER PRIMARY KEY,data TEXT);
      CREATE TABLE providerConnections(id TEXT PRIMARY KEY, provider TEXT, authType TEXT, isActive INTEGER);
      CREATE TABLE kv(scope TEXT,key TEXT,value TEXT,PRIMARY KEY(scope,key));`);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    now = T0;
    conn = { id: "c1", provider: "codex", authType: "oauth", accessToken: "t" };
    credits = [{ expiresAt: iso(T0 + 20 * MIN) }];
    settings = { resetCreditAutoUse: { enabled: true } };
    state = { running: false, accounts: {} };
    handler = {
      listCredits: vi.fn(async () => credits),
      consume: vi.fn(async (...args) => ((await args[5]()) ? { ok: true, code: "reset" } : { ok: false, aborted: true })),
    };
    deps = {
      getAdapter: async () => {
        db.run("INSERT OR REPLACE INTO settings VALUES(1,?)", [JSON.stringify(settings)]);
        db.run("INSERT OR REPLACE INTO providerConnections VALUES(?,?,?,1)", [conn.id, conn.provider, conn.authType]);
        return db;
      },
      now: () => now,
      handlers: { codex: handler, claude: handler },
      getSettings: async () => settings,
      getProviderConnections: async () => [conn],
      updateProviderConnection: vi.fn(async (_id, patch) => { conn = { ...conn, ...patch }; }),
      resolveConnectionProxyConfig: async () => ({}),
      refreshAndUpdateCredentials: vi.fn(async () => ({ connection: conn })),
      audit: vi.fn(async () => {}),
    };
  });

  it("waits until 5 minutes before expiry, then spends exactly once", async () => {
    await tick();
    now = T0 + 14 * MIN;
    await tick();
    expect(handler.consume).not.toHaveBeenCalled();
    expect(handler.listCredits).toHaveBeenCalledTimes(1);

    for (let m = 15; m < 20; m += 1) { now = T0 + m * MIN; await tick(); }
    expect(handler.consume).toHaveBeenCalledTimes(1);
    expect(conn.autoResetCredit).toMatchObject({ ok: true, attempts: [{ key: credits[0].expiresAt, used: true }] });
    expect(deps.audit).toHaveBeenCalledTimes(1);
  });

  it("does not spend again after a restart with a stale upstream list", async () => {
    now = T0 + 16 * MIN;
    await tick();
    state = { running: false, accounts: {} };
    credits = [{ expiresAt: iso(T0 + 20 * MIN + 400) }]; // jittered timestamp, same credit
    await tick();
    expect(handler.consume).toHaveBeenCalledTimes(1);
  });

  it("does nothing when the credit was already used or has expired", async () => {
    await tick();
    credits = [];
    now = T0 + 16 * MIN;
    await tick();
    credits = [{ expiresAt: iso(T0) }, { expiresAt: null }];
    state = { running: false, accounts: {} };
    await tick();
    expect(handler.consume).not.toHaveBeenCalled();
  });

  it("blocks replay after a dispatched request loses its response, even on restart", async () => {
    now = T0 + 15 * MIN;
    const sent = [];
    handler.consume.mockImplementation(async (...args) => {
      if (!(await args[5]())) return { aborted: true };
      sent.push(args[2]);
      throw new Error("socket hang up");
    });
    for (let i = 0; i < 4; i += 1) {
      state = { running: false, accounts: {} };
      await tick();
      now += MIN;
    }
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(pendingReset(db, conn)).toBe(iso(T0 + 15 * MIN));
  });

  it("a failed read never delays past the window start", async () => {
    await tick();
    state.accounts.c1.nextCheckAt = 0;
    now = T0 + 13 * MIN;
    handler.listCredits.mockRejectedValueOnce(new Error("429"));
    await tick();
    now = T0 + 15 * MIN;
    await tick();
    expect(handler.consume).toHaveBeenCalledTimes(1);
  });

  it("applies a changed lead time immediately", async () => {
    await tick();
    settings = { resetCreditAutoUse: { enabled: true, leadMinutes: 30 } };
    now = T0 + MIN;
    await tick();
    expect(handler.consume).toHaveBeenCalledTimes(1);
  });

  it("honors a switch-off or an expiry during a slow lookup", async () => {
    now = T0 + 16 * MIN;
    handler.listCredits.mockImplementationOnce(async () => { settings = {}; return credits; });
    await tick();
    settings = { resetCreditAutoUse: { enabled: true } };
    handler.listCredits.mockImplementationOnce(async () => { now = T0 + 21 * MIN; return credits; });
    await tick();
    expect(conn.autoResetCredit?.at).toBeUndefined();
    expect(deps.audit).not.toHaveBeenCalled();
  });

  it("cancels the spend when disabled, deactivated or expired right before the request", async () => {
    const spend = vi.fn();
    const changes = [
      () => { settings = {}; },
      () => { deps.getProviderConnections = async () => []; },
      () => { now = T0 + 21 * MIN; },
    ];
    for (const change of changes) {
      now = T0 + 16 * MIN;
      settings = { resetCreditAutoUse: { enabled: true } };
      deps.getProviderConnections = async () => [conn];
      state = { running: false, accounts: {} };
      handler.consume.mockImplementationOnce(async (...args) => {
        change(); // during the handler's own lookups
        if (!(await args[5]())) return { ok: false, aborted: true };
        spend();
        return { ok: true };
      });
      await tick();
    }
    expect(handler.consume).toHaveBeenCalledTimes(3);
    expect(spend).not.toHaveBeenCalled();
    expect(conn.autoResetCredit?.at).toBeUndefined();
    expect(deps.audit).not.toHaveBeenCalled();
  });

  it("accepts a delayed success from the only dispatch after timeout", async () => {
    vi.useFakeTimers();
    try {
      now = T0 + 15 * MIN;
      let complete;
      const sent = vi.fn();
      handler.consume.mockImplementation(async (...args) => {
        if (!(await args[5]())) return { aborted: true };
        sent();
        return new Promise(resolve => { complete = resolve; });
      });
      const first = tick();
      await vi.advanceTimersByTimeAsync(45_000);
      await first;
      now += MIN;
      await tick();
      expect(sent).toHaveBeenCalledTimes(1);
      expect(pendingReset(db, conn)).toBeTruthy();
      complete({ ok: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(pendingReset(db, conn)).toBeNull();
      expect(conn.autoResetCredit).toMatchObject({ ok: true, attempts: [{ used: true }] });
      now += MIN;
      await tick();
      expect(sent).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a timed-out lookup that resumes later neither spends nor changes the plan", async () => {
    vi.useFakeTimers();
    try {
      for (const late of [[{ expiresAt: iso(T0 + 20 * MIN + 1000) }], []]) {
        db.run("DELETE FROM kv");
        handler.consume.mockClear();
        conn = { id: "c1", provider: "codex", authType: "oauth", accessToken: "t" };
        state = { running: false, accounts: {} };
        now = T0 + 15 * MIN;
        let resume;
        handler.listCredits.mockImplementationOnce(() => new Promise((resolve) => { resume = resolve; }));
        const first = tick();
        await vi.advanceTimersByTimeAsync(45_000);
        await first;
        handler.consume.mockRejectedValueOnce(new Error("lookup failed")); // no dispatch
        await tick();
        const saved = conn.autoResetCredit;
        resume(late);
        await vi.advanceTimersByTimeAsync(0);
        expect(handler.consume).toHaveBeenCalledTimes(1);
        expect(conn.autoResetCredit).toBe(saved);
        expect(state.accounts.c1.nextCheckAt).toBe(0);
        now += MIN;
        await tick();
        const ids = handler.consume.mock.calls.map((call) => call[2]);
        expect(ids).toHaveLength(2);
        expect(ids[1]).toBe(ids[0]);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("a timeout during the spend lookups cancels the spend", async () => {
    vi.useFakeTimers();
    try {
      now = T0 + 15 * MIN;
      const spend = vi.fn();
      handler.consume.mockImplementationOnce(async (...args) => {
        await new Promise((resolve) => { setTimeout(resolve, 50_000); });
        if (!(await args[5]())) return { ok: false, aborted: true };
        spend();
        return { ok: true };
      });
      const first = tick();
      await vi.advanceTimersByTimeAsync(60_000);
      await first;
      expect(handler.consume).toHaveBeenCalledTimes(1);
      expect(spend).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rebuilds the expiry instead of storing upstream text", async () => {
    now = T0 + 16 * MIN;
    credits = [{ expiresAt: "Sun, 20 Dec 2026 12:20:00 GMT (secret-token-1)" }];
    await tick();
    expect(conn.autoResetCredit).toMatchObject({ ok: true, expiresAt: iso(T0 + 20 * MIN) });
    expect(JSON.stringify([conn, state, console.log.mock.calls])).not.toContain("secret-token-1");
  });

  it("retries on the next tick after a first failed read", async () => {
    now = T0 + 17 * MIN;
    handler.listCredits.mockRejectedValueOnce(new Error("503"));
    await tick();
    now += MIN;
    await tick();
    expect(handler.consume).toHaveBeenCalledTimes(1);
  });

  it("stores and logs no upstream error text", async () => {
    now = T0 + 16 * MIN;
    handler.consume.mockRejectedValueOnce(new Error("bad header Authorization: Bearer secret-token-1"));
    await tick();
    handler.consume.mockResolvedValueOnce({ ok: false, code: "Bearer secret-token-1" });
    now += MIN;
    await tick();
    handler.listCredits.mockRejectedValueOnce(new Error("upstream echoed secret-token-1"));
    now += MIN;
    await tick();
    const seen = JSON.stringify([deps.updateProviderConnection.mock.calls, console.warn.mock.calls]);
    expect(seen).toContain("request_failed");
    expect(seen).not.toContain("secret-token-1");
  });

  it("treats jitter across a minute-rounding boundary as the same credit", async () => {
    const base = T0 + 20 * MIN;
    now = T0 + 16 * MIN;
    credits = [{ expiresAt: iso(base + 29_800) }];
    handler.consume.mockRejectedValueOnce(new Error("socket hang up"));
    await tick();
    credits = [{ expiresAt: iso(base + 30_200) }];
    state = { running: false, accounts: {} };
    await tick(); // retry: same id
    credits = [{ expiresAt: iso(base + 29_800) }];
    await tick(); // stale list after success: no spend
    const ids = handler.consume.mock.calls.map((call) => call[2]);
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
  });

  it("saves the attempt before spending, and does not spend when that fails", async () => {
    now = T0 + 16 * MIN;
    deps.getAdapter = vi.fn(deps.getAdapter).mockRejectedValueOnce(new Error("disk full"));
    await tick();
    expect(handler.consume).not.toHaveBeenCalled();
    handler.consume.mockImplementationOnce(async (...args) => {
      expect(await args[5]()).toBe(true);
      expect(pendingReset(db, conn)).toBe(iso(now));
      return { ok: true, code: "reset" };
    });
    await tick();
    expect(conn.autoResetCredit.ok).toBe(true);
  });

  it("honors a switch-off during the final account lookup", async () => {
    now = T0 + 16 * MIN;
    const spend = vi.fn();
    handler.consume.mockImplementationOnce(async (...args) => {
      deps.getProviderConnections = async () => { settings = {}; return [conn]; };
      if (!(await args[5]())) return { ok: false, aborted: true };
      spend();
      return { ok: true };
    });
    await tick();
    expect(handler.consume).toHaveBeenCalledTimes(1);
    expect(spend).not.toHaveBeenCalled();
  });

  it("looks again soon when an available credit has no readable expiry", async () => {
    now = T0 + 12 * MIN;
    credits = [{ expiresAt: null }];
    await tick();
    credits = [{ expiresAt: iso(T0 + 20 * MIN) }];
    now = T0 + 15 * MIN;
    await tick();
    expect(handler.consume).toHaveBeenCalledTimes(1);
  });

  it("keeps watching a known credit that a later list does not show", async () => {
    const broken = [{ expiresAt: null }];
    const later = { expiresAt: iso(T0 + 90 * MIN) };
    for (const partial of [broken, [...broken, later], [later], []]) {
      db.run("DELETE FROM kv");
      handler.consume.mockClear();
      conn = { ...conn, autoResetCredit: undefined };
      state = { running: false, accounts: {} };
      now = T0;
      credits = [{ expiresAt: iso(T0 + 20 * MIN) }];
      await tick();
      credits = partial;
      for (const m of [16, 17, 18]) { now = T0 + m * MIN; await tick(); }
      expect(handler.consume).not.toHaveBeenCalled();
      credits = [{ expiresAt: iso(T0 + 20 * MIN) }, ...partial];
      now = T0 + 19 * MIN;
      await tick();
      expect(handler.consume).toHaveBeenCalledTimes(1);
    }
  });

  it("remembers every known credit, and an unfinished attempt after a restart", async () => {
    now = T0 + 16 * MIN;
    credits = [{ expiresAt: iso(T0 + 20 * MIN) }, { expiresAt: iso(T0 + 23 * MIN) }];
    await tick(); // uses the first
    const both = credits;
    credits = []; // incomplete reply
    now += MIN;
    await tick();
    credits = both;
    now = T0 + 18 * MIN;
    handler.consume.mockRejectedValueOnce(new Error("socket hang up"));
    await tick(); // second credit, pre-dispatch failure
    state = { running: false, accounts: {} };
    credits = [];
    now += MIN;
    await tick();
    credits = both;
    now += MIN;
    await tick();
    const ids = handler.consume.mock.calls.map((call) => call[2]);
    expect(ids).toHaveLength(3);
    expect(ids[2]).toBe(ids[1]);
    expect(conn.autoResetCredit.attempts.map(({ used }) => used)).toEqual([true, true]);
  });

  it("after a restart, failed reads do not delay the retry of an unfinished attempt", async () => {
    now = T0 + 16 * MIN;
    handler.consume.mockRejectedValueOnce(new Error("socket hang up"));
    await tick();
    state = { running: false, accounts: {} };
    handler.listCredits.mockRejectedValueOnce(new Error("503")).mockRejectedValueOnce(new Error("503"));
    for (const m of [17, 18, 19]) { now = T0 + m * MIN; await tick(); }
    const ids = handler.consume.mock.calls.map((call) => call[2]);
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
  });

  it("stuck accounts do not delay a healthy one", async () => {
    vi.useFakeTimers();
    try {
      now = T0 + 18 * MIN;
      const stuck = Array.from({ length: 15 }, (_, i) => ({ ...conn, id: `stuck${i}` }));
      deps.getProviderConnections = async () => [...stuck, conn];
      deps.refreshAndUpdateCredentials = async (connection) => ({ connection });
      handler.listCredits.mockImplementation((_token, _proxy, { id }) => (id === "c1" ? Promise.resolve(credits) : new Promise(() => {})));
      const running = tick();
      await vi.advanceTimersByTimeAsync(0);
      expect(handler.consume).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(45_000);
      await running;
      expect(state.running).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a late result for one credit leaves the next credit's request id and used mark alone", async () => {
    vi.useFakeTimers();
    try {
      for (const lateOk of [true, false]) {
        db.run("DELETE FROM kv");
        handler.consume.mockClear();
        conn = { ...conn, autoResetCredit: undefined };
        state = { running: false, accounts: {} };
        now = T0 + 19 * MIN;
        credits = [{ expiresAt: iso(T0 + 20 * MIN) }];
        let finishFirst;
        handler.consume
          .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }))
          .mockRejectedValueOnce(new Error("lookup failed")); // no dispatch for the second credit
        const first = tick();
        await vi.advanceTimersByTimeAsync(45_000);
        await first;
        now = T0 + 21 * MIN;
        credits = [{ expiresAt: iso(T0 + 25 * MIN) }];
        await tick();
        finishFirst(lateOk ? { ok: true, code: "reset" } : { ok: false, refused: true, code: "no_credit" });
        await vi.advanceTimersByTimeAsync(0);
        expect(conn.autoResetCredit.attempts.map(({ used }) => used)).toEqual([lateOk, false]);

        credits = [{ expiresAt: iso(T0 + 25 * MIN + 1000) }];
        state = { running: false, accounts: {} }; // also after a restart
        now += MIN;
        await tick();
        const ids = handler.consume.mock.calls.map((call) => call[2]);
        expect(ids).toHaveLength(3);
        expect(ids[2]).toBe(ids[1]);
        expect(ids[1]).not.toBe(ids[0]);
        now += MIN;
        await tick();
        expect(handler.consume).toHaveBeenCalledTimes(3);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  describe("with the real provider clients", () => {
    const reply = (status, body) => new Response(JSON.stringify(body), { status });
    beforeEach(() => { now = Date.now(); deps.handlers = realHandlers; });

    it("renews the Codex request id only after a refusal with a success status", async () => {
      const replies = [reply(200, { code: "no_credit" }), reply(200, { code: "reset" })];
      const ids = [];
      const expires = iso(now + 3 * MIN);
      upstream.fetch = async (_url, init) => {
        if (init.method === "GET") return reply(200, { credits: [{ status: "available", expires_at: expires }] });
        ids.push(JSON.parse(init.body).redeem_request_id);
        return replies.shift();
      };
      for (let i = 0; i < 3; i += 1) { state = { running: false, accounts: {} }; await tick(); }
      expect(ids).toHaveLength(2);
      expect(ids[1]).not.toBe(ids[0]);
      expect(conn.autoResetCredit.ok).toBe(true);
    });

    it("does not take an error status as success, whatever its body says", async () => {
      const replies = [reply(503, { code: "already_redeemed" }), reply(200, { code: "already_redeemed" })];
      const ids = [];
      const expires = iso(now + 3 * MIN);
      upstream.fetch = async (_url, init) => {
        if (init.method === "GET") return reply(200, { credits: [{ status: "available", expires_at: expires }] });
        ids.push(JSON.parse(init.body).redeem_request_id);
        return replies.shift();
      };
      await tick();
      expect(conn.autoResetCredit.ok).toBe(false);
      state = { running: false, accounts: {} };
      await tick();
      expect(conn.autoResetCredit.ok).toBe(false);
      await tick();
      expect(ids).toHaveLength(1);
      expect(pendingReset(db, conn)).toBe(iso(now));
    });

    it("sends the spending request without automatic resends", async () => {
      const sent = [];
      const expires = iso(now + 3 * MIN);
      upstream.fetch = async (url, init) => {
        if (init.method === "POST") { sent.push(init.singleAttempt); return reply(200, { code: "reset", result: "reset" }); }
        if (url.includes("cedar_ember=1")) {
          return reply(200, { cedar_ember: { eligible: true, grants: [{ id: "g1", resets_left: 1, ends_at: expires }] } });
        }
        return reply(200, { organization: { uuid: "org" }, credits: [{ status: "available", expires_at: expires }] });
      };
      await tick();
      conn = { id: "c2", provider: "claude", authType: "oauth", accessToken: "claude-single-token" };
      await tick();
      expect(sent).toEqual([true, true]);
    });

    it("reads Claude grants during the usage cooldown and stores no unknown upstream code", async () => {
      conn = { ...conn, provider: "claude", accessToken: "claude-cooldown-token" };
      const grant = { id: "g1", resets_left: 1, ends_at: iso(now + 3 * MIN) };
      let limited = true;
      upstream.fetch = async (url, init) => {
        if (init.method === "POST") return reply(409, { result: "refused", reason: "sk0secret0value" });
        if (url.includes("cedar_ember=1")) {
          return limited ? reply(429, {}) : reply(200, { cedar_ember: { eligible: true, grants: [grant] } });
        }
        return reply(200, { organization: { uuid: "org" } });
      };
      await tick(); // 429 starts the 3-minute cooldown
      limited = false;
      await tick();
      expect(conn.autoResetCredit).toMatchObject({ ok: false, message: "http_409" });
      const seen = JSON.stringify([deps.updateProviderConnection.mock.calls, console.warn.mock.calls]);
      expect(seen).not.toContain("sk0secret0value");
    });
  });

  it("skips opted-out and unsupported accounts", async () => {
    now = T0 + 16 * MIN;
    settings = { resetCreditAutoUse: { enabled: true, connections: { c1: false } } };
    await tick();
    settings = { resetCreditAutoUse: { enabled: true } };
    conn = { ...conn, provider: "claude", authType: "api_key" };
    await tick();
    expect(handler.listCredits).not.toHaveBeenCalled();
  });

  it("is off by default and normalizes bad settings", () => {
    expect(hasAnyAutoUseEnabled({})).toBe(false);
    const config = normalizeAutoUseConfig({ enabled: "yes", leadMinutes: 0, connections: { a: 1, b: true } });
    expect(config).toEqual({ enabled: false, leadMinutes: 5, connections: { b: true } });
    expect(isAutoUseEnabled(config, "b")).toBe(true);
    expect(isAutoUseEnabled(config, "toString")).toBe(false);
  });
});
