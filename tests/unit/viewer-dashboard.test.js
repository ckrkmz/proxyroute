// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { dirname, resolve, relative, join } from "node:path";
import { fileURLToPath, URL as FileURL } from "node:url";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { reloadTranslations } from "@/i18n/runtime";
import ViewerPage from "@/shared/components/viewer/ViewerPage.js";
import { viewerPages, viewerPage } from "@/shared/components/viewer/routes.js";
import { DashboardRoleProvider, effectiveRole, loadDashboardStatus, useDashboardRole } from "@/shared/hooks/useDashboardRole.js";
import tr from "../../public/i18n/literals/tr.json";

const src = fileURLToPath(new FileURL("../../src/", import.meta.url));
const dashboard = join(src, "app/(dashboard)/dashboard");
const shell = join(src, "shared/components/layouts/DashboardLayout.js");
const sidebar = join(src, "shared/components/Sidebar.js");
const read = file => readFileSync(file, "utf8");
const allowed = new Set(["GET /api/auth/status", "GET /api/notifications", "POST /api/auth/logout", "POST /api/locale",
  "GET /api/keys?view=summary", "GET /api/providers/summary", "GET /api/combos", "GET /api/usage/stats"]);

it("shares a status request across consumers and effect replay, failing closed", async () => {
  const pending = { current:null };
  const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({role:"viewer"}));
  try {
    const [first,second] = await Promise.all([loadDashboardStatus(pending),loadDashboardStatus(pending)]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(first).toEqual(second);
    expect(effectiveRole("admin",first)).toBe("viewer");
    expect(effectiveRole("viewer",{role:"admin"})).toBe("viewer");
    expect(effectiveRole("admin",{role:"admin"})).toBe("admin");
    fetcher.mockRejectedValueOnce(new Error());
    expect(effectiveRole("admin",await loadDashboardStatus({current:null}))).toBeNull();
    function Consumer() { return useDashboardRole().role || "pending"; }
    expect(renderToStaticMarkup(createElement(DashboardRoleProvider, {serverRole:"admin"},createElement(Consumer)))).toBe("pending");
  } finally { fetcher.mockRestore(); }
});

// Follow local imports from the viewer shell, including shared controls and hooks.
// Unknown fetch expressions fail the audit and must be classified before use.
function shellCalls() {
  const seen = new Set(), calls = new Set();
  function visit(file) {
    if (seen.has(file)) return;
    seen.add(file);
    // Restricted Sidebar returns SidebarFrame before AdminSidebar can mount.
    const source = file === sidebar ? read(file).split("function AdminSidebar(")[0] : read(file);
    for (const [,spec] of source.matchAll(/(?:from\s+|import\s+)["']([^"']+)["']/g)) {
      if (!spec.startsWith("@/") && !spec.startsWith(".")) continue;
      if (file === shell && spec === "../DiskSpaceBanner") {
        // Admin-only banner: the layout must keep it behind the role check.
        expect(source).toContain('{role === "admin" && <DiskSpaceBanner />}');
        continue;
      }
      if (file === sidebar && ["@/store/settingsStore", "./Modal", "@/shared/hooks/useCopyToClipboard"].includes(spec)) {
        // These imports belong only to AdminSidebar. Fail if the viewer frame starts using one.
        const body = source.slice(source.indexOf("export default function Sidebar("));
        expect(body).not.toMatch(/useSettingsStore|ConfirmModal|useCopyToClipboard/);
        continue;
      }
      const path = spec.startsWith("@/") ? resolve(src,spec.slice(2)) : resolve(dirname(file),spec);
      const dep = [path+".js",path+"/index.js",path].find(p=>existsSync(p) && p.endsWith(".js"));
      if (dep) visit(dep);
    }
    for (const match of source.matchAll(/\bfetch\(\s*([^,\n)]+)/g)) {
      const expr = match[1];
      const options = source.slice(match.index, source.indexOf(")", match.index));
      const method = /method:\s*"([A-Z]+)"/.exec(options)?.[1] ?? "GET";
      if (expr === "page.api" && file.endsWith("/viewer/ViewerPage.js")) {
        expect(method).toBe("GET");
        continue; // expanded per page
      }
      if (["GITHUB_CONFIG.donateUrl","GITHUB_CONFIG.changelogUrl"].includes(expr) || expr.startsWith("`/i18n/literals/")) continue;
      const url = expr.startsWith("url") && file.endsWith("/NotificationBell.js")
        ? /const url = "([^"]+)"/.exec(source)[1] : /^"([^"]+)"$/.exec(expr)?.[1];
      if ((url === "/api/version/shutdown" && method === "POST") || (url === "/api/notifications" && method === "PATCH")) {
        expect(source.slice(0,match.index)).toMatch(/(?:const handleShutdown = async \(\) =>|async function mark\(id\)) \{\s*if \(!admin\) return;[^}]*$/);
        continue;
      }
      expect(url, relative(src,file)+": "+expr).toBeTruthy();
      calls.add(method+" "+url);
    }
  }
  visit(shell);
  visit(join(src,"shared/components/ThemeProvider.js"));
  visit(join(src,"i18n/RuntimeI18nProvider.js"));
  return [...calls].sort();
}

