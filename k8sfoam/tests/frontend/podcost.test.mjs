// Run with `make js_tests` (node --test).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

globalThis.window = { k8sPodAudit: { FINDING_ORDER: [] }, k8sNodeStatus: { WARNING_ORDER: [] } };
// Node cannot import a .jsx file, but these hold no JSX, so they run as plain scripts.
const load = f => new Function("window", readFileSync(new URL(`../../src/frontend/${f}`, import.meta.url), "utf8"))(window);
load("cost.jsx");
load("workload.jsx");
await import("../../src/frontend/podcost.js");
await import("../../src/frontend/snapdiff.js");
load("query.jsx");
const { podCosts, costBreakdown } = window.k8sPodCost;
const { nodeCost } = window.k8sCost;
const { parseQuery, podMatches } = window.k8sQuery;

const pod = (name, namespace, cpu, mem, owner = null) => ({ name, namespace, cpu, mem, owner });
function node(name, pods, { hourly = 1, cpuCapacity = 1000, memCapacity = 1000 } = {}) {
  const sum = key => pods.reduce((t, p) => t + p[key], 0);
  return {
    name, pods, cpuCapacity, memCapacity, cpuUsed: sum("cpu"), memUsed: sum("mem"),
    price: hourly === null ? null : { hourly, source: "snapshot" },
  };
}
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} != ${b}`);

test("a pod pays for its share of the busier resource", () => {
  const costs = podCosts(node("n", [pod("a", "x", 100, 600), pod("b", "x", 300, 200)]));
  near(costs[0], 730 * 0.6);
  near(costs[1], 730 * 0.2);
});

test("pod costs plus idle equal the node's price", () => {
  const cases = {
    memory: node("n", [pod("a", "x", 100, 600), pod("b", "x", 300, 200)]),
    cpu: node("n", [pod("a", "x", 700, 10), pod("b", "x", 200, 20)], { hourly: 0.1234 }),
    overcommitted: node("n", [pod("a", "x", 900, 10), pod("b", "x", 600, 10)]),
    empty: node("n", []),
    "no requests": node("n", [pod("a", "x", 0, 0)]),
    "no capacity": node("n", [pod("a", "x", 5, 0), pod("b", "x", 15, 0)], { cpuCapacity: 0, memCapacity: 0 }),
  };
  for (const [name, n] of Object.entries(cases)) {
    const { monthly, idle } = nodeCost(n);
    const sum = podCosts(n).reduce((t, v) => t + v, 0) + idle;
    assert.ok(Math.abs(sum - monthly) < 1e-6, `${name}: ${sum} != ${monthly}`);
  }
});

const web = { kind: "Deployment", name: "web" };
const cluster = () => [
  node("n1", [pod("web-1", "shop", 100, 0, web), pod("web-2", "dev", 300, 0, web)]),
  node("n2", [pod("web-3", "shop", 500, 0, web), pod("job-1", "batch", 500, 0, { kind: "Job", name: "job" })], { hourly: null }),
];

test("same-named pods without an owner stay apart per namespace, each with its own query", () => {
  const nodes = [node("n", [pod("debug", "team-a", 100, 0), pod("debug", "team-b", 300, 0)])];
  const { workloads } = costBreakdown(nodes);
  assert.deepEqual(workloads.map(w => [w.key, w.label, w.pods]), [["team-b/debug", "debug", 1], ["team-a/debug", "debug", 1]]);
  for (const w of workloads) {
    const matched = nodes[0].pods.filter(p => podMatches(p, parseQuery(w.token), nodes[0]));
    assert.deepEqual(matched.map(p => p.namespace), [w.key.split("/")[0]]);
  }
});

test("groups are ranked, and unpriced pods are counted, never $0", () => {
  const b = costBreakdown(cluster());
  near(b.monthly, 730);
  near(b.idle, 730 * 0.6);
  assert.equal(b.unpriced, 2);
  assert.deepEqual(b.namespaces.map(g => [g.key, g.pods, g.unpriced]), [["dev", 1, 0], ["shop", 2, 1], ["batch", 1, 1]]);
  assert.equal(b.namespaces[2].monthly, null);
  assert.deepEqual(b.workloads.map(g => g.key), ["dev/Deployment/web", "shop/Deployment/web", "batch/Job/job"]);
  near(b.namespaces.reduce((t, g) => t + g.monthly, b.idle), b.monthly);
  near(b.workloads.reduce((t, g) => t + g.monthly, b.idle), b.monthly);
});

test("no price at all means no breakdown", () => {
  assert.equal(costBreakdown([node("n", [pod("a", "x", 1, 1)], { hourly: null })]), null);
  assert.equal(costBreakdown([]), null);
});

test("a group's query token selects exactly the group's pods", () => {
  const nodes = cluster();
  const b = costBreakdown(nodes);
  for (const g of [...b.namespaces, ...b.workloads]) {
    const q = parseQuery(g.token);
    assert.deepEqual(q.errors, []);
    const hits = nodes.flatMap(n => n.pods.filter(p => podMatches(p, q, n)));
    assert.equal(hits.length, g.pods, g.token);
  }
  const all = parseQuery("workload:*/web");
  assert.equal(nodes.flatMap(n => n.pods.filter(p => podMatches(p, all, n))).length, 3);
  assert.equal(parseQuery("workload:").errors.length, 1);
});
