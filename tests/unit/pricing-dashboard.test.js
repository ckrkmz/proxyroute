// @vitest-environment jsdom
import { readFileSync, readdirSync } from "node:fs";
import { URL as FileURL } from "node:url";
import { parse } from "@babel/parser";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PricingPage from "@/app/(dashboard)/dashboard/pricing/page.js";
import { date, money, versionLabel } from "@/app/(dashboard)/dashboard/pricing/format.js";
import Analytics, { analyticsValue } from "@/app/(dashboard)/dashboard/usage/components/Analytics.js";
import OverviewPageClient from "@/app/(dashboard)/dashboard/_overview/OverviewPageClient.js";
import UsageStats from "@/shared/components/UsageStats.js";
import { ColumnChart, StepChart } from "@/shared/components/charts";
import * as runtime from "@/i18n/runtime";
import { PROVIDER_MODELS } from "open-sse/config/providerModels.js";
import tr from "../../public/i18n/literals/tr.json";

vi.mock("@/shared/components/charts", async importOriginal => ({
  ...await importOriginal(),
  ColumnChart: vi.fn(() => null),
  StepChart: vi.fn(() => null),
}));

const navigation = vi.hoisted(() => ({ search: "", replace: vi.fn() }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(navigation.search),
  useRouter: () => ({ replace: navigation.replace }),
}));

const overviewPath = "/api/pricing/overview";
const syncPath = "/api/models/catalog-sync";
const stamp = "2026-12-29T12:00:00Z";
const provider = "openrouter";
const overview = (overrides = {}) => ({
  days: 30,
  catalog: { scheduled: false, sources: { litellm: { status: "idle" } }, conflicts: { count: 0 } },
  models: [],
  pending: { totalGroups: 0, totalRequests: 0, offset: 0, models: [] },
  ...overrides,
});
const respond = (value, status = 200) => Response.json(value, { status });
const url = input => new URL(input, "http://localhost");
const countCalls = (fetcher, path) => fetcher.mock.calls.filter(([input]) => url(input).pathname === path).length;
const tariff = (rates, source = "litellm", metadata = {}) => ({ rates, pricing: { source, ...metadata } });
const row = (model, applied, fields = {}) => ({ model, provider, requests: 3, cost: null, ...applied, ...fields });

let root;
let container;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.mocked(ColumnChart).mockClear();
});

async function mount(Component = PricingPage) {
  await act(async () => root.render(createElement(Component)));
}

function mockFetch(handler) {
  const fetcher = vi.fn(async (input, init) => handler(url(input), init));
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

function button(label, scope = document.body) {
  const matches = [...scope.querySelectorAll("button")].filter(node => node.textContent.trim() === label);
  expect(matches, label).toHaveLength(1);
  return matches[0];
}

async function click(label, scope) {
  const node = button(label, scope);
  await act(async () => node.click());
}

async function type(input, value) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const screen = () => container.textContent;
const dialog = () => document.querySelector('[role="dialog"]');
const tableRow = model => [...container.querySelectorAll("tr")].find(el => el.querySelector("th")?.textContent.includes(model));
const detailCard = title => [...container.querySelectorAll("details")].find(el => el.querySelector("summary").textContent === title);
const term = (scope, label) => [...scope.querySelectorAll("dt")].find(el => el.textContent === label)?.nextElementSibling.textContent;

it.each([
  ["en", "$0.00", "$0.075", "$0.0125", "$0.0000042", "$5.00E-324"],
  ["tr", "$0,00", "$0,075", "$0,0125", "$0,0000042", "$5,00E-324"],
])("formats prices with the supplied precision in %s", (locale, zero, higher, lower, tiny, smallest) => {
  expect(money(0, locale)).toBe(zero);
  expect(money(0.075, locale)).toBe(higher);
  expect(money(0.0125, locale)).toBe(lower);
  expect(money(0.0000042, locale)).toBe(tiny);
  expect(money(Number.MIN_VALUE, locale)).toBe(smallest);
  expect(money(0.00000000000000001234567890123456, locale)).not.toBe(money(0.00000000000000001234567890123457, locale));
  expect(money(0.071, locale)).not.toBe(money(0.074, locale));
  expect(money(null, locale)).toBe("Unknown");
});

it.each([
  ["en", "Dec 29, 2026"],
  ["tr", "29 Ara 2026"],
])("shows the same snapshot day in a western time zone in %s", async (locale, dayLabel) => {
  vi.stubEnv("TZ", "America/Los_Angeles");
  expect(new Date("2026-12-29").getDate()).toBe(28);
  vi.spyOn(runtime, "getCurrentLocale").mockReturnValue(locale);
  const day = "2026-12-29";
  const invalidDay = "2026-02-31";
  const bundled = tariff({ input: 0, output: 0 }, "snapshot", { syncedAt: day, version: day, tariffVersion: 3, validFrom: stamp });
  const invalid = tariff({ input: 0, output: 0 }, "snapshot", { syncedAt: invalidDay, version: invalidDay });
  mockFetch(() => respond(overview({
    catalog: { ...overview().catalog, snapshot: { syncedAt: day } },
    models: [row("bundled-model", bundled), row("bad-day-model", invalid)],
  })));
  await mount();
  expect(screen()).toContain(`Bundled price list from ${dayLabel}.`);
  const scope = async name => {
    const toggle = button("Show details", tableRow(name));
    await click("Show details", tableRow(name));
    return document.getElementById(toggle.getAttribute("aria-controls"));
  };
  const detail = await scope("bundled-model");
  expect(term(detail, "Version")).toBe(dayLabel);
  expect(term(detail, "Last synced")).toBe(dayLabel);
  expect(term(detail, "Tariff version")).toBe("3");
  const localTime = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium", timeStyle: "short", timeZone: "America/Los_Angeles",
  }).format(new Date(stamp));
  expect(term(detail, "Valid from")).toBe(localTime);
  expect(versionLabel(stamp, locale)).toBe(localTime);
  const invalidDetail = await scope("bad-day-model");
  expect(term(invalidDetail, "Last synced")).toBe("—");
  expect(term(invalidDetail, "Version")).toBe("—");
  expect(date("3", locale)).toBe("—");
  expect(versionLabel("3", locale)).toBe("3");
  expect(versionLabel("legacy", locale)).toBe("legacy");
});

it.each([["en", "."], ["tr", ","]])("shows source states, freshness, coverage and conflict values in %s", async (locale, decimal) => {
  vi.spyOn(runtime, "getCurrentLocale").mockReturnValue(locale);
  const data = overview();
  const fetcher = mockFetch(() => respond(data));
  await mount();
  expect(screen()).toContain("LiteLLM");
  expect(screen()).toContain("models.dev");
  expect(screen()).toContain("Not started");
  expect(screen()).toContain("Automatic sync is off. You can still sync manually.");
  expect(screen()).toContain("Unknown");

  data.catalog = {
    scheduled: null,
    sources: {
      litellm: { status: "ok", lastVerifiedAt: stamp, warning: "not-verified-24h", retryAt: stamp, lastError: "http-502" },
      "models.dev": { status: "degraded", warning: "not-verified-24h", coverageLoss: { missing: 4, incomplete: 2, capabilitiesMissing: 3, bulk: true } },
    },
    conflicts: { count: 2, details: [{ provider, model: "test/model", fields: ["input", "tiers", "serviceTiers"], values: { input: { litellm: 0.071, "models.dev": 0.074 } } }] },
    snapshot: { syncedAt: stamp },
  };

  fetcher.mockImplementationOnce(async () => respond({ result: { status: "unchanged" } }));
  await click("Sync now");
  expect(screen()).toContain("Automatic sync status is unknown.");
  expect(screen()).toContain("Not verified for 24 hours");
  expect(screen()).toContain("Never verified");
  expect(screen()).toContain("Reduced coverage");
  expect(screen()).toContain("The source returned HTTP 502.");
  expect(screen()).toContain("The last valid prices are kept for affected records.");
  for (const item of ["Missing records4", "Incomplete records2", "Missing capabilities3", "Widespread coverage lossYes", "Bundled price list from"]) {
    expect(screen()).toContain(item);
  }
  const conflicts = [...container.querySelectorAll("details")].find(detail => detail.querySelector("summary")?.textContent.includes("Price differences"));
  expect(conflicts.open).toBe(false);
  await act(async () => conflicts.querySelector("summary").click());
  expect(conflicts.open).toBe(true);
  expect(conflicts.textContent).toContain("Showing 1 of 2 price differences.");
  expect(conflicts.textContent).toContain(`LiteLLM $0${decimal}071`);
  expect(conflicts.textContent).toContain(`models.dev $0${decimal}074`);
  expect(conflicts.textContent).toContain("Context tiersValues differ.");
  expect(conflicts.textContent).toContain("Service tiersValues differ.");
});

