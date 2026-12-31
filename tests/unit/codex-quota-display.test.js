import { expect, it, vi } from "vitest";
import * as runtime from "@/i18n/runtime";
import tr from "../../public/i18n/literals/tr.json";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import QuotaTable, { CodexBalance } from "@/app/(dashboard)/dashboard/usage/components/ProviderLimits/QuotaTable.js";
import { parseQuotaData } from "@/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js";
import { analyticsValue } from "@/app/(dashboard)/dashboard/usage/components/Analytics.js";

vi.mock("@/shared/components/charts", () => ({ SegmentBar: () => null }));
vi.mock("@/shared/components", () => ({}));

it("renders used and remaining shares, monthly amounts and renewal without a fake duration", () => {
  const quotas = parseQuotaData("codex", {
    quotas: { session: { used: 0 }, weekly: { used: 99.5, seconds: 604800 } },
    monthly: { used: 120, total: 500, usedPercent: 24, remaining: 76, resetAt: "2027-01-15T08:00:00Z" },
  });
  const html = renderToStaticMarkup(createElement(QuotaTable, { quotas, compact: true }));
  for (const value of ["Primary window","0% used · 100% left",`${(99.5).toLocaleString()}% used · ${(0.5).toLocaleString()}% left`,"120 / 500","24% used · 76% left","Renews"]) {
    expect(html).toContain(value);
  }
  expect(html).not.toContain("5h");
});

it("renders missing, partial and real zero observations separately", () => {
  const row = {requests:1,cost:0,unknownCosts:1,usageUnreported:1,tokens:0,attempts:null,attemptSamples:0};
  for (const key of ["cost","tokens","attempts"]) expect(analyticsValue(row,key,"en")).toBe("Unknown");
  expect(analyticsValue({...row,requests:2,attemptSamples:1,attempts:3},"attempts","en")).toBe("3 · Partial");
  expect(analyticsValue({...row,unknownCosts:0,usageUnreported:0},"cost","en")).toBe("$0.00");
});

it("renders standalone balances and unlimited credit without a percentage", () => {
  const render = balance => renderToStaticMarkup(createElement(CodexBalance, { balance }));
  expect(render({ amount: 173, unit: "credits" })).toContain("Remaining credits · 173");
  const html = render({ amount: 2.35, unit: "USD", unlimited: true });
  expect(html).toMatch(/USD\s2[.,]35|2[.,]35\sUSD/);
  expect(html).toContain("Credits · Unlimited");
  expect(html).not.toContain("%");
  expect(render(null)).toBe("");
});

it("uses card width and Turkish labels without translating the stored quota names", () => {
  const translate = vi.spyOn(runtime, "useTf").mockReturnValue((key, values) => runtime.tf(tr[key] ?? key, values));
  try {
    const quotas = parseQuotaData("codex", {
      quotas: { session: { used: 26, seconds: 18000 }, weekly: { used: 52, seconds: 604800 },
        review_weekly: { used: 78, seconds: 604800 } },
      monthly: { used: 120, total: 500, usedPercent: 24, remaining: 76 },
    });
    const render = rows => renderToStaticMarkup(createElement(QuotaTable, { quotas: rows, compact: true, onHideQuota: vi.fn() }));
    const html = render(quotas);
    expect(html).toContain(">4 kota<");
    expect(render(quotas.slice(0, 1))).toContain(">1 kota<");
    expect(html).toContain("@container");
    expect(html.match(/order-last col-span-full @min-\[400px\]:order-none/g)).toHaveLength(4);
    expect(html).toContain("%26 kullanıldı · %74 kaldı");
    for (const name of ["5 saat", "Haftalık", "Review (Haftalık)", "Aylık kredi"]) {
      expect(html).toContain(`aria-label="Kotayı gizle: ${name}"`);
      expect(html).toContain(`title="Kotayı gizle: ${name}"`);
    }
    expect(quotas.map(row => row.name)).toEqual(["5h", "Weekly", "Review (Weekly)", "Monthly credits"]);
  } finally {
    translate.mockRestore();
  }
});
