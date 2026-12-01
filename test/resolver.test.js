import { test } from "node:test";
import assert   from "node:assert/strict";

// encryption.js validates the key at import time.
process.env.ENCRYPTION_KEY = "0".repeat(64);
const { didTradeWin } = await import("../src/engine/resolver.js");

const market = (winner, extra = {}) => ({
  id: "mkt-1", status: "resolved",
  outcome1Id: "o-1", outcome2Id: "o-2",
  outcome1Label: "Up", outcome2Label: "Down",
  winningOutcomeId: winner, ...extra,
});

test("settles on the bought outcome ID", () => {
  assert.equal(didTradeWin({ outcome_id: "o-1" }, market("o-1")), true);
  assert.equal(didTradeWin({ outcome_id: "o-1" }, market("o-2")), false);
});

test("outcome ID beats a misleading label", () => {
  // Label says Up, but the ID bought was outcome 2.
  const t = { outcome_id: "o-2", outcome_label: "Up", outcome: "YES" };
  assert.equal(didTradeWin(t, market("o-2")), true);
  assert.equal(didTradeWin(t, market("o-1")), false);
});

test("works for non Up/Down labels and numeric IDs", () => {
  const m = market(202, { outcome1Id: 101, outcome2Id: 202, outcome1Label: "Arsenal", outcome2Label: "Chelsea" });
  assert.equal(didTradeWin({ outcome_id: "202" }, m), true);
  assert.equal(didTradeWin({ outcome_id: "101" }, m), false);
});

test("resolvedOutcomeId is accepted too", () => {
  assert.equal(didTradeWin({ outcome_id: "o-2" }, market(undefined, { resolvedOutcomeId: "o-2" })), true);
});

test("no winner yet → undecided", () => {
  assert.equal(didTradeWin({ outcome_id: "o-1" }, market(null)), null);
  assert.equal(didTradeWin({ outcome_id: "o-1" }, market("")), null);
});

test("legacy trade without outcome_id falls back to labels", () => {
  assert.equal(didTradeWin({ outcome_label: "Up" },   market("o-1")), true);
  assert.equal(didTradeWin({ outcome_label: "Up" },   market("o-2")), false);
  assert.equal(didTradeWin({ outcome: "YES" },        market("o-1")), true);
  assert.equal(didTradeWin({ outcome_label: "Down" }, market("o-2")), true);
});

test("legacy trade with a winner that matches neither outcome is undecided", () => {
  assert.equal(didTradeWin({ outcome_label: "Up" }, market("o-9")), null);
});
