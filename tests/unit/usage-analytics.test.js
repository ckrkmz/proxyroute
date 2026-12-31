import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseUsageRange } from "@/lib/usage/range.js";
import { getLocalDateKey } from "@/lib/db/helpers/usageDaily.js";
import { fingerprint } from "@/lib/db/helpers/usageFingerprint.js";

const parse = q => parseUsageRange(new URLSearchParams(q), Date.parse("2026-11-24T12:00Z"));
const all = parse("period=all");
it.each(["1h","24h","7d","30d","90d","all","today","60d"])("accepts period %s", p => {
  expect(parse("period="+p)).toHaveProperty("bucketSeconds");
});
it.each(["period=year","period=","from=2024-01-01","to=2024-01-01","period=all&from=x&to=y",
  "from=2024-02-30&to=2025-01-01","from=2024-01-02&to=2024-01-02","from=2026-01-02&to=2025-01-02",
  "from=2024-02-29&to=2026-03-01","from=2024-01-01T12:00&to=2024-02-01","period=all&period=7d"])("rejects %s", q => expect(() => parse(q)).toThrow());
it("accepts exact two-year boundary and normalizes offsets", () => {
  expect(parse("from=2024-02-29&to=2026-02-28").from).toBe("2024-02-29T00:00:00.000Z");
  expect(parse("from=2025-12-31T21:00:00-03:00&to=2026-01-02").from).toBe("2026-01-01T00:00:00.000Z");
  expect(parse("period=1h").from).toBe("2026-11-24T11:00:00.000Z");
});