describe("sync outcomes", () => {
  it.each([
    [200, { result: { status: "updated", pricedModels: null } }, "Pricing sources updated."],
    [200, { result: { status: "unchanged", pricedModels: 6 } }, "Pricing sources are up to date."],
    [503, { result: { status: "partial", sources: { litellm: { status: "updated" }, "models.dev": { status: "error" } } } }, "Pricing sources were refreshed only in part."],
    [503, { result: null }, "Neither pricing source could be verified."],
    [503, { code: "audit_unavailable", result: null }, "The pricing refresh did not start"],
    [403, {}, "Administrator access required."],
    [200, undefined, "The pricing refresh result is unknown."],
    [null, null, "The pricing refresh result is unknown."],
  ])("announces status %s and refetches", async (status, body, expected) => {
    let fetched = false;
    const fetcher = mockFetch((request, init) => {
      if (request.pathname === syncPath) {
        expect(init.method).toBe("POST");
        if (status == null) throw new Error("offline");
        return body === undefined ? new Response("wrong body", { status }) : respond(body, status);
      }
      if (fetched) return respond({}, 500);
      fetched = true;
      return respond(overview());
    });
    await mount();
    await click("Sync now");
    expect(countCalls(fetcher, overviewPath)).toBe(2);
    const notice = container.querySelector('[role="status"]');
    expect(notice.textContent).toContain(expected);
    expect(screen()).toContain("may be out of date");
    if (body?.result?.status === "partial") {
      expect(notice.textContent).toContain("LiteLLM · Verified");
      expect(notice.textContent).toContain("models.dev · Check failed");
    }
    if (body?.result?.pricedModels === null) expect(notice.textContent).not.toContain("Priced models:");
    if (body?.result?.pricedModels === 6) expect(notice.textContent).toContain("Priced models: 6");
  });
});

it("retries first-load errors without publishing false zeroes or empty states", async () => {
  let fail = true;
  mockFetch(() => fail ? respond({}, 500) : respond(overview()));
  await mount();
  expect(screen()).toContain("Could not load pricing.");
  expect(screen()).not.toMatch(/Models in use|No requests|No models|\$0\.00/);
  fail = false;
  await click("Try again");
  expect(screen()).toContain("Models in use");
  expect(screen()).toContain("No requests are awaiting a price.");
});

it("shows the admin access requirement on a 403", async () => {
  mockFetch(() => respond({}, 403));
  await mount();
  expect(screen()).toContain("Administrator access required.");
  expect(screen()).not.toMatch(/No models|Models in use|No requests/);
});

it("separates past cost and current prices and expands variants, tiers and provenance", async () => {
  const custom = tariff({ input: 0.075, output: 0.0125 }, "user", { apiEquivalent: true });
  const underlying = tariff({ input: 0.071, output: 3, tiers: [{ above: 10000, input: 0.074, output: 0.075 }, { above: 20000, cached: 0.3 }] }, "models.dev", {
    ref: "source/vendor/model", version: "2", tariffVersion: 2, validFrom: stamp, validTo: "2026-12-30T12:00:00Z",
  });
  const long = "custom-" + "a".repeat(193);
  mockFetch(() => respond(overview({
    models: [
      row("free-id", tariff({ input: 0, output: 0 }), { cost: 0 }),
      row("not-free-id", tariff({ input: 0, output: 0, tiers: [{ above: 10000, output: 1 }] }), { cost: 0 }),
      row("unknown-id", tariff(null, null)),
      row(long, custom, {
        cost: 0.0000042, currentDefault: { applied: custom, underlying },
        usageVariants: [
          { resolvedModel: "resolved-name", serviceTier: "priority", requests: 2, applied: underlying, underlying },
          { resolvedModel: "another-variant", serviceTier: null, requests: 1, applied: null, underlying: null },
        ],
      }),
      row("unused-id", custom, { requests: 0, cost: 0 }),
    ],
  })));
  await mount();
  expect(screen()).toContain("Known cost, last 30 days");
  expect(screen()).toContain("Current price");
  expect(tableRow("free-id").textContent).toMatch(/\$0\.00.*Recorded zero.*Free/);
  expect(tableRow("not-free-id").textContent).not.toContain("Free");
  expect(tableRow("unknown-id").textContent).toMatch(/Unknown.*Awaiting price/);
  expect(tableRow(long).textContent).toMatch(/\$0\.0000042.*models.dev.*Awaiting price.*Edit price.*Reset price/);
  expect(tableRow(long).cells[2].textContent).toContain("Input $0.071Output $3.00");
  expect(tableRow("unused-id").textContent).toContain("No usage");
  expect(screen()).not.toContain("resolved-name");
  await type(container.querySelector('[aria-label="Filter models"]'), "resolved-name");
  expect(tableRow("unknown-id")).toBeUndefined();
  const toggle = button("Show details", tableRow(long));
  await click("Show details", tableRow(long));
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  const detail = document.getElementById(toggle.getAttribute("aria-controls"));
  for (const text of [
    long, "source/vendor/model", "Tariff version2", "Version2", "Valid from", "Valid to", "Above 10,000 prompt tokens", "Above 20,000 prompt tokens",
    "Input$0.074Inherited", "Output$0.075Inherited", "Underlying source price", "resolved-name", "priority", "Current underlying price", "another-variant", "Default", "Awaiting price",
  ]) expect(detail.textContent).toContain(text);
  expect(term(detail.querySelectorAll("section")[0], "Input")).toBe("$0.075");
  expect(term(detail.querySelectorAll("section")[1], "Input")).toBe("$0.071");
  const variants = detail.querySelectorAll("section")[2];
  expect(term(variants, "Input")).toBe("$0.071");
  expect(variants.textContent).toContain("Input$0.074Inherited");
  expect(detail.textContent).toContain("Reasoning—");
});

it.each([
  ["en", "Models awaiting a price", "Awaiting price", "Free", "Input $1.00Output $2.00", "Input $0.00Output $0.00"],
  ["tr", "Fiyat bekleyen modeller", "Fiyat bekliyor", "Ücretsiz", "Girdi $1,00Çıktı $2,00", "Girdi $0,00Çıktı $0,00"],
])("counts only models with an unpriced applied usage variant in %s", async (locale, count, awaiting, freeLabel, paidText, freeText) => {
  const paid = tariff({ input: 1, output: 2 }, "models.dev");
  const free = tariff({ input: 0, output: 0 });
  const unknown = tariff(null, null);
  const usage = (pricingModel, routedModel, applied) => ({ pricingModel, routedModel, requests: 1, applied });
  mockFetch(({ pathname }) => pathname === "/i18n/literals/tr.json" ? respond(tr) : respond(overview({ models: [
    row("gpt-e2e(high)", unknown, {
      cost: 0.00024, usageVariants: [usage("gpt-e2e(high)", "gpt-e2e", paid)],
    }),
    row("lab/e2e:free(high)", unknown, {
      cost: 0, usageVariants: [usage("lab/e2e:free(high)", "lab/e2e:free", free)],
    }),
    row("unknown-model", unknown, { usageVariants: [usage(null, null, null)] }),
  ] })));
  try {
    await setDashboardLocale(locale);
    await mount();
    await setDashboardLocale(locale);
    expect(term(container, count)).toBe("1");
    expect(term(container, runtime.translate("Priced from catalog"))).toBe("2");
    const paidRow = tableRow("gpt-e2e(high)");
    expect(paidRow.cells[1].textContent).toContain(locale === "tr" ? "$0,00024" : "$0.00024");
    expect(paidRow.cells[2].textContent).toContain(paidText);
    expect(paidRow.cells[2].textContent).not.toContain(awaiting);
    const freeRow = tableRow("lab/e2e:free(high)");
    expect(freeRow.cells[2].textContent).toContain(freeText);
    expect(freeRow.cells[2].textContent).toContain(freeLabel);
    expect(freeRow.cells[2].textContent).not.toContain(awaiting);
    expect(tableRow("unknown-model").cells[2].textContent).toContain(awaiting);
    await click(awaiting, container);
    expect(tableRow("gpt-e2e(high)")).toBeUndefined();
    expect(tableRow("lab/e2e:free(high)")).toBeUndefined();
    expect(tableRow("unknown-model")).toBeDefined();
  } finally {
    await setDashboardLocale("en");
  }
});

it("shows multiple current prices in Turkish when tier rates differ and keeps mixed rows in the awaiting filter", async () => {
  const price = tariff({ input: 1, output: 2, tiers: [{ above: 10000, output: 3 }] });
  const different = tariff({ input: 1, output: 2, tiers: [{ above: 10000, output: 4 }] });
  const same = tariff({ tiers: [{ output: 3, above: 10000 }], output: 2, input: 1 });
  const unknown = tariff(null, null);
  const usage = (applied, serviceTier) => ({ pricingModel: "lab/tier-test", serviceTier, requests: 1, applied });
  mockFetch(({ pathname }) => pathname === "/i18n/literals/tr.json" ? respond(tr) : respond(overview({ models: [
    row("different-tiers", price, { usageVariants: [usage(price, null), usage(different, "priority"), usage(null, "flex")] }),
    row("same-tiers", unknown, { usageVariants: [usage(price, null), usage(same, "priority")] }),
  ] })));
  try {
    await setDashboardLocale("tr");
    await mount();
    await setDashboardLocale("tr");
    const mixed = tableRow("different-tiers").cells[2].textContent;
    expect(mixed).toContain("Birden fazla fiyat");
    expect(mixed).toContain("Fiyat bekliyor");
    expect(mixed).not.toContain("$");
    expect(tableRow("same-tiers").cells[2].textContent).toContain("Girdi $1,00Çıktı $2,00");
    expect(term(container, "Fiyat bekleyen modeller")).toBe("1");
    await click("Fiyat bekliyor", container);
    expect(tableRow("different-tiers")).toBeDefined();
    expect(tableRow("same-tiers")).toBeUndefined();
  } finally {
    await setDashboardLocale("en");
  }
});

