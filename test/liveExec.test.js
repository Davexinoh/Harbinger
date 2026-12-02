import { test } from "node:test";
import assert from "node:assert/strict";

// encryption.js validates the key at import time.
process.env.ENCRYPTION_KEY = "0".repeat(64);
const L = await import("../src/engine/liveExec.js");
const { executeTrade } = await import("../src/engine/executor.js");
const { liveStateSql, LIVE_DDL, LIVE_OPEN_ORDER_STATES } = await import("../src/db/database.js");

// ─── Config and gates ────────────────────────────────────────────────────────

test("liveConfig defaults: 1000 stake, 5000 daily loss, 3 open, 1 per market, FAK", () => {
  const c = L.liveConfig({});
  assert.equal(c.fvLive, false);
  assert.equal(c.maxStake, 1000);
  assert.equal(c.dailyLossCap, 5000);
  assert.equal(c.maxOpen, 3);
  assert.equal(c.maxPerMarket, 1);
  assert.equal(c.maxConsecErrors, 3);
  assert.equal(c.tif, "FAK");
  assert.equal(c.dayTz, "Africa/Lagos");
});

test("liveConfig reads env; junk falls back to defaults; only FAK/FOK", () => {
  const c = L.liveConfig({ FV_LIVE: "on", LIVE_MAX_STAKE_NGN: "300", LIVE_DAILY_LOSS_CAP_NGN: "-5",
    LIVE_MAX_OPEN: "x", LIVE_TIF: "fok" });
  assert.equal(c.fvLive, true);
  assert.equal(c.maxStake, 300);
  assert.equal(c.dailyLossCap, 5000);
  assert.equal(c.maxOpen, 3);
  assert.equal(c.tif, "FOK");
  assert.equal(L.liveConfig({ LIVE_TIF: "GTC" }).tif, "FAK", "a resting order type is never used");
  assert.equal(L.fvLiveEnabled({ FV_LIVE: "of" }), false);
});

test("fvLiveGate needs TRADING_MODE=live AND FV_LIVE=on AND the user's /golive", () => {
  const live = { trading_mode: "live" };
  assert.equal(L.fvLiveGate(live, { TRADING_MODE: "live", FV_LIVE: "on" }).ok, true);
  assert.deepEqual(L.fvLiveGate(live, { TRADING_MODE: "live" }).reasons, ["FV_LIVE is not on"]);
  assert.deepEqual(L.fvLiveGate(live, { FV_LIVE: "on" }).reasons, ["TRADING_MODE is not live"]);
  assert.deepEqual(L.fvLiveGate({ trading_mode: "paper" }, { TRADING_MODE: "live", FV_LIVE: "on" }).reasons,
    ["user has not run /golive"]);
  assert.equal(L.fvLiveGate(null, {}).reasons.length, 3);
});

// ─── Caps ────────────────────────────────────────────────────────────────────

const cfg = L.liveConfig({ FV_LIVE: "on" });
const st = (o = {}) => ({ openCount: 0, openStake: 0, realisedToday: 0, marketOpen: 0, ...o });

test("capStake cuts to LIVE_MAX_STAKE_NGN and refuses under the minimum order", () => {
  assert.equal(L.capStake(2500, cfg), 1000);
  assert.equal(L.capStake(400, cfg), 400);
  assert.equal(L.capStake(400, { ...cfg, maxStake: 50 }), null);
});

test("evaluateLiveCaps: stake, per-market, open count, daily loss", () => {
  assert.equal(L.evaluateLiveCaps({ amount: 500, cfg, state: st() }).ok, true);
  assert.match(L.evaluateLiveCaps({ amount: 1001, cfg, state: st() }).reason, /LIVE_MAX_STAKE/);
  assert.match(L.evaluateLiveCaps({ amount: 500, cfg, state: st({ marketOpen: 1 }) }).reason, /Per-market/);
  assert.match(L.evaluateLiveCaps({ amount: 500, cfg, state: st({ openCount: 3 }) }).reason, /LIVE_MAX_OPEN/);
  assert.match(L.evaluateLiveCaps({ amount: 500, cfg, state: st({ realisedToday: -4000, openStake: 600 }) }).reason,
    /LIVE_DAILY_LOSS_CAP/);
  // exactly at the cap is allowed; profit doesn't add headroom
  assert.equal(L.evaluateLiveCaps({ amount: 1000, cfg, state: st({ realisedToday: -4000 }) }).ok, true);
  assert.equal(L.evaluateLiveCaps({ amount: 1000, cfg, state: st({ realisedToday: 9000, openStake: 4500 }) }).ok, false);
});