const dir = mkdtempSync(join(tmpdir(), "usage-report-"));
let db, repo, reports, createUsageReports, usageExport, rotateApiKey;
const at = "2026-11-24T08:00:00.000Z";
beforeAll(async () => {
  mkdirSync(join(dir, "home"));
  vi.stubEnv("HOME", join(dir, "home"));
  vi.stubEnv("DATA_DIR", join(dir, "data"));
  vi.stubEnv("MODEL_CATALOG_SYNC", "off");
  db = await (await import("@/lib/db/driver.js")).getAdapter();
  ({ createUsageReports } = await import("@/lib/db/repos/usageAnalyticsRepo.js"));
  reports = createUsageReports(db);
  ({ usageExport } = await import("@/lib/usage/export.js"));
  ({ rotateApiKey } = await import("@/lib/db/repos/apiKeysRepo.js"));
  repo = await import("@/lib/db/index.js");
});
beforeEach(() => db.exec("DELETE FROM usageHistory; DELETE FROM usageDaily"));
afterAll(() => { db?.close(); delete global._dbAdapter; vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

it("aggregates measured samples, rotation, historical costs, hourly counts and errors", async () => {
  const key = await repo.createApiKey("Team", "fixture");
  const old = fingerprint(key.key), rotated = await rotateApiKey(key.id, 1);
  const current = fingerprint(rotated.key);
  const sql = `INSERT INTO usageHistory(timestamp,provider,model,connectionId,apiKey,status,promptTokens,completionTokens,cost,tokens,meta)
    VALUES(?,'acme','model','abcd1234-hidden',?,?,2,3,0.25,?,?)`;
  for (let i=1; i<=100; i++) db.run(sql,[at,i%2 ? old : current,i%10 ? "ok" : "error",
    '{"cached_tokens":1,"completion_tokens_details":{"reasoning_tokens":2}}',
    JSON.stringify({latencyMs:i, errorCategory:i%20 ? "timeout" : "network"})]);
  db.run(sql,[at,current,"ok","{}",'{"usageReported":false}']);
  db.run(sql,["2026-11-25T00:00:00.000Z",old,"ok","{}","{}"]);
  const result = reports.analytics(parse("from=2026-11-24&to=2026-11-25"));
  expect(result.totals).toEqual({ requests:101, success:91, failed:10, inputTokens:200, outputTokens:300,
    cachedTokens:100, reasoningTokens:200, estimatedCost:25.25, usageUnreported:1 });
  expect(result.latencyMs).toEqual({ avg:50.5, p50:50,p95:95,p99:99 });
  expect(result.breakdowns.apiKey).toEqual([{ id:key.id,name:"Team",project:null,usageUnreported:1,unknownCosts:1,
    partialUsage:0,inputUnreported:1,outputUnreported:1,requests:101,inputTokens:200,outputTokens:300,tokens:500,cost:25.25,errorRate:10/101 }]);
  expect(result.heatmap).toEqual([{day:2,hour:8,requests:101}]);
  expect(result.timeSeries[0]).toMatchObject({requests:101,failed:10,tokens:500,cost:25.25});
  expect(result.errorConnections).toEqual([{name:"acme · abcd1234",failed:10,categories:{timeout:5,network:5}}]);
  for (const secret of [key.key, rotated.key, old, current,"abcd1234-hidden"]) expect(JSON.stringify(result)).not.toContain(secret);
});

it("keeps absent measurements null and explicit zero measured", () => {
  db.run("INSERT INTO usageHistory(timestamp,meta) VALUES(?,'{}')",[at]);
  const blank = reports.analytics(all);
  expect(blank.latencyMs).toEqual({avg:null,p50:null,p95:null,p99:null});
  expect(blank.totals).toMatchObject({cachedTokens:null,reasoningTokens:null});
  db.run(`UPDATE usageHistory SET meta='{"latencyMs":0}',tokens='{"cached_tokens":0}'`);
  expect(reports.analytics(all)).toMatchObject({latencyMs:{avg:0,p99:0},totals:{cachedTokens:0}});
});

it("streams allowlisted JSON and RFC 4180 CSV; rejects oversize before headers", async () => {
  const key = await repo.createApiKey('Team, "blue"', "export");
  const email = "test@example.org", ref = fingerprint(key.key);
  const values = ["=cmd()", "+cmd", "-cmd", "@cmd", "\tcmd", "\rcmd"];
  for (const model of values) db.run(`INSERT INTO usageHistory(timestamp,apiKey,model,endpoint,connectionId,meta) VALUES(?,?,?,?,?,?)`,
    [at,ref,model,"https://"+email+"/v1/chat?key="+key.key,email,JSON.stringify({body:key.key,latencyMs:42,errorCategory:email})]);
  const resp = usageExport(reports,all,"csv",6), csv = await resp.text();
  expect(resp.headers.get("content-disposition")).toContain("attachment");
  expect(resp.headers.get("cache-control")).toBe("no-store");
  expect(csv).toContain('"Team, ""blue"""'); expect(csv).toContain("\r\n");
  for (const v of values) expect(csv).toContain("'"+v);
  const json = await usageExport(reports,all,"json").text();
  expect(JSON.parse(json)).toHaveLength(6);
  expect(JSON.parse(json)[0]).toMatchObject({model:"=cmd()",endpoint:"/v1/chat",latencyMs:42,connection:null,errorCategory:null});
  for (const s of [email,key.key,ref]) for (const bytes of [csv,json,JSON.stringify(reports.analytics(all))]) expect(bytes).not.toContain(s);
  expect(() => usageExport(reports,all,"csv",5)).toThrow(/exceeds 5/);
  expect(() => usageExport(reports,all,"xml")).toThrow();
  expect(await usageExport(reports,parse("from=2024-01-01&to=2024-01-02"),"json").json()).toEqual([]);
});

it("freezes costs and records tariff used at write time", async () => {
  const entry = {provider:"openai",model:"gpt-4o",tokens:{prompt_tokens:10000,completion_tokens:1000}};
  await repo.saveRequestUsage({...entry,requestId:"before"});
  const first = db.get("SELECT cost,meta FROM usageHistory");
  await repo.updatePricing({openai:{"gpt-4o":{input:1,output:5}}});
  await repo.saveRequestUsage({...entry,requestId:"after"});
  const rows = db.all("SELECT cost,meta FROM usageHistory ORDER BY id");
  expect(rows[0]).toEqual(first); expect(["models.dev","snapshot"]).toContain(JSON.parse(first.meta).pricing.source);
  expect(JSON.parse(rows[1].meta).pricing).toMatchObject({source:"user",rates:{input:1,output:5},promptTokens:10000,updatedAt:expect.stringMatching(/^\d{4}-/)});
  expect(rows[1].cost).toBe(0.015); expect(first.cost).not.toBe(rows[1].cost);
  expect(reports.analytics(all).tariffs).toHaveLength(2);
});

it("ranks exactly 20 groups on the sql.js fallback without a write transaction", async () => {
  const { createSqlJsAdapter } = await import("@/lib/db/adapters/sqljsAdapter.js");
  const { buildCreateTableSql, TABLES } = await import("@/lib/db/schema.js");
  const store = await createSqlJsAdapter(join(dir,"fallback.sqlite"));
  try {
    for (const t of ["apiKeys","retiredKeyFingerprints","providerNodes","usageHistory"]) store.exec(buildCreateTableSql(t,TABLES[t]));
    for (let i=0;i<22;i++) {
      for (let n=0;n<=i;n++) store.run("INSERT INTO usageHistory(timestamp,provider,status) VALUES(?,?,'error')",[at,"provider-"+i]);
    }
    const spy=vi.spyOn(store,"transaction");
    const rows=createUsageReports(store).analytics(all).breakdowns.provider;
    expect(spy).not.toHaveBeenCalled();
    expect(rows.map(r=>r.requests)).toEqual(Array.from({length:20},(_,i)=>22-i));
    expect(await usageExport(createUsageReports(store),all,"json").json()).toHaveLength(253);
  } finally { store.close(); }
});

it("keeps JSON valid across pages and excludes appends after the download starts", async () => {
  db.exec(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<300)
    INSERT INTO usageHistory(timestamp,requestId) SELECT '${at}',cast(i AS TEXT) FROM seq`);
  const response = usageExport(reports,all,"json");
  db.run("INSERT INTO usageHistory(timestamp,requestId) VALUES(?,'late')",[at]);
  const rows = await response.json();
  expect(rows.map(r=>r.requestId)).toEqual(Array.from({length:300},(_,i)=>String(i+1)));
});

it("aggregates 200k rows and exports incrementally under backpressure", async () => {
  db.exec(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<200000)
    INSERT INTO usageHistory(timestamp,model,status,meta) SELECT '${at}','m','ok',json_object('latencyMs',i) FROM seq`);
  const start = performance.now();
  const result = reports.analytics(all);
  expect(result.totals.requests).toBe(200000); expect(result.latencyMs.p99).toBe(198000);
  const ms = performance.now()-start;
  let maxPage = 0, pages = 0;
  const bounded = { ...db, all(query,args) {
    const rows = db.all(query,args);
    if (query.includes("FROM usageHistory")) { pages++; maxPage=Math.max(maxPage,rows.length); }
    return rows;
  } };
  const reader = usageExport(createUsageReports(bounded),all,"csv").body.getReader();
  expect(pages).toBe(0);
  let lines=0;
  while (true) {
    const {done,value} = await reader.read(); if (done) break;
    lines += new TextDecoder().decode(value).split("\r\n").length-1;
  }
  expect(lines).toBe(200001); expect(maxPage).toBeLessThanOrEqual(256); expect(pages).toBeGreaterThan(700);
  console.info("usage benchmark", { analyticsMs:Math.round(ms), totalMs:Math.round(performance.now()-start), maxPage, pages });
}, 60_000);

it("filters the entire report and download by current project, including retired keys", async () => {
  const blue = await repo.createApiKey("Blue key", "fixture", { project:"Blue", owner:"Dev", description:"Batch" });
  const other = await repo.createApiKey("Other", "fixture", { project:"ops@example.org", owner:"sk-private", description:"ops@example.org" });
  const rotated = await rotateApiKey(blue.id, 1);
  const oid = "openai-compatible-chat-fixture", aid = "anthropic-compatible-fixture";
  const { encodeConnection } = await import("@/lib/db/helpers/providerEncryption.js");
  for (const [id,type,name] of [[oid,"openai-compatible","Fake"],[aid,"anthropic-compatible","Claude proxy"]]) {
    await repo.createProviderNode({id,type,name});
    const data = encodeConnection(db, { id, provider: id, authType: "apikey" }, {});
    db.run("INSERT INTO providerConnections(id,provider,authType,isActive,data,createdAt,updatedAt) VALUES(?,?,'apikey',1,?,?,?)", [id,id,data,at,at]);
  }
  for (const [raw,provider] of [[blue.key,oid],[rotated.key,aid],[other.key,aid]])
    db.run("INSERT INTO usageHistory(timestamp,provider,connectionId,apiKey,status,meta) VALUES(?,?,?,?,'error',?)",
      [at,provider,provider,fingerprint(raw),JSON.stringify({latencyMs: raw === other.key ? 999 : 5})]);
  const range = { ...all, project:"Blue" };
  const report = reports.analytics(range);
  expect(report.totals.requests).toBe(2);
  expect(report.latencyMs.p99).toBe(5);
  expect(report.timeSeries[0].requests).toBe(2);
  expect(report.heatmap[0].requests).toBe(2);
  expect(report.breakdowns.apiKey).toEqual([{ id:blue.id,name:"Blue key",project:"Blue",usageUnreported:0,unknownCosts:0,
    partialUsage:0,inputUnreported:0,outputUnreported:0,requests:2,inputTokens:0,outputTokens:0,tokens:0,cost:0,errorRate:1 }]);
  expect(report.breakdowns.provider.map(p => p.name).sort()).toEqual(["Claude proxy","Fake"]);
  expect(report.errorConnections.map(c => c.name)).toContain("Fake · openai-c");
  const rows = await usageExport(reports,range,"json").json();
  expect(rows.map(r => r.provider)).toEqual(["Fake","Claude proxy"]);
  expect(rows[0]).toMatchObject({ project:"Blue",owner:"Dev",description:"Batch" });
  expect((await usageExport(reports,all,"json").json()).at(-1)).toMatchObject({ project:null,owner:null,description:null });
  expect(reports.analytics({...all,project:"Unknown"}).totals.requests).toBe(0);
  const { providerHealth } = await import("@/lib/observability/providerHealth.js");
  expect((await providerHealth()).find(c => c.id===oid)).toMatchObject({provider:"Fake",name:"Fake · openai-c"});
  for (const name of ["secret@example.org","sk-private",""]) {
    db.run("UPDATE providerNodes SET name=? WHERE id=?", [name,oid]);
    expect(reports.analytics(range).breakdowns.provider.map(p => p.name)).toContain(oid);
    expect((await usageExport(reports,range,"json").json())[0].provider).toBe(oid);
    expect((await providerHealth()).find(c => c.id===oid).provider).toBe(oid);
  }
});

it("counts attempts separately and splits input without adding reasoning twice", () => {
  db.run(`INSERT INTO usageHistory(timestamp,model,promptTokens,completionTokens,cost,tokens,meta)
    VALUES(?,'fixture',100,20,0,'{"input_tokens_details":{"cached_tokens":88},"reasoning_tokens":15}',
      '{"attempts":3,"fallbacks":2,"usageReported":true,"pricing":{"matched":false}}')`, [at]);
  const report = reports.analytics(all);
  expect(report.totals).toMatchObject({requests:1,inputTokens:100,outputTokens:20,reasoningTokens:15,estimatedCost:0});
  const expected = {attempts:3,fallbacks:2,attemptSamples:1,fallbackSamples:1,splitCached:88,
    newInput:12,cacheShare:88,missingTariffs:1,unknownCosts:1};
  expect(report.measurements).toMatchObject(expected);
  expect(report.breakdowns.model[0]).toMatchObject({...expected,tokens:120});
});

it("distinguishes partial and absent measurements from reported zero", () => {
  const insert = (model, input, tokens, meta) => db.run(
    "INSERT INTO usageHistory(timestamp,model,promptTokens,completionTokens,cost,tokens,meta) VALUES(?,?,?,0,0,?,?)",
    [at,model,input,JSON.stringify(tokens),JSON.stringify(meta)]);
  insert("unknown",0,{}, {usageReported:false});
  expect(reports.analytics(all).measurements).toMatchObject({attempts:null,fallbacks:null,cacheShare:null,newInput:null,unknownCosts:1});
  insert("zero",10,{cached_tokens:0},{usageReported:true,attempts:1,fallbacks:0,pricing:{source:"user"}});
  insert("legacy",90,{}, {});
  const result = reports.analytics(all);
  expect(result.measurements).toMatchObject({attempts:1,attemptSamples:1,fallbacks:0,fallbackSamples:1,
    splitInput:10,newInput:10,cacheShare:0,unknownCosts:1,missingTariffs:0});
  expect(result.breakdowns.model.find(r=>r.name==="zero")).toMatchObject({cost:0,unknownCosts:0,usageUnreported:0});
});

it("keeps partial Gemini output unknown until an explicit zero is measured", async () => {
  const key = await repo.createApiKey("Measurement", "fixture", { project: "Measurement" });
  const range = { ...all, project: "Measurement" };
  const entry = { timestamp: "2026-11-23T08:00:00.000Z", provider: "gemini", model: "fixture-partial",
    apiKey: key.key, connectionId: "fixture-connection", endpoint: "/v1/chat/completions" };
  const tokens = { prompt_tokens: 80, reasoning_tokens: 10 };
  const save = (requestId, usageKind, usageReported, tokens) =>
    repo.saveRequestUsage({ ...entry, requestId, usageKind, usageReported, tokens });
  const daily = () => JSON.parse(db.get("SELECT data FROM usageDaily WHERE dateKey = ?", [getLocalDateKey(entry.timestamp)]).data);
  const rows = report => [...Object.values(report.breakdowns).flat(), ...report.timeSeries];

  await save("partial", "partial", true, tokens);
  const partial = reports.analytics(range);
  expect(partial.totals).toMatchObject({ requests: 1, inputTokens: 80, outputTokens: null,
    cachedTokens: null, reasoningTokens: 10, usageUnreported: 0 });
  expect(partial.measurements).toMatchObject({ partialUsage: 1, inputUnreported: 0, outputUnreported: 1,
    usageUnreported: 0, measuredInput: 80, splitInput: null, newInput: null, cacheShare: null });
  expect(partial.breakdowns.model[0]).toMatchObject({ reasoningTokens: 10, measuredInput: 80, splitInput: null });
  for (const row of rows(partial)) expect(row).toMatchObject({ requests: 1, tokens: 80, inputTokens: 80,
    outputTokens: null, partialUsage: 1, inputUnreported: 0, outputUnreported: 1, usageUnreported: 0 });
  expect(daily()).toMatchObject({ requests: 1, promptTokens: 80, completionTokens: null, reasoningTokens: 10,
    cachedTokens: null, partialUsage: 1, inputUnreported: 0, outputUnreported: 1, usageUnreported: 0 });

  await save("zero", "reported", true, { prompt_tokens: 0, completion_tokens: 0 });
  await save("missing", "missing", false, null);
  await save("estimated", "estimated", false, { prompt_tokens: 17, completion_tokens: 3, cached_tokens: 1,
    cache_creation_input_tokens: 2, cache_creation_1h_input_tokens: 1, reasoning_tokens: 2 });
  const mixed = reports.analytics(range);
  expect(mixed.totals).toMatchObject({ requests: 4, inputTokens: 80, outputTokens: 0, reasoningTokens: 10,
    cachedTokens: null, usageUnreported: 2 });
  expect(mixed.measurements).toMatchObject({ partialUsage: 1, inputUnreported: 2, outputUnreported: 3,
    usageUnreported: 2, measuredInput: 80, splitInput: null, newInput: null, cacheWritten1h: null });
  for (const row of rows(mixed)) expect(row).toMatchObject({ requests: 4, tokens: 80, inputTokens: 80,
    outputTokens: 0, partialUsage: 1, inputUnreported: 2, outputUnreported: 3, usageUnreported: 2 });
  const day = daily();
  const expectedDay = { requests: 4, promptTokens: 80, completionTokens: 0, reasoningTokens: 10, cachedTokens: null,
    partialUsage: 1, inputUnreported: 2, outputUnreported: 3, usageUnreported: 2 };
  expect(day).toMatchObject(expectedDay);
  for (const group of [day.byProvider, day.byModel, day.byAccount, day.byApiKey, day.byEndpoint]) {
    expect(Object.values(group)).toMatchObject([expectedDay]);
  }
  expect(await usageExport(reports, range, "json").json()).toMatchObject([
    { requestId: "partial", inputTokens: 80, outputTokens: null, reasoningTokens: 10, usageKind: "partial", cost: null },
    { requestId: "zero", inputTokens: 0, outputTokens: 0, usageKind: "reported", cost: 0 },
    { requestId: "missing", inputTokens: null, outputTokens: null, usageKind: "missing", cost: null },
    { requestId: "estimated", inputTokens: null, outputTokens: null, cachedTokens: null, cacheWrittenTokens: null,
      cacheWritten1h: null, reasoningTokens: null, usageKind: "estimated", cost: null },
  ]);
  const [header, ...lines] = (await usageExport(reports, range, "csv").text()).trimEnd().split("\r\n");
  const columns = header.split(",");
  const tokenCells = lines.map(line => ["inputTokens", "outputTokens"].map(field => line.split(",")[columns.indexOf(field)]));
  expect(tokenCells).toEqual([["80", ""], ["0", "0"], ["", ""], ["", ""]]);
  expect(JSON.parse(db.get("SELECT tokens FROM usageHistory WHERE requestId = 'partial'").tokens)).toEqual(tokens);
  expect(JSON.parse(db.get("SELECT tokens FROM usageHistory WHERE requestId = 'missing'").tokens)).toEqual({});
  expect(JSON.parse(db.get("SELECT tokens FROM usageHistory WHERE requestId = 'estimated'").tokens)).toMatchObject({
    prompt_tokens: 17, completion_tokens: 3, reasoning_tokens: 2,
  });
});

it("distinguishes pending, free and paid Gemini costs in every overview period", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 30, 12, 30, 30));
  const pending = "coverage-uncatalogued-fixture";
  const free = "coverage-free-fixture";
  const paid = "coverage-paid-fixture";
  const fixtures = [
    [pending, null, 1],
    [free, 0, 0],
    [paid, 0.000007, 0],
  ];
  try {
    await repo.updatePricing({ gemini: { [free]: { input: 0, output: 0 }, [paid]: { input: 1, output: 2 } } });
    const key = await repo.createApiKey("Gemini cost coverage", "fixture");
    for (const [model] of fixtures) {
      await repo.saveRequestUsage({
        requestId: model, model, provider: "gemini", connectionId: model, apiKey: key.key,
        endpoint: "/v1/chat/completions", usageKind: "reported", usageReported: true,
        tokens: { prompt_tokens: 3, completion_tokens: 2 },
      });
    }
    expect(await usageExport(reports, all, "json").json()).toMatchObject([
      { requestId: pending, cost: null, costStatus: "pending" },
      { requestId: free, cost: 0, costStatus: "free" },
      { requestId: paid, cost: 0.000007, costStatus: "priced" },
    ]);
    expect(reports.analytics(all).measurements).toMatchObject({ unknownCosts: 1, pendingCosts: 1 });
    const expected = { requests: 3, cost: 0.000007, unknownCosts: 1, pendingCosts: 1 };
    for (const period of ["24h", "7d", "today", "30d", "60d", "all"]) {
      const stats = await repo.getUsageStats(period);
      expect(stats.byModel[`${pending} (gemini)`].cost).toBe(stats.byModel[`${free} (gemini)`].cost);
      expect(stats, period).toMatchObject({ totalRequests: 3, totalCost: 0.000007, unknownCosts: 1, pendingCosts: 1 });
      expect(stats.byProvider.gemini).toMatchObject(expected);
      for (const group of ["byModel", "byAccount", "byApiKey", "byEndpoint"]) {
        expect(Object.values(stats[group])).toHaveLength(3);
        for (const [rawModel, cost, unknown] of fixtures) {
          expect(Object.values(stats[group]).find(entry => entry.rawModel === rawModel)).toMatchObject({
            requests: 1, cost: cost ?? 0, unknownCosts: unknown, pendingCosts: unknown,
          });
        }
      }
      for (const buckets of [stats.last10Minutes, await repo.getChartData(period)]) {
        expect(buckets.filter(bucket => bucket.requests)).toMatchObject([expected]);
        for (const bucket of buckets.filter(bucket => !bucket.requests)) {
          expect(bucket).toMatchObject({ requests: 0, cost: 0, unknownCosts: 0, pendingCosts: 0 });
        }
      }
    }
  } finally {
    vi.useRealTimers();
  }
});

