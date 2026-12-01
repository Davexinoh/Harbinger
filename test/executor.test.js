import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

// encryption.js validates the key at import time.
process.env.ENCRYPTION_KEY = "0".repeat(64);
const { executeTrade, sizeTrade } = await import("../src/engine/executor.js");

const market = {
  id: "mkt-1", outcome1Id: "o-up", outcome2Id: "o-down",
  outcome1Label: "Up", outcome2Label: "Down", outcome1Price: 0.5, outcome2Price: 0.5,
};
const match   = { event: { id: "evt-1", title: "Bitcoin Up or Down" }, market, direction: "YES" };
const signals = { composite: 0.6, direction: "UP", btc15m: { label: "btc" } };

let calls;
function deps(env, overrides = {}) {
  calls = { placeOrder: [], getQuote: [], insertTrade: [] };
  return {
    env,
    decrypt:     v => v,
    placeOrder:  async (...a) => { calls.placeOrder.push(a); return { id: "ord-1", price: 0.51 }; },
    getQuote:    async (...a) => {
      calls.getQuote.push(a);
      return { price: 0.5125, quantity: 1.86, amount: 100, fee: 4.76,
               currencyBaseMultiplier: 100, completeFill: true, tradeGoesOverMaxLiability: false };
    },
    insertTrade: async t => { calls.insertTrade.push(t); return { id: 1 }; },
    ...overrides,
  };
}

const user = (extra = {}) => ({
  chat_id: 42, bayse_pub_key: "pk_live_x", bayse_sec_key: "sk_live_x",
  threshold: 0.5, max_trade_amount: 200, ...extra,
});

test("default (no TRADING_MODE) never places an order", async () => {
  const r = await executeTrade(user({ trading_mode: "live" }), match, signals, deps({}));
  assert.equal(calls.placeOrder.length, 0);
  assert.equal(calls.getQuote.length, 1);
  assert.equal(r.mode, "paper");
});

test("paper trade records quote price, shares, fee and payout", async () => {
  await executeTrade(user(), match, signals, deps({}));
  const [, eventId, marketId, body] = calls.getQuote[0];
  assert.equal(eventId, "evt-1");
  assert.equal(marketId, "mkt-1");
  assert.deepEqual(body, { side: "BUY", outcomeId: "o-up", amount: sizeTrade(user(), 0.6), currency: "NGN" });

  const t = calls.insertTrade[0];
  assert.equal(t.mode, "paper");
  assert.equal(t.fill_price, 0.5125);
  assert.equal(t.quantity, 1.86);
  assert.equal(t.fee, 4.76);
  assert.equal(t.payout_per_share, 100);
  assert.equal(t.bayse_order_id, null);
});

test("paper refuses a quote over Bayse's max liability", async () => {
  const d = deps({}, { getQuote: async () => ({ price: 0.5, quantity: 1, tradeGoesOverMaxLiability: true }) });
  await assert.rejects(executeTrade(user(), match, signals, d), /max liability/);
  assert.equal(calls.insertTrade.length, 0);
});

test("paper refuses an unusable quote", async () => {
  const d = deps({}, { getQuote: async () => ({}) });
  await assert.rejects(executeTrade(user(), match, signals, d), /no usable/);
});

test("operator live but user not opted in stays paper", async () => {
  await executeTrade(user({ trading_mode: "paper" }), match, signals, deps({ TRADING_MODE: "live" }));
  assert.equal(calls.placeOrder.length, 0);
});

test("both switches on places a real order", async () => {
  const r = await executeTrade(user({ trading_mode: "live" }), match, signals, deps({ TRADING_MODE: "live" }));
  assert.equal(calls.placeOrder.length, 1);
  assert.equal(calls.getQuote.length, 0);
  assert.equal(r.mode, "live");
  assert.equal(calls.insertTrade[0].mode, "live");
  assert.equal(calls.insertTrade[0].bayse_order_id, "ord-1");
});

test("missing keys throws before anything is called", async () => {
  await assert.rejects(executeTrade(user({ bayse_sec_key: null }), match, signals, deps({})), /Missing keys/);
  assert.equal(calls.getQuote.length + calls.placeOrder.length, 0);
});
