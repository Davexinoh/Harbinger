import { test } from "node:test";
import assert   from "node:assert/strict";

process.env.ENCRYPTION_KEY = "0".repeat(64);
const S = await import("../src/engine/strategy.js");
const { pickBest } = await import("../src/engine/scorer.js");
const { sniperPlan } = await import("../src/engine/sniper.js");

const cfg = S.strategyConfig({}); // defaults: MIN_EDGE 0.02, FEE_PCT 0.05, slope 1

const btcMarket = (p1 = 0.5, extra = {}) => ({
  id: "m-btc", status: "open", outcome1Id: "up", outcome2Id: "down",
  outcome1Label: "Up", outcome2Label: "Down", outcome1Price: p1, outcome2Price: 1 - p1, ...extra,
});
const btcEvent = (m = btcMarket(), title = "Bitcoin Up or Down - 15 min") =>
  ({ id: "e-btc", title, _category: "crypto", markets: [m] });

const sig = ({ btc = 0.5, mom = {}, sent = 0.5 } = {}) => ({
  btc15m:    { score: btc, direction: btc > 0.5 ? "UP" : "DOWN", label: "btc15m" },
  crypto:    { score: 0.5, direction: null, perAsset: {
    BTC: { score: mom.BTC ?? 0.5, label: "BTC mom" },
    ETH: { score: mom.ETH ?? 0.5, label: "ETH mom" },
    SOL: { score: mom.SOL ?? 0.5, label: "SOL mom" },
  } },
  sentiment: { score: sent, direction: null, label: "Sentiment" },
  pressure:  { score: 0.9, direction: "UP", label: "Pressure" },
});

// ─── Config ──────────────────────────────────────────────────────────────────

test("config defaults and env overrides; nonsense falls back", () => {
  assert.deepEqual(
    [cfg.minEdge, cfg.feePct, cfg.modelSlope], [0.02, 0.05, 1]);
  const c = S.strategyConfig({ MIN_EDGE: "0.04", FEE_PCT: "0.06", MODEL_SLOPE: "0.5" });
  assert.deepEqual([c.minEdge, c.feePct, c.modelSlope], [0.04, 0.06, 0.5]);
  const bad = S.strategyConfig({ MIN_EDGE: "-1", FEE_PCT: "abc", MODEL_SLOPE: "9" });
  assert.deepEqual([bad.minEdge, bad.feePct, bad.modelSlope], [0.02, 0.05, 1]);
});

// ─── Classification / applicability ──────────────────────────────────────────

test("classifies asset up/down markets with horizon", () => {
  assert.equal(S.classifyMarket(btcEvent().markets[0] && btcEvent(), btcMarket()).type, "BTC_UPDOWN_15M");
  assert.equal(S.classifyMarket({ title: "Ethereum up or down today" }, {}).type, "ETH_UPDOWN_1D");
  assert.equal(S.classifyMarket({ title: "Solana price" }, { outcome1Label: "Up", outcome2Label: "Down" }).type, "SOL_UPDOWN");
});

test("non-crypto, non-up/down and multi-asset markets are skipped with a reason", () => {
  const cases = [
    [{ title: "Arsenal vs Chelsea", _category: "sports" }, { outcome1Label: "Yes", outcome2Label: "No" }, /no signal predicts/],
    [{ title: "Will Bitcoin hit $150k in 2026?", _category: "crypto" }, { outcome1Label: "Yes", outcome2Label: "No" }, /not a plain up\/down/],
    [{ title: "Bitcoin vs Ethereum: which is up or down more?" }, {}, /more than one asset/],
  ];
  for (const [e, m, re] of cases) {
    const ev = S.evaluateMarket(e, { ...m, outcome1Id: "a", outcome2Id: "b", outcome1Price: 0.3 }, sig({ btc: 0.9 }), cfg);
    assert.equal(ev.ok, false);
    assert.match(ev.reason, re);
  }
});

test("BTC signals never touch ETH/SOL markets; pressure is never used", () => {
  const eth = S.classifyMarket({ title: "Ethereum Up or Down" }, {});
  const { components } = S.applicableComponents(eth, sig({ btc: 0.95, mom: { BTC: 0.9, ETH: 0.6 } }));
  assert.deepEqual(Object.keys(components).sort(), ["momentum", "sentiment"]);
  assert.equal(components.momentum.score, 0.6, "ETH's own momentum, not BTC's");

  const btc = S.classifyMarket({ title: "Bitcoin Up or Down" }, {});
  const all = S.applicableComponents(btc, sig()).components;
  assert.deepEqual(Object.keys(all).sort(), ["btc15m", "momentum", "sentiment"]);
  assert.ok(!("pressure" in all));
});

