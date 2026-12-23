// Run with `make js_tests` (node --test).
import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.window = {};
await import("../../src/frontend/savings.js");
const { planSavings, savingsNote } = window.k8sSavings;

const node = (name, monthly, capacityType) => ({ name, monthly, topology: { capacityType } });
const costOf = n => (n.monthly === null ? null : { monthly: n.monthly, idle: n.monthly / 2 });
const NODES = [node("a", 100), node("b", 50, "spot"), node("c", null), node("d", 900)];

test("a removed node saves its full monthly price, not its idle share", () => {
  assert.deepEqual(planSavings(["a", "b"], NODES, costOf), { monthly: 150, priced: 2, unpriced: 0, spot: 1 });
});

test("unpriced nodes and nodes the UI does not know are counted, not summed as $0", () => {
  const s = planSavings(["a", "c", "gone"], NODES, costOf);
  assert.deepEqual(s, { monthly: 100, priced: 1, unpriced: 2, spot: 0 });
  assert.match(savingsNote(s), /2 planned nodes have no price and would save more/);
});

test("the note names spot nodes, and says nothing for an empty plan", () => {
  assert.match(savingsNote(planSavings(["b"], NODES, costOf)), /^On-demand list prices\. 1 planned node on spot.*billed lower/);
  assert.equal(savingsNote(planSavings([], NODES, costOf)), "");
  assert.equal(savingsNote(planSavings(["c"], NODES, costOf)), "1 planned node has no price, so the saving is unknown.");
});
