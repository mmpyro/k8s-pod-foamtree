// What removing nodes saves, for the consolidation finder. Pure data in, pure
// data out (no React, no DOM), so node --test loads it.

// A removed node stops billing altogether, so it saves its full monthly price,
// not only its idle share. Unpriced nodes are counted apart: unknown is not $0.
// `costOf` is k8sCost.nodeCost; `names` are the removed nodes.
function planSavings(names, nodes, costOf) {
  const byName = new Map(nodes.map(n => [n.name, n]));
  const s = { monthly: 0, priced: 0, unpriced: 0, spot: 0 };
  for (const name of names) {
    const node = byName.get(name);
    const cost = node ? costOf(node) : null;
    if (!cost) { s.unpriced += 1; continue; }
    s.priced += 1;
    s.monthly += cost.monthly;
    if (node.topology && node.topology.capacityType === "spot") s.spot += 1;
  }
  return s;
}

// What the figure leaves out or overstates, "" for a plan that removes nothing.
function savingsNote(s) {
  const nodes = n => `${n} planned node${n === 1 ? "" : "s"}`;
  const parts = [];
  if (s.priced) parts.push("On-demand list prices.");
  if (s.spot) parts.push(`${nodes(s.spot)} on spot counted at on-demand price; spot is billed lower.`);
  if (s.unpriced) {
    parts.push(`${nodes(s.unpriced)} ${s.unpriced === 1 ? "has" : "have"} no price` +
      (s.priced ? " and would save more on top." : ", so the saving is unknown."));
  }
  return parts.join(" ");
}

window.k8sSavings = { planSavings, savingsNote };