test("sentiment with no feeds is not counted", () => {
  const btc = S.classifyMarket({ title: "Bitcoin Up or Down" }, {});
  const s = sig(); s.sentiment = { score: 0.5, direction: null, label: "No feeds" };
  assert.ok(!("sentiment" in S.applicableComponents(btc, s).components));
});

// ─── Model probability ───────────────────────────────────────────────────────

test("composite is a renormalised weighted average; p_up is linear and clamped", () => {
  const c = S.compositeFor({ a: { score: 0.8, weight: 0.3 }, b: { score: 0.5, weight: 0.15 } });
  assert.ok(Math.abs(c - (0.8 * 0.3 + 0.5 * 0.15) / 0.45) < 1e-12);
  assert.equal(S.modelProbUp(0.7, cfg), 0.7);
  assert.equal(S.modelProbUp(0.7, { ...cfg, modelSlope: 0.5 }), 0.6);
  assert.equal(S.modelProbUp(0.7, { ...cfg, modelSlope: 0 }), 0.5);
  assert.equal(S.modelProbUp(1, cfg), 0.95);
  assert.equal(S.modelProbUp(0, cfg), 0.05);
  assert.equal(S.conviction(0.3), S.conviction(0.7));
});

// ─── Fees and edge ───────────────────────────────────────────────────────────

test("edge = p − price − fee per share; edge > 0 exactly when EV after fee > 0", () => {
  const quote = { price: 0.5125, quantity: 1.86, fee: 4.76, currencyBaseMultiplier: 100 };
  const fps = S.quoteFeePerShare(quote);
  assert.ok(Math.abs(fps - 4.76 / 186) < 1e-12);
  assert.equal(S.quoteFeePerShare({ fee: "x", quantity: 1 }), null);

  // Default fee: FEE_PCT of stake → per share f·P/(1−f). At 50¢ break-even ≈ 52.6%.
  const d = S.defaultFeePerShare(0.5, 0.05);
  assert.ok(Math.abs(0.5 + d - 0.5263) < 1e-4);

  // EV identity on a grid.
  for (const P of [0.2, 0.45, 0.5, 0.62, 0.8]) {
    for (const p of [0.3, 0.5, 0.55, 0.7, 0.9]) {
      const f = 0.05, fee = S.defaultFeePerShare(P, f);
      const ev = p * (1 - f) / P - 1;
      const edge = S.computeEdge(p, P, fee);
      assert.equal(Math.sign(edge), Math.sign(ev), `P=${P} p=${p}`);
    }
  }
});

// ─── Two-sided evaluation ────────────────────────────────────────────────────

test("bullish model buys UP (YES)", () => {
  const ev = S.evaluateMarket(btcEvent(), btcMarket(0.5), sig({ btc: 0.8, mom: { BTC: 0.675 }, sent: 0.6 }), cfg);
  assert.equal(ev.ok, true);
  assert.equal(ev.direction, "YES");
  assert.ok(ev.modelProb > 0.5 && ev.edge > cfg.minEdge);
  assert.equal(ev.marketType, "BTC_UPDOWN_15M");
});

test("bearish model buys DOWN (NO) — previously unreachable", () => {
  const ev = S.evaluateMarket(btcEvent(), btcMarket(0.5), sig({ btc: 0.2, mom: { BTC: 0.325 }, sent: 0.4 }), cfg);
  assert.equal(ev.ok, true);
  assert.equal(ev.direction, "NO");
  assert.ok(Math.abs(ev.modelProb - (1 - ev.pUp)) < 1e-12);
  assert.equal(ev.price, 0.5);
});

test("model below market price buys the cheap side; at fair price nothing trades", () => {
  // composite ≈ 0.708 → p_up ≈ 0.708. UP priced at 0.80 is overpriced, so the
  // two-sided gate buys DOWN at 0.20 (p 0.292 − 0.20 − fee 0.0105 ≈ +0.081).
  const s = sig({ btc: 0.8, mom: { BTC: 0.675 }, sent: 0.6 });
  const ev = S.evaluateMarket(btcEvent(btcMarket(0.80)), btcMarket(0.80), s, cfg);
  assert.equal(ev.ok, true);
  assert.equal(ev.direction, "NO");
  // composite ≈ 0.659 and UP priced 0.66: neither side clears the fee.
  const ev2 = S.evaluateMarket(btcEvent(), btcMarket(0.66), sig({ btc: 0.72, mom: { BTC: 0.675 }, sent: 0.5 }), cfg);
  assert.equal(ev2.ok, false);
  assert.match(ev2.reason, /MIN_EDGE/);
});