it("searches for all listed Cloudflare and custom model IDs by exact name", async () => {
  const cloudflareIds = PROVIDER_MODELS["cloudflare-ai"].map(({ id }) => id).filter(id => id.startsWith("@cf/"));
  const ids = [...cloudflareIds, "claude-qa@20261111", "lab/m@preset", "lab/task-1"];
  const custom = tariff({ input: 2, output: 3 }, "user");
  mockFetch(() => respond(overview({ models: ids.map(model => row(model, custom, {
    provider: model.startsWith("@cf/") ? "cloudflare-ai" : provider, requests: 0,
  })) })));
  await mount();
  for (const id of ids) {
    await type(container.querySelector('input[type="search"]'), id.toUpperCase());
    const shown = [...container.querySelectorAll("th span[title]")].map(node => node.title);
    expect(shown).toContain(id);
    expect(shown.every(model => model.includes(id))).toBe(true);
  }
});

it("shows known amounts, partial coverage, unknown costs, and no usage distinctly", async () => {
  const price = tariff({ input: 1, output: 2 });
  const models = [
    row("partial-zero", price, { cost: 0, costPartial: true }),
    row("partial-positive", price, { cost: 0.0125, costPartial: true }),
    row("partial-null", price, { cost: null, costPartial: true }),
    row("partial-unused", price, { requests: 0, cost: 0, costPartial: true }),
    row("complete-zero", price, { cost: 0, costPartial: false }),
    row("legacy-zero", price, { cost: 0 }),
    row("complete-positive", price, { cost: 0.075, costPartial: false }),
  ];
  mockFetch(() => respond(overview({ models })));
  await mount();
  const costCell = id => tableRow(id).querySelector("td").textContent;
  expect(costCell("partial-zero")).toContain("$0.00Partial");
  expect(costCell("partial-positive")).toContain("$0.0125Partial");
  expect(costCell("partial-positive")).toContain("Cost is known for only some requests.");
  expect(costCell("partial-null")).toContain("Unknown");
  expect(costCell("partial-unused")).toContain("No usage");
  for (const id of ["partial-zero", "partial-positive", "partial-null", "partial-unused"]) {
    expect(costCell(id)).not.toContain("Recorded zero");
  }
  expect(costCell("partial-null")).not.toContain("Partial");
  expect(costCell("partial-unused")).not.toContain("Partial");
  expect(costCell("complete-zero")).toContain("$0.00Recorded zero");
  expect(costCell("legacy-zero")).toContain("$0.00Recorded zero");
  expect(costCell("complete-positive")).toContain("$0.075");
});

it("shows and searches pricing products and distinct provider responses without duplicate variant keys", async () => {
  const free = tariff({ input: 0, output: 0 });
  const custom = tariff({ input: 7, output: 7 }, "user");
  const responseModel = "vendor/m";
  const model = "requested-model";
  mockFetch(() => respond(overview({ models: [
    row(model, custom, { usageVariants: [
      { pricingModel: "vendor/m:free", resolvedModel: responseModel, serviceTier: "priority", requests: 1, applied: free },
      { pricingModel: "vendor/m:tee", resolvedModel: responseModel, serviceTier: "priority", requests: 1, applied: custom },
      { pricingModel: "legacy-product", resolvedModel: "legacy-product", serviceTier: null, requests: 1, applied: custom },
      { pricingModel: null, resolvedModel: null, serviceTier: null, requests: 1, applied: null },
    ] }),
    row("unrelated-model", free),
  ] })));
  const errors = vi.spyOn(console, "error");
  await mount();
  await click("Show details", tableRow(model));
  const products = () => [...container.querySelectorAll("dt")].filter(el => el.textContent === "Pricing product");
  expect(products().map(el => el.nextElementSibling.textContent)).toEqual(["vendor/m:free", "vendor/m:tee", "legacy-product", "Unknown"]);
  const cards = products().map(el => el.closest("dl").parentElement);
  expect(cards.map(card => term(card, "Provider response model"))).toEqual([responseModel, responseModel, undefined, undefined]);
  expect(term(cards[0], "Input")).toBe("$0.00");
  expect(term(cards[1], "Input")).toBe("$7.00");
  for (const query of ["vendor/m:tee", "vendor/m:free", responseModel]) {
    await type(container.querySelector('[aria-label="Filter models"]'), query);
    expect(tableRow(model)).toBeDefined();
    expect(tableRow("unrelated-model")).toBeUndefined();
  }
  expect(errors.mock.calls.flat().join(" ")).not.toMatch(/same key/);
});

it("labels a custom product and its dated response separately in Turkish", async () => {
  const product = "gpt-qa-5";
  const response = "gpt-qa-5-2026-04-23";
  const applied = tariff({ input: 7, output: 7 }, "user");
  mockFetch(({ pathname }) => pathname === "/i18n/literals/tr.json" ? respond(tr) : respond(overview({
    models: [row("request-alias", applied, { usageVariants: [
      { pricingModel: product, resolvedModel: response, requests: 1, applied },
    ] })],
  })));
  await mount();
  await type(container.querySelector('[aria-label="Filter models"]'), "2026-04-23");
  await click("Show details", tableRow("request-alias"));
  try {
    await setDashboardLocale("tr");
    expect(term(container, "Fiyatlandırılan ürün")).toBe(product);
    expect(term(container, "Sağlayıcının döndürdüğü model")).toBe(response);
  } finally {
    await setDashboardLocale("en");
  }
});

it("shows all five current routed tariff rates and preserves the recorded costs in Turkish", async () => {
  const product = "gpt-qa-5";
  const exact = `${product}(high)`;
  const dated = "gpt-qa-5-2026-04-23";
  const astra = "gpt-6.3-astra";
  const context = `${astra}[1m]`;
  const freeProduct = "vendor/m:free";
  const freeName = `${freeProduct}(high)`;
  const alternateProduct = "qa/alternate-route";
  const alternateRef = "openai/qa/alternate-catalog-name";
  const price = (input, output, ref, source = "models.dev") => tariff({ input, output }, source, { ref });
  const base = price(1, 2, `openai/${product}`);
  const baseOverride = price(7, 7, `openai/${product}`, "user");
  const exactOverride = price(3, 3, `openai/${exact}`, "user");
  const free = price(0, 0, `openrouter/${freeProduct}`);
  const unknown = tariff(null, null);
  let applied = base;
  const variant = (pricingModel, routedModel, resolvedModel, applied, underlying = applied) => ({
    pricingModel, routedModel, resolvedModel, serviceTier: null, requests: 1, applied, underlying,
  });
  mockFetch(({ pathname }) => pathname === "/i18n/literals/tr.json" ? respond(tr) : respond(overview({
    models: [
      row(exact, unknown, { provider: "openai", cost: 0.00012, usageVariants: [
        variant(exact, product, dated, applied, base),
        variant(exact, alternateProduct, dated, price(5, 6, alternateRef)),
        variant(exact, null, dated, unknown),
      ] }),
      row(context, unknown, { provider: "cx", cost: 0.00045, usageVariants: [
        variant(context, astra, astra, price(4, 5, `openai/${astra}`)),
      ] }),
      row(freeName, unknown, { cost: 0, usageVariants: [
        variant(freeName, freeProduct, freeProduct, free),
      ] }),
    ],
  })));
  const errors = vi.spyOn(console, "error");
  const detail = async model => {
    const toggle = tableRow(model).querySelector("button[aria-controls]");
    await act(async () => toggle.click());
    await setDashboardLocale("tr");
    return document.getElementById(toggle.getAttribute("aria-controls"));
  };
  const prices = scope => [...scope.querySelectorAll("h4")].filter(node =>
    node.textContent === "Uygulanan güncel fiyat").map(node => node.parentElement);
  const assertRate = (scope, input, output, reference) => {
    expect(scope).toBeDefined();
    expect(term(scope, "Girdi")).toBe(input);
    expect(term(scope, "Çıktı")).toBe(output);
    expect(term(scope, "Tarife ürünü")).toBe(reference);
  };

  try {
    await setDashboardLocale("tr");
    await mount();
    expect(tableRow(context).cells[1].textContent).toContain("$0,00045");
    assertRate(prices(await detail(context))[0], "$4,00", "$5,00", `openai/${astra}`);
    const freePrice = prices(await detail(freeName))[0];
    assertRate(freePrice, "$0,00", "$0,00", `openrouter/${freeProduct}`);
    expect(freePrice.textContent).toContain("Ücretsiz");

    for (const query of ["ALTERNATE-ROUTE", alternateRef]) {
      await type(container.querySelector('input[type="search"]'), query);
      expect(tableRow(context)).toBeUndefined();
      expect(tableRow(exact)).toBeDefined();
    }
    let scope = await detail(exact);
    assertRate(prices(scope)[0], "$1,00", "$2,00", `openai/${product}`);
    assertRate(prices(scope)[1], "$5,00", "$6,00", alternateRef);
    expect(term(prices(scope)[2], "Tarife ürünü")).toBeUndefined();
    expect(term(scope, "Sağlayıcının döndürdüğü model")).toBe(dated);
    expect(tableRow(exact).cells[1].textContent).toContain("$0,00012");

    for (const [current, value, reference] of [
      [baseOverride, "$7,00", `openai/${product}`],
      [exactOverride, "$3,00", undefined],
    ]) {
      applied = current;
      await act(async () => root.render(createElement(PricingPage, { key: value })));
      scope = await detail(exact);
      assertRate(prices(scope)[0], value, value, reference);
      expect(term(prices(scope)[0], "Eşleşen referans")).toBe(reference ? undefined : `openai/${exact}`);
      expect(tableRow(exact).cells[1].textContent).toContain("$0,00012");
    }
    expect(errors.mock.calls.flat().join(" ")).not.toMatch(/same key/);
  } finally {
    await setDashboardLocale("en");
  }
});

