// ─── Fair value: pricing Bayse crypto up/down markets ────────────────────────
//
// Pure functions only (no network, no database) so every rule here is tested.
// The network glue lives in fairValueEngine.js.
//
// WHAT THE MARKET IS. A Bayse "<asset> Up or Down" market resolves Up when the
// resolution price at the END of its window is ≥ the "price to beat" taken at
// the START of the window. Both prices are a Chainlink 60-second TWAP of the
// asset in USD (event.assetSymbolPair = "BTCUSDT_CHAINLINK_TWAP_60",
// event.resolutionSource = data.chain.link/streams/...). Bayse exposes the
// price to beat as market.marketThreshold (and event.eventThreshold, and in the
// rules text: "Opening 60-second TWAP (price to beat): $59,497.75").
//
// THE MODEL. Driftless lognormal, no jumps:
//     P(up) = Φ( ln(S/K) / (σ·√τ) ),  clamped to [P_MIN, P_MAX] = [0.01, 0.99]
//   S  live spot, in the resolution source's units (see BASIS below)
//   K  the strike (price to beat)
//   σ  annualised realised volatility from recent 1m Binance klines, floored
//      at VOL_FLOOR
//   τ  time to resolution in years (365-day crypto year), adjusted for the
//      TWAP: the settlement price is an average over the last h seconds, which
//      has less variance than a point price:
//        τ ≥ h:  τ_eff = τ − 2h/3
//        τ < h:  τ_eff = τ³ / (3h²)      (continuous at τ = h)
//
// BASIS. Spot comes from Binance (BTCUSDT…, quoted in USDT); the strike is a
// Chainlink USD TWAP. They differ by a USDT/USD + venue basis that, when this
// was written, sat at about −10 to −12 bps (Chainlink below Binance) on BTC,
// ETH and SOL alike. On a 15-minute window σ√τ is only ~25–30 bps, so an
// unadjusted basis of 11 bps moves P(up) by ~15pp. So by default
// (FV_STRIKE_MODE=basis) the basis is measured at the window start, from the
// Binance 1m kline that ends at the start (a TWAP proxy: typical price
// (O+H+L+C)/4), and spot is converted into Chainlink units:
//     S_eff = S · K_bayse / K_binance_start   ⇔   ln(S_eff/K) = ln(S/K_binance_start)
// i.e. the bet is priced as "Binance ends above where Binance started". The
// basis is assumed constant over the window. FV_STRIKE_MODE=raw uses S as-is.
//
// STRIKE SOURCING, in order: market.marketThreshold → event.eventThreshold →
// the "price to beat" in market.rules → the Binance anchor (K_binance_start)
// when Bayse exposes no strike at all (then S and K are both Binance and no
// basis adjustment is needed or possible).
//
// TIMES. Window start: the epoch-ms suffix of the slug
// ("btc-up-or-down-15m-1796168700000"), else end − window. Window length:
// event.countdownType (FIFTEEN_MINUTES, HOURLY, …) or the slug ("-15m-",
// "-1h-"). End (resolution instant): start + window; else closingDate + 60s
// floored to the minute (Bayse closes trading one minute before the end);
// else resolutionDate. Trading closes at closingDate.

export const FV_DEFAULTS = {
  VOL_FLOOR:          0.20,   // annualised
  VOL_WINDOW_MIN:     60,     // 1m klines used for σ
  P_MIN:              0.01,
  P_MAX:              0.99,
  MIN_TTE_SEC:        90,     // don't trade inside this many seconds of the end
  MAX_QUOTE_AGE_MS:   30_000, // book older than this → no trade
  STRIKE_MODE:        "basis",
  REQUIRE_BASIS:      true,   // trade only when the basis could be measured
  FULL_SIZE_EDGE:     0.10,   // edge at which a trade is sized at the user's max
  ASSETS:             ["BTC", "ETH", "SOL"],
  PAYOUT_NGN:         100,    // a winning NGN share pays ₦100
};

export const YEAR_MS = 365 * 24 * 3600 * 1000;
export const MINUTES_PER_YEAR = 365 * 24 * 60;

