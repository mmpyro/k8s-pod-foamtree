// Cost per pod, namespace and workload. A pod pays for its share of the node's
// busier resource, the axis nodeCost calls idle on, so on every priced node the
// pods plus nodeCost().idle add up to the node's price. Pure data in, pure data
// out (no React, no DOM), so node --test loads it. report.py ports it to Python:
// change both together.

const { nodeCost } = window.k8sCost;
const { workloadKey, workloadLabel } = window.k8sWorkload;

// Monthly cost of each of the node's pods, in pod order; null when the node has no price.
function podCosts(node) {
  const c = nodeCost(node);
  if (!c) return null;
  const cpuCap = node.cpuCapacity || 1, memCap = node.memCapacity || 1;
  const byCpu = node.cpuUsed / cpuCap >= node.memUsed / memCap;
  // Requests above capacity share the price between them instead of exceeding it.
  const whole = byCpu ? Math.max(cpuCap, node.cpuUsed) : Math.max(memCap, node.memUsed);
  return node.pods.map(p => c.monthly * ((byCpu ? p.cpu : p.mem) / whole));
}

// Dearest first, then by name; a group without one priced pod has no cost (null) and sinks.
function ranked(groups) {
  return [...groups.values()]
    .map(g => ({ ...g, monthly: g.unpriced === g.pods ? null : g.monthly }))
    .sort((a, b) => (a.monthly === null) - (b.monthly === null) || b.monthly - a.monthly || (a.key < b.key ? -1 : 1));
}

// Whole-cluster totals. `pods` maps each pod to its monthly cost, null on an
// unpriced node; `token` is the query that selects a group. Null when no node has a price.
function costBreakdown(nodes) {
  const out = { monthly: 0, idle: 0, unpriced: 0, pods: new Map() };
  const namespaces = new Map(), workloads = new Map();
  const add = (groups, key, label, token, cost) => {
    if (!groups.has(key)) groups.set(key, { key, label, token, monthly: 0, pods: 0, unpriced: 0 });
    const g = groups.get(key);
    g.pods += 1;
    if (cost === null) g.unpriced += 1;
    else g.monthly += cost;
  };
  let priced = false;
  for (const node of nodes) {
    const costs = podCosts(node);
    if (costs) {
      const c = nodeCost(node);
      priced = true;
      out.monthly += c.monthly;
      out.idle += c.idle;
    }
    node.pods.forEach((pod, i) => {
      const cost = costs ? costs[i] : null;
      out.pods.set(pod, cost);
      if (cost === null) out.unpriced += 1;
      const ns = pod.namespace, wl = workloadKey(pod);
      add(namespaces, ns, ns || "no namespace", ns ? `ns:${ns}` : null, cost);
      add(workloads, wl, workloadLabel(wl), `workload:${wl}`, cost);
    });
  }
  return priced ? { ...out, namespaces: ranked(namespaces), workloads: ranked(workloads) } : null;
}

window.k8sPodCost = { podCosts, costBreakdown };
