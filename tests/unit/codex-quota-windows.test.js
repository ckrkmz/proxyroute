import { expect, it, vi } from "vitest";
import { getCodexUsage } from "open-sse/services/usage/codex.js";
import { parseQuotaData } from "@/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js";

const request = vi.hoisted(() => vi.fn());
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: request }));
async function read(data, status = 200) {
  request.mockResolvedValueOnce(Response.json(data, { status }));
  return getCodexUsage("fixture");
}
const windowOf = (limit_window_seconds, used_percent) => ({ limit_window_seconds, used_percent, reset_at: 1800000000 });
const rows = data => parseQuotaData("codex", data);

it("preserves main keys, measured percentages and provider reset", async () => {
  const data = await read({ rate_limit: { primary_window: windowOf(18000,26), secondary_window: windowOf(604800,52) } });
  expect(Object.keys(data.quotas)).toEqual(["session","weekly"]);
  expect(rows(data).map(r => [r.name,r.used,r.remaining])).toEqual([["5h",26,74],["Weekly",52,48]]);
  expect(data.quotas.session.resetAt).toBe("2027-01-15T08:00:00.000Z");
  expect(Date.parse(data.measuredAt)).toBeGreaterThan(0);
});

it.each([undefined,null,"",false,"oops",-1,101,[],{}])("ignores invalid primary %j and keeps measured zero", async value => {
  const data = await read({rate_limit:{primary_window:windowOf(18000,value),secondary_window:{limit_window_seconds:604800,percent_used:0}}});
  expect(rows(data).map(r => [r.name,r.used])).toEqual([["Weekly",0]]);
});

it("deduplicates named windows per account, excluding unused and unsafe labels", async () => {
  const extra = (limit_name, used) => ({limit_name,rate_limit:{primary_window:windowOf(18000,used)}});
  const readAccount = used => read({rate_limit:{primary_window:windowOf(86400,42)},
    additional_rate_limits:[extra("Astra",used),extra("Astra",used),extra("Unused",0),extra("<a>",30),extra("Spark",12)]});
  const first = await readAccount(88);
  const second = await readAccount(20);
  expect(rows(first).map(r=>[r.name,r.used])).toEqual([["Daily",42],["Spark (5h)",12],["Astra (5h)",88]]);
  expect(rows(second).at(-1).used).toBe(20);
});

it("keeps monthly spending apart from reset grants", async () => {
  const data = await read({spend_control:{individual_limit:{limit:500,used:120,resets_at:1800000000}},rate_limit_reset_credits:{available_count:2}});
  expect(data.resetCredits.availableCount).toBe(2);
  expect(rows(data)).toMatchObject([{name:"Monthly credits",used:120,total:500,usedPercent:24,remaining:76,resetAt:"2027-01-15T08:00:00.000Z"}]);
});

it("distinguishes unavailable, unauthorized and exhausted", async () => {
  expect((await read({},401)).status).toBe("auth");
  expect((await read({},429)).status).toBe("unavailable");
  expect((await read({individual_limit:{limit:0,used:0}})).status).toBe("unavailable");
  const data = await read({rate_limit:{limit_reached:true,primary_window:{used_percent:100,reset_at:-2}}});
  expect(data.limitReached).toBe(true);
  expect(rows(data)).toMatchObject([{name:"Primary window",remaining:0,resetAt:null}]);
});

it("preserves reset timing for automation without displaying an unreadable share", async () => {
  const data = await read({rate_limit:{primary_window:windowOf(18000,null)}});
  expect(data.quotas.session).toEqual({resetAt:"2027-01-15T08:00:00.000Z"});
  expect(rows(data)).toEqual([]);
  expect(data.status).toBe("unavailable");
  expect(data.measuredAt).toBeUndefined();
});

it("keeps Review and Spark separate from preview models and ignores duplicate sources", async () => {
  const rate = {primary_window:windowOf(18000,21)};
  const data = await read({code_review_rate_limit:rate,spark_rate_limit:rate,
    additional_rate_limits:["Code Review","GPT-5.3-Codex-Spark","Astra Preview"].map(limit_name=>({limit_name,rate_limit:rate}))});
  expect(rows(data).map(row=>row.name)).toEqual(["Review (5h)","Spark (5h)","Astra Preview (5h)"]);
});

it("supports direct monthly limits and does not confuse zero usage with missing amounts", async () => {
  expect((await read({individual_limit:{limit:200,remaining_percent:100}})).monthly)
    .toMatchObject({used:0,usedPercent:0,remaining:100});
  expect((await read({rate_limit:{individual_limit:{limit:200}}})).monthly).toBeNull();
});

it("fills missing periods from mixed sources without adding reset targets", async () => {
  const main = { primary_window: windowOf(18000, 26) };
  const extra = (limit_name, used) => ({ limit_name, rate_limit: { primary_window: windowOf(18000, used) } });
  const data = await read({ rate_limit: main, rate_limits_by_limit_id: { codex: main },
    additional_rate_limits: [extra("Code Review", 40), extra("GPT-5.3-Codex-Spark", 17), extra("Astra", 88)] });
  expect(rows(data).map(r => [r.name, r.used])).toEqual([
    ["5h", 26], ["Review (5h)", 40], ["Spark (5h)", 17], ["Astra (5h)", 88],
  ]);
  expect(Object.keys(data.quotas)).toEqual(["session"]);
  const mixed = await read({ code_review_rate_limit: { primary_window: windowOf(18000, 32) },
    additional_rate_limits: [extra("Code Review", 40), { limit_name: "Code Review",
      rate_limit: { secondary_window: windowOf(604800, 78) } }, {
      limit_name: "Code Review", rate_limit: { primary_window: windowOf(604800, 78) } }] });
  expect(rows(mixed).map(r => [r.name, r.used])).toEqual([["Review (5h)", 32], ["Review (Weekly)", 78]]);
});

it("keeps balances separate from reset grants, percentages and private fields", async () => {
  const data = await read({ credits: { has_credits: true, balance: 173, other: "private" },
    rate_limit_reset_credits: { available_count: 2 } });
  expect(data.creditBalance).toEqual({ amount: 173, unit: "credits", unlimited: false });
  expect(data.resetCredits.availableCount).toBe(2);
  expect(rows(data)).toEqual([]);
  expect(JSON.stringify(data)).not.toContain("private");
  const alone = await read({ credits: { balance: "2.35", unlimited: true } });
  expect(alone.message).toBeUndefined();
  expect(alone.measuredAt).toBeTruthy();
  expect(alone.creditBalance).toEqual({ amount: 2.35, unit: "USD", unlimited: true });
  expect((await read({ credits: { unlimited: true } })).creditBalance.unlimited).toBe(true);
  expect((await read({ credits: { unlimited: true }, individual_limit: { limit: 10, used: 1 } })).creditBalance).toBeNull();
  for (const balance of [0, -1, "x", true]) expect((await read({ credits: { balance } })).status).toBe("unavailable");
});

it("deduplicates identical durations across slots and fills Spark from the index", async () => {
  const data = await read({
    spark_rate_limit: { primary_window: windowOf(18000, 17), secondary_window: windowOf(18000, 17) },
    rate_limits_by_limit_id: { spark: { secondary_window: windowOf(604800, 54) } },
  });
  expect(rows(data).map(r => [r.name, r.used])).toEqual([["Spark (5h)", 17], ["Spark (Weekly)", 54]]);
});