function num(v, fallback, { min = -Infinity, max = Infinity } = {}) {
  const n = parseFloat(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
}

function bool(v, fallback) {
  if (v == null || v === "") return fallback;
  const s = String(v).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s))  return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return fallback;
}

export function fairValueConfig(env = process.env) {
  const D = FV_DEFAULTS;
  const mode = (env.FV_STRIKE_MODE || "").trim().toLowerCase();
  const assets = (env.FV_ASSETS || "").split(",").map(s => s.trim().toUpperCase()).filter(Boolean);
  return {
    volFloor:      num(env.VOL_FLOOR,           D.VOL_FLOOR,        { min: 0, max: 5 }),
    volWindowMin:  Math.round(num(env.FV_VOL_WINDOW_MIN, D.VOL_WINDOW_MIN, { min: 5, max: 1000 })),
    pMin:          D.P_MIN,
    pMax:          D.P_MAX,
    minTteSec:     num(env.FV_MIN_TTE_SEC,      D.MIN_TTE_SEC,      { min: 0, max: 86_400 }),
    maxQuoteAgeMs: num(env.FV_MAX_QUOTE_AGE_MS, D.MAX_QUOTE_AGE_MS, { min: 0, max: 3_600_000 }),
    strikeMode:    ["basis", "raw"].includes(mode) ? mode : D.STRIKE_MODE,
    requireBasis:  bool(env.FV_REQUIRE_BASIS, D.REQUIRE_BASIS),
    fullSizeEdge:  num(env.FV_FULL_SIZE_EDGE,   D.FULL_SIZE_EDGE,   { min: 0.001, max: 1 }),
    assets:        assets.length ? assets : D.ASSETS,
    payout:        D.PAYOUT_NGN,
  };
}

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

// ─── Normal CDF ──────────────────────────────────────────────────────────────
// W. J. Cody's rational erfc approximation via the complementary error
// function (Numerical Recipes erfcc), |error| < 1.2e-7 everywhere.
export function normCdf(x) {
  if (x === Infinity)  return 1;
  if (x === -Infinity) return 0;
  if (!Number.isFinite(x)) return NaN;
  if (x === 0) return 0.5;   // exact: S == K must price at exactly 50%
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.5 * z);
  const r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 +
            t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 +
            t * (-0.82215223 + t * 0.17087277)))))))));
  // r = erfc(z); Φ(x) = 1 − erfc(x/√2)/2 for x ≥ 0
  return x >= 0 ? 1 - r / 2 : r / 2;
}

// ─── Volatility ──────────────────────────────────────────────────────────────
// Annualised realised vol from 1m closes: σ_1m = √(mean r²) of log returns
// (zero-mean: drift is ignored everywhere in this model), × √(minutes/yr).
// Returns { sigma, raw, n }: raw is the unfloored estimate (null if < 2 returns).
export function realizedVol(closes, { volFloor = FV_DEFAULTS.VOL_FLOOR } = {}) {
  const px = (closes || []).map(Number).filter(v => Number.isFinite(v) && v > 0);
  let ss = 0, n = 0;
  for (let i = 1; i < px.length; i++) {
    const r = Math.log(px[i] / px[i - 1]);
    ss += r * r; n++;
  }
  if (n < 2) return { sigma: volFloor, raw: null, n };
  const raw = Math.sqrt(ss / n) * Math.sqrt(MINUTES_PER_YEAR);
  return { sigma: Math.max(raw, volFloor), raw, n };
}

// ─── Time ────────────────────────────────────────────────────────────────────

export function yearsBetween(nowMs, endMs) {
  return (endMs - nowMs) / YEAR_MS;
}

// Variance-equivalent time left for a settlement that is a TWAP over the last
// twapSec seconds (see header). tauSec in seconds; returns seconds.
export function twapTauSec(tauSec, twapSec = 0) {
  if (!(tauSec > 0)) return 0;
  const h = twapSec > 0 ? twapSec : 0;
  if (!h) return tauSec;
  if (tauSec >= h) return tauSec - 2 * h / 3;
  return tauSec ** 3 / (3 * h * h);
}