it("reports the same measured Gemini usage in every stats, chart and recent view", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 30, 12, 30, 30));
  const ring = global._recentRing;
  const resetRing = () => Object.assign(ring, { items: [], initialized: false });
  const fixtures = [
    ["partial", "partial", true, { prompt_tokens: 80, reasoning_tokens: 10 }, "ok"],
    ["zero", "reported", true, { prompt_tokens: 0, completion_tokens: 0 }, "success"],
    ["missing", "missing", false, null, "error"],
    ["estimated", "estimated", false, { prompt_tokens: 17, completion_tokens: 3, estimated: true }, "ok"],
  ];
  const periods = ["today", "24h", "7d", "30d", "60d", "all"];
  const groups = ["byProvider", "byModel", "byAccount", "byApiKey", "byEndpoint"];
  const coverageFields = ["partialUsage", "inputUnreported", "outputUnreported", "usageUnreported", "unknownCosts", "pendingCosts"];
  const usageFields = ["requests", "promptTokens", "completionTokens", ...coverageFields];
  const totals = (rows, fields) => fields.map(field => rows.reduce((sum, row) => sum + row[field], 0));
  const directions = rows => Object.fromEntries(rows.map(({ model, promptTokens, completionTokens, status }) =>
    [model, [promptTokens, completionTokens, status]]));
  const expectedRecent = {
    partial: [80, null, "ok"], zero: [0, 0, "success"],
    missing: [null, null, "error"], estimated: [null, null, "ok"],
  };
  const read = async () => {
    const measurements = {};
    const kinds = fixtures.map(([model, usageKind, , tokens]) => expect.objectContaining({
      model, usageKind, reasoningTokens: usageKind === "partial" ? tokens.reasoning_tokens : null,
    }));
    expect((await repo.getActiveRequests()).recentRequests).toEqual(expect.arrayContaining(kinds));
    for (const period of periods) {
      const stats = await repo.getUsageStats(period);
      expect(stats.recentRequests).toEqual(expect.arrayContaining(kinds));
      measurements[period] = {
        stats: [stats.totalRequests, stats.totalPromptTokens, stats.totalCompletionTokens, ...coverageFields.map(field => stats[field])],
        chart: totals(await repo.getChartData(period), ["requests", "tokens", "input", "output", ...coverageFields]),
        minutes: totals(stats.last10Minutes, usageFields),
        breakdowns: Object.fromEntries(groups.map(group =>
          [group, totals(Object.values(stats[group]), usageFields)])),
        keyCoverage: Object.fromEntries(Object.values(stats.byApiKey).map(entry =>
          [entry.rawModel, usageFields.map(field => entry[field])])),
        recent: directions(stats.recentRequests),
      };
    }
    const history = await repo.getUsageHistory();
    return {
      measurements, ring: directions((await repo.getActiveRequests()).recentRequests), history: directions(history),
      rawTokens: history.map(row => row.tokens),
      logs: Object.fromEntries((await repo.getRecentLogs()).map(line => {
        const [, model, , , input, output, status] = line.split(" | ");
        return [model, [input, output, status]];
      })),
    };
  };

  try {
    resetRing();
    await repo.getActiveRequests();
    const key = await repo.createApiKey("Gemini reporting", "fixture");
    for (const [index, [model, usageKind, usageReported, tokens, status]] of fixtures.entries()) {
      await repo.saveRequestUsage({
        requestId: `gemini-${model}`, model, usageKind, usageReported, tokens, status,
        provider: "gemini", connectionId: `connection-${model}`, apiKey: key.key,
        endpoint: "/v1/chat/completions", timestamp: new Date(Date.now() - 1000 + index).toISOString(),
      });
    }
    const analytics = reports.analytics(all);
    expect(analytics.totals).toMatchObject({ requests: 4, success: 3, failed: 1, inputTokens: 80, outputTokens: 0,
      reasoningTokens: 10, usageUnreported: 2 });
    const exported = await usageExport(reports, all, "json").json();
    expect(directions(exported.map(row => ({ ...row, promptTokens: row.inputTokens, completionTokens: row.outputTokens })))).toEqual(expectedRecent);

    const warm = await read();
    db.close();
    db = null;
    Object.assign(global._dbAdapter, { instance: null, initPromise: null });
    db = await (await import("@/lib/db/driver.js")).getAdapter();
    reports = createUsageReports(db);
    resetRing();
    const cold = await read();

    expect(analytics.measurements).toMatchObject({ unknownCosts: 3, pendingCosts: 0 });
    const expectedTotals = [4, 80, 0, 1, 2, 3, 2, 3, 0];
    const expectedPeriod = {
      stats: expectedTotals, chart: [4, 80, 80, 0, 1, 2, 3, 2, 3, 0], minutes: expectedTotals,
      breakdowns: Object.fromEntries(groups.map(group => [group, expectedTotals])),
      keyCoverage: {
        partial: [1, 80, 0, 1, 0, 1, 0, 1, 0], zero: [1, 0, 0, 0, 0, 0, 0, 0, 0],
        missing: [1, 0, 0, 0, 1, 1, 1, 1, 0], estimated: [1, 0, 0, 0, 1, 1, 1, 1, 0],
      },
      recent: expectedRecent,
    };
    expect(warm).toEqual({
      measurements: Object.fromEntries(periods.map(period => [period, expectedPeriod])), ring: expectedRecent,
      history: expectedRecent, rawTokens: fixtures.map(([, , , tokens]) => tokens ?? {}),
      logs: {
        partial: ["80", "-", "ok"], zero: ["0", "0", "success"],
        missing: ["-", "-", "error"], estimated: ["-", "-", "ok"],
      },
    });
    expect(cold).toEqual(warm);
  } finally {
    resetRing();
    vi.useRealTimers();
  }
});

