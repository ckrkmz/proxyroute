// Number formatting for the Overview console. Units are space-separated ("2.58 M")
// to match the mono KPI style.

const UNITS = [
  { v: 1e12, s: "T" },
  { v: 1e9, s: "B" },
  { v: 1e6, s: "M" },
  { v: 1e3, s: "K" },
];

export function compact(n) {
  const x = Number(n) || 0;
  const abs = Math.abs(x);
  for (const u of UNITS) {
    if (abs >= u.v) {
      const val = x / u.v;
      const digits = Math.abs(val) >= 100 ? 0 : Math.abs(val) >= 10 ? 1 : 2;
      return `${val.toFixed(digits)} ${u.s}`;
    }
  }
  return new Intl.NumberFormat("en-US").format(Math.round(x));
}

export function money(n) {
  const x = Number(n) || 0;
  if (x > 0 && x < 0.1) return `$${x.toFixed(3)}`;
  return `$${x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function timeAgo(ts) {
  if (!ts) return "";
  const diff = Math.max(0, Date.now() - new Date(ts).getTime());
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

export function isOkStatus(status) {
  if (status == null) return true;
  const s = String(status).toLowerCase();
  return s === "ok" || s === "success" || s.startsWith("2");
}