test("detectBreach: realised loss at the cap, or more open than allowed", () => {
  assert.equal(L.detectBreach({ cfg, state: st({ realisedToday: -4999 }) }), null);
  assert.match(L.detectBreach({ cfg, state: st({ realisedToday: -5000 }) }), /LIVE_DAILY_LOSS_CAP/);
  assert.match(L.detectBreach({ cfg, state: st({ openCount: 4 }) }), /LIVE_MAX_OPEN/);
  assert.equal(L.detectBreach({ cfg, state: st({ openCount: 3 }) }), null);
});

// ─── Quote, edge, limit ──────────────────────────────────────────────────────

const quote = (o = {}) => ({ price: 0.455, quantity: 4.1758, amount: 200, fee: 10,
  currencyBaseMultiplier: 100, completeFill: true, tradeGoesOverMaxLiability: false, ...o });

test("checkQuote prices the edge on the quote's price and Bayse's real fee", () => {
  const q = L.checkQuote(quote(), { p: 0.6, minEdge: 0.02 });
  assert.equal(q.ok, true);
  assert.ok(Math.abs(q.feePS - 10 / 417.58) < 1e-9);
  assert.ok(Math.abs(q.edge - (0.6 - 0.455 - 10 / 417.58)) < 1e-9);
});

test("checkQuote aborts at or below MIN_EDGE, on max liability, and on missing fee/price", () => {
  const low = L.checkQuote(quote({ price: 0.56 }), { p: 0.6, minEdge: 0.02 });
  assert.equal(low.ok, false);
  assert.equal(low.edgeTooLow, true);
  assert.match(L.checkQuote(quote({ tradeGoesOverMaxLiability: true }), { p: 0.6, minEdge: 0.02 }).reason, /max liability/);
  assert.match(L.checkQuote(quote({ fee: undefined }), { p: 0.6, minEdge: 0.02 }).reason, /no usable fee/);
  assert.match(L.checkQuote(quote({ price: 45.5 }), { p: 0.6, minEdge: 0.02 }).reason, /no usable price/);
  assert.equal(L.checkQuote(null, { p: 0.6, minEdge: 0.02 }).ok, false);
});

test("limit price: quote rounded up to the tick when the edge survives there", () => {
  const r = L.limitPriceFor({ quotePrice: 0.455, p: 0.6, minEdge: 0.02, feeRate: 0.10, quoteFeeFraction: 0.05 });
  assert.equal(r.limit, 0.46);
  assert.equal(r.atQuote, true);
});

test("limit price: never above the quote, and walks down until worst-case edge > MIN_EDGE", () => {
  // p=0.52, quote 0.455: at 0.46 the fee leaves 0.52−0.46−0.026 ≈ 0.034 > 0.02,
  // with MIN_EDGE 0.05 it must step down.
  const r = L.limitPriceFor({ quotePrice: 0.455, p: 0.52, minEdge: 0.05, feeRate: 0.10 });
  assert.ok(r.limit < 0.46);
  assert.ok(0.52 - r.limit - L.worstFeePerShare(r.limit, { feeRate: 0.10 }) > 0.05);
  const up = r.limit + 0.01;
  assert.ok(!(0.52 - up - L.worstFeePerShare(up, { feeRate: 0.10 }) > 0.05), "highest such tick");
  assert.equal(L.limitPriceFor({ quotePrice: 0.5, p: 0.03, minEdge: 0.02, feeRate: 0.10 }), null);
});

test("worst-case fee is never kinder than what the quote charged", () => {
  assert.ok(L.worstFeePerShare(0.4, { feeRate: 0.01, quoteFeeFraction: 0.05 }) >= 0.05 * 0.4 / 0.95 - 1e-12);
});

test("order body is a BUY LIMIT FAK in NGN at the limit price", () => {
  assert.deepEqual(L.buildLiveOrder({ outcomeId: 9, amount: 200, limit: 0.46, tif: "FAK" }), {
    side: "BUY", outcomeId: "9", amount: 200, type: "LIMIT", price: 0.46,
    timeInForce: "FAK", postOnly: false, currency: "NGN",
  });
});

// ─── Order response parsing ──────────────────────────────────────────────────

const clob = (o = {}) => ({ engine: "CLOB", order: { id: "ord-fv", status: "filled", orderType: "LIMIT",
  type: "FAK", amount: 200, price: 0.46, size: 200, filledSize: 200, remainingSize: 0,
  avgFillPrice: 0.455, fee: 10, quantity: 4.1758, ...o } });

test("parse: CLOB full fill reads avgFillPrice, filledSize, fee, quantity, status", () => {
  const p = L.parseOrderResponse(clob(), { requested: 200, feeRate: 0.1 });
  assert.equal(p.kind, "filled");
  assert.equal(p.id, "ord-fv");
  assert.equal(p.status, "filled");
  assert.equal(p.avgFillPrice, 0.455);
  assert.equal(p.filledAmount, 200);
  assert.equal(p.fee, 10);
  assert.equal(p.quantity, 4.1758);
  assert.equal(p.shortfall, 0);
  assert.deepEqual(p.anomalies, []);
});

