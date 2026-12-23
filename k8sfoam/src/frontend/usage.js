// Requests vs usage math shared by the usage strip, the Delta list and the
// Scatter plot. Pure data in, pure data out (no React, no DOM), so node --test
// loads it and all three views count pods the same way.

// usage ÷ request bands: blue well under, green fine, amber close, red over the
// request. `text` is the band's tint for labels on the dark tile.
const USAGE_BANDS = [
  { key: "low", label: "Low", range: "<20%", color: "#6C92F2", text: "#C9D6FF", glyph: "" },
  { key: "ok", label: "OK", range: "20–85%", color: "#35C9A0", text: "#B8F5E0", glyph: "" },
  { key: "tight", label: "Tight", range: "85–100%", color: "#F5B83D", text: "#FFE3A6", glyph: "◆ " },
  { key: "over", label: "Over", range: ">100%", color: "#FF6B6B", text: "#FFE4E4", glyph: "▲ " },
];

function usageBand(ratio) {
  return USAGE_BANDS[ratio > 1 ? 3 : ratio > 0.85 ? 2 : ratio >= 0.2 ? 1 : 0];
}

// Using something while requesting nothing is an unbounded share (over); using nothing is 0.
function usageRatio(req, live) {
  return req > 0 ? live / req : live > 0 ? Infinity : 0;
}

// Request left unused, and usage above the request; 0 for a pod without a sample.
const idleOf = r => (r.live === null ? 0 : Math.max(r.req - r.live, 0));
const overOf = r => (r.live === null ? 0 : Math.max(r.live - r.req, 0));

// One row per pod: request and live usage in the metric's units. `live` is null
// when metrics-server has no sample for the pod; `status` is then "none".
function usageRows(nodes, reqOf, liveOf) {
  const rows = [];
  for (const node of nodes) {
    for (const pod of node.pods) {
      const req = reqOf(pod);
      const live = liveOf(pod);
      const ratio = live === null ? null : usageRatio(req, live);
      rows.push({ pod, node, req, live, ratio, status: ratio === null ? "none" : usageBand(ratio).key });
    }
  }
  return rows;
}

// Sums the strip, the Delta cards and the Scatter panel print. A pod without a
// sample adds its request but no usage, idle or overrun: unknown is not zero.
function usageTotals(rows) {
  const t = { pods: rows.length, req: 0, used: 0, idle: 0, over: 0, none: 0, bands: {} };
  for (const r of rows) {
    t.req += r.req;
    if (r.live === null) { t.none += 1; continue; }
    t.used += r.live;
    t.idle += idleOf(r);
    t.over += overOf(r);
    t.bands[r.status] = (t.bands[r.status] || 0) + 1;
  }
  return t;
}

// Where `cap` goes, given the totals of the pods on screen and the rows of every pod.
// `other` is held by pods the query hides or metrics-server has no sample for: not free.
function capacitySplit(cap, shown, allRows) {
  const taken = allRows.reduce((sum, r) => sum + Math.max(r.req, r.live || 0), 0);
  // Rounded: float noise in the memory sums must not read as other pods.
  return { other: Math.max(0, Math.round(taken - shown.used - shown.idle)), free: Math.max(0, cap - taken) };
}

// "0.5%", "161%", "no req", or "n/a" without a sample.
function fmtRatio(r) {
  if (r === null) return "n/a";
  if (!Number.isFinite(r)) return "no req";
  if (r === 0) return "0%";
  return r < 0.1 ? `${(r * 100).toFixed(1)}%` : `${Math.round(r * 100)}%`;
}

// Sort comparators, largest first; pods without a sample always sink.
const COMPARE = {
  idle: (a, b) => idleOf(b) - idleOf(a) || overOf(b) - overOf(a),
  over: (a, b) => overOf(b) - overOf(a) || idleOf(b) - idleOf(a),
  // Two no-request pods are both ∞, and ∞ − ∞ is NaN; a comparator must return a number.
  ratio: (a, b) => b.ratio - a.ratio || 0,
  name: (a, b) => b.pod.name.localeCompare(a.pod.name),
};
function sortRows(rows, { key, desc }) {
  const cmp = COMPARE[key];
  return [...rows].sort((a, b) => (a.live === null) - (b.live === null) || (desc ? cmp(a, b) : cmp(b, a)));
}

// Smallest 1, 2 or 5 × 10^k at or above v; 0 for nothing to show.
function niceCeil(v) {
  if (!(v > 0)) return 0;
  const p = 10 ** Math.floor(Math.log10(v));
  // The tolerance keeps 3.0000000004 (float noise) from jumping to 5.
  return [1, 2, 5, 10].find(m => m * p >= v * (1 - 1e-9)) * p;
}

// Delta bar scales, in display units: idle runs left of the request line over
// IDLE_SHARE of the track, overrun right over the rest. Each side ends at a
// round value above its own largest bar, so overruns (usually far smaller than
// idle reservations) get more pixels per unit and stay visible.
const IDLE_SHARE = 0.65;
function deltaScales(maxIdle, maxOver) {
  const idle = niceCeil(maxIdle) || niceCeil(maxOver) || 1;
  const over = niceCeil(maxOver) || niceCeil(idle / 4);
  return { idle, over, split: IDLE_SHARE, ticks: s => [0, s / 2, s] };
}

// Whole decades [lo, hi] (as exponents) around the positive values, at least one apart.
function logDomain(values) {
  const pos = values.filter(v => v > 0);
  if (pos.length === 0) return [0, 1];
  const lo = Math.floor(Math.log10(Math.min(...pos)));
  const hi = Math.ceil(Math.log10(Math.max(...pos)));
  return [lo, Math.max(hi, lo + 1)];
}

// Pixel offset of v on a log axis of `size` pixels spanning decades [lo, hi].
function logPos(v, [lo, hi], size) {
  return ((Math.log10(v) - lo) / (hi - lo)) * size;
}

window.k8sUsage = {
  USAGE_BANDS, usageBand, usageRatio, usageRows, usageTotals, capacitySplit, idleOf, overOf, fmtRatio, sortRows,
  niceCeil, deltaScales, logDomain, logPos,
};