it("preserves a measured output zero and requires a cache-read sample to split input", async () => {
  const entry = { timestamp: at, provider: "gemini", usageReported: true };
  await repo.saveRequestUsage({ ...entry, model: "output-only", usageKind: "partial", tokens: { output_tokens: 0 },
    settledCost: 0.12, settledPricing: { source: "user" } });
  await repo.saveRequestUsage({ ...entry, model: "cache-writes-only", usageKind: "reported",
    tokens: { input_tokens: 100, output_tokens: 5, cache_creation_input_tokens: 20 } });
  const report = reports.analytics(all);
  expect(report.breakdowns.model.find(row => row.name === "output-only")).toMatchObject({
    inputTokens: null, outputTokens: 0, tokens: 0, inputUnreported: 1, outputUnreported: 0,
    partialUsage: 1, usageUnreported: 0, cost: 0.12, unknownCosts: 0,
  });
  expect(report.measurements).toMatchObject({ measuredInput: 100, splitInput: null, newInput: null, cacheShare: null });
  expect(await usageExport(reports, all, "json").json()).toMatchObject([
    { inputTokens: null, outputTokens: 0, cost: 0.12, costStatus: "priced" },
    { inputTokens: 100, outputTokens: 5, cachedTokens: null, cacheWrittenTokens: 20 },
  ]);
});