test("parse: CLOB `price` is the limit, never the fill", () => {
  const p = L.parseOrderResponse(clob({ avgFillPrice: 0 }), { requested: 200 });
  assert.equal(p.kind, "unpriced");
  assert.equal(p.avgFillPrice, null);
});

test("parse: FAK partial (remainder cancelled) records the shortfall", () => {
  const p = L.parseOrderResponse(clob({ status: "cancelled", filledSize: 120, remainingSize: 80, fee: 6, quantity: 2.5055 }),
    { requested: 200 });
  assert.equal(p.kind, "filled");
  assert.equal(p.filledAmount, 120);
  assert.equal(p.shortfall, 80);
});

test("parse: partial_filled still resting → partial", () => {
  assert.equal(L.parseOrderResponse(clob({ status: "partial_filled", filledSize: 50, fee: 2.5, quantity: 1.044 }),
    { requested: 200 }).kind, "partial");
});

test("parse: nothing filled — done vs. still resting", () => {
  assert.equal(L.parseOrderResponse(clob({ status: "cancelled", filledSize: 0, avgFillPrice: 0, fee: 0, quantity: 0 })).kind, "no_fill");
  assert.equal(L.parseOrderResponse(clob({ status: "open", filledSize: 0, avgFillPrice: 0, fee: 0, quantity: 0 })).kind, "resting");
  assert.equal(L.parseOrderResponse(clob({ status: "pending", filledSize: undefined, avgFillPrice: undefined })).kind, "resting");
  assert.equal(L.parseOrderResponse(clob({ status: "rejected" })).kind, "rejected");
});

test("parse: fail closed when size/status are missing (e.g. legacy { id, price })", () => {
  assert.equal(L.parseOrderResponse({ id: "x", price: 0.5 }).kind, "unpriced");
  assert.equal(L.parseOrderResponse(clob({ filledSize: undefined })).kind, "unpriced");
  assert.equal(L.parseOrderResponse(null).kind, "unpriced");
});

test("parse: GET order (no wrapper) and AMM (price = average fill)", () => {
  assert.equal(L.parseOrderResponse(clob().order).kind, "filled");
  const amm = L.parseOrderResponse({ engine: "AMM", order: { id: "a", status: "filled", amount: 100, price: 0.7235, quantity: 138.21 } },
    { requested: 100 });
  assert.equal(amm.avgFillPrice, 0.7235);
  assert.equal(amm.filledAmount, 100);
});

test("parse: missing quantity is derived from fee; missing fee estimated from feeRate", () => {
  const p = L.parseOrderResponse(clob({ quantity: undefined }), { requested: 200, feeRate: 0.1 });
  assert.equal(p.quantitySource, "derived");
  assert.ok(Math.abs(p.quantity - (200 - 10) / 45.5) < 1e-5);
  const e = L.parseOrderResponse(clob({ fee: undefined, quantity: undefined }), { requested: 200, feeRate: 0.1 });
  assert.equal(e.feeSource, "estimated");
  assert.ok(Math.abs(e.fee - 0.1 * 0.545 * 200) < 0.01);
  assert.equal(L.parseOrderResponse(clob({ fee: undefined, quantity: undefined }), { requested: 200 }).kind, "unpriced");
});

test("parse: overfill and unit mismatches are flagged", () => {
  assert.match(L.parseOrderResponse(clob({ filledSize: 260 }), { requested: 200 }).anomalies.join(), /more than/);
  assert.match(L.parseOrderResponse(clob({ quantity: 400 }), { requested: 200 }).anomalies.join(), /units mismatch/);
});

test("fillEdge uses Bayse's fill price and fee", () => {
  const p = L.parseOrderResponse(clob(), { requested: 200 });
  assert.ok(Math.abs(L.fillEdge(0.6, p) - (0.6 - 0.455 - 10 / 417.58)) < 1e-9);
  assert.equal(L.fillEdge(0.6, { avgFillPrice: null }), null);
});

// ─── Kill switch & error streak ──────────────────────────────────────────────

function killStore(init = {}) {
  const s = { ...init };
  const alerts = [];
  return {
    s, alerts,
    deps: {
      env: { ADMIN_CHAT_IDS: "111,222" },
      getSystemState: async k => (k in s ? { value: s[k], updated_by: "auto" } : null),
      setSystemState: async (k, v) => { s[k] = v; },
      bumpSystemCounter: async k => { s[k] = String((parseInt(s[k], 10) || 0) + 1); return parseInt(s[k], 10); },
      alert: async (id, text) => { alerts.push({ id, text }); },
    },
  };
}

