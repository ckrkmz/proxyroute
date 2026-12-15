import { describe, expect, it } from "vitest";
import { detectClientDetails, platformFrom } from "../../open-sse/utils/clientDetector.js";
import { clientKeyOf, orderByBarycenter, shortSessionLabel, summarizeLiveRoutes } from "../../src/shared/utils/liveRoutes.js";

describe("platformFrom", () => {
  it("reads the OS label from a Codex User-Agent", () => {
    expect(platformFrom("codex_cli_rs/0.171.0 (Windows 10.0.26100; x86_64) WindowsTerminal")).toBe("Windows 11 x86_64");
    expect(platformFrom("codex_cli_rs/0.171.0 (Mac OS 15.3.1; arm64) iTerm.app/3.5")).toBe("Mac OS 15.3.1 arm64");
  });

  it("strips anything that is not a plain label and caps the length", () => {
    expect(platformFrom("x/1 (<script>alert(1)</script>; a)")).toBe(null); // nested parens: no clean group
    expect(platformFrom("x/1 (Linux \"quoted\" <b>; x86_64)")).toBe("Linux quoted b x86_64");
    expect(platformFrom(`x/1 (${"A".repeat(200)})`)).toBeNull(); // group longer than 120 chars is ignored
    expect(platformFrom(`x/1 (${"Linux ".repeat(20)})`).length).toBeLessThanOrEqual(40);
  });

  it("names Windows 11 by its build number, Windows 10 otherwise", () => {
    expect(platformFrom("x/1 (Windows NT 10.0; Win64; x64)")).toBe("Windows 10 Win64");
    expect(platformFrom("x/1 (Windows 10.0.19045; x86_64)")).toBe("Windows 10 x86_64");
    expect(platformFrom("x/1 (Windows 10.0.22000; arm64)")).toBe("Windows 11 arm64");
  });

  it("returns null without a parenthesised group", () => {
    expect(platformFrom("curl/8.5.0")).toBeNull();
    expect(platformFrom("")).toBeNull();
  });

  it("is reported with the client details", () => {
    expect(detectClientDetails({ "user-agent": "codex_cli_rs/0.171.0 (Windows 10.0.26100; x86_64)" }))
      .toEqual({ name: "Codex", version: "0.171.0", platform: "Windows 11 x86_64" });
  });
});

describe("client identity", () => {
  const base = {
    status: "ok", startedAt: 1000, endedAt: 2000, model: "gpt-6.2-sol", connectionId: "c1",
    ip: "192.168.30.163", client: { name: "Codex", version: "0.171.0", platform: "Windows 10.0.26100 x86_64" },
  };

  it("keeps people behind one address apart by API key", () => {
    const a = { ...base, id: "1", keyId: "k-fatih", keyName: "Fatih", sessionId: "s1" };
    const b = { ...base, id: "2", keyId: "k-ilker", keyName: "Ilker", sessionId: "s2" };
    expect(clientKeyOf(a)).not.toBe(clientKeyOf(b));
    const summary = summarizeLiveRoutes([a, b], { window: 60000, now: 2500 });
    expect(summary.clients).toHaveLength(2);
    expect(summary.clients.map((c) => c.keyName).sort()).toEqual(["Fatih", "Ilker"]);
  });

  it("keeps one key's sessions on one client", () => {
    const a = { ...base, id: "1", keyId: "k-fatih", sessionId: "s1" };
    const b = { ...base, id: "2", keyId: "k-fatih", sessionId: "s2" };
    const summary = summarizeLiveRoutes([a, b], { window: 60000, now: 2500 });
    expect(summary.clients).toHaveLength(1);
    expect(summary.clients[0].sessions).toBe(2);
  });
});

describe("route map layout", () => {
  it("shortens session ids to their distinguishing tail", () => {
    expect(shortSessionLabel("01a23634-f22c-75e0-b454-9c1e8a7d3f21")).toBe("…8a7d3f21");
    expect(shortSessionLabel("sess-1-0")).toBe("sess-1-0");
    expect(shortSessionLabel("a-very-long-session-identifier-xyz")).toBe("a-very-l…-xyz");
    expect(shortSessionLabel(null)).toBe("—");
  });

  it("places each node level with what it connects to", () => {
    const nodes = [{ id: "a", requests: 9 }, { id: "b", requests: 5 }, { id: "c", requests: 1 }];
    const modelIndex = new Map([["m0", 0], ["m1", 1], ["m2", 2]]);
    const edges = [
      { account: "a", model: "m2", requests: 9 },
      { account: "b", model: "m0", requests: 5 },
      { account: "c", model: "m1", requests: 1 },
    ];
    expect(orderByBarycenter(nodes, edges, "account", "model", modelIndex).map((n) => n.id)).toEqual(["b", "c", "a"]);
  });

  it("keeps the overflow node last and ties stable", () => {
    const nodes = [{ id: "x", requests: 1 }, { id: "more", kind: "more" }, { id: "y", requests: 1 }];
    const order = orderByBarycenter(nodes, [], "account", "model", new Map());
    expect(order.map((n) => n.id)).toEqual(["x", "y", "more"]);
  });

  it("orders the visible columns so the busiest model's account sits on top", () => {
    const row = (id, model, connectionId, requests = 1) =>
      Array.from({ length: requests }, (_, i) => ({ id: `${id}-${i}`, status: "ok", startedAt: 1000, endedAt: 2000, model, connectionId, keyId: "k", sessionId: "s" }));
    const rows = [...row("r1", "big", "acc-small", 5), ...row("r2", "small", "acc-big", 1), ...row("r3", "small", "acc-big", 1), ...row("r4", "small", "acc-big", 1), ...row("r5", "small", "acc-big", 1), ...row("r6", "small", "acc-big", 1), ...row("r7", "small", "acc-big", 1)];
    const summary = summarizeLiveRoutes(rows, { window: 60000, now: 2500 });
    const models = summary.visible.models.map((m) => m.id);
    const accounts = summary.visible.accounts.map((a) => a.id);
    expect(models[0]).toBe("small");
    expect(accounts[0]).toBe("acc-big");
  });
});
