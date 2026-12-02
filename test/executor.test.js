import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

// encryption.js validates the key at import time.
process.env.ENCRYPTION_KEY = "0".repeat(64);
const { executeTrade, sizeTrade, orderFillPrice, validPrice } = await import("../src/engine/executor.js");

const market = {
  id: "mkt-1", outcome1Id: "o-up", outcome2Id: "o-down",
  outcome1Label: "Up", outcome2Label: "Down", outcome1Price: 0.5, outcome2Price: 0.5,
};
// A strategy evaluation with edge comfortably above MIN_EDGE, also on the
// mocked quote below (0.60 − 0.5125 − 4.76/186 ≈ 0.062).
const evaluation = {
  ok: true, direction: "YES", modelProb: 0.6, pUp: 0.6, price: 0.5,
  feePerShare: 0.05 * 0.5 / 0.95, edge: 0.6 - 0.5 - 0.05 * 0.5 / 0.95, feeSource: "default",
  composite: 0.6, conviction: 0.6, marketType: "BTC_UPDOWN_15M",
  components: { btc15m: { score: 0.6, weight: 0.3, label: "btc" } },
};
const match   = { event: { id: "evt-1", title: "Bitcoin Up or Down" }, market, direction: "YES", evaluation };
const signals = { composite: 0.6, direction: "UP", btc15m: { label: "btc" } };