test("3 consecutive order errors trip the live kill switch and alert every admin", async () => {
  const k = killStore();
  await L.noteOrderError("e1", k.deps);
  await L.noteOrderError("e2", k.deps);
  assert.equal(await L.isLiveKilled(k.deps), false);
  await L.noteOrderError("e3", k.deps);
  assert.equal(await L.isLiveKilled(k.deps), true);
  assert.match(k.s.live_kill_reason, /3 consecutive/);
  assert.deepEqual(k.alerts.map(a => a.id).sort(), ["111", "222"]);
  assert.match(k.alerts[0].text, /LIVE KILL SWITCH ON/);
});

test("a success resets the streak", async () => {
  const k = killStore();
  await L.noteOrderError("e1", k.deps);
  await L.noteOrderError("e2", k.deps);
  await L.noteOrderOk(k.deps);
  await L.noteOrderError("e3", k.deps);
  assert.equal(await L.isLiveKilled(k.deps), false);
});

test("tripping twice alerts once; clear resets switch and streak", async () => {
  const k = killStore();
  assert.equal(await L.tripLiveKill("a", k.deps), true);
  assert.equal(await L.tripLiveKill("b", k.deps), false);
  assert.equal(k.alerts.length, 2); // one per admin, once
  await L.clearLiveKill(111, k.deps);
  assert.equal(await L.isLiveKilled(k.deps), false);
  assert.equal(k.s.live_consec_errors, "0");
});

test("unreadable live kill switch or counter fails closed", async () => {
  assert.equal(await L.isLiveKilled({ getSystemState: async () => { throw new Error("down"); } }), true);
  const k = killStore();
  await L.noteOrderError("x", { ...k.deps, bumpSystemCounter: async () => { throw new Error("down"); } });
  assert.equal(k.s.live_kill, "on");
  const ks = await L.liveKillState({ getSystemState: async () => { throw new Error("down"); } });
  assert.equal(ks.on, true);
  assert.equal(ks.readable, false);
});

test("checkLiveBreaches trips on the daily loss cap", async () => {
  const k = killStore();
  const r = await L.checkLiveBreaches({ ...k.deps, getLiveState: async () => st({ realisedToday: -5200 }) });
  assert.match(r.breach, /LIVE_DAILY_LOSS_CAP/);
  assert.equal(k.s.live_kill, "on");
  const k2 = killStore();
  await L.checkLiveBreaches({ ...k2.deps, getLiveState: async () => st({ realisedToday: -100 }) });
  assert.equal(k2.s.live_kill, undefined);
});

// ─── Executor: live fair-value path ──────────────────────────────────────────

const FV_ENV = { TRADING_MODE: "live", FV_LIVE: "on", ADMIN_CHAT_IDS: "111" };
const market = { id: "m-1", outcome1Id: "o-up", outcome2Id: "o-down", outcome1Label: "Up", outcome2Label: "Down" };
const evaluation = {
  ok: true, model: "fairvalue", direction: "YES", modelProb: 0.6, pUp: 0.6, price: 0.45, askSize: 500,
  feeRate: 0.10, feePerShare: 0.025, edge: 0.125, conviction: 1, minOrder: 100,
  marketType: "BTC_UPDOWN_15M", signalSource: "fairvalue",
};
const match = (ev = {}, m = market) => ({ event: { id: "e-1", title: "Bitcoin Up or Down 15m" }, market: m,
  evaluation: { ...evaluation, ...ev }, decidedAtMs: 1_800_000_000_000 });
const user = (o = {}) => ({ chat_id: 42, bayse_pub_key: "pk", bayse_sec_key: "sk", threshold: 0.5,
  max_trade_amount: 200, trading_mode: "live", ...o });

function fvDeps(env = FV_ENV, o = {}) {
  const c = { claim: [], final: [], fail: [], uncertain: [], quote: [], order: [], rec: [], upd: [],
              errs: 0, oks: 0, trips: [], state: [], updTrade: [] };
  const deps = {
    env, decrypt: v => v,
    isHalted: async () => false,
    isLiveKilled: async () => false,
    getExposure: async () => ({ realisedNet24h: 0, openStake: 0 }),
    getWalletAssets: async () => ({ assets: [{ symbol: "NGN", availableBalance: 50_000, wagerActivity: "ACTIVE" }] }),
    getLiveState: async a => { c.state.push(a); return st(); },
    claimTrade: async t => { c.claim.push(t); return 70 + c.claim.length; },
    finalizeTrade: async (id, t) => { c.final.push({ id, ...t }); },
    failTrade: async (id, s, e) => { c.fail.push({ id, s, e }); },
    markTradeUncertain: async (id, e) => { c.uncertain.push({ id, e }); },
    failTradeAfterOrder: async () => { throw new Error("FV path must not mark error on an unpriced fill"); },
    updateTrade: async (id, f) => { c.updTrade.push({ id, ...f }); },
    getQuote: async (...a) => { c.quote.push(a); return quote(); },
    placeOrder: async (...a) => { c.order.push(a); return clob(); },
    insertFvLiveOrder: async r => { c.rec.push(r); },
    updateFvLiveOrder: async (id, f) => { c.upd.push({ id, ...f }); },
    noteOrderError: async () => { c.errs++; },
    noteOrderOk: async () => { c.oks++; },
    tripLiveKill: async r => { c.trips.push(r); },
    checkLiveBreaches: async () => ({ breach: null }),
    ...o,
  };
  return { c, deps };
}

