// ─── Strategy: which markets a signal may touch, and what counts as edge ──────
//
// Pure functions only (no network, no database) so every rule here is tested.
//
// 1. APPLICABILITY. A signal is only used on a market it can actually predict.
//    • BTC / ETH / SOL momentum (Binance 1h + 24h) → only "<asset> up or down"
//      markets for that same asset.
//    • BTC 15m (RSI + 5-candle momentum)          → only Bitcoin up-or-down.
//    • RSS sentiment (keyword count, mostly crypto feeds) → only crypto
//      up-or-down markets, as a small mood term. It has no mapping to which
//      team wins a match or who wins an election, so it never touches those.
//    • Market "pressure" (average YES price of open Bayse crypto markets) is
//      never used: it predicts a market from that market's own prices, which
//      is circular. It is still computed, logged and recorded.
//    Anything else (sports, politics, entertainment, finance, crypto markets
//    that aren't a plain up/down on one asset, titles naming two assets) is
//    skipped with a logged reason. Nothing in the signal set predicts them.
//
// 2. MODEL PROBABILITY. For a market that passes, the applicable component
//    scores (each in [0,1], 0.5 = neutral, >0.5 = bullish) are averaged with
//    COMPONENT_WEIGHTS renormalised over the components that apply:
//        c = Σ wᵢ·sᵢ / Σ wᵢ
//    and mapped to a probability that the UP outcome wins with one explicit,
//    linear calibration:
//        p_up = clamp(0.5 + MODEL_SLOPE · (c − 0.5), P_FLOOR, P_CEIL)
//    MODEL_SLOPE = 1 takes the composite at face value. Nobody has measured it
//    yet: the Phase 0 backtest found the BTC 15m signal at chance, i.e. a true
//    slope near 0. Paper trades record p and the result so the slope can be
//    fitted (hit-rate vs. model_prob in /edge). p_down = 1 − p_up.
//
// 3. EDGE. Buying one outcome at share price P with fee F:
//        edge = p − P − fee_per_share
//    where fee_per_share is the fee expressed in the same units as P (a
//    probability, i.e. ₦ per ₦1 of payout). edge > 0 is exactly "expected
//    value after fees is positive": shares = (stake − fee)/P, so
//        EV/stake = p·(1 − f)/P − 1 > 0  ⇔  p > P + f·P/(1 − f)
//    with f = fee/stake, and f·P/(1 − f) = fee/(shares·payout) = fee_per_share.
//    • Paper: the fee and price come from the Bayse quote.
//    • Otherwise (pre-quote screening, live): fee_per_share = FEE_PCT·P/(1−FEE_PCT),
//      FEE_PCT being the fee as a fraction of stake (default 0.05; Bayse's own
//      formula gives ≈ 4.8–5% near 50¢).
//    A trade fires only when edge > MIN_EDGE (default 0.02).
//
// 4. TWO-SIDED. Both outcomes are priced and the one with the larger edge is
//    taken, so a bearish model buys DOWN/NO. Conviction for the user's
//    threshold and for sizing is the mirrored score 0.5 + |c − 0.5|, so a
//    0.30 composite is as strong as a 0.70 one.

import { resolveOutcomeId } from "../bayse/client.js";

export const STRATEGY_DEFAULTS = {
  MIN_EDGE:    0.02,
  FEE_PCT:     0.05,
  MODEL_SLOPE: 1.0,
  P_FLOOR:     0.05,
  P_CEIL:      0.95,
};

// Same relative weights as the old global composite (crypto 0.35, btc15m 0.30,
// sentiment 0.15). Pressure's 0.20 is dropped, see above.
export const COMPONENT_WEIGHTS = {
  momentum:  0.35,
  btc15m:    0.30,
  sentiment: 0.15,
};

const ASSETS = [
  { asset: "BTC", re: /\b(bitcoin|btc)\b/i },
  { asset: "ETH", re: /\b(ethereum|eth|ether)\b/i },
  { asset: "SOL", re: /\b(solana|sol)\b/i },
];

function num(v, fallback, { min = -Infinity, max = Infinity } = {}) {
  const n = parseFloat(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
}

export function strategyConfig(env = process.env) {
  const D = STRATEGY_DEFAULTS;
  return {
    minEdge:    num(env.MIN_EDGE,    D.MIN_EDGE,    { min: 0, max: 0.5 }),
    feePct:     num(env.FEE_PCT,     D.FEE_PCT,     { min: 0, max: 0.5 }),
    modelSlope: num(env.MODEL_SLOPE, D.MODEL_SLOPE, { min: 0, max: 2 }),
    pFloor:     D.P_FLOOR,
    pCeil:      D.P_CEIL,
  };
}

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

function flag(v, fallback) {
  const s = String(v ?? "").trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s))  return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return fallback;
}

