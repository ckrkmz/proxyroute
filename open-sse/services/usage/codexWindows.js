function number(value) {
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim())) value = Number(value);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function percent(value) {
  const n = number(value);
  return n !== null && n <= 100 ? n : null;
}

function resetTime(row) {
  const raw = row.reset_at ?? row.resets_at ?? row.resetAt ?? row.resetsAt;
  const timestamp = number(raw);
  if (timestamp === null && !(typeof raw === "string" && /^\d{4}-\d\d-\d\dT/.test(raw))) return null;
  const date = new Date(timestamp === null ? raw : timestamp < 1e12 ? timestamp * 1000 : timestamp);
  return date.getTime() > 0 ? date.toISOString() : null;
}

export function rateBody(snapshot) {
  return snapshot?.rate_limit ?? snapshot;
}

export function quotaWindows(snapshot) {
  const rate = rateBody(snapshot);
  const result = {};
  // Slot keys are also used by reset automation. Only seconds describe the duration.
  for (const [slot, key] of [["primary", "session"], ["secondary", "weekly"]]) {
    const row = rate?.[slot + "_window"] ?? rate?.[slot] ?? snapshot?.[slot + "_window"] ?? snapshot?.[slot];
    const used = percent(row?.used_percent) ?? percent(row?.percent_used);
    if (used === null) {
      // Auto-ping can still observe a moving reset without a percentage.
      const resetAt = row && resetTime(row);
      if (resetAt) result[key] = { resetAt };
      continue;
    }
    const seconds = number(row.limit_window_seconds);
    result[key] = {
      used, total: 100, remaining: 100 - used, unlimited: false, resetAt: resetTime(row),
      seconds: Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null,
    };
  }
  return result;
}

export function specialLimit(entry) {
  const id = entry?.limit_name || entry?.metered_feature || entry?.id;
  if (typeof id !== "string") return null;
  if (/(^|[^a-z])review([^a-z]|$)/i.test(id)) return "review";
  if (/(^|[^a-z])spark([^a-z]|$)/i.test(id)) return "spark";
  return null;
}

export function readCreditBalance(credits, monthly) {
  const amount = number(credits?.balance);
  const unlimited = !monthly && credits?.unlimited === true;
  if (!amount && !unlimited) return null;
  return { amount: amount || null, unit: credits?.has_credits === true ? "credits" : "USD", unlimited };
}

export function specialSources(data) {
  const entries = Array.isArray(data.additional_rate_limits) ? data.additional_rate_limits : [];
  const byId = data.rate_limits_by_limit_id;
  const indexed = byId && typeof byId === "object" && !Array.isArray(byId);
  function collect(kind, direct, mapped) {
    const extra = entries.filter(entry => specialLimit(entry) === kind);
    // Preserve the original source selection for automation and reset flags.
    const selected = direct.find(Boolean) || (indexed ? mapped.find(Boolean) : extra[0]);
    return { selected, snapshots: [...direct, ...mapped, ...extra].filter(Boolean) };
  }
  return {
    review: collect("review", [data.code_review_rate_limit, data.review_rate_limit],
      [byId?.code_review, byId?.codex_review, byId?.review]),
    spark: collect("spark", [data.spark_rate_limit, data.gpt_5_3_codex_spark_rate_limit],
      [byId?.["gpt-5.3-codex-spark"], byId?.gpt_5_3_codex_spark, byId?.spark]),
  };
}

// Supplement the dashboard only. Reset automation keeps its original quota slots.
export function additionalWindows(entries, sources, quotas) {
  const unique = new Map();
  for (const [kind, { snapshots }] of Object.entries(sources)) {
    const name = kind === "review" ? "Review" : "Spark";
    const seen = new Set();
    for (const slot of ["session", "weekly"]) {
      const row = quotas[kind + "_" + slot];
      if (row?.used != null) seen.add(row.seconds ?? slot);
    }
    for (const snapshot of snapshots) {
      for (const [slot, row] of Object.entries(quotaWindows(snapshot))) {
        const period = row.seconds ?? slot;
        if (row.used == null || seen.has(period)) continue;
        seen.add(period);
        unique.set(JSON.stringify([kind, period]), { ...row, name, slot });
      }
    }
  }
  for (const entry of Array.isArray(entries) ? entries : []) {
    const name = typeof entry?.limit_name === "string" ? entry.limit_name.trim().replace(/ +/g, " ") : "";
    if (!/^[\p{L}\p{N}][\p{L}\p{N} ._()+:/-]{0,95}$/u.test(name)) continue;
    const id = name.toLowerCase();
    if (specialLimit(entry)) continue;
    for (const [slot, row] of Object.entries(quotaWindows(entry))) {
      if (!row.used) continue;
      const key = JSON.stringify([id, row.seconds ?? slot]);
      if (!unique.has(key)) unique.set(key, { ...row, name, slot });
    }
  }
  return [...unique.values()];
}

export function monthlyCredits(data) {
  for (const source of [data.spend_control, data, data.rate_limit]) {
    const row = source?.individual_limit ?? source?.individualLimit;
    const total = number(row?.limit);
    if (!total) continue;
    const used = number(row.used);
    const remaining = percent(row.remaining_percent) ?? percent(row.remainingPercent);
    const usedPercent = percent(row.used_percent) ?? percent(row.percent_used) ?? percent(row.usedPercent)
      ?? (remaining !== null ? 100 - remaining : used !== null ? Math.min(100, used / total * 100) : null);
    if (usedPercent === null) continue;
    return {
      total, used: used ?? total * (usedPercent / 100), usedPercent, remaining: 100 - usedPercent,
      resetAt: resetTime(row), reached: data.spend_control?.reached === true,
    };
  }
  return null;
}
