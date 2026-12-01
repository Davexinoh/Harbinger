import { test } from "node:test";
import assert   from "node:assert/strict";
import { computePnl } from "../src/engine/pnl.js";

test("paper win uses quoted shares × payout, net of fee", () => {
  // ₦200 spent incl. fee, 3.8 shares at ₦100 each on a win
  assert.equal(computePnl({ amount: 200, quantity: 3.8, payout_per_share: 100 }, true), 180);
});

test("loss is the full stake", () => {
  assert.equal(computePnl({ amount: 200, quantity: 3.8, payout_per_share: 100 }, false), -200);
});

test("legacy live trade without quantity keeps the old estimate", () => {
  assert.equal(computePnl({ amount: 100, fill_price: 0.5 }, true), 100);
  assert.equal(computePnl({ amount: 100, fill_price: 0.25 }, true), 300);
});

test("a win with no fill price is not priced (no 0.5 default)", () => {
  assert.equal(computePnl({ amount: 100 }, true), null);
  assert.equal(computePnl({ amount: 100, fill_price: 0 }, true), null);
  assert.equal(computePnl({ amount: 100 }, false), -100);
});