it("maps every dashboard page to only permitted viewer calls, including layout and menus", () => {
  const layout = read(shell);
  expect(layout).toContain('role === "admin" ? children : <ViewerPage');
  expect(layout).toContain("const viewerHrefs = Object.keys(viewerPages)");
  expect(layout).toContain('const allowedHrefs = role === "admin" ? undefined : viewerHrefs');
  expect(layout.match(/<Sidebar\b[^>]*allowedHrefs=\{allowedHrefs\}/g)).toHaveLength(2);
  const nav = read(sidebar);
  expect(nav).toMatch(/if \(allowedHrefs\) return <SidebarFrame allowedHrefs=\{allowedHrefs\} onClose=\{onClose\} \/>;\s*return <AdminSidebar/);
  expect(nav).toContain("navItems.filter((item) => allowedHrefs.includes(item.href))");
  expect(read(join(src,"shared/components/Header.js"))).toContain('<NotificationBell admin={role === "admin"}');
  expect(read(join(src,"shared/components/Header.js"))).toContain('<HeaderMenu admin={role === "admin"}');
  const common = shellCalls();
  expect(common).toEqual(["GET /api/auth/status","GET /api/notifications","POST /api/auth/logout","POST /api/locale"]);
  const inventory = Object.fromEntries(readdirSync(dashboard,{recursive:true}).filter(p => /(^|\/)page\.js$/.test(p)).map(file => {
    const path = "/dashboard"+file.replace(/(^|\/)page\.js$/,"").replace(/^(.+)/,"/$1");
    const page = viewerPage(path);
    return [path,page ? [...common,"GET "+page.api] : common];
  }));
  expect(Object.keys(inventory).sort()).toContain("/dashboard/providers/[id]");
  expect(Object.keys(viewerPages).sort()).toEqual(["/dashboard/combos","/dashboard/endpoint","/dashboard/providers","/dashboard/usage"]);
  expect(inventory["/dashboard"]).toEqual(inventory["/dashboard/endpoint"]);
  for (const [path, calls] of Object.entries(inventory))
    for (const call of calls) expect(allowed.has(call),path+": "+call).toBe(true);
  for (const p of Object.keys(viewerPages)) expect(inventory[p]).toHaveLength(common.length+1);
  for (const path of ["/dashboard/cli-tools","/dashboard/providers/[id]","/dashboard/mitm","/dashboard/proxy-pools"])
    expect(inventory[path]).toEqual(common);
});