it("keeps project, key, model, day and exports aligned after historical resolution and retry", async () => {
  const { reconcilePendingUsage } = await import("@/lib/db/repos/usageRepo.js");
  const { saveTariffSnapshot } = await import("@/lib/db/repos/tariffHistoryRepo.js");
  const key = await repo.createApiKey("Audit", "fixture", { project: "Audit" });
  const range = { ...all, project: "Audit" };
  const model = "lab/audit";
  await repo.saveRequestUsage({ timestamp: at, apiKey: key.key, provider: "openrouter", model: "requested",
    resolvedModel: model, usageKind: "reported", usageReported: true, requestId: "audit",
    tokens: { prompt_tokens: 1000, cached_tokens: 150, cache_creation_input_tokens: 50,
      completion_tokens: 200, reasoning_tokens: 40 }, meta: { attempts: 3, fallbacks: 1, body: key.key } });
  expect(reports.analytics(range).measurements).toMatchObject({ pendingCosts: 1, unknownCosts: 1 });
  expect(await repo.getUsageStats("all")).toMatchObject({ totalRequests: 1, totalCost: 0, pendingCosts: 1, unknownCosts: 1 });
  expect((await usageExport(reports, range, "json").json())[0]).toMatchObject({ cost: null, costStatus: "pending" });
  await saveTariffSnapshot({ source: "litellm", checkedAt: at, syncedAt: at,
    providers: { openrouter: { [model]: { input: 2, output: 10, cached: 0.2, cache_creation: 2.5 } } } });
  expect((await reconcilePendingUsage()).reconciled).toBe(1);
  expect((await reconcilePendingUsage()).reconciled).toBe(0);
  const report = reports.analytics(range);
  const cost = 0.003755;
  expect(await repo.getUsageStats("all")).toMatchObject({ totalRequests: 1, totalCost: cost, pendingCosts: 0, unknownCosts: 0 });
  expect((await repo.getChartData("all")).filter(bucket => bucket.requests)).toMatchObject([
    { requests: 1, cost, pendingCosts: 0, unknownCosts: 0 },
  ]);
  expect(report.measurements).toMatchObject({ pendingCosts: 0, unknownCosts: 0, newInput: 800,
    splitCached: 150, splitWritten: 50, attempts: 3, fallbacks: 1 });
  expect(report.tariffs[0]).toMatchObject({ source: "litellm", version: expect.stringMatching(/^\d+$/) });
  expect(report.totals.estimatedCost).toBe(cost);
  for (const rows of [report.breakdowns.apiKey, report.breakdowns.model, report.timeSeries]) {
    expect(rows).toMatchObject([{ requests: 1, tokens: 1200, cost }]);
  }
  const json = await usageExport(reports, range, "json").json();
  expect(json).toMatchObject([{ cost, costStatus: "priced", model: "requested", resolvedModel: model, cacheWrittenTokens: 50 }]);
  const csv = await usageExport(reports, range, "csv").text();
  const [header, line] = csv.split("\r\n");
  expect(Number(line.split(",")[header.split(",").indexOf("cost")])).toBe(cost);
  for (const secret of [key.key, fingerprint(key.key)]) expect(JSON.stringify([report, json, csv])).not.toContain(secret);
});