it("validates all rates, keeps explicit zero and omits empty optional fields", async () => {
  const applied = tariff({ input: 1, output: 2, cached: 0.1, reasoning: 0.2 }, "user");
  const underlying = tariff({ input: 0.5, output: 1, tiers: [{ above: 2000, input: 1 }] });
  const data = overview({ models: [row("vendor/model:free", applied, { currentDefault: { applied, underlying } })] });
  const fetcher = mockFetch((request, init) => request.pathname === "/api/pricing" && init.method === "PATCH"
    ? respond({ [provider]: {} }) : respond(data));
  await mount();
  const opener = button("Edit price");
  await click("Edit price");
  const popup = dialog();
  expect(popup.getAttribute("aria-modal")).toBe("true");
  expect(popup.textContent).toContain("Underlying source price");
  expect(popup.textContent).toContain("one flat rate");
  const field = name => [...popup.querySelectorAll("label")].find(label => label.textContent.replaceAll("*", "").trim() === name).control;
  expect(document.activeElement).toBe(field("Input"));
  for (const invalid of ["1e3", "1,5", "0x10", "-1", "+1", "1000001"]) {
    await type(field("Input"), invalid);
    await click("Save price", popup);
    expect(field("Input").getAttribute("aria-invalid")).toBe("true");
    expect(countCalls(fetcher, "/api/pricing")).toBe(0);
  }
  await type(field("Input"), "0.0000042");
  await type(field("Cache read"), "");
  await type(field("Reasoning"), "");
  await type(field("1-hour cache write"), "0");
  await click("Save price", popup);
  const patches = fetcher.mock.calls.filter(([, init]) => init?.method === "PATCH");
  expect(patches).toHaveLength(1);
  expect(JSON.parse(patches[0][1].body)).toEqual({ [provider]: { "vendor/model:free": { input: 0.0000042, output: 2, cache_creation_1h: 0 } } });
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(opener);
  expect(countCalls(fetcher, overviewPath)).toBe(2);
});

it("blocks an existing exact custom price in add mode", async () => {
  const fetcher = mockFetch(() => respond(overview({
    models: [row("vendor/model:free", tariff({ input: 0, output: 0 }, "user"))],
  })));
  await mount();
  await click("Add custom price");
  const popup = dialog();
  const [providerInput, modelInput, input, output] = popup.querySelectorAll("input");
  await type(providerInput, provider);
  await type(modelInput, "vendor/model:free");
  await type(input, "1");
  await type(output, "2");
  expect(popup.textContent).toContain("Edit its existing row.");
  expect(button("Save price", popup).disabled).toBe(true);
  expect(countCalls(fetcher, "/api/pricing")).toBe(0);
});

it("rechecks for a custom price that was added since the overview loaded", async () => {
  let current = overview();
  const fetcher = mockFetch(() => respond(current));
  await mount();
  await click("Add custom price");
  const popup = dialog();
  const [providerInput, modelInput, input, output] = popup.querySelectorAll("input");
  await type(providerInput, provider);
  await type(modelInput, "vendor/model:free");
  await type(input, "1");
  await type(output, "2");
  current = overview({ models: [row("vendor/model:free", tariff({ input: 0, output: 0 }, "user"))] });
  await click("Save price", popup);
  expect(popup.textContent).toContain("Edit its existing row.");
  expect(input.value).toBe("1");
  expect(output.value).toBe("2");
  expect(countCalls(fetcher, overviewPath)).toBe(2);
  expect(countCalls(fetcher, "/api/pricing")).toBe(0);
});

it("blocks duplicate saves and closure while pending, then keeps input after a failed response", async () => {
  let reply;
  const fetcher = mockFetch((request, init) => init?.method === "PATCH" ? new Promise(resolve => { reply = resolve; }) : respond(overview({
    models: [row("save-target", tariff({ input: 1, output: 2 }, "user"))],
  })));
  await mount();
  await click("Edit price");
  const popup = dialog();
  const input = popup.querySelector("input");
  await type(input, "5");
  const submit = button("Save price", popup);
  await act(async () => { submit.click(); submit.click(); });
  expect(countCalls(fetcher, "/api/pricing")).toBe(1);
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(dialog()).toBe(popup);
  await act(async () => reply(new Response("unreadable")));
  expect(dialog().textContent).toContain("The response could not be read.");
  expect(input.value).toBe("5");
  expect(button("Save price", popup).disabled).toBe(false);
});

it("only deletes the confirmed exact provider and suffixed model, and supports retry", async () => {
  const models = ["vendor/model", "vendor/model:free"].map(model => row(model, tariff({ input: 0, output: 0 }, "user")));
  let resetCount = 0;
  const fetcher = mockFetch((request, init) => {
    if (init?.method === "DELETE") {
      resetCount++;
      return resetCount === 1 ? respond({}, 500) : respond({});
    }
    return respond(overview({ models }));
  });
  const selected = () => tableRow("vendor/model:free");
  await mount();
  await click("Reset price", selected());
  expect(dialog().textContent).toContain("openrouter / vendor/model:free");
  await click("Cancel", dialog());
  expect(countCalls(fetcher, "/api/pricing")).toBe(0);
  await click("Reset price", selected());
  await click("Reset price", dialog());
  expect(dialog().textContent).toContain("Could not reset the price.");
  await click("Reset price", dialog());
  const deletes = fetcher.mock.calls.filter(([, init]) => init?.method === "DELETE");
  expect(deletes).toHaveLength(2);
  for (const [input] of deletes) expect(Object.fromEntries(url(input).searchParams)).toEqual({ provider, model: "vendor/model:free" });
  expect(dialog()).toBeNull();
  expect(countCalls(fetcher, overviewPath)).toBe(2);
});

function pendingPage(offset, count = 29, name = "pending") {
  return {
    offset, totalGroups: count, totalRequests: count * 2,
    models: Array.from({ length: Math.max(0, Math.min(count - offset, 25)) }, (_, index) => ({
      provider, model: name + "-" + (offset + index), serviceTier: null, pendingRequests: 2, firstUsageAt: stamp, lastUsageAt: stamp,
    })),
  };
}

it("paginates pending groups and keeps newer refreshes when a stale page arrives", async () => {
  let release;
  let holdNext = false;
  let refreshed = false;
  let total = 29;
  const fetcher = mockFetch(request => {
    if (request.pathname === syncPath) {
      refreshed = true;
      return respond({ result: { status: "updated" } });
    }
    const offset = Number(request.searchParams.get("offset"));
    expect(request.searchParams.get("limit")).toBe("25");
    if (offset === 25 && holdNext) return new Promise(resolve => { release = resolve; });
    return respond(overview({ pending: pendingPage(offset, total, refreshed ? "fresh" : "pending") }));
  });
  await mount();
  expect(screen()).toContain("1–25 of 29");
  await click("Next");
  expect(screen()).toContain("26–29 of 29");
  expect(screen()).toContain("pending-28");
  await click("Previous");
  holdNext = true;
  await click("Next");
  await click("Sync now");
  expect(screen()).toContain("fresh-0");
  await act(async () => release(respond(overview({ pending: pendingPage(25, 29, "stale") }))));
  expect(screen()).not.toContain("stale-25");
  expect(screen()).toContain("1–25 of 29");

  holdNext = false;
  await click("Next");
  total = 11;
  await click("Sync now");
  expect(screen()).toContain("1–11 of 11");
  expect(screen()).toContain("fresh-10");
  expect(fetcher.mock.calls.map(([input]) => url(input).searchParams.get("offset")).slice(-2)).toEqual(["25", "0"]);
});

it("requests estimates on demand, checks identity and paginates separate record pages", async () => {
  let mismatch = true;
  const fetcher = mockFetch(request => {
    const model = request.searchParams.get("model");
    if (!model) return respond(overview({ pending: pendingPage(0, 1) }));
    const offset = Number(request.searchParams.get("estimateOffset"));
    expect(request.searchParams.get("provider")).toBe(provider);
    expect(request.searchParams.get("estimateLimit")).toBe("100");
    expect(request.searchParams.has("serviceTier")).toBe(false);
    return respond({ models: [{ model: "ignored-data" }], estimate: {
      provider, model: mismatch ? "wrong" : model, serviceTier: null, offset, limit: 100,
      estimatedAt: stamp, estimatedCost: offset === 0 ? null : 0.0000042,
      estimatedRequests: offset === 0 ? 0 : 1, scannedRequests: offset === 0 ? 100 : 2, hasMore: offset === 0,
    } });
  });
  await mount();
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(screen()).not.toContain("Calculating estimate");
  await click("Estimate at today's price");
  expect(screen()).toContain("Could not load the estimate.");
  mismatch = false;
  await click("Try again");
  expect(screen()).toContain("This page cannot be estimated.");
  expect(screen()).toContain("0 of 100 records on this page");
  expect(screen()).toContain("Records 1–100");
  expect(screen()).not.toContain("$0.00");
  await click("Next records");
  expect(screen()).toContain("$0.0000042");
  expect(screen()).toContain("Records 101–102");
  expect(screen()).not.toContain("ignored-data");
});