let calls;
function deps(env, overrides = {}) {
  calls = { placeOrder: [], getQuote: [], insertTrade: [], claim: [], fail: [], uncertain: [], failAfterOrder: [] };
  return {
    env,
    decrypt:     v => v,
    isHalted:    async () => false,
    isLiveKilled: async () => false,
    getExposure: async () => ({ realisedNet24h: 0, openStake: 0 }),
    getWalletAssets: async () => ({ assets: [
      { symbol: "NGN", availableBalance: 50_000, wagerActivity: "ACTIVE" },
    ] }),
    claimTrade:  async t => { calls.claim.push(t); return 7; },
    finalizeTrade: async (id, t) => { calls.insertTrade.push({ id, ...t }); },
    failTrade:   async (id, status, e) => { calls.fail.push({ id, status, e }); },
    markTradeUncertain: async (id, e) => { calls.uncertain.push({ id, e }); },
    failTradeAfterOrder: async (id, t, e) => { calls.failAfterOrder.push({ id, ...t, e }); },
    placeOrder:  async (...a) => { calls.placeOrder.push(a); return { id: "ord-1", price: 0.51 }; },
    getQuote:    async (...a) => {
      calls.getQuote.push(a);
      return { price: 0.5125, quantity: 1.86, amount: 100, fee: 4.76,
               currencyBaseMultiplier: 100, completeFill: true, tradeGoesOverMaxLiability: false };
    },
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

// ─── PR 1: risk guards ───────────────────────────────────────────────────────

const LIVE = { TRADING_MODE: "live" };

test("kill switch blocks before anything touches Bayse or the DB", async () => {
  const d = deps(LIVE, { isHalted: async () => true });
  await assert.rejects(executeTrade(user({ trading_mode: "live" }), match, signals, d),
    e => e.blocked && /Kill switch/.test(e.message));
  assert.equal(calls.claim.length + calls.placeOrder.length + calls.getQuote.length, 0);
});

test("kill switch flipped between claim and order frees the row, places nothing", async () => {
  let n = 0;
  const d = deps(LIVE, { isHalted: async () => ++n > 1 });
  await assert.rejects(executeTrade(user({ trading_mode: "live" }), match, signals, d), e => e.blocked);
  assert.equal(calls.placeOrder.length, 0);
  assert.equal(calls.fail[0].status, "error");
});

test("daily-loss cap blocks (paper too)", async () => {
  const d = deps({}, { getExposure: async () => ({ realisedNet24h: -900, openStake: 0 }) });
  await assert.rejects(executeTrade(user(), match, signals, d), e => e.blocked && /Daily loss/.test(e.message));
  assert.equal(calls.claim.length, 0);
  assert.equal(calls.getQuote.length, 0);
});

test("live: unreadable balance blocks", async () => {
  const d = deps(LIVE, { getWalletAssets: async () => { throw new Error("Bayse 500"); } });
  await assert.rejects(executeTrade(user({ trading_mode: "live" }), match, signals, d), e => e.blocked && /Balance unreadable/.test(e.message));
  assert.equal(calls.placeOrder.length, 0);
});

test("live: trade over balance cap blocks", async () => {
  const d = deps(LIVE, { getWalletAssets: async () => ({ assets: [{ symbol: "NGN", availableBalance: 1000, wagerActivity: "ACTIVE" }] }) });
  await assert.rejects(executeTrade(user({ trading_mode: "live" }), match, signals, d), e => e.blocked && /Balance cap/.test(e.message));
  assert.equal(calls.placeOrder.length, 0);
});

test("existing position in the market blocks (claim returns null)", async () => {
  const d = deps(LIVE, { claimTrade: async () => null });
  await assert.rejects(executeTrade(user({ trading_mode: "live" }), match, signals, d), e => e.blocked && /Already holding/.test(e.message));
  assert.equal(calls.placeOrder.length, 0);
});

test("live: Bayse 4xx marks the row error and frees the market", async () => {
  const d = deps(LIVE, { placeOrder: async () => { throw new Error("Bayse 400: insufficient funds"); } });
  await assert.rejects(executeTrade(user({ trading_mode: "live" }), match, signals, d), /Bayse 400/);
  assert.deepEqual(calls.fail.map(f => [f.id, f.status]), [[7, "error"]]);
  assert.equal(calls.uncertain.length, 0);
});

test("live: timeout leaves the row pending (outcome unknown)", async () => {
  const d = deps(LIVE, { placeOrder: async () => { throw new Error("network timeout"); } });
  await assert.rejects(executeTrade(user({ trading_mode: "live" }), match, signals, d), /timeout/);
  assert.equal(calls.fail.length, 0);
  assert.equal(calls.uncertain[0].id, 7);
});

test("paper quote failure frees the market", async () => {
  const d = deps({}, { getQuote: async () => { throw new Error("Bayse quote 503"); } });
  await assert.rejects(executeTrade(user(), match, signals, d), /503/);
  assert.equal(calls.fail[0].status, "error");
});

test("row is claimed as the effective mode with the sized amount", async () => {
  await executeTrade(user({ trading_mode: "live" }), match, signals, deps(LIVE));
  assert.equal(calls.claim[0].mode, "live");
  assert.equal(calls.claim[0].amount, sizeTrade(user(), 0.6));
  assert.equal(calls.insertTrade[0].id, 7);
});

// ─── PR 3: outcome ID and fill price ─────────────────────────────────────────

test("claimed row records the bought outcome ID (paper and live)", async () => {
  await executeTrade(user(), match, signals, deps({}));
  assert.equal(calls.claim[0].outcome_id, "o-up");
  await executeTrade(user({ trading_mode: "live" }),
    { ...match, evaluation: { ...evaluation, direction: "NO", modelProb: 0.6, price: 0.5 } }, signals, deps(LIVE));
  assert.equal(calls.claim[0].outcome_id, "o-down");
});

test("live fill price comes from the order response", async () => {
  const d = deps(LIVE, { placeOrder: async () => ({ id: "ord-9", averagePrice: "0.47" }) });
  const r = await executeTrade(user({ trading_mode: "live" }), match, signals, d);
  assert.equal(calls.insertTrade[0].fill_price, 0.47);
  assert.equal(r.fillPrice, 0.47);
});

test("live order with no fill price is marked error, never defaulted", async () => {
  const d = deps(LIVE, { placeOrder: async () => ({ id: "ord-2" }) });
  await assert.rejects(executeTrade(user({ trading_mode: "live" }), match, signals, d), /no fill price/);
  assert.equal(calls.insertTrade.length, 0, "no open position on a guessed price");
  assert.equal(calls.failAfterOrder.length, 1);
  assert.equal(calls.failAfterOrder[0].id, 7);
  assert.equal(calls.failAfterOrder[0].bayse_order_id, "ord-2");
});

test("market's displayed price is not used as a fill price", async () => {
  const d = deps(LIVE, { placeOrder: async () => ({ id: "ord-3", price: 0 }) });
  const m = { ...match, market: { ...market, outcome1Price: 0.62 } };
  await assert.rejects(executeTrade(user({ trading_mode: "live" }), m, signals, d), /no fill price/);
  assert.equal(calls.insertTrade.length, 0);
});

test("orderFillPrice / validPrice accept only a price in (0, 1]", () => {
  assert.equal(orderFillPrice({ order: { price: 0.3 } }), 0.3);
  assert.equal(orderFillPrice({ price: "abc", order: { averagePrice: 0.4 } }), 0.4);
  assert.equal(orderFillPrice({}), null);
  assert.equal(orderFillPrice(null), null);
  for (const bad of [0, -0.1, 1.5, NaN, null, undefined, "x"]) assert.equal(validPrice(bad), null, String(bad));
});

test("paper quote with an out-of-range price is refused", async () => {
  const d = deps({}, { getQuote: async () => ({ price: 51.25, quantity: 1.86 }) });
  await assert.rejects(executeTrade(user(), match, signals, d), /no usable/);
  assert.equal(calls.fail[0].status, "error");
});

// ─── PR 4: strategy gate and record ──────────────────────────────────────────

test("no strategy evaluation → blocked before anything touches Bayse or the DB", async () => {
  const d = deps({});
  await assert.rejects(executeTrade(user(), { ...match, evaluation: undefined }, signals, d), e => e.blocked);
  await assert.rejects(executeTrade(user(), { ...match, evaluation: { ...evaluation, ok: false } }, signals, d), e => e.blocked);
  assert.equal(calls.claim.length + calls.getQuote.length + calls.placeOrder.length, 0);
});

test("evaluation edge at or below MIN_EDGE is blocked", async () => {
  const d = deps({ MIN_EDGE: "0.10" });
  await assert.rejects(executeTrade(user(), match, signals, d), e => e.blocked && /MIN_EDGE/.test(e.message));
  assert.equal(calls.claim.length, 0);
});

test("claimed row carries model prob, price, fee, edge, market type and components", async () => {
  await executeTrade(user({ trading_mode: "live" }), match, signals, deps(LIVE));
  const c = calls.claim[0];
  assert.equal(c.model_prob, 0.6);
  assert.equal(c.entry_price, 0.5);
  assert.equal(c.entry_fee_per_share, evaluation.feePerShare);
  assert.equal(c.edge, evaluation.edge);
  assert.equal(c.edge_fee_source, "default");
  assert.equal(c.market_type, "BTC_UPDOWN_15M");
  assert.equal(c.signal_components.used.btc15m.score, 0.6);
  // Live keeps the pre-trade estimate (finalize passes no override).
  assert.equal(calls.insertTrade[0].edge, undefined);
});

test("paper re-prices the edge on the quote's real price and fee", async () => {
  const r = await executeTrade(user(), match, signals, deps({}));
  const t = calls.insertTrade[0];
  assert.equal(t.entry_price, 0.5125);
  assert.ok(Math.abs(t.entry_fee_per_share - 4.76 / 186) < 1e-12);
  assert.ok(Math.abs(t.edge - (0.6 - 0.5125 - 4.76 / 186)) < 1e-12);
  assert.equal(t.edge_fee_source, "quote");
  assert.equal(r.edge, t.edge);
});

test("paper: quote that erases the edge is skipped, frees the market, not an error", async () => {
  const d = deps({}, { getQuote: async () => ({ price: 0.58, quantity: 1.6, amount: 100, fee: 5,
    currencyBaseMultiplier: 100, completeFill: true }) });
  await assert.rejects(executeTrade(user(), match, signals, d), e => e.blocked && /Edge on quote/.test(e.message));
  assert.equal(calls.insertTrade.length, 0);
  assert.equal(calls.fail.length, 1);
  assert.equal(calls.fail[0].status, "skipped");
});

test("bearish trade is sized on conviction like a bullish one", async () => {
  const bear = { ...evaluation, direction: "NO", composite: 0.3, conviction: 0.7 };
  await executeTrade(user(), { ...match, evaluation: bear }, { ...signals, composite: 0.3 }, deps({}));
  assert.equal(calls.claim[0].amount, sizeTrade(user(), 0.7));
  assert.equal(calls.claim[0].outcome_id, "o-down");
  assert.ok(sizeTrade(user(), 0.7) > sizeTrade(user(), 0.3));
});
