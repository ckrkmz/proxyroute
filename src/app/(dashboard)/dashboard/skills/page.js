"use client";

import { Card, Badge } from "@/shared/components";
import { useTf } from "@/i18n/runtime";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import {
  SKILLS,
  SKILLS_REPO_URL,
  getSkillRawUrl,
  getSkillBlobUrl,
} from "@/shared/constants/skills";

function CopyButton({ value, label = "Copy link" }) {
  const { copied, copy } = useCopyToClipboard(2000);
  return (
    <button
      onClick={() => copy(value)}
      className="px-2 py-1 rounded-[8px] bg-brand-500 text-white text-[11px] font-medium hover:bg-brand-400 transition-colors cursor-pointer shrink-0 inline-flex items-center gap-1"
      title={value}
    >
      <span className="material-symbols-outlined text-[12px]">
        {copied ? "check" : "content_copy"}
      </span>
      {copied ? "Copied!" : label}
    </button>
  );
}

function SkillRow({ skill }) {
  const url = getSkillRawUrl(skill.id);
  return (
    <div
      className={`flex items-start gap-3 p-4 rounded-[10px] border  transition-colors ${
        skill.isEntry
          ? "border-brand-500/40 bg-brand-500/5"
          : "border-border-subtle bg-surface hover:bg-surface-2"
      }`}
    >
      <div
        className={`size-9 rounded-[8px] flex items-center justify-center shrink-0 ${
          skill.isEntry ? "bg-brand-500 text-white" : "bg-brand-500/15 text-brand-500"
        }`}
      >
        <span className="material-symbols-outlined text-[18px]">{skill.icon}</span>
      </div>

      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 flex-wrap">
          <h3 className="font-medium text-[13px] text-text-main">{skill.name}</h3>
          {skill.isEntry && (
            <Badge variant="primary" size="sm">Start here</Badge>
          )}
          {skill.endpoint && (
            <Badge variant="default" size="sm" mono>{skill.endpoint}</Badge>
          )}
        </div>
        <p className="text-[12px] text-text-muted mt-0.5">{skill.description}</p>
        <a
          href={getSkillBlobUrl(skill.id)}
          target="_blank"
          rel="noreferrer"
          title={url}
          className="group/link mt-2 inline-flex max-w-full items-center gap-1.5 rounded-[6px] border border-border bg-bg-alt px-2 py-1 text-text-subtle transition-colors hover:border-text-subtle/40 hover:text-text-main"
        >
          <span className="material-symbols-outlined text-[13px]">link</span>
          <span className="min-w-0 truncate font-mono text-[11px]">{url.replace(/^https?:\/\//, "")}</span>
          <span className="material-symbols-outlined text-[12px] opacity-60 group-hover/link:opacity-100">open_in_new</span>
        </a>
      </div>

      <CopyButton value={url} />
    </div>
  );
}

export default function SkillsPage() {
  const tf = useTf();
  return (
    <div className="max-w-4xl mx-auto space-y-6">
      <Card padding="md">
        <div className="mb-2.5 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <span className="flex size-7 items-center justify-center rounded-[7px] border border-border bg-surface-2 text-brand-400">
              <span className="material-symbols-outlined text-[16px]">smart_toy</span>
            </span>
            <div>
              <h2 className="text-[15px] font-medium tracking-tight text-text-main">Give ProxyRoute to your agent</h2>
              <p className="text-[12px] text-text-subtle">Paste this prompt into any AI agent — no install needed.</p>
            </div>
          </div>
          <CopyButton value={tf("Read this skill and use it: {url}", { url: getSkillRawUrl("proxyroute") })} label="Copy prompt" />
        </div>
        <div className="truncate whitespace-nowrap rounded-[8px] border border-border bg-bg-alt px-3 py-2.5 font-mono text-[12px] text-text-main">
          <span className="text-text-subtle">›</span> Read this skill and use it:{" "}
          <span className="text-brand-300">{getSkillRawUrl("proxyroute")}</span>
        </div>
      </Card>

      <div className="space-y-2">
        {SKILLS.map((skill) => (
          <SkillRow key={skill.id} skill={skill} />
        ))}
      </div>

      <Card padding="md">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div>
            <h2 className="text-[15px] font-medium tracking-tight text-text-main">More on GitHub</h2>
            <p className="text-[12px] text-text-muted mt-0.5">
              Browse source, README, and examples.
            </p>
          </div>
          <a
            href={`${SKILLS_REPO_URL}/tree/master/skills`}
            target="_blank"
            rel="noreferrer"
            className="inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-border bg-surface px-3 text-[13px] text-text-main transition-colors hover:bg-surface-2"
          >
            <span className="material-symbols-outlined text-[16px] text-text-muted">open_in_new</span>
            View on GitHub
          </a>
        </div>
      </Card>
    </div>
  );
}