it("selects the same local dates in the panel, chart, analytics and export", async () => {
  const originalTimezone = process.env.TZ;
  vi.stubEnv("TZ", "Europe/Istanbul");
  vi.setSystemTime(new Date("2026-12-29T22:40:00.000Z"));
  try {
    for (const [requestId, timestamp] of [
      ["prior-day", "2026-12-29T20:59:59.999Z"],
      ["local-0130", "2026-12-29T22:30:00.000Z"],
      ["seventh-day", "2026-12-23T21:00:00.000Z"],
      ["eighth-day", "2026-12-23T20:59:59.999Z"],
    ]) {
      await repo.saveRequestUsage({ requestId, timestamp, provider: "fixture", model: "fixture" });
    }
    for (const [period, ids] of [["today", ["local-0130"]], ["7d", ["prior-day", "local-0130", "seventh-day"]]]) {
      const range = parseUsageRange(new URLSearchParams({ period }));
      expect((await repo.getUsageStats(period)).totalRequests).toBe(ids.length);
      expect((await repo.getChartData(period)).reduce((sum, bucket) => sum + bucket.requests, 0)).toBe(ids.length);
      const result = reports.analytics(range);
      expect(result.totals.requests).toBe(ids.length);
      expect(result.heatmap.some(row => row.hour === 22)).toBe(true);
      const rows = await usageExport(reports, range, "json").json();
      expect(rows.map(row => row.requestId)).toEqual(ids);
    }
  } finally {
    vi.useRealTimers();
    vi.stubEnv("TZ", originalTimezone);
  }
});

it("counts a failed request without a provider once across all six panel periods", async () => {
  vi.setSystemTime(new Date(2026, 11, 30, 12, 30));
  try {
    await repo.saveRequestUsage({ requestId: "unknown-provider", timestamp: new Date(Date.now() - 1000).toISOString(),
      provider: "", model: "fixture", status: "error" });
    for (const period of ["today", "24h", "7d", "30d", "60d", "all"]) {
      const range = parseUsageRange(new URLSearchParams({ period }));
      const stats = await repo.getUsageStats(period);
      expect(stats).toMatchObject({ totalRequests: 1, unknownCosts: 1, byProvider: { unknown: { requests: 1 } } });
      expect((await repo.getChartData(period)).reduce((sum, bucket) => sum + bucket.requests, 0)).toBe(1);
      expect(reports.analytics(range).totals).toMatchObject({ requests: 1, failed: 1 });
      expect(await usageExport(reports, range, "json").json()).toMatchObject([{ cost: null }]);
    }
  } finally {
    vi.useRealTimers();
  }
});

