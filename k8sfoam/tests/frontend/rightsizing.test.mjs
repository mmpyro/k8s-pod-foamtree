// Run with `make js_tests` (node --test).
import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.window = {};
await import("../../src/frontend/rightsizing.js");
const { fmtWatched, planChange, extraSavings, headline, groupWorkloads, briefly } = window.k8sRightsizing;

const plan = (...names) => ({ plan: names.map(node => ({ node })) });
const usd = v => `$${Math.round(v)}`;
const wl = (name, cur, sug, extra = {}) => ({
  name, pods: 1, current: { cpu: cur, memory: 1 }, suggested: { cpu: sug, memory: 1 }, peak: { cpu: 1, memory: 1 },
  changed: cur !== sug, window: { watchedSeconds: 60 }, ...extra,
});
const PRICES = { a: 100, b: 280, c: 280, d: null };
const savingsOf = names => names.reduce((s, n) => (PRICES[n] === null
  ? { ...s, unpriced: s.unpriced + 1 } : { ...s, priced: s.priced + 1, monthly: s.monthly + PRICES[n] }),
{ monthly: 0, priced: 0, unpriced: 0, spot: 0 });
const headlineOf = r => headline(r, extraSavings(planChange(r), savingsOf), usd);

test("the headline counts only what comes on top of today's plan", () => {
  const r = { workloads: [wl("x", 100, 50), wl("y", 50, 50)], before: plan("a"), after: plan("a", "b", "c") };
  assert.equal(headlineOf(r), "Right-size 1 workload, remove 2 more nodes, save $560/mo more.");
});

test("a node the raised requests keep is a loss, and swapped nodes net out", () => {
  const workloads = [wl("x", 50, 100), wl("y", 50, 100)];
  assert.equal(headlineOf({ workloads, before: plan("a", "b"), after: plan("a") }),
    "Right-size 2 workloads, 1 node fewer can go, save $280/mo less.");
  const swapped = { workloads, before: plan("a"), after: plan("b") };
  assert.deepEqual(planChange(swapped), { gained: ["b"], lost: ["a"] });
  assert.equal(headlineOf(swapped), "Right-size 2 workloads, no more nodes can go, save $180/mo more.");
});

test("no dollar figure without prices, no headline claim without changes", () => {
  assert.equal(headlineOf({ workloads: [wl("x", 100, 50)], before: plan(), after: plan("d") }),
    "Right-size 1 workload, remove 1 more node.");
  assert.equal(headlineOf({ workloads: [], before: plan(), after: plan() }), "No sampled workload needs other requests.");
});

test("a workload that goes up on either resource is a raise; the biggest change leads", () => {
  const mixed = wl("mixed", 100, 50, { suggested: { cpu: 50, memory: 2 } });
  const g = groupWorkloads([wl("small", 100, 90), wl("big", 100, 60, { pods: 5 }), mixed, wl("same", 5, 5), wl("new", 5, 5, { peak: null })]);
  assert.deepEqual(Object.fromEntries(Object.entries(g).map(([k, v]) => [k, v.map(w => w.name)])),
    { raise: ["mixed"], lower: ["big", "small"], same: ["same"], unsampled: ["new"] });
});

test("watched time rounds down, so it never claims more than it has", () => {
  assert.deepEqual([0, 59, 60, 3599, 3600, 86399, 172799, 172800].map(fmtWatched),
    ["less than a minute", "less than a minute", "1 minute", "59 minutes", "1 hour", "23 hours", "47 hours", "2 days"]);
  assert.equal(briefly([wl("x", 1, 1), wl("y", 1, 1, { window: null }), wl("z", 1, 1, { window: { watchedSeconds: 86400 } })]), 1);
});