it("ignores estimates from an older selection and clears estimates after sync", async () => {
  let finishFirst;
  mockFetch(request => {
    if (request.pathname === syncPath) return respond({ result: { status: "updated" } });
    const model = request.searchParams.get("model");
    if (!model) return respond(overview({ pending: pendingPage(0, 2) }));
    const estimate = {
      provider, model, serviceTier: null, offset: 0, limit: 100,
      estimatedAt: stamp, estimatedCost: model === "pending-0" ? 50 : 2,
      estimatedRequests: 1, scannedRequests: 1, hasMore: false,
    };
    if (model === "pending-0") return new Promise(resolve => { finishFirst = () => resolve(respond({ estimate })); });
    return respond({ estimate });
  });
  await mount();
  const groups = [...container.querySelectorAll("li")].filter(node => node.querySelector("button"));
  await click("Estimate at today's price", groups[0]);
  await click("Estimate at today's price", groups[1]);
  await act(async () => finishFirst());
  expect(groups[1].textContent).toContain("$2.00");
  expect(screen()).not.toContain("$50.00");
  await click("Sync now");
  expect(screen()).not.toContain("$2.00");
});

function analyticsReport(overrides = {}) {
  return {
    totals: { requests: 1 },
    measurements: {},
    latencyMs: {}, range: {}, breakdowns: { provider: [], model: [], apiKey: [], connection: [] },
    timeSeries: [], heatmap: [], errorConnections: [], tariffs: [],
    ...overrides,
  };
}

function modelBreakdown(...rows) {
  return { ...analyticsReport().breakdowns, model: rows };
}

const modelTable = () => [...container.querySelectorAll("table")].find(el => el.caption?.textContent === "Model");
function modelValue(id, label) {
  const table = modelTable();
  const index = [...table.tHead.rows[0].cells].findIndex(cell => cell.querySelector("span").textContent === label);
  const row = [...table.tBodies[0].rows].find(row => row.cells[0].querySelector("span").textContent === id);
  return row.cells[index].textContent;
}

it("shows nested partial token subsets, preserves zero and retries analytics", async () => {
  const measurements = { pendingCosts: 1, splitInput: 600, splitWritten: 150, splitCached: 250, newInput: 200, cacheWritten1h: 0, cacheShare: 41.67, unknownCosts: 1 };
  const data = analyticsReport({
    totals: { requests: 8, inputTokens: 1000, outputTokens: 12, estimatedCost: 0.0000042, usageUnreported: 1, success: 7, failed: 1, reasoningTokens: null },
    measurements,
    breakdowns: modelBreakdown({ id: "split-model", requests: 8, tokens: 1012, measuredInput: 1000, ...measurements }),
  });
  let fail = true;
  const fetcher = mockFetch(() => fail ? respond({}, 500) : respond(data));
  await mount(Analytics);
  expect(screen()).toContain("Could not load analytics.");
  fail = false;
  await click("Try again");
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(screen()).toMatch(/Known cost\$0\.0000042 · Partial/);
  const detail = detailCard("Token details");
  expect(detail.open).toBe(false);
  await act(async () => detail.querySelector("summary").click());
  expect(detail.open).toBe(true);
  const findTerm = text => [...detail.querySelectorAll("dt")].find(term => term.textContent === text);
  expect(findTerm("Of which 1-hour writes").closest("dl").parentElement.parentElement).toBe(findTerm("Cache write total").parentElement);
  expect(findTerm("Of which 1-hour writes").nextElementSibling.textContent).toBe("0 · Partial");
  expect(findTerm("Of which reasoning").nextElementSibling.textContent).toBe("Not measured");
  expect(detail.textContent).toContain("The split covers 600 of 1,000 input tokens.");
  for (const [label, value] of [
    ["Cache read", "250 · Partial"], ["Cache write total", "150 · Partial"],
    ["New input", "200 · Partial"], ["Cache share", "41.67% · Partial"],
  ]) {
    expect(term(detail, label)).toBe(value);
    expect(modelValue("split-model", label)).toBe(value);
  }
  expect(term(detailCard("Request details"), "Partially measured requests")).toBeUndefined();
  expect(analyticsValue({ requests: 0, cost: 0 }, "cost", "en")).toBe("Unknown");
  expect(analyticsValue({ requests: 4, cost: 0, unknownCosts: 4 }, "cost", "en")).toBe("Unknown");
});

it("keeps Gemini input and reasoning when a truncated stream has no output count", async () => {
  mockFetch(() => respond(analyticsReport({
    totals: { requests: 1, inputTokens: 80, outputTokens: null, reasoningTokens: 10, estimatedCost: null },
    measurements: { partialUsage: 1, usageUnreported: 0, inputUnreported: 0, outputUnreported: 1, splitInput: 80, newInput: 80 },
    breakdowns: modelBreakdown({ id: "gemini", requests: 1, tokens: 80, partialUsage: 1, reasoningTokens: 10, measuredInput: 80, splitInput: 80, newInput: 80 }),
  })));
  await mount(Analytics);
  const detail = detailCard("Token details");
  expect(term(detail, "Input tokens")).toBe("80");
  expect(term(detail, "Output tokens")).toBe("Not measured");
  expect(term(detail, "Of which reasoning")).toBe("10 · Partial");
  expect(term(detail, "New input")).toBe("80 · Partial");
  expect(modelValue("gemini", "Of which reasoning")).toBe("10 · Partial");
  expect(modelValue("gemini", "Tokens")).toBe("80 · Partial");
  expect(term(detailCard("Request details"), "Partially measured requests")).toBe("1");
});

it("preserves reported zero in both directions and tolerates older measurement payloads", async () => {
  mockFetch(() => respond(analyticsReport({
    totals: { requests: 1, inputTokens: 0, outputTokens: 0, reasoningTokens: 0 },
    measurements: { partialUsage: 0, splitCached: 0, splitInput: 0 },
    breakdowns: modelBreakdown({ id: "legacy-zero", requests: 1, tokens: 0, reasoningTokens: 0, splitCached: 0 }),
  })));
  await mount(Analytics);
  const detail = detailCard("Token details");
  for (const label of ["Input tokens", "Output tokens", "Of which reasoning", "Cache read"]) {
    expect(term(detail, label)).toBe("0");
  }
  expect(modelValue("legacy-zero", "Tokens")).toBe("0");
  expect(modelValue("legacy-zero", "Cache read")).toBe("0");
  expect(term(detailCard("Request details"), "Partially measured requests")).toBe("0");
});

it("handles overlapping missing counts and marks only affected token directions", () => {
  const known = { requests: 2, inputTokens: 12, outputTokens: 0, tokens: 12, splitCached: 0, cacheWritten1h: 0, reasoningTokens: 0 };
  for (const key of ["inputTokens", "outputTokens", "tokens", "splitCached", "cacheWritten1h", "reasoningTokens"]) {
    expect(analyticsValue(known, key, "en")).toBe(String(known[key]));
    expect(analyticsValue({ ...known, usageUnreported: 1 }, key, "en")).toBe(`${known[key]} · Partial`);
  }
  const overlap = { ...known, usageUnreported: 1, inputUnreported: 1, outputUnreported: 1 };
  expect(analyticsValue(overlap, "inputTokens", "en")).toBe("12 · Partial");
  expect(analyticsValue(overlap, "outputTokens", "en")).toBe("0 · Partial");
  expect(analyticsValue({ ...known, inputUnreported: 2 }, "inputTokens", "en")).toBe("Unknown");
  expect(analyticsValue({ ...known, outputUnreported: 2 }, "outputTokens", "en")).toBe("Unknown");
  expect(analyticsValue({ ...known, outputUnreported: 2 }, "inputTokens", "en")).toBe("12");
  expect(analyticsValue({ ...known, inputUnreported: 2 }, "outputTokens", "en")).toBe("0");
  expect(analyticsValue({ ...known, inputTokens: null }, "inputTokens", "en")).toBe("Not measured");
});

