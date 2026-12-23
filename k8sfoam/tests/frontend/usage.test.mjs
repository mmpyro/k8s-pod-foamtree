// Run with `make js_tests` (node --test).
import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.window = {};
await import("../../src/frontend/usage.js");
const { usageBand, usageRows, usageTotals, capacitySplit, sortRows, niceCeil, deltaScales, logDomain, logPos } = window.k8sUsage;

const pod = (name, cpu) => ({ name, namespace: "shop", cpu });
const rowsOf = (pods, live) => usageRows([{ name: "n1", pods }], p => p.cpu, p => (p.name in live ? live[p.name] : null));

test("bands split usage ÷ request at 20 %, 85 % and 100 %", () => {
  const key = r => usageBand(r).key;
  assert.deepEqual([0, 0.19, 0.2, 0.85, 0.86, 1, 1.01].map(key), ["low", "low", "ok", "ok", "tight", "tight", "over"]);
});

test("a pod with no request is over, a pod without a sample is none", () => {
  const rows = rowsOf([pod("noreq", 0), pod("nosample", 500), pod("idle", 1000)], { noreq: 30, idle: 0 });
  assert.deepEqual(rows.map(r => r.status), ["over", "none", "low"]);
  assert.equal(rows[0].ratio, Infinity);
  assert.equal(rows[1].ratio, null);
});

test("a pod that requests nothing and uses nothing is not over", () => {
  const [row] = rowsOf([pod("sleeper", 0)], { sleeper: 0 });
  assert.equal(row.ratio, 0);
  assert.equal(row.status, "low");
});

test("ratio sort keeps two no-request pods together and pods without a sample last", () => {
  const rows = rowsOf([pod("nosample", 500), pod("half", 1000), pod("noreq-a", 0), pod("noreq-b", 0)],
    { half: 500, "noreq-a": 30, "noreq-b": 10 });
  const names = s => sortRows(rows, s).map(r => r.pod.name);
  assert.deepEqual(names({ key: "ratio", desc: true }).slice(2), ["half", "nosample"]);
  assert.deepEqual(names({ key: "ratio", desc: false }), ["half", "noreq-a", "noreq-b", "nosample"]);
  assert.deepEqual(names({ key: "idle", desc: true }), ["half", "noreq-a", "noreq-b", "nosample"]);
});

test("totals: idle and overrun per pod, a pod without a sample adds only its request", () => {
  const rows = rowsOf([pod("a", 4000), pod("b", 500), pod("c", 1000)], { a: 20, b: 800 });
  const t = usageTotals(rows);
  assert.equal(t.req, 5500);
  assert.equal(t.used, 820);
  assert.equal(t.idle, 3980);
  assert.equal(t.over, 300);
  assert.equal(t.none, 1);
  assert.deepEqual(t.bands, { low: 1, over: 1 });
});

test("capacity held by hidden pods or pods without a sample is other, not free", () => {
  const split = (all, shown) => capacitySplit(10000, usageTotals(shown), all);
  const all = rowsOf([pod("pay", 2000), pod("shop", 7000)], { pay: 1000, shop: 6000 });
  assert.deepEqual(split(all, all), { other: 0, free: 1000 });
  assert.deepEqual(split(all, all.slice(0, 1)), { other: 7000, free: 1000 });
  const unsampled = rowsOf([pod("pay", 2000), pod("shop", 7000)], { pay: 1000 });
  assert.deepEqual(split(unsampled, unsampled), { other: 7000, free: 1000 });
});

test("niceCeil rounds up to 1, 2 or 5 × 10^k", () => {
  assert.deepEqual([0, 0.03, 0.3, 1, 1.2, 3, 3.98, 7, 120].map(niceCeil), [0, 0.05, 0.5, 1, 2, 5, 5, 10, 200]);
});

test("delta scales come from the largest bars and give overruns more pixels per unit", () => {
  const s = deltaScales(3.98, 0.3);
  assert.equal(s.idle, 5);
  assert.equal(s.over, 0.5);
  assert.ok((1 - s.split) / s.over > s.split / s.idle);
  assert.deepEqual(s.ticks(s.idle), [0, 2.5, 5]);
});

test("delta scales without overruns or idle still have an axis", () => {
  assert.deepEqual([deltaScales(4, 0).idle, deltaScales(4, 0).over], [5, 2]);
  assert.deepEqual([deltaScales(0, 0.3).idle, deltaScales(0, 0.3).over], [0.5, 0.5]);
  assert.deepEqual([deltaScales(0, 0).idle, deltaScales(0, 0).over], [1, 0.5]);
});

test("log domain rounds out to whole decades and ignores zeros", () => {
  assert.deepEqual(logDomain([0, 0.02, 4, 10]), [-2, 1]);
  assert.deepEqual(logDomain([0.5]), [-1, 0]);
  assert.deepEqual(logDomain([1]), [0, 1]);
  assert.deepEqual(logDomain([0]), [0, 1]);
});

test("log positions: equal pixels per decade, so y = x is the diagonal", () => {
  const d = [-2, 1];
  assert.equal(logPos(0.01, d, 300), 0);
  assert.equal(logPos(10, d, 300), 300);
  assert.ok(Math.abs(logPos(0.1, d, 300) - 100) < 1e-9);
  // A constant ratio is a constant offset: 20 % sits log10(5) decades under the diagonal everywhere.
  const gap = v => logPos(v, d, 300) - logPos(v * 0.2, d, 300);
  assert.ok(Math.abs(gap(0.05) - gap(3)) < 1e-9);
});