// PR 5: crypto up/down markets are priced by the fair-value model
// (fairValue.js). The PR 4 signal composite (this file's evaluateMarket, the
// engine's findMarket path and the BTC sniper) runs only with
// LEGACY_COMPOSITE=on. Off by default.
export function legacyCompositeEnabled(env = process.env) {
  return flag(env.LEGACY_COMPOSITE, false);
}

// Fair-value engine on unless FAIR_VALUE=off.
export function fairValueEnabled(env = process.env) {
  return flag(env.FAIR_VALUE, true);
}

// ─── Market classification ───────────────────────────────────────────────────

function horizonOf(title) {
  const t = title.toLowerCase();
  const m = /(\d+)\s*(?:-\s*)?(min|mins|minute|minutes|m)\b/.exec(t);
  if (m) return `${m[1]}M`;
  if (/\b(1h|hourly|hour|60 ?min)\b/.test(t)) return "1H";
  if (/\b(daily|today|24h|day)\b/.test(t))  return "1D";
  return "";
}

function isUpDown(event, market) {
  const title = `${event?.title || ""} ${market?.title || market?.question || ""}`.toLowerCase();
  if (/\bup\s+or\s+down\b/.test(title)) return true;
  const l1 = (market?.outcome1Label || "").trim().toUpperCase();
  const l2 = (market?.outcome2Label || "").trim().toUpperCase();
  const pair = new Set([l1, l2]);
  return pair.has("UP") && pair.has("DOWN");
}

// { asset, kind, type }  type is the grouping key stored on each trade, e.g.
// "BTC_UPDOWN_15M", "ETH_UPDOWN", "crypto:other", "sports:other".
export function classifyMarket(event, market) {
  const title  = `${event?.title || ""} ${market?.title || ""}`;
  const hits   = ASSETS.filter(a => a.re.test(title)).map(a => a.asset);
  const asset  = hits.length === 1 ? hits[0] : null;
  const updown = isUpDown(event, market);
  const cat    = (event?._category || event?.category || "unknown").toLowerCase();

  if (asset && updown) {
    const h = horizonOf(title);
    return { asset, kind: "updown", type: `${asset}_UPDOWN${h ? "_" + h : ""}` };
  }
  return {
    asset, kind: "other", type: `${cat}:other`,
    multiAsset: hits.length > 1,
  };
}

// ─── Applicable components ───────────────────────────────────────────────────

// Returns { components: { name: { score, weight, label } }, reason }.
// reason is set (and components empty) when nothing applies.
// `only` limits the candidate components (the sniper uses ["btc15m"]).
export function applicableComponents(cls, signals, { only = null } = {}) {
  if (cls.kind !== "updown") {
    const why = cls.multiAsset
      ? "title names more than one asset"
      : cls.asset
        ? `${cls.asset} market is not a plain up/down; no signal maps to its outcome`
        : "no signal predicts this market type (signals cover BTC/ETH/SOL up/down only)";
    return { components: {}, reason: why };
  }

  const want = name => !only || only.includes(name);
  const out  = {};

  const mom = signals?.crypto?.perAsset?.[cls.asset];
  if (want("momentum") && mom && Number.isFinite(mom.score)) {
    out.momentum = { score: mom.score, weight: COMPONENT_WEIGHTS.momentum, label: mom.label || `${cls.asset} momentum` };
  }
  if (want("btc15m") && cls.asset === "BTC" && Number.isFinite(signals?.btc15m?.score)) {
    out.btc15m = { score: signals.btc15m.score, weight: COMPONENT_WEIGHTS.btc15m, label: signals.btc15m.label };
  }
  const sent = signals?.sentiment;
  if (want("sentiment") && Number.isFinite(sent?.score) && !["No feeds", "error"].includes(sent.label)) {
    out.sentiment = { score: sent.score, weight: COMPONENT_WEIGHTS.sentiment, label: sent.label };
  }

  if (!Object.keys(out).length) {
    return { components: {}, reason: `no usable ${cls.asset} signal this tick` };
  }
  return { components: out, reason: null };
}

export function compositeFor(components) {
  let ws = 0, s = 0;
  for (const c of Object.values(components)) { ws += c.weight; s += c.weight * c.score; }
  return ws > 0 ? s / ws : 0.5;
}

export function modelProbUp(composite, cfg = strategyConfig()) {
  return clamp(0.5 + cfg.modelSlope * (composite - 0.5), cfg.pFloor, cfg.pCeil);
}

export function conviction(composite) {
  return 0.5 + Math.abs(composite - 0.5);
}

