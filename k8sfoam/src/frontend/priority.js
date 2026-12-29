// Pod priority: the priority: filter of the query bar and the wording of
// preemption in the simulator reports. Plain JS, no React and no other
// window.* globals, so `node --test` can load it (k8sfoam/tests/frontend/).

const COMPARE = {
  ">": (a, b) => a > b,
  ">=": (a, b) => a >= b,
  "<": (a, b) => a < b,
  "<=": (a, b) => a <= b,
  "": (a, b) => a === b,
};

// `>=1000`, `<0` or a bare `0` → { op, bound }; null when the value names a PriorityClass.
// A comparison without a whole number is { error }.
function parseComparison(value) {
  const [, op, rest] = value.match(/^([<>]=?|)([\s\S]*)$/);
  if (/^-?\d+$/.test(rest)) return { op, bound: Number(rest) };
  return op ? { error: `priority:${op} needs a whole number` } : null;
}

// Snapshots from older versions carry no priority: null matches no comparison.
const comparePriority = (priority, { op, bound }) => priority != null && COMPARE[op](priority, bound);

// `business-critical (1000000)`, or the bare number without a class. null when
// there is nothing to say: no class and the default 0, or an older snapshot.
function priorityLabel({ priority, priorityClass }) {
  if (priorityClass) return priority == null ? priorityClass : `${priorityClass} (${priority})`;
  return priority ? String(priority) : null;
}

// The fit form's text → { priority, errors }; empty leaves the server's default.
function parsePriorityField(text) {
  const t = text.trim();
  if (!t) return { priority: undefined, errors: [] };
  return /^-?\d+$/.test(t) ? { priority: Number(t), errors: [] } : { priority: undefined, errors: [`Priority "${t}" is not a whole number`] };
}

// `batch/report-1, batch/report-2 and 3 more`
function evictedNames(evicts, limit = 3) {
  const names = evicts.map(e => `${e.namespace}/${e.pod}`);
  const more = names.length - limit;
  return more > 0 ? `${names.slice(0, limit).join(", ")} and ${more} more` : names.join(", ");
}

// Every pod a drain, pending, fit or replica result evicts, in the order it happens.
function displacedPods(result) {
  if (result.preemption) return result.preemption.evicts;
  return (result.evicts || (result.placements || []).map(p => p.evicts || [])).flat();
}

// The part of a stored replica run that a smaller count would have done: each
// copy only sees the ones before it. Per-node reasons describe the end of the
// stored run; they are only read when a copy fits nowhere, and then both runs end alike.
function firstReplicas(result, count) {
  if (count >= result.requested) return result;
  const placements = result.placements.slice(0, count);
  const evicts = result.evicts.slice(0, count);
  const displaced = evicts.flat().length;
  const allPlaced = placements.length === count;
  const placed = {};
  for (const node of placements) placed[node] = (placed[node] || 0) + 1;
  return {
    ...result,
    requested: count,
    placed: placements.length,
    fits: allPlaced && !displaced,
    displaced,
    placements,
    evicts,
    nodes: result.nodes.map(v => ({ ...v, replicas: placed[v.node] || 0 })),
    pending: allPlaced ? [] : result.pending,
  };
}

window.k8sPriority = {
  parseComparison, comparePriority, priorityLabel, parsePriorityField, evictedNames, displacedPods, firstReplicas,
};
