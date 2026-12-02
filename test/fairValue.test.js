import { test } from "node:test";
import assert   from "node:assert/strict";

const F = await import("../src/engine/fairValue.js");
const { defaultFeePerShare } = await import("../src/engine/strategy.js");

const cfg  = F.fairValueConfig({});
const scfg = { minEdge: 0.02, feePct: 0.05 };
const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} ≉ ${b}`);

// A live-shaped Bayse 15m event (field names and values from a public
// GET /v1/pm/events?category=crypto response).
const START = Date.UTC(2026, 11, 1, 23, 45);
const END   = START + 15 * 60_000;
const event15 = (o = {}, m = {}) => ({
  id: "e1", title: "Bitcoin Up or Down - 15 minutes?", engine: "CLOB",
  assetSymbolPair: "BTCUSDT_CHAINLINK_TWAP_60", countdownType: "FIFTEEN_MINUTES",
  slug: `btc-up-or-down-15m-${START}`,
  closingDate: new Date(END - 60_000).toISOString(),
  resolutionDate: new Date(END + 60_000).toISOString(),
  eventThreshold: 59497.75,
  markets: [{
    id: "m1", status: "open", feePercentage: 10, marketThreshold: 59497.75,
    outcome1Id: "up", outcome1Label: "Up", outcome1Price: 0.5,
    outcome2Id: "down", outcome2Label: "Down", outcome2Price: 0.5,
    minimumOrderAmount: 100,
    rules: "… Opening 60-second TWAP (price to beat): $59,497.75", ...m,
  }],
  ...o,
});
const spec15 = (o, m) => { const e = event15(o, m); return F.fairValueSpec(e, e.markets[0], cfg); };

// ─── Φ ───────────────────────────────────────────────────────────────────────

test("normCdf matches known values and symmetry", () => {
  close(F.normCdf(0), 0.5, 1e-7);
  close(F.normCdf(1), 0.8413447, 2e-7);
  close(F.normCdf(-1.959964), 0.025, 2e-7);
  close(F.normCdf(3), 0.9986501, 2e-7);
  for (const x of [0.1, 0.7, 2.2, 4]) close(F.normCdf(x) + F.normCdf(-x), 1, 1e-9);
  assert.equal(F.normCdf(Infinity), 1);
  assert.equal(F.normCdf(-Infinity), 0);
  assert.ok(Number.isNaN(F.normCdf(NaN)));
});

// ─── Volatility ──────────────────────────────────────────────────────────────

test("realizedVol annualises 1m log returns over a 365-day year", () => {
  // Alternating ±0.1% moves: σ_1m = 0.001 → σ = 0.001·√525600 ≈ 0.725
  const closes = [100];
  for (let i = 0; i < 60; i++) closes.push(closes.at(-1) * Math.exp(i % 2 ? -0.001 : 0.001));
  const v = F.realizedVol(closes, { volFloor: 0 });
  close(v.raw, 0.001 * Math.sqrt(525600), 1e-9);
  assert.equal(v.n, 60);
  assert.equal(F.MINUTES_PER_YEAR, 525600);
});

test("realizedVol floors at VOL_FLOOR and handles flat / short / bad input", () => {
  const flat = F.realizedVol(Array(30).fill(100), { volFloor: 0.2 });
  assert.equal(flat.sigma, 0.2);
  assert.equal(flat.raw, 0);
  const short = F.realizedVol([100, 101], { volFloor: 0.25 });
  assert.equal(short.sigma, 0.25);
  assert.equal(short.raw, null);
  const junk = F.realizedVol([100, "x", -1, null, 100.1, 100.2], { volFloor: 0.3 });
  assert.equal(junk.n, 2);
  assert.ok(junk.sigma >= 0.3);
});

test("config: VOL_FLOOR and friends from env, nonsense falls back", () => {
  const c = F.fairValueConfig({ VOL_FLOOR: "0.35", FV_STRIKE_MODE: "RAW", FV_ASSETS: "btc, eth", FV_REQUIRE_BASIS: "off" });
  assert.equal(c.volFloor, 0.35);
  assert.equal(c.strikeMode, "raw");
  assert.deepEqual(c.assets, ["BTC", "ETH"]);
  assert.equal(c.requireBasis, false);
  const bad = F.fairValueConfig({ VOL_FLOOR: "-1", FV_STRIKE_MODE: "magic", FV_MIN_TTE_SEC: "abc" });
  assert.equal(bad.volFloor, 0.2);
  assert.equal(bad.strikeMode, "basis");
  assert.equal(bad.minTteSec, 90);
});

// ─── τ ───────────────────────────────────────────────────────────────────────

test("τ in years, and the TWAP variance adjustment is continuous", () => {
  close(F.yearsBetween(0, F.YEAR_MS), 1, 1e-12);
  close(F.yearsBetween(0, 15 * 60_000), 15 / 525600, 1e-15);
  assert.equal(F.twapTauSec(900, 0), 900);
  assert.equal(F.twapTauSec(900, 60), 860);
  close(F.twapTauSec(60, 60), 20, 1e-9);
  close(F.twapTauSec(60 - 1e-9, 60), 20, 1e-6);
  close(F.twapTauSec(30, 60), 30 ** 3 / (3 * 3600), 1e-9);
  assert.equal(F.twapTauSec(0, 60), 0);
  assert.equal(F.twapTauSec(-5, 60), 0);
});

// ─── P(up) ───────────────────────────────────────────────────────────────────

test("probUp: S == K is 0.5; direction; matches Φ(ln(S/K)/(σ√τ))", () => {
  assert.equal(F.probUp({ spot: 100, strike: 100, sigma: 0.5, tauYears: 0.001 }), 0.5);
  const tau = 10 / 525600, sigma = 0.5;
  const p = F.probUp({ spot: 100.1, strike: 100, sigma, tauYears: tau });
  close(p, F.normCdf(Math.log(1.001) / (sigma * Math.sqrt(tau))), 1e-12);
  assert.ok(p > 0.5);
  assert.ok(F.probUp({ spot: 99.9, strike: 100, sigma, tauYears: tau }) < 0.5);
  // more vol or more time → closer to 0.5
  assert.ok(F.probUp({ spot: 100.1, strike: 100, sigma: 1, tauYears: tau }) < p);
  assert.ok(F.probUp({ spot: 100.1, strike: 100, sigma, tauYears: tau * 4 }) < p);
});

test("probUp clamps to [0.01, 0.99]; τ ≤ 0 and σ = 0 collapse to the indicator", () => {
  assert.equal(F.probUp({ spot: 110, strike: 100, sigma: 0.5, tauYears: 1e-6 }), 0.99);
  assert.equal(F.probUp({ spot: 90,  strike: 100, sigma: 0.5, tauYears: 1e-6 }), 0.01);
  assert.equal(F.probUp({ spot: 100, strike: 100, sigma: 0.5, tauYears: 0 }), 0.99, "tie at expiry goes Up");
  assert.equal(F.probUp({ spot: 99.99, strike: 100, sigma: 0.5, tauYears: -1 }), 0.01);
  assert.equal(F.probUp({ spot: 101, strike: 100, sigma: 0, tauYears: 0.01 }), 0.99);
  assert.equal(F.probUp({ spot: 0, strike: 100, sigma: 0.5, tauYears: 0.01 }), null);
  assert.equal(F.probUp({ spot: 100, strike: null, sigma: 0.5, tauYears: 0.01 }), null);
});

test("near expiry the probability sharpens monotonically", () => {
  const ps = [600, 120, 30, 5].map(s => F.probUp({ spot: 100.02, strike: 100, sigma: 0.5, tauYears: s / 31536000 }));
  for (let i = 1; i < ps.length; i++) assert.ok(ps[i] > ps[i - 1], ps.join(","));
});

// ─── Market spec: strike and times ───────────────────────────────────────────

test("spec reads asset, strike, outcomes, fee and times from a live-shaped event", () => {
  const s = spec15();
  assert.equal(s.ok, true);
  assert.equal(s.asset, "BTC");
  assert.equal(s.symbol, "BTCUSDT");
  assert.equal(s.twapSec, 60);
  assert.equal(s.marketType, "BTC_UPDOWN_15M");
  assert.equal(s.bayseStrike, 59497.75);
  assert.equal(s.bayseStrikeSource, "marketThreshold");
  assert.equal(s.upOutcomeId, "up");
  assert.equal(s.downOutcomeId, "down");
  assert.equal(s.feeRate, 0.10);
  assert.equal(s.startMs, START);
  assert.equal(s.endMs, END);
  assert.equal(s.closeMs, END - 60_000);
  assert.equal(s.endSource, "slug+window");
});

test("strike falls back marketThreshold → eventThreshold → rules → none", () => {
  assert.equal(spec15({}, { marketThreshold: null }).bayseStrikeSource, "eventThreshold");
  const r = spec15({ eventThreshold: 0 }, { marketThreshold: 0 });
  assert.equal(r.bayseStrikeSource, "rules");
  assert.equal(r.bayseStrike, 59497.75);
  const none = spec15({ eventThreshold: null }, { marketThreshold: null, rules: "no number" });
  assert.equal(none.ok, true);
  assert.equal(none.bayseStrike, null);
});

test("times without a slug timestamp: closingDate + 60s floored, start = end − window", () => {
  const hourlyEnd = Date.UTC(2026, 11, 2, 0, 0);
  const e = event15({
    slug: "eth-up-or-down-1h-december-1-2026-11pm-gmt", countdownType: "HOURLY",
    assetSymbolPair: "ETHUSDT_CHAINLINK_TWAP_60", engine: "AMM",
    title: "Will Ethereum be above $1,661.6937 by 12:00 AM GMT?",
    closingDate: new Date(hourlyEnd - 1000).toISOString(),
  }, { outcome1Label: "Yes", outcome2Label: "No" });
  const s = F.fairValueSpec(e, e.markets[0], cfg);
  assert.equal(s.ok, true);
  assert.equal(s.marketType, "ETH_UPDOWN_1H");
  assert.equal(s.endMs, hourlyEnd);
  assert.equal(s.startMs, hourlyEnd - 3_600_000);
  assert.equal(s.endSource, "closingDate+60s");
  assert.equal(s.upOutcomeId, "up", "Yes = above = Up");
});

test("parseTime accepts ISO, epoch ms and epoch seconds", () => {
  assert.equal(F.parseTime("2026-12-01T23:45:00Z"), START);
  assert.equal(F.parseTime(START), START);
  assert.equal(F.parseTime(START / 1000), START);
  assert.equal(F.parseTime(String(START)), START);
  assert.equal(F.parseTime("garbage"), null);
  assert.equal(F.parseTime(null), null);
});

test("spec refuses what it can't price", () => {
  assert.match(F.fairValueSpec({ title: "Arsenal vs Chelsea" }, {}, cfg).reason, /no single asset/);
  const doge = event15({ assetSymbolPair: "DOGEUSDT_CHAINLINK_TWAP_60" });
  assert.match(F.fairValueSpec(doge, doge.markets[0], cfg).reason, /DOGE not in FV_ASSETS/);
  const multi = event15({}, { outcome1Label: "Over", outcome2Label: "Under" });
  assert.match(F.fairValueSpec(multi, multi.markets[0], cfg).reason, /Up\/Down/);
  const noCd = event15({ countdownType: "", slug: "what-price-will-bitcoin-hit" });
  assert.match(F.fairValueSpec(noCd, noCd.markets[0], cfg).reason, /countdownType/);
});

// ─── Strike / basis resolution ───────────────────────────────────────────────

test("basis mode converts Binance spot into the Chainlink strike's units", () => {
  const s = spec15();
  const anchor = 59566.42;                       // Binance TWAP proxy at start (−11.5 bps basis)
  const r = F.resolvePricing(s, 59600, anchor, cfg);
  assert.equal(r.ok, true);
  assert.equal(r.strike, 59497.75);
  assert.equal(r.basisKnown, true);
  close(r.basisBps, 1e4 * Math.log(59497.75 / anchor), 1e-9);
  close(Math.log(r.spotEff / r.strike), Math.log(59600 / anchor), 1e-12);
});

test("raw mode and missing anchor leave spot unadjusted and flag basis unknown", () => {
  const s = spec15();
  const raw = F.resolvePricing(s, 59600, 59566.42, { ...cfg, strikeMode: "raw" });
  assert.equal(raw.spotEff, 59600);
  assert.equal(raw.basisKnown, false);
  assert.ok(raw.basisBps < 0, "basis still measured for the log");
  const noA = F.resolvePricing(s, 59600, null, cfg);
  assert.equal(noA.basisKnown, false);
  assert.equal(noA.basisBps, null);
});

test("no Bayse strike → the Binance price at window start is the strike", () => {
  const s = spec15({ eventThreshold: null }, { marketThreshold: null, rules: "" });
  const r = F.resolvePricing(s, 59600, 59566.42, cfg);
  assert.equal(r.strike, 59566.42);
  assert.equal(r.strikeSource, "binance_start");
  assert.equal(r.spotEff, 59600);
  assert.equal(r.basisKnown, true);
  assert.match(F.resolvePricing(s, 59600, null, cfg).reason, /no strike/);
  assert.match(F.resolvePricing(s, null, 1, cfg).reason, /no spot/);
});

test("klineTypical is (O+H+L+C)/4 of a Binance kline", () => {
  assert.equal(F.klineTypical([0, "1", "4", "1", "2", "9"]), 2);
  assert.equal(F.klineTypical([0, "x", "1", "1", "1"]), null);
});

// ─── Fees ────────────────────────────────────────────────────────────────────

test("Bayse fee: feeRate·P·max(1−P,0.5); per-share form reuses PR 4's", () => {
  // docs table at feeRate 0.10: 7% of value at 0.30, 5% at 0.50/0.70/0.90
  close(F.bayseFeeFraction(0.30, 0.10), 0.07, 1e-12);
  close(F.bayseFeeFraction(0.50, 0.10), 0.05, 1e-12);
  close(F.bayseFeeFraction(0.90, 0.10), 0.05, 1e-12);
  for (const P of [0.1, 0.3, 0.5, 0.8]) {
    close(F.feePerShareAt(P, 0.1), defaultFeePerShare(P, F.bayseFeeFraction(P, 0.1)), 1e-15);
  }
  // edge > 0 ⇔ EV after fees > 0, with shares net of the fee
  for (const P of [0.2, 0.5, 0.7]) for (const p of [0.3, 0.55, 0.8]) {
    const f = F.bayseFeeFraction(P, 0.1);
    const ev = p * (1 - f) / P - 1;
    assert.equal(p - P - F.feePerShareAt(P, 0.1) > 0, ev > 0, `P=${P} p=${p}`);
  }
});

// ─── Books ───────────────────────────────────────────────────────────────────

const rawBook = (asks, bids, ts = new Date(START + 5 * 60_000).toISOString()) => ({
  marketId: "m1", outcomeId: "x", timestamp: ts, lastTradedPrice: 0.5,
  asks: asks.map(([price, quantity]) => ({ price, quantity, total: 999 })),
  bids: bids.map(([price, quantity]) => ({ price, quantity, total: 999 })),
});

test("normalizeBook sorts best-first, trims depth, drops junk levels", () => {
  const b = F.normalizeBook(rawBook([[0.55, 10], [0.52, 3], [0, 5], [0.6, 1]], [[0.4, 2], [0.45, 7]]), 2);
  assert.deepEqual(b.asks, [{ price: 0.52, size: 3 }, { price: 0.55, size: 10 }]);
  assert.deepEqual(b.bids, [{ price: 0.45, size: 7 }, { price: 0.4, size: 2 }]);
  assert.equal(b.tsMs, START + 5 * 60_000);
  assert.equal(F.normalizeBook(null), null);
});

// ─── Decision ────────────────────────────────────────────────────────────────

const NOW = START + 5 * 60_000;              // 10 minutes left
const inputs = (o = {}) => ({
  spec: spec15(), nowMs: NOW,
  spot: 59566.42, anchor: 59566.42,        // spot at the start: fair p = 0.5
  sigma: 0.5, sigmaRaw: 0.5, volN: 60,
  books: {
    up:   F.normalizeBook(rawBook([[0.45, 300]], [[0.43, 100]])),
    down: F.normalizeBook(rawBook([[0.57, 200]], [[0.55, 100]])),
  },
  ...o,
});

test("prices both outcomes and takes the larger positive edge (UP)", () => {
  const r = F.decideFairValue(inputs(), cfg, scfg);
  close(r.pUp, 0.5, 1e-9);
  close(r.edgeUp,   0.5 - 0.45 - F.feePerShareAt(0.45, 0.1), 1e-12);
  close(r.edgeDown, 0.5 - 0.57 - F.feePerShareAt(0.57, 0.1), 1e-12);
  assert.equal(r.decision, "trade");
  assert.equal(r.ok, true);
  assert.equal(r.direction, "YES");
  assert.equal(r.outcomeId, "up");
  assert.equal(r.price, 0.45);
  assert.equal(r.askSize, 300);
  close(r.edge, r.edgeUp, 1e-15);
  assert.equal(r.modelProb, 0.5);
  assert.equal(r.feeSource, "market_feePercentage");
  assert.ok(r.conviction >= 0.5 && r.conviction <= 1);
});

test("bearish fair value buys DOWN", () => {
  const r = F.decideFairValue(inputs({
    spot: 59566.42 * Math.exp(-0.002),
    books: {
      up:   F.normalizeBook(rawBook([[0.30, 100]], [[0.28, 50]])),
      down: F.normalizeBook(rawBook([[0.72, 100]], [[0.70, 50]])),
    },
  }), cfg, scfg);
  assert.ok(r.pUp < 0.2, `pUp ${r.pUp}`);
  assert.equal(r.decision, "trade");
  assert.equal(r.direction, "NO");
  assert.equal(r.outcomeId, "down");
  assert.equal(r.modelProb, 1 - r.pUp);
});

test("no trade when neither side clears MIN_EDGE; reason carries the numbers", () => {
  const r = F.decideFairValue(inputs({
    books: {
      up:   F.normalizeBook(rawBook([[0.50, 100]], [])),
      down: F.normalizeBook(rawBook([[0.52, 100]], [])),
    },
  }), cfg, scfg);
  assert.equal(r.decision, "no_edge");
  assert.match(r.reason, /≤ MIN_EDGE 0\.02/);
  assert.equal(r.ok, undefined);
});

test("complement arb: askUp + askDown + fees < 1 is flagged, and not otherwise", () => {
  const arb = F.decideFairValue(inputs({
    books: {
      up:   F.normalizeBook(rawBook([[0.40, 10]], [])),
      down: F.normalizeBook(rawBook([[0.45, 10]], [])),
    },
  }), cfg, scfg);
  close(arb.complementCost, 0.85 + F.feePerShareAt(0.40, 0.1) + F.feePerShareAt(0.45, 0.1), 1e-12);
  assert.ok(arb.complementCost < 1);
  assert.equal(arb.arb, true);
  assert.match(arb.reason, /arb/);

  const none = F.decideFairValue(inputs(), cfg, scfg);         // 0.45 + 0.57 + fees > 1
  assert.equal(none.arb, false);
  // just under 1 before fees is still no arb after fees
  const tight = F.decideFairValue(inputs({
    books: { up: F.normalizeBook(rawBook([[0.49, 10]], [])), down: F.normalizeBook(rawBook([[0.49, 10]], [])) },
  }), cfg, scfg);
  assert.equal(tight.arb, false);
});

test("gates: AMM, closed, near expiry, not started, stale book, no asks, unknown basis", () => {
  const amm = F.decideFairValue(inputs({ spec: { ...spec15(), engine: "AMM" } }), cfg, scfg);
  assert.match(amm.reason, /AMM/);
  assert.ok(amm.pUp != null, "AMM markets are still priced for calibration");

  assert.match(F.decideFairValue(inputs({ nowMs: END - 30_000 }), cfg, scfg).reason, /trading closed/);
  assert.match(F.decideFairValue(inputs({ nowMs: END - 80_000 }), cfg, scfg).reason, /FV_MIN_TTE_SEC/);
  assert.match(F.decideFairValue(inputs({ nowMs: START - 1000 }), cfg, scfg).reason, /not started/);

  const stale = F.decideFairValue(inputs({
    books: {
      up:   F.normalizeBook(rawBook([[0.45, 300]], [], new Date(NOW - 120_000).toISOString())),
      down: F.normalizeBook(rawBook([[0.57, 300]], [], new Date(NOW - 120_000).toISOString())),
    },
  }), cfg, scfg);
  assert.match(stale.reason, /stale/);
  assert.equal(stale.quoteAgeMs, 120_000);

  assert.match(F.decideFairValue(inputs({ books: { up: null, down: null } }), cfg, scfg).reason, /no asks/);
  assert.match(F.decideFairValue(inputs({ anchor: null }), cfg, scfg).reason, /basis unknown/);
  const permissive = F.decideFairValue(inputs({ anchor: null }), { ...cfg, requireBasis: false }, scfg);
  assert.equal(permissive.decision, "trade");
});

test("the basis adjustment changes the decision the way the data says it should", () => {
  // Spot sits 11 bps over the Bayse strike only because of the basis: in
  // Binance terms it hasn't moved since the start. Raw says "up is very
  // likely"; basis-adjusted says 50/50.
  const anchor = 59566.42, K = 59497.75;
  const inp = inputs({ spot: anchor, spec: { ...spec15(), bayseStrike: K } });
  const adj = F.decideFairValue(inp, cfg, scfg);
  const raw = F.decideFairValue(inp, { ...cfg, strikeMode: "raw" }, scfg);
  close(adj.pUp, 0.5, 1e-9);
  assert.ok(raw.pUp > 0.6, `raw ${raw.pUp}`);
  assert.equal(adj.pUpRaw, raw.pUp, "the raw p is logged alongside");
});

test("missing fee rate falls back to PR 4's FEE_PCT", () => {
  const r = F.decideFairValue(inputs({ spec: { ...spec15(), feeRate: null } }), cfg, scfg);
  assert.equal(r.feeSource, "FEE_PCT");
  close(r.edgeUp, 0.5 - 0.45 - defaultFeePerShare(0.45, 0.05), 1e-12);
});

test("fvConviction: 0.5 at MIN_EDGE, 1 at FULL_SIZE_EDGE, clamped", () => {
  assert.equal(F.fvConviction(0.02, 0.02, 0.10), 0.5);
  assert.equal(F.fvConviction(0.10, 0.02, 0.10), 1);
  assert.equal(F.fvConviction(0.5, 0.02, 0.10), 1);
  close(F.fvConviction(0.06, 0.02, 0.10), 0.75, 1e-12);
});

// ─── Depth-capped paper fill ─────────────────────────────────────────────────

test("fill within the top level: full size, fee from shares", () => {
  const f = F.simulateTopOfBookFill({ stake: 200, ask: 0.5, askSize: 100, feeRate: 0.1, payout: 100 });
  assert.equal(f.ok, true);
  assert.equal(f.filled, 200);
  assert.equal(f.shortfall, 0);
  assert.equal(f.capped, false);
  // gross 4 shares, fee 5% of value = ₦10, net 3.8 shares
  assert.equal(f.fee, 10);
  close(f.quantity, 3.8, 1e-9);
  close(f.feePerShare, F.feePerShareAt(0.5, 0.1), 1e-15);
  // P&L if won = 3.8·100 − 200 = 180
  close(f.quantity * f.payout - f.filled, 180, 1e-9);
});

test("fill capped at top-of-book size records the shortfall", () => {
  const f = F.simulateTopOfBookFill({ stake: 500, ask: 0.4, askSize: 5, feeRate: 0.1, payout: 100 });
  assert.equal(f.ok, true);
  assert.equal(f.capped, true);
  assert.equal(f.filled, 200);        // 5 shares × ₦40
  assert.equal(f.shortfall, 300);
  close(f.quantity, 5 * (1 - 0.06), 1e-9);
});

test("top of book below the minimum order is no fill", () => {
  const f = F.simulateTopOfBookFill({ stake: 500, ask: 0.02, askSize: 14.7, feeRate: 0.1, payout: 100, minOrder: 100 });
  assert.equal(f.ok, false);
  assert.match(f.reason, /minimum order/);
  assert.equal(f.shortfall, 500);
  assert.equal(F.simulateTopOfBookFill({ stake: 100, ask: null, askSize: 1 }).ok, false);
});