// ─── Fees and edge ───────────────────────────────────────────────────────────

// Fee per share in probability units, from a Bayse quote. null if unusable.
export function quoteFeePerShare(quote) {
  const fee = parseFloat(quote?.fee);
  const qty = parseFloat(quote?.quantity);
  const pay = parseFloat(quote?.currencyBaseMultiplier) || 100;
  if (!Number.isFinite(fee) || fee < 0 || !Number.isFinite(qty) || qty <= 0) return null;
  return fee / (qty * pay);
}

// Fee per share when only FEE_PCT (fee as a fraction of stake) is known.
export function defaultFeePerShare(price, feePct) {
  if (!(feePct < 1)) return Infinity;
  return feePct * price / (1 - feePct);
}

export function computeEdge(p, price, feePerShare) {
  return p - price - feePerShare;
}

function priceOf(v) {
  const p = typeof v === "string" ? parseFloat(v) : v;
  return typeof p === "number" && Number.isFinite(p) && p > 0 && p < 1 ? p : null;
}

// Displayed price for each side, matched to the outcome resolveOutcomeId buys.
export function sidePrices(market) {
  const p1 = priceOf(market?.outcome1Price);
  const p2 = priceOf(market?.outcome2Price) ?? (p1 != null ? 1 - p1 : null);
  const priceFor = id => {
    if (id == null) return null;
    if (String(id) === String(market.outcome1Id)) return p1;
    if (String(id) === String(market.outcome2Id)) return p2;
    return null;
  };
  const up   = resolveOutcomeId(market, "YES");
  const down = resolveOutcomeId(market, "NO");
  return {
    YES: { ...up,   price: priceFor(up.outcomeId) },
    NO:  { ...down, price: priceFor(down.outcomeId) },
  };
}

// ─── Market evaluation ───────────────────────────────────────────────────────
//
// Returns either
//   { ok: false, reason, marketType }
// or
//   { ok: true, direction: "YES"|"NO", modelProb, pUp, price, feePerShare,
//     feeSource: "default", edge, composite, conviction, marketType, components }
// where modelProb / price / edge are for the side to buy.
export function evaluateMarket(event, market, signals, cfg = strategyConfig(), opts = {}) {
  const cls = classifyMarket(event, market);
  const { components, reason } = applicableComponents(cls, signals, opts);
  if (reason) return { ok: false, reason, marketType: cls.type };

  const composite = compositeFor(components);
  const pUp       = modelProbUp(composite, cfg);
  const prices    = sidePrices(market);

  if (prices.YES.outcomeId == null || prices.NO.outcomeId == null
      || String(prices.YES.outcomeId) === String(prices.NO.outcomeId)) {
    return { ok: false, reason: "can't tell which outcome is up and which is down", marketType: cls.type };
  }

  const sides = ["YES", "NO"].map(dir => {
    const price = prices[dir].price;
    if (price == null) return null;
    const p   = dir === "YES" ? pUp : 1 - pUp;
    const fps = defaultFeePerShare(price, cfg.feePct);
    return { direction: dir, modelProb: p, price, feePerShare: fps, edge: computeEdge(p, price, fps) };
  }).filter(Boolean);

  if (!sides.length) return { ok: false, reason: "market has no usable price", marketType: cls.type };

  sides.sort((a, b) => b.edge - a.edge);
  const best = sides[0];
  const base = {
    marketType: cls.type, composite, pUp, conviction: conviction(composite), components,
    ...best, feeSource: "default",
  };

  if (!(best.edge > cfg.minEdge)) {
    return {
      ...base, ok: false,
      reason: `edge ${best.edge.toFixed(3)} on ${best.direction} ≤ MIN_EDGE ${cfg.minEdge} ` +
              `(p=${best.modelProb.toFixed(3)} price=${best.price.toFixed(3)} fee=${best.feePerShare.toFixed(3)})`,
    };
  }
  return { ...base, ok: true };
}

// The compact record stored with each trade (signal_components JSONB).
export function componentRecord(evaluation, signals) {
  const used = {};
  for (const [k, c] of Object.entries(evaluation?.components || {})) {
    used[k] = { score: round4(c.score), weight: c.weight, label: c.label };
  }
  const raw = {};
  for (const k of ["crypto", "btc15m", "sentiment", "pressure"]) {
    const s = signals?.[k];
    if (s && Number.isFinite(s.score)) raw[k] = { score: round4(s.score), direction: s.direction ?? null };
  }
  return {
    used,
    raw,
    composite: round4(evaluation?.composite),
    p_up:      round4(evaluation?.pUp),
  };
}

function round4(n) {
  return Number.isFinite(n) ? Math.round(n * 1e4) / 1e4 : null;
}