// ─── Probability ─────────────────────────────────────────────────────────────
// P(final ≥ K) under a driftless lognormal. tauYears ≤ 0 (or σ = 0) collapses
// to the indicator S ≥ K (ties go Up, as in Bayse's rules), then clamped.
export function probUp({ spot, strike, sigma, tauYears }, { pMin = FV_DEFAULTS.P_MIN, pMax = FV_DEFAULTS.P_MAX } = {}) {
  const S = Number(spot), K = Number(strike);
  if (!(S > 0) || !(K > 0)) return null;
  const sd = sigma * Math.sqrt(Math.max(tauYears, 0));
  let p;
  if (!(sd > 0)) p = S >= K ? 1 : 0;
  else p = normCdf(Math.log(S / K) / sd);
  return clamp(p, pMin, pMax);
}

// ─── Market spec: asset, strike, times ───────────────────────────────────────

const WINDOW_BY_COUNTDOWN = {
  FIVE_MINUTES:    5 * 60_000,
  FIFTEEN_MINUTES: 15 * 60_000,
  THIRTY_MINUTES:  30 * 60_000,
  HOURLY:          60 * 60_000,
  FOUR_HOURS:      4 * 60 * 60_000,
  DAILY:           24 * 60 * 60_000,
  WEEKLY:          7 * 24 * 60 * 60_000,
};

const ASSET_RES = [
  { asset: "BTC", re: /\b(bitcoin|btc)\b/i },
  { asset: "ETH", re: /\b(ethereum|eth|ether)\b/i },
  { asset: "SOL", re: /\b(solana|sol)\b/i },
];

// Accepts ISO strings, epoch ms or epoch seconds. null when unusable.
export function parseTime(v) {
  if (v == null || v === "") return null;
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
  if (typeof v === "string" && /^\d{10,13}$/.test(v.trim())) return parseTime(Number(v.trim()));
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

export function windowMsOf(event) {
  const c = String(event?.countdownType || "").toUpperCase();
  if (WINDOW_BY_COUNTDOWN[c]) return WINDOW_BY_COUNTDOWN[c];
  const m = /-(\d+)(m|h|d)-/.exec(String(event?.slug || "").toLowerCase());
  if (m) return Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]];
  return null;
}

function slugStartMs(slug) {
  const m = /-(\d{13})$/.exec(String(slug || ""));
  return m ? Number(m[1]) : null;
}

function floorMinute(ms) { return Math.floor(ms / 60_000) * 60_000; }

export function marketTimes(event, market = {}) {
  const windowMs = windowMsOf(event);
  let startMs    = slugStartMs(event?.slug);
  const closeMs  = parseTime(market?.closingDate ?? event?.closingDate);
  let endMs = null, endSource = null;

  if (startMs != null && windowMs) { endMs = startMs + windowMs; endSource = "slug+window"; }
  else if (closeMs != null)        { endMs = floorMinute(closeMs + 60_000); endSource = "closingDate+60s"; }
  else {
    const res = parseTime(market?.resolutionDate ?? event?.resolutionDate);
    if (res != null) { endMs = res; endSource = "resolutionDate"; }
  }
  if (startMs == null && endMs != null && windowMs) startMs = endMs - windowMs;

  return { startMs, endMs, closeMs: closeMs ?? endMs, windowMs, endSource };
}

// "BTCUSDT_CHAINLINK_TWAP_60" → { symbol: "BTCUSDT", asset: "BTC", twapSec: 60 }
export function parseSymbolPair(pair) {
  const s = String(pair || "").toUpperCase();
  const m = /^([A-Z0-9]+?)(USDT|USDC|USD)(?:_|$)/.exec(s);
  if (!m) return null;
  const tw = /TWAP_(\d+)/.exec(s);
  return { asset: m[1], symbol: `${m[1]}USDT`, twapSec: tw ? Number(tw[1]) : 0 };
}