it("keeps null metrics out of the chart and sorts them after known zero and partials", async () => {
  const rows = [
    { id: "unknown-model", requests: 1, tokens: null, cost: null, errorRate: null },
    { id: "measured-zero", requests: 1, tokens: 0, cost: 0, errorRate: 0 },
    { id: "partial-model", requests: 1, tokens: 80, partialUsage: 1, cost: 0.075, errorRate: 0 },
  ];
  mockFetch(() => respond(analyticsReport({
    breakdowns: modelBreakdown(...rows),
    timeSeries: rows.map((row, index) => ({ ...row, timestamp: `2026-12-${index + 20}T00:00:00Z` })),
  })));
  await mount(Analytics);
  const table = modelTable();
  const order = () => [...table.tBodies[0].rows].map(row => row.cells[0].querySelector("span").textContent);
  for (const label of ["Tokens", "Known cost"]) {
    const button = [...table.querySelectorAll("th button")].find(el => el.querySelector("span").textContent === label);
    await act(async () => button.click());
    expect(order()).toEqual(["partial-model", "measured-zero", "unknown-model"]);
    await act(async () => button.click());
    expect(order()).toEqual(["measured-zero", "partial-model", "unknown-model"]);
  }
  expect(modelValue("unknown-model", "Error rate")).toBe("—");
  const select = container.querySelector('[aria-label="Chart metric"]');
  for (const [metric, expected] of [["tokens", [0, 80]], ["cost", [0, 0.075]]]) {
    await act(async () => {
      select.value = metric;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const [chart] = vi.mocked(ColumnChart).mock.lastCall;
    expect(chart.dataKey).toBe(metric);
    expect(chart.data.map(row => row[metric])).toEqual(expected);
    expect(screen()).toContain("Charts include only known measurements.");
  }
});

it("has a Turkish entry for user-facing dashboard literals and preserves placeholders", () => {
  const base = new FileURL("../../src/app/(dashboard)/dashboard/", import.meta.url);
  const files = readdirSync(new FileURL("pricing/", base))
    .filter(name => name.endsWith(".js") && name !== "ModelDiscoveryPanel.js")
    .map(name => "pricing/" + name)
    .concat("usage/components/Analytics.js");
  const codeStrings = new Set(["2-digit", "Content-Type", "DELETE", "PATCH", "POST", "Tab", "USD", "UTC"]);
  const missing = [];
  function visit(node) {
    if (!node || typeof node !== "object") return;
    if (node.type === "JSXText" || node.type === "StringLiteral") {
      const key = node.value.trim().replace(/\s+/g, " ");
      if ((/^[A-Z0-9{]/.test(key) && /[a-z]/.test(key) || ["models.dev", "LiteLLM"].includes(key)) && !codeStrings.has(key)) {
        if (!Object.hasOwn(tr, key)) missing.push(key);
        else expect(tr[key].match(/\{\w+\}/g)?.sort()).toEqual(key.match(/\{\w+\}/g)?.sort());
      }
    }
    for (const [key, child] of Object.entries(node)) {
      if (key === "loc") continue;
      if (Array.isArray(child)) child.forEach(visit);
      else visit(child);
    }
  }
  for (const file of files) visit(parse(readFileSync(new FileURL(file, base), "utf8"), { sourceType: "module", plugins: ["jsx"] }));
  expect([...new Set(missing)]).toEqual([]);
});

it("drops binary noise from rates and summed costs without hiding small amounts", async () => {
  const { costMoney, money } = await import("@/app/(dashboard)/dashboard/pricing/format.js");
  expect(money(0.1 + 0.2, "en")).toBe("$0.30");
  expect(money(0.0125, "tr")).toBe("$0,0125");
  expect(costMoney(0.1 + 0.2, "tr")).toBe("$0,30");
  expect(costMoney(12.345678000000001, "en")).toBe("$12.345678");
  expect(costMoney(0.075, "en")).toBe("$0.075");
  expect(costMoney(0.0000042, "en")).toBe("$0.0000042");
  expect(costMoney(1 / 3000, "en")).toBe("$0.000333333");
  expect(costMoney(0, "en")).toBe("$0.00");
  expect(costMoney(null, "en")).toBe("Unknown");
});

const dashboardLocales = [
  { locale: "en", zero: "$0.00", tiny: "$0.000007" },
  { locale: "tr", zero: "$0,00", tiny: "$0,000007" },
];
const latest = [
  { model: "reported-row", usageKind: "reported", promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0 },
  { model: "partial-row", usageKind: "partial", promptTokens: 80, completionTokens: null, reasoningTokens: 10, cachedTokens: null },
  { model: "missing-row", usageKind: "missing", promptTokens: null, completionTokens: null, reasoningTokens: null, cachedTokens: null },
  { model: "estimated-row", usageKind: "estimated", promptTokens: null, completionTokens: null, reasoningTokens: null, cachedTokens: null },
  { model: "legacy-row", promptTokens: 3, completionTokens: 4 },
].map(row => ({ ...row, provider, timestamp: stamp, status: "ok" }));

const usageBucket = (label, input, output, requests, extra = {}) =>
  ({ label, requests, input, output, tokens: input + output, cost: 0, ...extra });
const modelUsage = (rawModel, bucket, modelProvider = provider) => ({
  ...bucket, rawModel, provider: modelProvider, promptTokens: bucket.input, completionTokens: bucket.output, cachedTokens: 0,
});

const tokenBuckets = [
  usageBucket("reported", 0, 0, 1),
  usageBucket("partial", 80, 0, 1, { partialUsage: 1, outputUnreported: 1 }),
  usageBucket("missing", 0, 0, 2, { usageUnreported: 2, inputUnreported: 2, outputUnreported: 2 }),
];
const tokenStats = {
  totalRequests: 4, totalPromptTokens: 80, totalCompletionTokens: 0, totalCachedTokens: 0, totalCost: 0,
  partialUsage: 1, usageUnreported: 2, inputUnreported: 2, outputUnreported: 3,
  byModel: {
    reported: modelUsage("token-mix", tokenBuckets[0]),
    partial: modelUsage("token-mix", tokenBuckets[1], "openai"),
    missing: modelUsage("token-mix", tokenBuckets[2], "anthropic"),
  },
  recentRequests: latest,
};

const costBuckets = [
  usageBucket("pending", 0, 0, 1, { unknownCosts: 1, pendingCosts: 1, usageUnreported: 1, inputUnreported: 1, outputUnreported: 1 }),
  usageBucket("zero-priced", 0, 0, 1),
  usageBucket("tiny-priced", 8, 2, 1, { cost: 0.000007 }),
];
const costStats = {
  totalRequests: 3, totalPromptTokens: 8, totalCompletionTokens: 2, totalCachedTokens: 0, totalCost: 0.000007,
  usageUnreported: 1, inputUnreported: 1, outputUnreported: 1, unknownCosts: 1, pendingCosts: 1,
  byModel: Object.fromEntries(costBuckets.map(bucket => [bucket.label, modelUsage(bucket.label, bucket)])),
  byAccount: Object.fromEntries(costBuckets.map(bucket => [
    bucket.label, { ...modelUsage(bucket.label, bucket), accountName: "mixed account" },
  ])),
  recentRequests: latest,
};

function mockUsage(stats, chart) {
  const sources = [];
  vi.stubGlobal("EventSource", class extends EventTarget {
    constructor(path) {
      super();
      sources.push(this);
      this.path = path;
    }
    close() {}
    message(data) { this.onmessage({ data: JSON.stringify(data) }); }
  });
  mockFetch(request => {
    switch (request.pathname) {
      case "/api/usage/stats": return respond(stats);
      case "/api/usage/chart": return respond(chart);
      case "/api/combos": return respond({ combos: [] });
      case "/api/provider-nodes": return respond({ nodes: [] });
      case "/i18n/literals/tr.json": return respond(tr);
      default: throw new Error("Unexpected mock route " + request.pathname);
    }
  });
  return sources;
}

async function setDashboardLocale(locale) {
  document.cookie = "locale=" + locale;
  await act(async () => runtime.reloadTranslations());
}

async function mountUsage(Component) {
  await mount(Component);
  await act(async () => vi.dynamicImportSettled());
}

const findText = (scope, selector, name) => [...scope.querySelectorAll(selector)]
  .find(element => element.textContent.trim().startsWith(name));
const groupRows = selector => [...container.querySelectorAll(selector)];
const overviewCard = label => findText(container, "span", label).closest("div.flex-col");
const usageCard = label => findText(container, "span", runtime.translate(label)).closest("div.flex-col");
const rowValues = row => [...row.cells].map(cell => cell.textContent);
// Full text stays in the title; the value and its status are separate lines.
const expectTab = (name, lines, selector = "button") => {
  const value = findText(container, selector, name).querySelector("[title]");
  expect(value.title).toBe(lines.slice(0, 2).join(" · "));
  expect([...value.children].map(node => node.textContent)).toEqual(lines);
};
const dashboardChart = () => vi.mocked(StepChart).mock.lastCall?.[0];

async function clickDashboard(selector, label, scope = container) {
  const node = findText(scope, selector, label);
  expect(node, label).toBeDefined();
  await act(async () => node.click());
}

describe("StepChart isolated values", () => {
  const area = { key: "area", color: "#d97706", area: true };
  const line = { key: "line", color: "#2dd4a7" };

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback) { this.callback = callback; }
      observe(target) { this.callback([{ target, contentRect: new DOMRect(0, 0, 640, 240) }]); }
      disconnect() {}
    });
  });

  async function renderChart(values, series, props) {
    const { StepChart: RealStepChart } = await vi.importActual("@/shared/components/charts");
    const data = values.map((row, index) => ({
      label: String(index),
      ...Object.fromEntries(series.map(({ key }, i) => [key, row[i]])),
    }));
    await act(async () => root.render(createElement(RealStepChart, { data, series, formatter: String, ...props })));
    expect(container.querySelector("svg.recharts-surface")).toBeTruthy();
  }

  const tickLabels = axis => [...container.querySelectorAll(`.recharts-${axis}Axis-tick-labels text`)];
  const rowX = index => Number(tickLabels("x").find(tick => tick.textContent === String(index)).getAttribute("x"));
  function valueY(value) {
    const ticks = tickLabels("y");
    const first = ticks[0];
    const last = ticks.at(-1);
    const firstY = Number(first.getAttribute("y"));
    const lastY = Number(last.getAttribute("y"));
    const ratio = (value - Number(first.textContent)) / (Number(last.textContent) - Number(first.textContent));
    return firstY + ratio * (lastY - firstY);
  }

  function expectMarkers({ key, color }, expected) {
    const markers = [...container.querySelectorAll(`.recharts-${key}-dots circle`)];
    expect(markers).toHaveLength(expected.length);
    expected.forEach(([index, value], i) => {
      const marker = markers[i];
      expect(marker.getAttribute("r")).toBe("3");
      expect(marker.getAttribute("fill")).toBe(color);
      expect(Number(marker.getAttribute("cx"))).toBeCloseTo(rowX(index), 8);
      expect(Number(marker.getAttribute("cy"))).toBeCloseTo(valueY(value), 8);
    });
    return markers;
  }

  describe.each([area, line])("$key series", series => {
    it.each([
      [[null, 0.000007, null], [1]],
      [[null, 80], [1]],
      [[80, null], [0]],
      [[null, 0, null], [1]],
      [[5, null, 0, null, 7], [0, 2, 4]],
      [[1, 2, null, 3], [3]],
      [[1, 2, 3], []],
      [[0, 0], []],
      [[null, null, null], []],
    ])("renders the isolated values in %j", async (values, indexes) => {
      await renderChart(values.map(value => [value]), [series]);
      expectMarkers(series, indexes.map(index => [index, values[index]]));
    });

    it("keeps the native Recharts dot for a single row", async () => {
      await renderChart([[80]], [series]);
      expect(container.querySelectorAll(`circle.recharts-${series.key}-dot`)).toHaveLength(1);
    });

    it("positions a tiny amount above a measured zero", async () => {
      await renderChart([[0], [null], [0.000007]], [series]);
      const [zero, tiny] = expectMarkers(series, [[0, 0], [2, 0.000007]]);
      expect(Number(zero.getAttribute("cy"))).toBeGreaterThan(Number(tiny.getAttribute("cy")));
    });
  });

  it("renders separate line segments on either side of an unknown value", async () => {
    await renderChart([[1], [2], [null], [3], [4]], [line]);
    const path = container.querySelector("path.recharts-line-curve").getAttribute("d");
    const segments = path.match(/M[^M]*/g);
    expect(segments).toHaveLength(2);
    for (const [i, segment] of segments.entries()) {
      const coordinates = [...segment.matchAll(/[ML]([\d.-]+),/g)].map(([, x]) => Number(x));
      const [start, end] = i === 0 ? [0, 1] : [3, 4];
      expect(Math.min(...coordinates)).toBeCloseTo(rowX(start), 2);
      expect(Math.max(...coordinates)).toBeCloseTo(rowX(end), 2);
    }
    expectMarkers(line, []);
  });

  it("keeps the dashed average line for complete data", async () => {
    await renderChart([[2], [8], [8]], [area], { showAvgOf: area.key });
    expectMarkers(area, []);
    const average = container.querySelector("line.recharts-reference-line-line");
    expect(average.getAttribute("stroke-dasharray")).toBe("5 4");
    expect(Number(average.getAttribute("y1"))).toBeCloseTo(valueY(6), 8);
    expect(average.getAttribute("y2")).toBe(average.getAttribute("y1"));
    expect(container.querySelector(".recharts-reference-line text").textContent).toBe("Avg");
  });

  it("finds markers independently for Area and Line with different gaps", async () => {
    await renderChart([[5, null], [null, 4], [0, 6], [null, null], [7, 2], [8, null]], [area, line]);
    expectMarkers(area, [[0, 5], [2, 0]]);
    expectMarkers(line, [[4, 2]]);
  });
});

