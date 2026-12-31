"use client";

import { useEffect, useState } from "react";
import { getCurrentLocale, translate, useTf } from "@/i18n/runtime";
import {
  awaitingPriceText, cachedMetric, costMetric, directionMetric, metricText, summaryMoney, totalsRow,
} from "@/app/(dashboard)/dashboard/usage/components/usageCoverage";
import Badge from "../Badge";
import Card from "../Card";
import { ProjectFilter, ProjectBadge } from "../KeyProject";
import { viewerPages } from "./routes";

function UsageTotals({ data }) {
  const tf = useTf();
  const row = totalsRow(data);
  const formatCount = value => value.toLocaleString(getCurrentLocale());
  const metrics = [
    { label: "Requests", metric: { value: row.requests } },
    { label: "Input tokens", metric: directionMetric(row, row.promptTokens, row.inputUnreported) },
    { label: "Output tokens", metric: directionMetric(row, row.completionTokens, row.outputUnreported) },
    { label: "Cached tokens", metric: cachedMetric(row) },
    { label: "Estimated cost", metric: costMetric(row), formatter: summaryMoney, note: awaitingPriceText(row, tf) },
  ];

  return (
    <div data-i18n-skip>
      <p className="mb-2 text-[13px] text-text-muted">{translate("Last 7 days")}</p>
      <dl>
        {metrics.map(({ label, metric, formatter = formatCount, note }) => (
          <div key={label} className="flex items-baseline justify-between gap-3 border-b border-border py-2 text-[13px] last:border-0">
            <dt className="text-text-muted">{translate(label)}</dt>
            <dd className="text-right">
              <span className="metric-value font-medium">{metricText(metric, formatter, tf)}</span>
              {note && <span className="block text-[11px] text-text-muted">{note}</span>}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

export default function ViewerPage({ page }) {
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const [project, setProject] = useState("");
  useEffect(() => {
    if (!page) return;
    const controller = new AbortController();
    fetch(page.api, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const value = await response.json();
        if (!controller.signal.aborted) setData(value);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [page]);
  if (!page) return <Card icon="lock" title="Administrator access required" />;
  if (failed)
    return (
      <Card>
        <p role="alert">Could not load summary</p>
      </Card>
    );
  if (!data)
    return (
      <Card>
        <p role="status">Loading...</p>
      </Card>
    );

  if (page.api === viewerPages["/dashboard/usage"].api) {
    return (
      <Card title={page.title} icon="bar_chart">
        {data.totalRequests != null && <UsageTotals data={data} />}
      </Card>
    );
  }

  return (
    <Card
      title={page.title}
      icon={data.keys ? "api" : data.providers ? "dns" : data.combos ? "layers" : "bar_chart"}
    >
      {data.keys && (
        <>
          <ProjectFilter keys={data.keys} value={project} onChange={setProject} />
          {!data.keys.length && <p className="text-[13px] text-text-muted">No API keys yet</p>}
          <ul>
            {data.keys
              .filter((key) => !project || key.project === project)
              .map((key) => (
                <li
                  key={key.id}
                  className="flex flex-wrap items-center justify-between gap-3 border-b border-border py-3 text-[13px] last:border-0 hover:bg-surface-2/50"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <strong className="break-all font-medium" data-i18n-skip>
                      {key.name}
                    </strong>
                    <ProjectBadge project={key.project} />
                    <span className="break-all text-text-muted" data-i18n-skip>
                      {key.owner}
                    </span>
                  </div>
                  <Badge size="sm" variant={key.isActive ? "success" : "warning"} dot>
                    {key.isActive ? "Active" : "Paused"}
                  </Badge>
                </li>
              ))}
          </ul>
        </>
      )}
      {data.providers && (
        <ul>
          {data.providers.map((provider) => (
            <li key={provider.provider} className="flex items-center justify-between gap-3 border-b border-border py-3 text-[13px] last:border-0 hover:bg-surface-2/50">
              <strong className="font-medium" data-i18n-skip>{provider.provider}</strong>
              <Badge size="sm" variant={provider.active ? "success" : "default"}>
                {provider.active}/{provider.total} <span>Active</span>
              </Badge>
            </li>
          ))}
        </ul>
      )}
      {data.combos && (
        <ul className="divide-y divide-border/50">
          {data.combos.map((combo) => (
            <li
              key={combo.id}
              className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border py-3 text-[13px] last:border-0 hover:bg-surface-2/50"
              data-i18n-skip
            >
              <strong className="font-medium">{combo.name}</strong>
              <span className="break-all text-text-muted">{combo.models.join(", ")}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