function positive(v) {
  const n = typeof v === "string" ? parseFloat(v.replace(/,/g, "")) : v;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
}

// Bayse strike, without any Binance fallback. { strike, source } or null.
export function bayseStrike(event, market) {
  const a = positive(market?.marketThreshold);
  if (a != null) return { strike: a, source: "marketThreshold" };
  const b = positive(event?.eventThreshold);
  if (b != null) return { strike: b, source: "eventThreshold" };
  const m = /price to beat\)?\s*:?\s*\$?\s*([\d,]+(?:\.\d+)?)/i.exec(String(market?.rules || ""));
  const c = m ? positive(m[1]) : null;
  if (c != null) return { strike: c, source: "rules" };
  return null;
}

const UP_LABELS   = ["UP", "YES", "HIGHER", "ABOVE"];
const DOWN_LABELS = ["DOWN", "NO", "LOWER", "BELOW"];

function sideIds(market) {
  const l1 = String(market?.outcome1Label || "").trim().toUpperCase();
  const l2 = String(market?.outcome2Label || "").trim().toUpperCase();
  if (UP_LABELS.includes(l1) && DOWN_LABELS.includes(l2)) return { up: market.outcome1Id, down: market.outcome2Id };
  if (DOWN_LABELS.includes(l1) && UP_LABELS.includes(l2)) return { up: market.outcome2Id, down: market.outcome1Id };
  return null;
}

// Is this a single-asset up/down (or "above $K at time T") market the model
// can price? Returns { ok: true, ...spec } or { ok: false, reason, marketType }.
export function fairValueSpec(event, market, cfg = fairValueConfig()) {
  const pair  = parseSymbolPair(event?.assetSymbolPair);
  let asset = pair?.asset ?? null;
  if (!asset) {
    const title = `${event?.title || ""} ${market?.title || ""}`;
    const hits  = ASSET_RES.filter(a => a.re.test(title)).map(a => a.asset);
    asset = hits.length === 1 ? hits[0] : null;
  }
  const times    = marketTimes(event, market);
  const horizon  = times.windowMs ? labelWindow(times.windowMs) : "";
  const marketType = `${asset || "UNKNOWN"}_UPDOWN${horizon ? "_" + horizon : ""}`;
  const fail = reason => ({ ok: false, reason, marketType });

  if (!asset)                          return fail("no single asset identified");
  if (!cfg.assets.includes(asset))     return fail(`${asset} not in FV_ASSETS`);
  const ids = sideIds(market);
  if (!ids || ids.up == null || ids.down == null || String(ids.up) === String(ids.down)) {
    return fail("outcomes are not a clean Up/Down (or Yes/No) pair");
  }
  if (!times.windowMs && !event?.countdownType) return fail("not a recurring up/down window (no countdownType)");
  if (times.endMs == null)            return fail("no resolution time");

  const bs = bayseStrike(event, market);
  return {
    ok: true,
    asset,
    symbol:     pair?.symbol || `${asset}USDT`,
    twapSec:    pair?.twapSec ?? 0,
    marketType,
    engine:     String(market?.engine || event?.engine || "").toUpperCase() || null,
    bayseStrike: bs?.strike ?? null,
    bayseStrikeSource: bs?.source ?? null,
    upOutcomeId:   String(ids.up),
    downOutcomeId: String(ids.down),
    feeRate:    feeRateOf(market),
    minOrder:   positive(market?.minimumOrderAmount) ?? 100,
    ...times,
  };
}

function labelWindow(ms) {
  if (ms % 86_400_000 === 0) return `${ms / 86_400_000}D`;
  if (ms % 3_600_000 === 0)  return `${ms / 3_600_000}H`;
  return `${Math.round(ms / 60_000)}M`;
}

// market.feePercentage is in percent (10 → 0.10). null when absent.
export function feeRateOf(market) {
  const f = parseFloat(market?.feePercentage);
  return Number.isFinite(f) && f >= 0 && f < 100 ? f / 100 : null;
}