test("FV live off by default: TRADING_MODE=live + /golive alone places nothing", async () => {
  const { c, deps } = fvDeps({ TRADING_MODE: "live" });
  await assert.rejects(executeTrade(user(), match(), {}, deps), e => e.blocked && /FV_LIVE/.test(e.message));
  assert.equal(c.claim.length + c.quote.length + c.order.length, 0);
});

test("FV_LIVE=on but TRADING_MODE unset stays paper (simulated, no order)", async () => {
  const { c, deps } = fvDeps({ FV_LIVE: "on" });
  const r = await executeTrade(user(), match(), {}, deps);
  assert.equal(r.mode, "paper");
  assert.equal(c.order.length + c.quote.length, 0);
});

test("FV_LIVE=on, TRADING_MODE=live, user on paper → paper", async () => {
  const { c, deps } = fvDeps();
  const r = await executeTrade(user({ trading_mode: "paper" }), match(), {}, deps);
  assert.equal(r.mode, "paper");
  assert.equal(c.order.length, 0);
});

test("all three gates: quote, then a LIMIT FAK at the quote, fill recorded against the decision", async () => {
  const { c, deps } = fvDeps();
  const r = await executeTrade(user(), match(), {}, deps);
  assert.equal(r.mode, "live");
  // quote for the exact stake, before the order
  const [, eId, mId, qBody] = c.quote[0];
  assert.deepEqual([eId, mId], ["e-1", "m-1"]);
  assert.deepEqual(qBody, { side: "BUY", outcomeId: "o-up", amount: 200, currency: "NGN" });
  const [, , , , body] = c.order[0];
  assert.deepEqual(body, { side: "BUY", outcomeId: "o-up", amount: 200, type: "LIMIT", price: 0.46,
    timeInForce: "FAK", postOnly: false, currency: "NGN" });
  // record written before the order, then updated with Bayse's fill
  const rec = c.rec[0];
  assert.equal(rec.order_status, "submitting");
  assert.equal(rec.decided_at, 1_800_000_000_000);
  assert.equal(rec.limit_price, 0.46);
  assert.equal(rec.decision_ask, 0.45);
  assert.ok(rec.quote_edge > 0.02);
  const upd = c.upd[0];
  assert.equal(upd.order_id, "ord-fv");
  assert.equal(upd.order_status, "filled");
  assert.equal(upd.avg_fill_price, 0.455);
  // trade opened on the fill
  const f = c.final[0];
  assert.equal(f.mode, "live");
  assert.equal(f.amount, 200);
  assert.equal(f.fill_price, 0.455);
  assert.equal(f.quantity, 4.1758);
  assert.equal(f.fee, 10);
  assert.equal(f.payout_per_share, 100);
  assert.equal(f.bayse_order_id, "ord-fv");
  assert.equal(f.edge_fee_source, "fill");
  assert.equal(c.oks, 1);
  assert.equal(c.errs, 0);
  assert.equal(c.state[0].marketId, "m-1");
});

test("quote edge ≤ MIN_EDGE aborts: market freed as skipped, no order", async () => {
  const { c, deps } = fvDeps(FV_ENV, { getQuote: async () => quote({ price: 0.57 }) });
  await assert.rejects(executeTrade(user(), match(), {}, deps), e => e.blocked && /Edge on quote/.test(e.message));
  assert.equal(c.order.length, 0);
  assert.equal(c.fail[0].s, "skipped");
});

test("quote failure frees the market and places nothing", async () => {
  const { c, deps } = fvDeps(FV_ENV, { getQuote: async () => { throw new Error("Bayse quote 503"); } });
  await assert.rejects(executeTrade(user(), match(), {}, deps), /503/);
  assert.equal(c.order.length, 0);
  assert.equal(c.fail[0].s, "error");
  assert.equal(c.errs, 0, "a quote isn't an order");
});

test("stake is cut to LIVE_MAX_STAKE_NGN before quote and order", async () => {
  const { c, deps } = fvDeps({ ...FV_ENV, LIVE_MAX_STAKE_NGN: "300" });
  await executeTrade(user({ max_trade_amount: 5000 }), match(), {}, deps);
  assert.equal(c.claim[0].amount, 300);
  assert.equal(c.quote[0][3].amount, 300);
  assert.equal(c.order[0][4].amount, 300);
});