it("uses a 23-hour local chart on Istanbul's historical spring transition", async () => {
  const originalTimezone = process.env.TZ;
  vi.stubEnv("TZ", "Europe/Istanbul");
  vi.setSystemTime(new Date("2015-03-29T20:30:00.000Z"));
  try {
    for (const [requestId, timestamp] of [
      ["local-0130", "2015-03-28T23:30:00.000Z"],
      ["local-2359", "2015-03-29T20:59:00.000Z"],
      ["next-day", "2015-03-29T21:00:00.000Z"],
    ]) {
      await repo.saveRequestUsage({ requestId, timestamp, provider: "fixture", model: "fixture" });
    }
    const range = parseUsageRange(new URLSearchParams({ period: "today" }));
    expect(range).toMatchObject({ from: "2015-03-28T22:00:00.000Z", to: "2015-03-29T21:00:00.000Z", bucketSeconds: 3600 });
    const chart = await repo.getChartData("today");
    expect(chart).toHaveLength(23);
    expect(chart.filter(row => row.requests).map(row => row.label)).toEqual(["01:00", "23:00"]);
    expect((await repo.getUsageStats("today")).totalRequests).toBe(2);
    const today = reports.analytics(range);
    expect(today.timeSeries.map(row => row.timestamp)).toEqual(["2015-03-28T23:00:00Z", "2015-03-29T20:00:00Z"]);
    expect(today.heatmap).toEqual([{ day: 0, hour: 20, requests: 1 }, { day: 6, hour: 23, requests: 1 }]);
    const week = reports.analytics(parseUsageRange(new URLSearchParams({ period: "7d" })));
    expect(week.timeSeries).toMatchObject([{ timestamp: "2015-03-28T22:00:00.000Z", requests: 2 }]);
    expect(await usageExport(reports, range, "json").json()).toMatchObject([{ requestId: "local-0130" }, { requestId: "local-2359" }]);
  } finally {
    vi.useRealTimers();
    vi.stubEnv("TZ", originalTimezone);
  }
});

it.each([["1h", 12], ["24h", 24]])("includes the current millisecond in the %s range", async (period, bucketCount) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-30T12:00:00.000Z"));
  try {
    const range = parseUsageRange(new URLSearchParams({ period }));
    const timestamp = new Date().toISOString();
    for (const [requestId, time] of [
      ["first", range.from],
      ["before-now", new Date(Date.now() - 1).toISOString()],
      ["now", timestamp],
      ["future", new Date(Date.now() + 1).toISOString()],
    ]) await repo.saveRequestUsage({ requestId, timestamp: time, provider: "fixture", model: "fixture" });

    expect((await repo.getUsageStats(period)).totalRequests).toBe(3);
    const chart = await repo.getChartData(period);
    expect(chart).toHaveLength(bucketCount);
    expect(chart.at(0).requests).toBe(1);
    expect(chart.at(-1).requests).toBe(2);
    const analytics = reports.analytics(range);
    expect(analytics.totals.requests).toBe(3);
    expect(analytics.timeSeries.map(row => row.requests)).toEqual([1, 2]);
    expect((await usageExport(reports, range, "json").json()).map(row => row.requestId)).toEqual(["first", "before-now", "now"]);
    const csv = await usageExport(reports, range, "csv").text();
    expect(csv).toContain(",now,");
    expect(csv).not.toContain(",future,");

    const explicit = async (from, to) => usageExport(reports,
      parseUsageRange(new URLSearchParams({ from, to })), "json").json();
    expect((await explicit(range.from, range.to)).map(row => row.requestId)).toEqual(["first", "before-now", "now"]);
    expect((await explicit(range.from, timestamp)).map(row => row.requestId)).toEqual(["first", "before-now"]);
    expect((await explicit(timestamp, new Date(Date.now() + 1).toISOString())).map(row => row.requestId)).toEqual(["now"]);
  } finally {
    vi.useRealTimers();
  }
});

it("protects hosted names in usage output without losing counters", async () => {
  const { modelId } = await import("@/app/api/pricing/management.js");
  const { GET: history } = await import("@/app/api/usage/history/route.js");
  const { GET: stream } = await import("@/app/api/usage/stream/route.js");
  const { GET: logs } = await import("@/app/api/usage/logs/route.js");
  const { publicStats } = await import("@/lib/usage/modelDisplay.js");
  const payload = "fixture".repeat(4);
  const valid = ["lab/m@preset", "@cf/lab/model", "lab/task-1", "claude-qa@20261111"];
  const names = [
    ...valid, "sk-" + payload, "ghp_" + payload, "lab/xoxb-" + payload, "lab/model-sk-" + payload,
    "fixture@example.invalid", "lab/fixture@example.invalid", "https://fixture.invalid/x",
    "/tmp/fixture.txt", "../fixture.txt", "C:/tmp/fixture.txt", "<b>fixture</b>",
  ];

  const { logText } = await import("open-sse/utils/logRedaction.cjs");
  const hidden = names.filter(name => !valid.includes(name));
  const now = new Date().toISOString();
  for (const [i, model] of names.entries()) {
    await repo.saveRequestUsage({ provider: "fixture", model, requestId: "privacy-" + i, timestamp: now,
      resolvedModel: model, tokens: { prompt_tokens: 2, completion_tokens: 3 }, usageKind: "reported" });
    db.run("UPDATE usageHistory SET meta=? WHERE requestId=?", [JSON.stringify({ resolvedModel: model,
      pricingModel: model, routedModel: model, pricing: { ref: "fixture/" + model } }), "privacy-" + i]);
  }
  const { statsEmitter, trackPendingRequest } = await import("@/lib/usageDb");
  const { GET: requestLogs } = await import("@/app/api/usage/request-logs/route.js");
  const reader = (await stream()).body.getReader();
  const event = new TextDecoder().decode((await reader.read()).value);
  let pendingEvent;
  try {
    for (const name of names) trackPendingRequest(name, "fixture", "test-account", true);
    statsEmitter.emit("pending");
    pendingEvent = new TextDecoder().decode((await reader.read()).value);
    expect(Object.keys(JSON.parse(pendingEvent.slice(6)).pending.byModel)).toHaveLength(names.length);
  } finally {
    await reader.cancel();
    for (const name of names) trackPendingRequest(name, "fixture", "test-account", false);
  }
  const range = parseUsageRange(new URLSearchParams("period=all"));
  const outputs = {
    pricing: JSON.stringify(names.map(modelId)),
    analytics: JSON.stringify(reports.analytics(range)),
    json: await usageExport(reports, range, "json").text(),
    csv: await usageExport(reports, range, "csv").text(),
    history: JSON.stringify(await Promise.all(names.map((_, i) =>
      history(new Request("http://localhost/api/usage/history?requestId=privacy-" + i)).then(r => r.json())))),
    logs: await (await logs()).text(), requestLogs: await (await requestLogs()).text(), stream: event, pendingEvent,
    console: names.map(n => logText("model " + n)).join("\n"),
    stats: JSON.stringify(publicStats(await repo.getUsageStats("24h"))),
  };
  const counts = Object.fromEntries(Object.entries(outputs).map(([surface, text]) =>
    [surface, [hidden.filter(n => text.includes(n)).length, valid.filter(n => text.includes(n)).length]]));

  for (const result of Object.values(counts)) expect(result).toEqual([0, 4]);
  const body = JSON.parse(outputs.stats);
  expect(body.totalPromptTokens).toBe(names.length * 2);
  expect(body.totalCompletionTokens).toBe(names.length * 3);
  expect(db.all("SELECT model FROM usageHistory ORDER BY id").map(row => row.model)).toEqual(names);
  expect(body.totalRequests).toBe(names.length);
  expect(Object.keys(body.byModel)).toHaveLength(names.length);
  expect(JSON.parse(outputs.json)).toHaveLength(names.length);
});