// ─── Strike / spot resolution with the Binance anchor ────────────────────────
//
// anchor: Binance TWAP-proxy at window start (typical price of the 1m kline
// ending at start), or null. Returns the numbers the model uses, plus what was
// done, for logging.
export function resolvePricing(spec, spot, anchor, cfg = fairValueConfig()) {
  const S = positive(spot);
  if (S == null) return { ok: false, reason: "no spot price" };
  const A = positive(anchor);
  const K = spec.bayseStrike;

  if (K == null) {
    if (A == null) return { ok: false, reason: "no strike: Bayse exposes none and no Binance price at window start" };
    return { ok: true, strike: A, strikeSource: "binance_start", spotEff: S, basisBps: null, basisKnown: true };
  }
  const basisBps = A != null ? 1e4 * Math.log(K / A) : null;
  if (cfg.strikeMode === "raw") {
    return { ok: true, strike: K, strikeSource: spec.bayseStrikeSource, spotEff: S, basisBps, basisKnown: false };
  }
  if (A == null) {
    return { ok: true, strike: K, strikeSource: spec.bayseStrikeSource, spotEff: S, basisBps: null, basisKnown: false };
  }
  return { ok: true, strike: K, strikeSource: spec.bayseStrikeSource, spotEff: S * K / A, basisBps, basisKnown: true };
}

// Binance 1m kline → typical price (O+H+L+C)/4, a proxy for a 60s TWAP.
export function klineTypical(k) {
  if (!Array.isArray(k)) return null;
  const [o, h, l, c] = [k[1], k[2], k[3], k[4]].map(Number);
  if (![o, h, l, c].every(v => Number.isFinite(v) && v > 0)) return null;
  return (o + h + l + c) / 4;
}

// ─── Fees ────────────────────────────────────────────────────────────────────
//
// Bayse (docs.bayse.markets/concepts/fees): taker fee
//     fee = feeRate × C × P × max(1 − P, 0.5)
// on a buy, deducted from the shares received. As a fraction of stake that is
// f = feeRate·max(1−P, 0.5), and PR 4's fee-per-share in probability units is
// f·P/(1−f): edge = p − P − f·P/(1−f) > 0 ⇔ EV after fees > 0.
export function bayseFeeFraction(price, feeRate) {
  return feeRate * Math.max(1 - price, 0.5);
}

export function feePerShareAt(price, feeRate) {
  const f = bayseFeeFraction(price, feeRate);
  return f < 1 ? f * price / (1 - f) : Infinity;
}

// ─── Books ───────────────────────────────────────────────────────────────────

function lvl(l) {
  const price = Number(l?.price), size = Number(l?.quantity);
  return Number.isFinite(price) && price > 0 && price < 1 && Number.isFinite(size) && size > 0
    ? { price, size } : null;
}

// Bayse /v1/pm/books entry → { bids, asks (best first), ts, lastTradedPrice }.
// `total` is ignored: live responses showed it cumulative and currency-scaled,
// unlike the docs; price × quantity is unambiguous.
export function normalizeBook(raw, depth = 3) {
  if (!raw) return null;
  const asks = (raw.asks || []).map(lvl).filter(Boolean).sort((a, b) => a.price - b.price).slice(0, depth);
  const bids = (raw.bids || []).map(lvl).filter(Boolean).sort((a, b) => b.price - a.price).slice(0, depth);
  return {
    asks, bids,
    tsMs: parseTime(raw.timestamp),
    lastTradedPrice: Number.isFinite(Number(raw.lastTradedPrice)) ? Number(raw.lastTradedPrice) : null,
  };
}