for (const [name, s, re] of [
  ["open-position cap", { openCount: 3 }, /LIVE_MAX_OPEN/],
  ["per-market limit", { marketOpen: 1 }, /Per-market/],
  ["daily loss cap", { realisedToday: -4900 }, /LIVE_DAILY_LOSS_CAP/],
]) {
  test(`${name} blocks before the row is claimed`, async () => {
    const { c, deps } = fvDeps(FV_ENV, { getLiveState: async () => st(s) });
    await assert.rejects(executeTrade(user(), match(), {}, deps), e => e.blocked && re.test(e.message));
    assert.equal(c.claim.length + c.quote.length + c.order.length, 0);
  });
}

test("live kill switch blocks every live order (fair value and composite)", async () => {
  const { c, deps } = fvDeps(FV_ENV, { isLiveKilled: async () => true });
  await assert.rejects(executeTrade(user(), match(), {}, deps), e => e.blocked && /Live kill/.test(e.message));
  const composite = { ...evaluation, model: undefined };
  await assert.rejects(executeTrade(user(), match(composite), {}, deps), e => e.blocked && /Live kill/.test(e.message));
  assert.equal(c.claim.length + c.order.length, 0);
});

test("live kill flipped after the quote: order not sent", async () => {
  let n = 0;
  const { c, deps } = fvDeps(FV_ENV, { isLiveKilled: async () => ++n > 1 });
  await assert.rejects(executeTrade(user(), match(), {}, deps), e => e.blocked);
  assert.equal(c.order.length, 0);
  assert.equal(c.upd[0].order_status, "not_sent");
});

test("partial fill: position opened on the filled part, shortfall recorded", async () => {
  const { c, deps } = fvDeps(FV_ENV, { placeOrder: async () =>
    clob({ status: "cancelled", filledSize: 120, remainingSize: 80, fee: 6, quantity: 2.5055 }) });
  const r = await executeTrade(user(), match(), {}, deps);
  assert.equal(c.final[0].amount, 120);
  assert.equal(c.final[0].fill_shortfall, 80);
  assert.equal(r.shortfall, 80);
});

test("FAK with nothing at the limit: skipped, market freed, not an error", async () => {
  const { c, deps } = fvDeps(FV_ENV, { placeOrder: async () =>
    clob({ status: "cancelled", filledSize: 0, avgFillPrice: 0, fee: 0, quantity: 0 }) });
  await assert.rejects(executeTrade(user(), match(), {}, deps), e => e.blocked && /nothing filled/.test(e.message));
  assert.equal(c.fail[0].s, "skipped");
  assert.equal(c.final.length, 0);
  assert.equal(c.oks, 1);
});

test("filled but no fill price: fail closed — never opened, held pending, counted as an error", async () => {
  const { c, deps } = fvDeps(FV_ENV, { placeOrder: async () => clob({ avgFillPrice: 0 }) });
  await assert.rejects(executeTrade(user(), match(), {}, deps), /no fill price/);
  assert.equal(c.final.length, 0);
  assert.equal(c.fail.length, 0, "row not freed");
  assert.equal(c.uncertain.length, 1, "row stays pending");
  assert.equal(c.upd.at(-1).order_status, "unpriced");
  assert.equal(c.updTrade[0].bayse_order_id, "ord-fv");
  assert.equal(c.errs, 1);
});

test("order still resting: held pending for the reconciler", async () => {
  const { c, deps } = fvDeps(FV_ENV, { placeOrder: async () =>
    clob({ status: "pending", filledSize: 0, avgFillPrice: 0, fee: 0, quantity: 0 }) });
  await assert.rejects(executeTrade(user(), match(), {}, deps), e => e.blocked && /reconciling/.test(e.message));
  assert.equal(c.final.length + c.fail.length, 0);
});

test("Bayse 4xx: row error, counted; timeout: row pending, order status unknown, counted", async () => {
  let x = fvDeps(FV_ENV, { placeOrder: async () => { throw new Error("Bayse 400: bad price"); } });
  await assert.rejects(executeTrade(user(), match(), {}, x.deps), /Bayse 400/);
  assert.equal(x.c.fail[0].s, "error");
  assert.equal(x.c.upd[0].order_status, "rejected");
  assert.equal(x.c.errs, 1);
  x = fvDeps(FV_ENV, { placeOrder: async () => { throw new Error("socket hang up"); } });
  await assert.rejects(executeTrade(user(), match(), {}, x.deps), /hang up/);
  assert.equal(x.c.fail.length, 0);
  assert.equal(x.c.uncertain.length, 1);
  assert.equal(x.c.upd[0].order_status, "unknown");
  assert.equal(x.c.errs, 1);
});