describe("viewer usage summary", () => {
  const page = viewerPage("/dashboard/usage");
  const legacyTotals = {
    totalRequests: 1, totalPromptTokens: 3, totalCompletionTokens: 2, totalCachedTokens: 0, totalCost: 0,
  };
  let container, root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    document.cookie = "locale=en";
    await reloadTranslations();
    vi.unstubAllGlobals();
  });

  async function mount(stats, locale = "en") {
    const fetcher = vi.fn(async path => {
      if (path === "/i18n/literals/tr.json") return Response.json(tr);
      if (path === page.api) return Response.json(stats);
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetcher);
    document.cookie = `locale=${locale}`;
    await reloadTranslations();
    fetcher.mockClear();
    await act(async () => root.render(createElement(ViewerPage, { page })));
    expect(fetcher.mock.calls).toEqual([[page.api, expect.objectContaining({ cache: "no-store" })]]);
  }

  function metrics() {
    return [...container.querySelectorAll("dt")].map(term => [
      term.textContent,
      term.nextElementSibling.querySelector(".metric-value").textContent,
      term.nextElementSibling.querySelector(".text-text-muted")?.textContent ?? null,
    ]);
  }

  it.each([
    ["en", ["Requests", "Input tokens", "Output tokens", "Cached tokens", "Estimated cost"], "Last 7 days",
      "Partial", "$0.000007", "Requests awaiting a price: 1"],
    ["tr", ["İstekler", "Girdi tokenları", "Çıktı tokenları", "Önbellek tokenları", "Tahmini maliyet"], "Son 7 gün",
      "Kısmi", "$0,000007", "Fiyat bekleyen istek sayısı: 1"],
  ])("shows mixed measurements, precise USD and pending coverage in %s", async (locale, labels, period, partial, money, pending) => {
    const privateMarker = "private-fixture";
    await mount({
      totalRequests: 7, totalPromptTokens: 89, totalCompletionTokens: 6, totalCachedTokens: 0, totalCost: 0.000007,
      partialUsage: 1, usageUnreported: 2, inputUnreported: 2, outputUnreported: 3, unknownCosts: 4, pendingCosts: 1,
      byModel: { [privateMarker]: {} }, byAccount: { [privateMarker]: {} }, byApiKey: { [privateMarker]: {} },
      byEndpoint: { [privateMarker]: {} }, recentRequests: [{ endpoint: privateMarker }],
      keys: [{ id: "fixture", name: privateMarker }], providers: [{ provider: privateMarker }],
      combos: [{ id: "fixture", name: privateMarker, models: [privateMarker] }],
    }, locale);
    expect(container.textContent).toContain(period);
    expect(metrics()).toEqual([
      [labels[0], "7", null], [labels[1], `89 · ${partial}`, null], [labels[2], `6 · ${partial}`, null],
      [labels[3], `0 · ${partial}`, null], [labels[4], `${money} · ${partial}`, pending],
    ]);
    expect(container.innerHTML).not.toContain(privateMarker);
    expect(container.querySelectorAll("ul, a, button")).toHaveLength(0);
  });

  it.each([
    ["en", "Not measured", "Unknown"],
    ["tr", "Ölçülmedi", "Bilinmiyor"],
  ])("shows wholly unmeasured usage and unknown cost in %s", async (locale, unmeasured, unknown) => {
    await mount({
      ...legacyTotals, totalPromptTokens: 0, totalCompletionTokens: 0,
      inputUnreported: 1, outputUnreported: 1, usageUnreported: 1, unknownCosts: 1, pendingCosts: 0,
    }, locale);
    expect(metrics().map(([, value, note]) => [value, note])).toEqual([
      ["1", null], [unmeasured, null], [unmeasured, null], [unmeasured, null], [unknown, null],
    ]);
  });

  it.each([
    ["en", "Awaiting price", "Requests awaiting a price: 1"],
    ["tr", "Fiyat bekliyor", "Fiyat bekleyen istek sayısı: 1"],
  ])("shows a single fully measured request awaiting a tariff in %s", async (locale, awaiting, pending) => {
    await mount({ ...legacyTotals, unknownCosts: 1, pendingCosts: 1 }, locale);
    expect(metrics().map(([, value, note]) => [value, note])).toEqual([
      ["1", null], ["3", null], ["2", null], ["0", null], [awaiting, pending],
    ]);
  });

  it.each([
    [80, 1, "80", "Ölçülmedi", "Bilinmiyor"],
    [0, 0, "0", "0", "$0,00"],
  ])("distinguishes measured zero from a missing output with %i input tokens", async (input, missing, prompt, completion, cost) => {
    await mount({
      ...legacyTotals, totalPromptTokens: input, totalCompletionTokens: 0,
      inputUnreported: 0, outputUnreported: missing, partialUsage: missing,
      usageUnreported: 0, unknownCosts: missing, pendingCosts: 0,
    }, "tr");
    const values = metrics().map(([, value]) => value);
    expect([values[1], values[2], values[4]]).toEqual([prompt, completion, cost]);
  });

  it.each([
    ["custom zero with complete coverage", { unknownCosts: 0, pendingCosts: 0 }, "en", "$0.00"],
    ["custom zero with complete coverage", { unknownCosts: 0, pendingCosts: 0 }, "tr", "$0,00"],
    ["missing coverage counters", {}, "en", "$0.00"],
    ["missing coverage counters", {}, "tr", "$0,00"],
    ["indeterminate legacy cost coverage", { costCoverageIncomplete: true }, "en", "Unknown"],
  ])("handles %s with %j in %s", async (_description, coverage, locale, cost) => {
    await mount({ ...legacyTotals, ...coverage }, locale);
    expect(metrics().map(([, value, note]) => [value, note])).toEqual([
      ["1", null], ["3", null], ["2", null], ["0", null], [cost, null],
    ]);
  });
});