// ─── Decision ────────────────────────────────────────────────────────────────
//
// inputs: { spec, spot, anchor, sigma, sigmaRaw, volN, books: {up, down} (normalised
//           or null), nowMs }
// stratCfg: PR 4's strategyConfig (minEdge, feePct).
// Returns a record that is both the log row and, when decision === "trade",
// the strategy evaluation the executor consumes.
export function decideFairValue(inp, cfg = fairValueConfig(), stratCfg = { minEdge: 0.02, feePct: 0.05 }) {
  const { spec, nowMs } = inp;
  const tteSec = (spec.endMs - nowMs) / 1000;
  const rec = {
    model: "fairvalue",
    marketType: spec.marketType, asset: spec.asset, engine: spec.engine,
    startMs: spec.startMs, endMs: spec.endMs, tteSec,
    spot: inp.spot ?? null, anchor: inp.anchor ?? null,
    sigma: inp.sigma ?? null, sigmaRaw: inp.sigmaRaw ?? null, volN: inp.volN ?? null,
    upOutcomeId: spec.upOutcomeId, downOutcomeId: spec.downOutcomeId,
    feeRate: spec.feeRate, decision: "skip", reason: null,
    pUp: null, pUpRaw: null, strike: null, strikeSource: null, basisBps: null,
    edgeUp: null, edgeDown: null, complementCost: null, arb: false,
    up: topOf(inp.books?.up), down: topOf(inp.books?.down),
    bookTsMs: null, quoteAgeMs: null,
  };
  const skip = reason => ({ ...rec, decision: "skip", reason });

  // Price the market whatever happens next, so calibration has every tick.
  const pr = resolvePricing(spec, inp.spot, inp.anchor, cfg);
  if (!pr.ok) return skip(pr.reason);
  Object.assign(rec, { strike: pr.strike, strikeSource: pr.strikeSource, basisBps: pr.basisBps });

  const tauSec = twapTauSec(Math.max(tteSec, 0), spec.twapSec);
  const tauY   = tauSec * 1000 / YEAR_MS;
  rec.pUp    = probUp({ spot: pr.spotEff, strike: pr.strike, sigma: inp.sigma, tauYears: tauY }, cfg);
  rec.pUpRaw = probUp({ spot: inp.spot,   strike: pr.strike, sigma: inp.sigma, tauYears: tauY }, cfg);

  // Edges and complement, whenever there is a book.
  const feeRate = spec.feeRate ?? null;
  const fps = price => feeRate != null ? feePerShareAt(price, feeRate)
                                       : stratCfg.feePct * price / (1 - stratCfg.feePct);
  rec.feeSource = feeRate != null ? "market_feePercentage" : "FEE_PCT";
  const sides = [];
  if (rec.up.ask != null) {
    rec.edgeUp = rec.pUp - rec.up.ask - fps(rec.up.ask);
    sides.push({ direction: "YES", outcomeId: spec.upOutcomeId, p: rec.pUp, top: rec.up, edge: rec.edgeUp, fps: fps(rec.up.ask) });
  }
  if (rec.down.ask != null) {
    rec.edgeDown = (1 - rec.pUp) - rec.down.ask - fps(rec.down.ask);
    sides.push({ direction: "NO", outcomeId: spec.downOutcomeId, p: 1 - rec.pUp, top: rec.down, edge: rec.edgeDown, fps: fps(rec.down.ask) });
  }
  if (rec.up.ask != null && rec.down.ask != null) {
    rec.complementCost = rec.up.ask + rec.down.ask + fps(rec.up.ask) + fps(rec.down.ask);
    rec.arb = rec.complementCost < 1;
  }
  const ts = [inp.books?.up?.tsMs, inp.books?.down?.tsMs].filter(Number.isFinite);
  if (ts.length) {
    rec.bookTsMs   = Math.min(...ts);
    rec.quoteAgeMs = Math.max(0, nowMs - rec.bookTsMs);
  }

  // Gates, cheapest reason first.
  if (spec.engine === "AMM")                    return skip("AMM market: no order book, not traded (priced for calibration)");
  if (spec.startMs != null && nowMs < spec.startMs) return skip("window not started");
  if (spec.closeMs != null && nowMs >= spec.closeMs) return skip("trading closed");
  if (tteSec < cfg.minTteSec)                   return skip(`under FV_MIN_TTE_SEC (${cfg.minTteSec}s) to expiry`);
  if (!pr.basisKnown && cfg.strikeMode === "basis" && cfg.requireBasis) {
    return skip("basis unknown (no Binance price at window start); not trading on an unadjusted strike");
  }
  if (!sides.length)                            return skip("no asks on either outcome");
  if (rec.quoteAgeMs != null && rec.quoteAgeMs > cfg.maxQuoteAgeMs) return skip(`book stale (${Math.round(rec.quoteAgeMs / 1000)}s)`);

  sides.sort((a, b) => b.edge - a.edge);
  const best = sides[0];
  Object.assign(rec, { side: best.direction, edge: best.edge });

  if (!(best.edge > stratCfg.minEdge)) {
    return {
      ...rec, decision: "no_edge",
      reason: `best edge ${best.edge.toFixed(3)} on ${best.direction} ≤ MIN_EDGE ${stratCfg.minEdge}` +
              (rec.arb ? " (complement arb logged)" : ""),
    };
  }

  // The strategy evaluation shape the executor expects (see strategy.js), plus
  // what the paper fill simulation needs.
  return {
    ...rec,
    decision: "trade",
    reason: `edge ${best.edge.toFixed(3)} on ${best.direction}` + (rec.arb ? " (complement arb also present)" : ""),
    ok: true,
    direction:   best.direction,
    outcomeId:   best.outcomeId,
    modelProb:   best.p,
    price:       best.top.ask,
    askSize:     best.top.askSize,
    feePerShare: best.fps,
    conviction:  fvConviction(best.edge, stratCfg.minEdge, cfg.fullSizeEdge),
    payout:      cfg.payout,
    minOrder:    spec.minOrder,
    signalSource: "fairvalue",
  };
}