test("Bayse filling more than was sent trips the kill switch", async () => {
  const { c, deps } = fvDeps(FV_ENV, { placeOrder: async () => clob({ filledSize: 400, fee: 20, quantity: 8.3516 }) });
  await executeTrade(user(), match(), {}, deps);
  assert.match(c.trips[0], /more than/);
});

test("concurrent live placements are serialised, so the per-market cap holds", async () => {
  let claimed = 0;
  const { c, deps } = fvDeps(FV_ENV, {
    getLiveState: async () => st({ marketOpen: claimed }),
    claimTrade: async () => { claimed++; return 90 + claimed; },
    getQuote: async () => { await new Promise(r => setTimeout(r, 10)); return quote(); },
  });
  const rs = await Promise.allSettled([
    executeTrade(user({ chat_id: 1 }), match(), {}, deps),
    executeTrade(user({ chat_id: 2 }), match(), {}, deps),
  ]);
  assert.equal(rs.filter(r => r.status === "fulfilled").length, 1);
  assert.match(rs.find(r => r.status === "rejected").reason.message, /Per-market/);
  assert.equal(c.order.length, 1);
});

// ─── Reconciliation ──────────────────────────────────────────────────────────

function recDeps(rows, o = {}) {
  const c = { final: [], upd: [], fail: [], failAfter: [], cancel: [], updTrade: [], alerts: [] };
  const k = killStore();
  return {
    c, k,
    deps: {
      ...k.deps,
      env: { ADMIN_CHAT_IDS: "111" },
      now: () => Date.parse("2026-12-02T10:00:00Z"),
      decrypt: v => v,
      getLiveOrdersToReconcile: async () => rows,
      updateFvLiveOrder: async (id, f) => { c.upd.push({ id, ...f }); },
      getOrder: async () => clob().order,
      listOrders: async () => ({ orders: [] }),
      cancelOrder: async (...a) => { c.cancel.push(a); },
      finalizeTrade: async (id, t) => { c.final.push({ id, ...t }); },
      failTrade: async (id, s, e) => { c.fail.push({ id, s, e }); },
      failTradeAfterOrder: async (id, t, e) => { c.failAfter.push({ id, ...t, e }); },
      updateTrade: async (id, f) => { c.updTrade.push({ id, ...f }); },
      ...o,
    },
  };
}
const row = (o = {}) => ({ trade_id: 5, order_id: "ord-fv", order_status: "unpriced", trade_status: "pending",
  market_id: "m-1", outcome_id: "o-up", model_prob: 0.6, fee_rate: 0.1, requested_amount: 200,
  created_at: "2026-12-02T09:59:30Z", attempts: 0, bayse_pub_key: "pk", bayse_sec_key: "sk", ...o });

test("reconcile: an unpriced order that Bayse now prices is opened on its fill", async () => {
  const { c, deps } = recDeps([row()]);
  const [r] = await L.reconcileLiveOrders(deps);
  assert.equal(r.action, "filled");
  assert.equal(c.final[0].id, 5);
  assert.equal(c.final[0].fill_price, 0.455);
  assert.equal(c.final[0].amount, 200);
  assert.equal(c.upd[0].order_status, "filled");
});

test("reconcile: still unpriced past the give-up age → error + admin alert, never guessed", async () => {
  const { c, k, deps } = recDeps([row({ created_at: "2026-12-02T09:40:00Z" })],
    { getOrder: async () => clob({ avgFillPrice: 0 }).order });
  const [r] = await L.reconcileLiveOrders(deps);
  assert.equal(r.action, "gave_up");
  assert.equal(c.final.length, 0);
  assert.equal(c.failAfter[0].bayse_order_id, "ord-fv");
  assert.match(k.alerts[0].text, /unpriced/);
});

test("reconcile: a resting remainder older than LIVE_RESTING_CANCEL_SEC is cancelled", async () => {
  const { c, deps } = recDeps([row({ order_status: "partial_filled", trade_status: "open", created_at: "2026-12-02T09:58:00Z" })],
    { getOrder: async () => clob({ status: "partial_filled", filledSize: 50, fee: 2.5, quantity: 1.044 }).order });
  const [r] = await L.reconcileLiveOrders(deps);
  assert.equal(r.action, "partial");
  assert.deepEqual(c.cancel[0], ["pk", "sk", "ord-fv"]);
  assert.equal(c.updTrade[0].amount, 50, "open trade updated in place");
});

test("reconcile: timed-out submit is found by market + outcome and adopted", async () => {
  const hit = { ...clob().order, side: "BUY", marketId: "m-1", createdAt: "2026-12-02T09:59:31Z" };
  const { c, deps } = recDeps([row({ order_id: null, order_status: "unknown" })],
    { listOrders: async (pk, q) => { assert.equal(q.outcomeId, "o-up"); return { orders: [hit] }; } });
  const [r] = await L.reconcileLiveOrders(deps);
  assert.equal(r.action, "filled");
  assert.equal(c.final[0].bayse_order_id, "ord-fv");
});