test("neutral signal never trades a 50/50 market (fee eats it)", () => {
  const ev = S.evaluateMarket(btcEvent(), btcMarket(0.5), sig(), cfg);
  assert.equal(ev.ok, false);
  assert.ok(ev.edge < 0);
});

test("MODEL_SLOPE 0 (no trust in the signal) never trades", () => {
  const ev = S.evaluateMarket(btcEvent(), btcMarket(0.5), sig({ btc: 0.95, mom: { BTC: 0.675 } }), { ...cfg, modelSlope: 0 });
  assert.equal(ev.ok, false);
});

test("uses outcome2Price for the DOWN side when given, else 1 − outcome1Price", () => {
  const m = btcMarket(0.5, { outcome2Price: 0.47 });
  assert.equal(S.sidePrices(m).NO.price, 0.47);
  const m2 = btcMarket(0.4); delete m2.outcome2Price;
  assert.ok(Math.abs(S.sidePrices(m2).NO.price - 0.6) < 1e-12);
  // Outcomes listed Down-first still map correctly.
  const flipped = { ...btcMarket(0.3), outcome1Label: "Down", outcome2Label: "Up" };
  const sp = S.sidePrices(flipped);
  assert.equal(sp.YES.outcomeId, flipped.outcome2Id);
  assert.equal(sp.YES.price, flipped.outcome2Price);
  assert.equal(sp.NO.price, 0.3);
});

test("componentRecord stores used components and raw scores", () => {
  const s  = sig({ btc: 0.8, mom: { BTC: 0.675 } });
  const ev = S.evaluateMarket(btcEvent(), btcMarket(0.5), s, cfg);
  const r  = S.componentRecord(ev, s);
  assert.deepEqual(Object.keys(r.used).sort(), ["btc15m", "momentum", "sentiment"]);
  assert.equal(r.raw.pressure.score, 0.9, "pressure recorded for later analysis even though unused");
  assert.ok(Number.isFinite(r.composite) && Number.isFinite(r.p_up));
});

// ─── Scorer (main engine selection) ──────────────────────────────────────────

test("pickBest skips sports/politics, picks the best-edge crypto market, two-sided", () => {
  const events = [
    { id: "s1", title: "Arsenal vs Chelsea", _category: "sports",
      markets: [{ id: "ms", status: "open", outcome1Id: "a", outcome2Id: "b", outcome1Label: "Yes", outcome2Label: "No", outcome1Price: 0.3 }] },
    { id: "e1", title: "Ethereum Up or Down - 1 hour", _category: "crypto",
      markets: [{ ...btcMarket(0.5), id: "m-eth" }] },
    btcEvent(btcMarket(0.5)),
  ];
  const { match, skips } = pickBest(events, sig({ btc: 0.2, mom: { BTC: 0.325, ETH: 0.5 } }), { cfg });
  assert.equal(match.market.id, "m-btc");
  assert.equal(match.direction, "NO");
  assert.ok(Object.keys(skips).some(k => k.startsWith("sports:other")));
});

test("pickBest applies the user threshold to two-sided conviction", () => {
  const events = [btcEvent(btcMarket(0.5))];
  const s = sig({ btc: 0.2, mom: { BTC: 0.325 }, sent: 0.4 });
  assert.ok(pickBest(events, s, { cfg, threshold: 0.6 }).match, "bearish 0.26 composite = 0.74 conviction");
  assert.equal(pickBest(events, s, { cfg, threshold: 0.9 }).match, null);
});

test("pickBest honours excluded events", () => {
  const { match } = pickBest([btcEvent()], sig({ btc: 0.9, mom: { BTC: 0.675 } }), { cfg, excluded: new Set(["e-btc"]) });
  assert.equal(match, null);
});

// ─── Sniper ──────────────────────────────────────────────────────────────────

test("sniper fires DOWN on a bearish btc15m (old gate score ≥ 0.56 never could)", () => {
  const t = [{ event: btcEvent(), market: btcMarket(0.5) }];
  const { fire } = sniperPlan(t, { score: 0.28, direction: "DOWN", label: "x" }, cfg);
  assert.equal(fire.length, 1);
  assert.equal(fire[0].evaluation.direction, "NO");
  assert.deepEqual(Object.keys(fire[0].evaluation.components), ["btc15m"], "sniper uses btc15m alone");
});

test("sniper holds when btc15m edge doesn't clear the fee", () => {
  const t = [{ event: btcEvent(), market: btcMarket(0.5) }];
  const { fire, skipped } = sniperPlan(t, { score: 0.54, direction: "UP", label: "x" }, cfg);
  assert.equal(fire.length, 0);
  assert.match(skipped[0], /MIN_EDGE/);
});
