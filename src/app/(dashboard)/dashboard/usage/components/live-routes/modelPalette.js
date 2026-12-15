// One colour per model, everywhere in Live Routes (map bands, hub rows, timeline
// bars, legend, tooltip). Amber is deliberately NOT a model colour: in this view it
// only means "live / now", so it never competes with a model's identity.
export const MODEL_PALETTE = ["#818cf8", "#2dd4bf", "#f472b6", "#38bdf8", "#a3e635", "#c084fc", "#fb7185"];

// Neutral colour for things that are not a single model (clients, sessions, "more").
export const NEUTRAL = "var(--color-text-subtle)";

function hash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// Assignment is remembered for the page's lifetime so every component agrees.
// A model starts at its hash slot and probes to the next free colour, so the
// first MODEL_PALETTE.length models seen never share a colour.
const assigned = new Map();
const used = new Set();

export function modelColor(model) {
  if (!model) return NEUTRAL;
  const key = String(model);
  const known = assigned.get(key);
  if (known) return known;
  const start = hash(key) % MODEL_PALETTE.length;
  let color = MODEL_PALETTE[start];
  for (let i = 0; i < MODEL_PALETTE.length; i++) {
    const candidate = MODEL_PALETTE[(start + i) % MODEL_PALETTE.length];
    if (!used.has(candidate)) {
      color = candidate;
      break;
    }
  }
  assigned.set(key, color);
  used.add(color);
  return color;
}