test("reconcile: no order found after the give-up age → error + alert; before → wait", async () => {
  let x = recDeps([row({ order_id: null, order_status: "unknown" })]);
  assert.equal((await L.reconcileLiveOrders(x.deps))[0].action, "not_found_yet");
  x = recDeps([row({ order_id: null, order_status: "unknown", created_at: "2026-12-02T09:30:00Z" })]);
  assert.equal((await L.reconcileLiveOrders(x.deps))[0].action, "gave_up");
  assert.equal(x.c.failAfter.length, 1);
});

test("reconcile: FAK found nothing → market freed as skipped", async () => {
  const { c, deps } = recDeps([row({ order_status: "pending" })],
    { getOrder: async () => clob({ status: "cancelled", filledSize: 0, avgFillPrice: 0, fee: 0, quantity: 0 }).order });
  await L.reconcileLiveOrders(deps);
  assert.equal(c.fail[0].s, "skipped");
});

test("pickSubmittedOrder takes only one unambiguous BUY after the submit", () => {
  const r = row();
  const o = (id, t, side = "BUY") => ({ id, side, marketId: "m-1", createdAt: t });
  assert.equal(L.pickSubmittedOrder([o("a", "2026-12-02T09:59:31Z")], r).id, "a");
  assert.equal(L.pickSubmittedOrder([o("a", "2026-12-02T09:59:31Z"), o("b", "2026-12-02T09:59:32Z")], r), null);
  assert.equal(L.pickSubmittedOrder([o("a", "2026-12-02T09:00:00Z")], r), null);
  assert.equal(L.pickSubmittedOrder([o("a", "2026-12-02T09:59:31Z", "SELL")], r), null);
});

// ─── /livecheck and SQL ──────────────────────────────────────────────────────

test("/livecheck shows gates, caps, today's P&L and kill state; says OFF with blockers", () => {
  const t = L.formatLiveCheck({ env: {}, admin: { trading_mode: "paper" }, users: { live: 0, liveActive: 0 },
    kill: { on: false, errors: 1 }, state: st({ realisedToday: -250, settledToday: 2, openCount: 1, openStake: 200 }),
    risk: { dailyLossLimit: 1000, maxBalancePct: 0.1 } });
  assert.match(t, /❌ TRADING_MODE=live/);
  assert.match(t, /❌ FV_LIVE=on/);
  assert.match(t, /LIVE_MAX_STAKE_NGN\s+₦1000/);
  assert.match(t, /LIVE_DAILY_LOSS_CAP_NGN\s+₦5000/);
  assert.match(t, /LIVE_MAX_OPEN\s+3/);
  assert.match(t, /Realised P&L\s+₦-250\.00 \(2 settled\)/);
  assert.match(t, /consecutive order errors: 1\/3/);
  assert.match(t, /Loss headroom\s+₦4550/);
  assert.match(t, /Fair-value live: OFF — TRADING_MODE≠live, FV_LIVE≠on/);
});

test("/livecheck says ARMED only when every gate is on and nothing blocks", () => {
  const base = { env: FV_ENV, admin: { trading_mode: "live" }, users: { live: 1, liveActive: 1 }, kill: { on: false }, state: st() };
  assert.match(L.formatLiveCheck(base), /ARMED/);
  assert.match(L.formatLiveCheck({ ...base, kill: { on: true, reason: "3 consecutive live order errors" } }),
    /live kill: ON\n\s+3 consecutive[\s\S]*OFF — live kill switch/);
  assert.match(L.formatLiveCheck({ ...base, globalHalted: true }), /OFF — global kill switch/);
});

test("live state SQL counts every live trade, today in the configured zone", async () => {
  const sql = liveStateSql();
  assert.match(sql, /WHERE mode='live'/);
  assert.match(sql, /NOW\(\) AT TIME ZONE \$1/);
  assert.match(sql, /market_id = \$2/);
  const { getLiveState } = await import("../src/db/database.js");
  let seen;
  const s = await getLiveState({ tz: "Africa/Lagos", marketId: "m" }, async (t, p) => {
    seen = p; return { rows: [{ open_count: "2", open_stake: "300", realised_today: "-40.5", market_open: "1" }] };
  });
  assert.deepEqual(seen, ["Africa/Lagos", "m"]);
  assert.deepEqual(s, { openCount: 2, openStake: 300, realisedToday: -40.5, settledToday: 0, placedToday: 0, marketOpen: 1 });
  assert.match(LIVE_DDL[0], /CREATE TABLE IF NOT EXISTS fv_live_orders/);
  assert.ok(LIVE_OPEN_ORDER_STATES.includes("unpriced"));
});