function topOf(book) {
  const a = book?.asks?.[0], b = book?.bids?.[0];
  return {
    ask: a?.price ?? null, askSize: a?.size ?? null,
    bid: b?.price ?? null, bidSize: b?.size ?? null,
    asks: book?.asks ?? [], bids: book?.bids ?? [],
  };
}

// Maps edge to the [0.5, 1] "conviction" executor.sizeTrade scales on: half
// the user's max at MIN_EDGE, full at FV_FULL_SIZE_EDGE.
export function fvConviction(edge, minEdge, fullSizeEdge) {
  const span = Math.max(fullSizeEdge - minEdge, 1e-9);
  return 0.5 + 0.5 * clamp((edge - minEdge) / span, 0, 1);
}

// ─── Paper fill, capped at the top of the book ───────────────────────────────
//
// stake ₦, ask price P, askSize Q shares (gross, as the book shows), payout
// ₦ per winning share. Fills at P only, never walks the book: what's at the top
// is what's assumed fillable. Fee per Bayse's formula, deducted from shares.
export function simulateTopOfBookFill({ stake, ask, askSize, feeRate, feePct = 0.05, payout = 100, minOrder = 100 }) {
  const P = Number(ask), Q = Number(askSize), A = Number(stake);
  if (!(P > 0 && P < 1) || !(Q > 0) || !(A > 0)) {
    return { ok: false, reason: "no fillable ask", requested: A || 0, filled: 0, shortfall: A || 0 };
  }
  const f        = feeRate != null ? bayseFeeFraction(P, feeRate) : feePct;
  const gross    = A / (P * payout);
  const shares   = Math.min(gross, Q);
  const filled   = round2(shares * P * payout);
  const shortfall = round2(Math.max(0, A - filled));
  if (filled < minOrder) {
    return { ok: false, reason: `top of book holds ₦${filled.toFixed(2)} < minimum order ₦${minOrder}`,
             requested: A, filled: 0, shortfall: A };
  }
  const feeAmt   = round2(f * filled);
  const netShares = shares * (1 - f);
  return {
    ok: true,
    requested: A, filled, shortfall,
    price: P,
    quantity: round6(netShares),
    fee: feeAmt,
    feePerShare: f < 1 ? f * P / (1 - f) : Infinity,
    payout,
    capped: shares < gross,
  };
}

function round2(n) { return Math.round(n * 100) / 100; }
function round6(n) { return Math.round(n * 1e6) / 1e6; }
