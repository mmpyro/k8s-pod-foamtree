// Run with `make js_tests` (node --test).
import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.window = {};
await import("../../src/frontend/priority.js");
const {
  parseComparison, comparePriority, priorityLabel, parsePriorityField, evictedNames, displacedPods, firstReplicas,
} = window.k8sPriority;

const evict = pod => ({ namespace: "batch", pod, priority: -100, violatesPdb: false });

test("priority: takes a comparison, a number or a class name", () => {
  assert.deepEqual(parseComparison(">=1000"), { op: ">=", bound: 1000 });
  assert.deepEqual(parseComparison("<-5"), { op: "<", bound: -5 });
  assert.deepEqual(parseComparison("0"), { op: "", bound: 0 });
  assert.equal(parseComparison("system-*"), null);
  assert.ok(parseComparison(">").error);
  assert.ok(parseComparison(">=high").error);
});

test("comparisons include their bound only with =, and never match an unknown priority", () => {
  const match = (value, priority) => comparePriority(priority, parseComparison(value));
  assert.deepEqual([">5", ">=5", "<5", "<=5", "5"].map(v => match(v, 5)), [false, true, false, true, true]);
  assert.deepEqual([null, undefined].map(p => match("<=0", p)), [false, false]);
  assert.equal(match("0", 0), true);
});

test("a pod without class and with the default priority has no label", () => {
  assert.equal(priorityLabel({ priority: 1000, priorityClass: "high" }), "high (1000)");
  assert.equal(priorityLabel({ priority: -1, priorityClass: null }), "-1");
  assert.equal(priorityLabel({ priority: 0, priorityClass: null }), null);
  assert.equal(priorityLabel({ priority: null, priorityClass: null }), null);
});

test("the fit form's priority is optional and whole", () => {
  assert.deepEqual(parsePriorityField(" "), { priority: undefined, errors: [] });
  assert.equal(parsePriorityField("-10").priority, -10);
  assert.equal(parsePriorityField("1.5").errors.length, 1);
});

test("evicted pods are named, long lists cut", () => {
  assert.equal(evictedNames([evict("a")]), "batch/a");
  assert.equal(evictedNames(["a", "b", "c", "d", "e"].map(evict)), "batch/a, batch/b, batch/c and 2 more");
});

test("displaced pods are found in every result shape", () => {
  assert.deepEqual(displacedPods({ preemption: { node: "n", evicts: [evict("a")] } }), [evict("a")]);
  assert.deepEqual(displacedPods({ placements: [{ evicts: [] }, { evicts: [evict("a")] }] }), [evict("a")]);
  assert.deepEqual(displacedPods({ placements: ["n", "n"], evicts: [[], [evict("a")]] }), [evict("a")]);
  assert.deepEqual(displacedPods({ preemption: null, nodes: [] }), []);
});

test("a stored replica run is cut down with its evictions", () => {
  const stored = {
    requested: 5, placed: 3, fits: false, displaced: 1, placements: ["a", "a", "b"], evicts: [[], [], [evict("x")]],
    nodes: [{ node: "a", replicas: 2 }, { node: "b", replicas: 1 }], pending: [{ slug: "insufficient-cpu", nodes: 2 }],
  };
  const two = firstReplicas(stored, 2), three = firstReplicas(stored, 3), four = firstReplicas(stored, 4);
  assert.deepEqual([two.fits, two.displaced, two.pending], [true, 0, []]);
  assert.deepEqual(two.nodes.map(n => n.replicas), [2, 0]);
  assert.deepEqual([three.fits, three.displaced, three.pending], [false, 1, []]);
  assert.deepEqual([four.fits, four.placed, four.pending], [false, 3, stored.pending]);
});