it("keeps pending counters distinct and masks nested tariff evidence without mutating the cache", async () => {
  const { publicStats, publicHistoryRow, publicModel } = await import("@/lib/usage/modelDisplay.js");
  const rows = { "/tmp/first.txt (fixture)": 2, "/tmp/second.txt (fixture)": 3 };
  const pending = { byModel: rows, byAccount: { fixture: rows } };
  const clean = publicStats({ pending });
  expect(JSON.stringify(clean)).not.toContain("/tmp/");
  expect(Object.values(clean.pending.byModel)).toEqual([2, 3]);
  expect(Object.values(clean.pending.byAccount.fixture)).toEqual([2, 3]);
  expect(Object.keys(rows)).toHaveLength(2);
  const model = "/tmp/private.txt";
  const meta = { pricingModel: model, routedModel: model, resolvedModel: model, pricing: { ref: "fixture/" + model } };
  expect(JSON.stringify(publicHistoryRow({ model, meta }))).not.toContain(model);
  expect(meta.pricing.ref).toBe("fixture/" + model);
  for (const id of ["lab/m:free", "lab/m (high)", "lab/m(8192)", "lab/m[1m]", "lab/m (high)[1m]", "lab/m-2026-04-23"]) {
    expect(publicModel(id)).toBe(id);
  }
});

it("preserves valid pending identities and hides the address substring even after provider suffixes", async () => {
  const { publicStats, publicHistoryRow, publicUsageLog, modelId } = await import("@/lib/usage/modelDisplay.js");
  const { getPendingUsageModels, getRecentLogs } = await import("@/lib/db/repos/usageRepo.js");
  const { logText } = await import("open-sse/utils/logRedaction.cjs");
  const address = ["fixture", "example.invalid"].join("@");
  const hidden = ["", "-prod", "_dev", "-2026-11-11"].map(s => address + s);
  const visible = ["lab/task-1", "lab/m@preset", "claude-qa@20261111", "@cf/lab/m", "lab/m:free", "lab/m[1m]", "lab/m (high) "];
  const names = [...hidden, ...visible];
  const now = new Date().toISOString();
  for (const [i, model] of names.entries()) {
    const requestId = "label-" + i;
    await repo.saveRequestUsage({ provider: "fixture", model, requestId, timestamp: now, pricingModel: model,
      usageKind: "reported", tokens: { prompt_tokens: 2, completion_tokens: 3 } });
    const meta = JSON.parse(db.get("SELECT meta FROM usageHistory WHERE requestId=?", [requestId]).meta);
    Object.assign(meta, { pricingModel: model, routedModel: model, resolvedModel: model, pricing: { ref: "fixture/" + model } });
    db.run("UPDATE usageHistory SET meta=? WHERE requestId=?", [JSON.stringify(meta), requestId]);
  }
  const pending = await getPendingUsageModels();
  const history = await repo.getUsageHistory();
  const stats = publicStats(await repo.getUsageStats("24h"));
  const outputs = {
    history: JSON.stringify(history.map(publicHistoryRow)), pending: JSON.stringify(pending),
    stats: JSON.stringify(stats), analytics: JSON.stringify(reports.analytics(all)),
    json: await usageExport(reports, all, "json").text(), csv: await usageExport(reports, all, "csv").text(),
    logs: (await getRecentLogs()).map(publicUsageLog).join("\n"),
    console: names.map(n => logText("model " + n)).join("\n"),
    fields: logText(names.map(n => ({ resolvedModel: n, ref: "fixture/" + n }))),
  };
  for (const [surface, text] of Object.entries(outputs)) {
    expect(text.includes(address), surface).toBe(false);
    // The final spaced label has no valid pricing identity, so it is unknown, not pending.
    const expected = surface === "pending" ? visible.slice(0, -1) : visible;
    expect(expected.every(n => text.includes(n)), surface).toBe(true);
  }
  expect(modelId(visible.at(-1))).toBeNull();
  expect(pending.totalRequests).toBe(names.length - 1);
  expect(Object.keys(stats.byModel)).toHaveLength(names.length);
  expect(db.all("SELECT model FROM usageHistory ORDER BY id").map(r => r.model)).toEqual(names);
  for (const [i, row] of history.entries()) {
    const name = visible.includes(names[i]) ? names[i] : null;
    expect(row.meta).toMatchObject({ pricingModel: name, routedModel: name, resolvedModel: name,
      pricing: { ref: name && "fixture/" + name } });
  }
});
