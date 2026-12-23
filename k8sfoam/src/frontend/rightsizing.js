// How a right-sizing result reads: headline, watched time and workload groups.
// Pure data in, pure data out (no React, no DOM), so node --test loads it.

const count = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`;

// Peaks watched for less than this miss the daily cycle.
const REPRESENTATIVE_SECONDS = 24 * 3600;

function fmtWatched(seconds) {
  if (seconds < 60) return "less than a minute";
  if (seconds < 3600) return count(Math.floor(seconds / 60), "minute");
  const hours = Math.floor(seconds / 3600);
  return hours < 48 ? count(hours, "hour") : count(Math.floor(hours / 24), "day");
}

// Planned nodes that only one of the two plans removes: `gained` needs the
// suggested requests, `lost` can go today but not once overrunning pods are raised.
function planChange({ before, after }) {
  const was = new Set(before.plan.map(s => s.node)), now = new Set(after.plan.map(s => s.node));
  return { gained: [...now].filter(n => !was.has(n)), lost: [...was].filter(n => !now.has(n)) };
}

// Savings on top of today's plan, in planSavings()'s shape; `savingsOf(names)` prices a list of nodes.
function extraSavings({ gained, lost }, savingsOf) {
  const g = savingsOf(gained), l = savingsOf(lost);
  return {
    monthly: g.monthly - l.monthly, priced: g.priced + l.priced,
    unpriced: g.unpriced + l.unpriced, spot: g.spot + l.spot,
  };
}

// "Right-size 12 workloads, remove 2 more nodes, save $560/mo more". Without any price, no dollar figure.
function headline(result, extra, fmtUsd) {
  const changed = result.workloads.filter(w => w.changed).length;
  if (!changed) return "No sampled workload needs other requests.";
  const nodes = result.after.plan.length - result.before.plan.length;
  const parts = [`Right-size ${count(changed, "workload")}`];
  parts.push(nodes > 0 ? `remove ${nodes} more node${nodes === 1 ? "" : "s"}`
    : nodes < 0 ? `${count(-nodes, "node")} fewer can go` : "no more nodes can go");
  if (extra.priced && Math.round(extra.monthly) !== 0) {
    parts.push(`save ${fmtUsd(Math.abs(extra.monthly))}/mo ${extra.monthly > 0 ? "more" : "less"}`);
  }
  return `${parts.join(", ")}.`;
}

// Raises first: those workloads use more than they reserve. Biggest CPU change on top.
function groupWorkloads(workloads) {
  const groups = { raise: [], lower: [], same: [], unsampled: [] };
  for (const w of workloads) {
    const up = w.suggested.cpu > w.current.cpu || w.suggested.memory > w.current.memory;
    groups[!w.peak ? "unsampled" : up ? "raise" : w.changed ? "lower" : "same"].push(w);
  }
  const change = w => Math.abs(w.suggested.cpu - w.current.cpu) * w.pods;
  for (const list of Object.values(groups)) list.sort((a, b) => change(b) - change(a));
  return groups;
}

// How many sampled workloads were watched for less than a day.
const briefly = workloads => workloads.filter(w => w.window && w.window.watchedSeconds < REPRESENTATIVE_SECONDS).length;

window.k8sRightsizing = { REPRESENTATIVE_SECONDS, fmtWatched, planChange, extraSavings, headline, groupWorkloads, briefly };