describe("overview and usage coverage", () => {
  beforeEach(() => {
    navigation.search = "";
    navigation.replace.mockReset();
    localStorage.clear();
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    vi.mocked(StepChart).mockClear();
  });

  afterEach(async () => {
    if (runtime.getCurrentLocale() !== "en") await setDashboardLocale("en");
    document.cookie = "locale=; max-age=0";
  });

  it.each([
    ["Overview", "en", OverviewPageClient],
    ["Overview", "tr", OverviewPageClient],
    ["Usage", "en", UsageStats],
    ["Usage", "tr", UsageStats],
  ])("renders reported, partial, missing and estimated recent requests on %s initially and via SSE (%s)", async (name, locale, Component) => {
    const sources = mockUsage(tokenStats, tokenBuckets);
    await setDashboardLocale(locale);
    await mountUsage(Component);
    const t = runtime.translate;
    const isOverview = name === "Overview";
    function checkRecent(suffix) {
      const panel = findText(container, "h2,h3", "Recent requests").closest("section");
      const row = label => findText(panel, "span[title]", label + suffix).closest("li");
      const reported = row("reported-row");
      const partial = row("partial-row");
      const missing = row("missing-row");
      const estimated = row("estimated-row");
      const legacy = row("legacy-row");
      expect(reported.textContent).toContain(isOverview ? "0 tok" : "0 → 0");
      expect(partial.textContent).toContain(isOverview ? "80 tok" : "80 → " + t("Not measured"));
      expect(partial.textContent).toContain(t("Partial"));
      expect(partial.textContent).not.toContain("90");
      expect(missing.textContent).toContain(t("Not measured"));
      expect(missing.textContent).not.toMatch(/0 tok|0 →/);
      expect(estimated.textContent).toContain(t("Estimated, not measured"));
      expect(estimated.textContent).not.toMatch(/0 tok|0 →/);
      expect(legacy.textContent).toContain(isOverview ? "7 tok" : "3 → 4");
      for (const unmeasured of [partial, missing, estimated]) expect(unmeasured.querySelector('[aria-hidden="true"]')).toBeNull();
      if (!isOverview) expect(reported.querySelector('[aria-hidden="true"]')).toBeTruthy();
    }
    checkRecent("");
    const stream = sources.find(source => source.path === "/api/usage/stream");
    expect(stream).toBeDefined();
    await act(async () => stream.message({
      activeRequests: [], recentRequests: latest.map(row => ({ ...row, model: row.model + "-sse" })),
    }));
    checkRecent("-sse");
    expect([...container.querySelectorAll("li span[title]")].some(node => node.title === "missing-row")).toBe(false);
  });

  it.each(dashboardLocales)("keeps measured zero and partial directions in example A ($locale)", async ({ locale }) => {
    mockUsage(tokenStats, tokenBuckets);
    await setDashboardLocale(locale);
    const t = runtime.translate;
    const partial = t("Partial");
    await mountUsage(OverviewPageClient);
    const tokenCard = overviewCard("Total Tokens");
    expect(tokenCard.querySelector(".metric-value").textContent).toBe("80");
    expect(tokenCard.textContent).toContain(partial);
    expect(tokenCard.querySelector('[title="missing · ' + t("Not measured") + '"]')).toBeTruthy();
    expect(tokenCard.querySelector('[title="partial · ' + partial + ' · 80"]')).toBeTruthy();
    expect(tokenCard.querySelector('[title="missing · 0"]')).toBeNull();
    expectTab(t("Input"), ["80", partial]);
    expectTab(t("Output"), ["0", partial]);
    expectTab(t("Total"), ["80", partial]);
    expect(screen()).not.toContain(t("Daily average"));
    expect(screen()).toContain(t("Charts include only known measurements."));
    expect(dashboardChart().data.map(({ input, output, total }) => [input, output, total]))
      .toEqual([[0, 0, 0], [80, null, 80], [null, null, null]]);
    expect(groupRows("tbody tr").map(row => row.cells[3].textContent)).toEqual(
      [t("Not measured"), "0", "80 · " + partial],
    );
    await mountUsage(UsageStats);
    expect(usageCard("Input Tokens").querySelector(".metric-value").textContent).toBe("80");
    expect(usageCard("Input Tokens").textContent).toContain(partial);
    expect(usageCard("Output Tokens").querySelector(".metric-value").textContent).toBe("0");
    expect(usageCard("Output Tokens").textContent).toContain(partial);
    expect(usageCard("Cached Tokens").textContent).toContain(partial);
    expectTab(t("Tokens"), ["80", partial], '[role="tab"]');
    expect(dashboardChart().data.map(row => row.tokens)).toEqual([0, 80, null]);
    expect(dashboardChart().showAvgOf).toBeUndefined();
    expect(groupRows("p").filter(node => node.textContent === t("Charts include only known measurements."))).toHaveLength(2);
    const [costSummary] = groupRows(".group-summary");
    expect(rowValues(costSummary).slice(-4, -1)).toEqual(["—", "—", "—"]);
    await click("Tokens", container.querySelector("select").parentElement);
    const [summary] = groupRows(".group-summary");
    expect(rowValues(summary).slice(-4)).toEqual(["80 · " + partial, "0 · " + partial, "0 · " + partial, "80 · " + partial]);
    await act(async () => summary.click());
    const children = groupRows(".group-detail").map(row => rowValues(row).slice(-4));
    expect(children).toContainEqual(["80", "0 · " + partial, t("Not measured"), "80 · " + partial]);
    expect(children).toContainEqual(Array(4).fill(t("Not measured")));
  });

  it.each(dashboardLocales)("distinguishes pending, zero and tiny costs in example B ($locale)", async ({ locale, zero, tiny }) => {
    mockUsage(costStats, costBuckets);
    await setDashboardLocale(locale);
    const t = runtime.translate;
    const pending = t("Awaiting price");
    const partial = t("Partial");
    const awaitingCount = runtime.tf("Requests awaiting a price: {count}", { count: 1 });
    await mountUsage(OverviewPageClient);
    const costCard = overviewCard("Total Cost (Est.)");
    expect(costCard.querySelector(".metric-value").textContent).toBe(tiny);
    expect(costCard.textContent).toContain(partial);
    expect(costCard.textContent).toContain(awaitingCount);
    expect(costCard.querySelector('[title="pending · ' + t("Unknown") + '"]')).toBeTruthy();
    expect(costCard.querySelector('[title="zero-priced · ' + zero + '"]')).toBeTruthy();
    expect(costCard.querySelector('[title="pending · ' + zero + '"]')).toBeNull();
    const unitCard = overviewCard("Cost per request");
    expect(unitCard.querySelector(".metric-value").textContent).toBe("—");
    expect(unitCard.textContent).toContain(t("Cost coverage incomplete"));
    expect(unitCard.querySelector('[title="pending · ' + t("Unknown") + '"]')).toBeTruthy();
    expect(findText(container, "tbody tr", "pending").cells[4].textContent).toBe(pending + awaitingCount);
    expect(findText(container, "tbody tr", "zero-priced").cells[4].textContent).toBe(zero);
    expect(findText(container, "tbody tr", "tiny-priced").cells[4].textContent).toBe(tiny);
    await mountUsage(UsageStats);
    const total = usageCard("Est. Cost");
    expect(total.querySelector(".metric-value").textContent).toBe(tiny);
    expect(total.textContent).toContain(partial);
    expect(total.textContent).toContain(awaitingCount);
    await clickDashboard('[role="tab"]', t("Cost"));
    expectTab(t("Cost"), [tiny, partial, awaitingCount], '[role="tab"]');
    expect(dashboardChart().data.map(row => row.cost)).toEqual([null, 0, 0.000007]);
    expect(dashboardChart().showAvgOf).toBeUndefined();
    expect(screen()).toContain(t("Charts include only known costs."));
    for (const label of ["Input share (est.)", "Cached share (est.)", "Output share (est.)"]) {
      expect(findText(container, "th", t(label))).toBeDefined();
    }
    const select = container.querySelector("select");
    await act(async () => {
      select.value = "account";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const [summary] = groupRows(".group-summary");
    expect(rowValues(summary).slice(-4)).toEqual(["—", "—", "—", tiny + " · " + partial + awaitingCount]);
    await act(async () => summary.click());
    const details = groupRows(".group-detail");
    const byModel = Object.fromEntries(details.map(row => [row.cells[1].textContent, rowValues(row).slice(-4)]));
    expect(byModel.pending).toEqual(["—", "—", "—", pending + awaitingCount]);
    expect(byModel["zero-priced"]).toEqual([zero, "—", zero, zero]);
    expect(byModel["tiny-priced"]).toEqual([
      locale === "tr" ? "$0,0000056" : "$0.0000056",
      "—",
      locale === "tr" ? "$0,0000014" : "$0.0000014",
      tiny,
    ]);
    expect(screen()).not.toMatch(/\bfree\b|ücretsiz/i);
  });

  it.each([
    ["all unknown", { unknownCosts: 2 }, "Unknown", "Unknown", null],
    ["all awaiting", { unknownCosts: 2, pendingCosts: 2 }, "Awaiting price", "Awaiting price", null],
    ["undeterminable coverage and zero cost", { costCoverageIncomplete: true }, "Unknown", "Unknown", null],
    ["undeterminable coverage and a known amount", { costCoverageIncomplete: true, totalCost: 2.468 }, "$2.47", "Cost coverage incomplete", 2.468],
    ["legacy coverage", { totalCost: 2.468 }, "$2.47", null, 2.468],
  ])("handles %s in cards and charts", async (_name, extra, expected, reason, costValue) => {
    const stats = { totalRequests: 2, totalPromptTokens: 12, totalCompletionTokens: 0, totalCachedTokens: 0, totalCost: 0, ...extra };
    const bucket = usageBucket("only", 12, 0, 2, { cost: stats.totalCost });
    for (const key of ["unknownCosts", "pendingCosts", "costCoverageIncomplete"]) if (key in stats) bucket[key] = stats[key];
    mockUsage(stats, [bucket]);
    await setDashboardLocale("en");
    await mountUsage(OverviewPageClient);
    expect(overviewCard("Total Cost (Est.)").querySelector(".metric-value").textContent).toBe(expected);
    const unitCard = overviewCard("Cost per request");
    expect(unitCard.querySelector(".metric-value").textContent).toBe(reason ? "—" : "$1.23");
    if (reason) expect(unitCard.textContent).toContain(reason);
    else {
      expect(screen()).not.toMatch(/Partial|Not measured|Unknown/);
      expect(screen()).toContain("Daily average");
    }
    await mountUsage(UsageStats);
    expect(usageCard("Est. Cost").querySelector(".metric-value").textContent).toBe(expected);
    await clickDashboard('[role="tab"]', "Cost");
    if (costValue === null) {
      expect(screen()).toContain(expected);
      expect(screen()).not.toContain("No cost recorded for this period");
    } else {
      expect(dashboardChart().data.map(row => row.cost)).toEqual([costValue]);
      expect(dashboardChart().showAvgOf).toBe(reason ? undefined : "cost");
    }
    expect(screen().includes("Charts include only known costs.")).toBe(Boolean(reason));
  });

  it("clears prior coverage when switching to a period with legacy totals", async () => {
    const covered = { ...costStats, unknownCosts: 3 };
    mockUsage(covered, costBuckets);
    mockFetch(request => {
      if (request.pathname === "/api/usage/chart") return respond([]);
      if (request.pathname !== "/api/usage/stats") throw new Error("Unexpected mock route " + request.pathname);
      return respond(request.searchParams.get("period") === "today" ? covered : {
        totalRequests: 3, totalPromptTokens: 8, totalCompletionTokens: 2, totalCost: 0,
      });
    });
    await setDashboardLocale("en");
    await mountUsage(UsageStats);
    expect(usageCard("Est. Cost").querySelector(".metric-value").textContent).toBe("Unknown");
    expect(usageCard("Input Tokens").textContent).toContain("Partial");
    await click("7D", container);
    expect(usageCard("Est. Cost").querySelector(".metric-value").textContent).toBe("$0.00");
    expect(usageCard("Input Tokens").textContent).not.toContain("Partial");
  });

  it("sorts unknown prices and tokens after known values in both directions", async () => {
    mockUsage(costStats, costBuckets);
    await setDashboardLocale("en");
    await mountUsage(OverviewPageClient);
    for (const label of ["Cost", "Tokens"]) {
      for (const names of [["tiny-priced", "zero-priced", "pending"], ["zero-priced", "tiny-priced", "pending"]]) {
        await clickDashboard("th button", label);
        expect(groupRows("tbody tr").map(row => row.cells[0].textContent)).toEqual(names);
      }
    }
    await mountUsage(UsageStats);
    for (const [mode, header, field] of [["Costs", "Total Cost", "cost"], ["Tokens", "Total Tokens", "totalTokens"]]) {
      await click(mode, container.querySelector("select").parentElement);
      for (const names of [["zero-priced", "tiny-priced", "pending"], ["tiny-priced", "zero-priced", "pending"]]) {
        await clickDashboard("th", header);
        navigation.search = navigation.replace.mock.lastCall[0];
        expect(new URLSearchParams(navigation.search).get("sortBy")).toBe(field);
        await mountUsage(UsageStats);
        expect(groupRows(".group-summary").map(row => row.cells[0].textContent)).toEqual(names.map(name => "chevron_right" + name));
      }
    }
  });

  it("shows a measurement label when every token bucket is unknown", async () => {
    mockUsage({ ...tokenStats, recentRequests: [] }, [tokenBuckets[2]]);
    await setDashboardLocale("en");
    await mountUsage(OverviewPageClient);
    const tokens = findText(container, "h2", "Tokens usage").closest("section");
    expect(tokens.textContent).toContain("Not measured");
    expect(tokens.textContent).not.toContain("No token traffic in this period");
    expect(dashboardChart()).toBeUndefined();
    await mountUsage(UsageStats);
    const usage = findText(container, "h3", "Usage over time").closest(".flex-col");
    expect(usage.textContent).toContain("Not measured");
    expect(usage.textContent).not.toContain("No tokens recorded for this period");
    expect(dashboardChart()).toBeUndefined();
  });

  it("includes Turkish literals and preserves dashboard interpolation", () => {
    const literals = [
      "Partial", "Not measured", "Estimated, not measured", "Awaiting price", "Unknown",
      "Cost coverage incomplete", "Requests awaiting a price: {count}", "Charts include only known costs.",
      "Charts include only known measurements.", "Input share (est.)", "Cached share (est.)", "Output share (est.)",
      "{value} · {status}", "{count} tok", "{input} → {output}",
    ];
    for (const literal of literals) {
      expect(tr[literal], literal).toBeTruthy();
      expect(tr[literal].match(/\{\w+\}/g)?.sort()).toEqual(literal.match(/\{\w+\}/g)?.sort());
    }
    expect(tr["Estimated, not measured"]).toContain("Tahmini");
  });
});

it("searches merged suffix spellings and counts only distinct products in the awaiting filter", async () => {
  const paid = tariff({ input: 1, output: 2 });
  const zero = tariff({ input: 0, output: 0 });
  const unknown = tariff(null, null);
  const custom = tariff({ input: 7, output: 7 }, "user");
  const merged = (model, requests, cost, applied) => row(model, applied === custom ? custom : unknown, {
    requests, cost, usageVariants: [{ pricingModel: model, requests, applied }],
  });
  mockFetch(() => respond(overview({ models: [
    merged("gpt-e2e(high)", 4, 0.00048, paid), merged("lab/e2e:free(high)", 3, 0, zero),
    merged("lab/none:free(high)", 3, null, unknown), merged("qa-only(8192)", 1, 0.00077, custom),
  ] })));
  await mount();
  expect(term(container, "Models in use")).toBe("4");
  expect(term(container, "Models awaiting a price")).toBe("1");
  expect(tableRow("gpt-e2e(high)").textContent).toMatch(/0\.00048.*Requests: 4.*Input \$1\.00/);
  expect(tableRow("lab/e2e:free(high)").textContent).toMatch(/Requests: 3.*Free/);
  const search = container.querySelector('input[type="search"]');
  await type(search, "qa-only  (8192) ");
  expect(tableRow("qa-only(8192)").textContent).toMatch(/Custom price.*Input \$7\.00.*Edit price/);
  await type(search, "");
  await click("Awaiting price", container);
  expect(tableRow("lab/none:free(high)").textContent).toMatch(/Unknown.*Requests: 3.*Awaiting price/);
  expect(container.querySelectorAll("th span[title]")).toHaveLength(1);
});
