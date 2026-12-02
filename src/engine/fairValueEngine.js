// ─── Fair-value engine: network glue around fairValue.js ─────────────────────
//
// Once per engine tick (leader only):
//   1. List open Bayse crypto events (public GET), keep the BTC/ETH/SOL
//      up/down markets fairValueSpec() can price.
//   2. Binance (public): spot for each symbol, the last FV_VOL_WINDOW_MIN 1m
//      klines for σ, and the 1m kline ending at each window's start (the basis
//      anchor, cached).
//   3. Bayse order books for both outcomes of every CLOB market, in NGN
//      (GET /v1/pm/books, public).
//   4. decideFairValue() for every market, and ONE fv_decisions row per market
//      per tick, traded or not.
// Settlement of logged markets (for calibration) and log retention also run
// from here. Every network/database call goes through `deps` so tests mock it.

import fetch from "node-fetch";
import { getEvents, getEventById, getBooks } from "../bayse/client.js";
import {
  insertFvDecisions, pruneFvDecisions, getUnsettledFvMarkets, upsertFvOutcome,
} from "../db/database.js";
import {
  fairValueConfig, fairValueSpec, decideFairValue, realizedVol, normalizeBook,
  klineTypical,
} from "./fairValue.js";
import { strategyConfig } from "./strategy.js";

const DEFAULT_BINANCE_BASES = [
  "https://api.binance.com/api/v3",
  // Same public market data, served where api.binance.com is geo-blocked (451).
  "https://data-api.binance.vision/api/v3",
];

export function logConfig(env = process.env) {
  const n = (v, d, min, max) => {
    const x = parseFloat(v);
    return Number.isFinite(x) && x >= min && x <= max ? x : d;
  };
  return {
    depth:          Math.round(n(env.FV_LOG_DEPTH, 3, 1, 10)),
    retentionDays:  n(env.FV_LOG_RETENTION_DAYS, 14, 1, 365),
    maxRows:        Math.round(n(env.FV_LOG_MAX_ROWS, 100_000, 1_000, 5_000_000)),
    currency:       ["NGN", "USD"].includes((env.FV_BOOK_CURRENCY || "").toUpperCase())
                      ? env.FV_BOOK_CURRENCY.toUpperCase() : "NGN",
    pruneEveryMs:   60 * 60 * 1000,
    settleBatch:    8,
  };
}

// ─── Binance ─────────────────────────────────────────────────────────────────

export function binanceBases(env = process.env) {
  const list = (env.BINANCE_BASES || "").split(",").map(s => s.trim()).filter(Boolean);
  return list.length ? list : DEFAULT_BINANCE_BASES;
}

export async function binanceGet(path, { fetchImpl = fetch, bases = binanceBases() } = {}) {
  let last;
  for (const base of bases) {
    try {
      const res = await fetchImpl(`${base}${path}`);
      if (res.ok) return await res.json();
      last = new Error(`Binance ${res.status} at ${base}`);
    } catch (err) {
      last = err;
    }
  }
  throw last || new Error("Binance unreachable");
}

async function spots(symbols, get) {
  const q = encodeURIComponent(JSON.stringify(symbols));
  const rows = await get(`/ticker/price?symbols=${q}`);
  const out = {};
  for (const r of rows || []) {
    const p = parseFloat(r?.price);
    if (r?.symbol && p > 0) out[r.symbol] = p;
  }
  return out;
}

async function closes1m(symbol, limit, get) {
  const k = await get(`/klines?symbol=${symbol}&interval=1m&limit=${limit}`);
  // Drop the still-forming last candle: its close is just the latest trade.
  return (k || []).slice(0, -1).map(r => parseFloat(r[4]));
}

// The 1m kline that ENDS at startMs (opens at startMs − 60s): Chainlink's 60s
// TWAP "at the start" averages that minute. Cached; only complete candles.
const anchorCache = new Map();
export async function anchorAt(symbol, startMs, nowMs, get) {
  if (startMs == null || nowMs < startMs) return null;
  const key = `${symbol}:${startMs}`;
  if (anchorCache.has(key)) return anchorCache.get(key);
  const open = startMs - 60_000;
  const k = await get(`/klines?symbol=${symbol}&interval=1m&startTime=${open}&limit=1`);
  const row = (k || [])[0];
  const v = row && Number(row[0]) === open ? klineTypical(row) : null;
  if (v != null) {
    anchorCache.set(key, v);
    if (anchorCache.size > 500) anchorCache.delete(anchorCache.keys().next().value);
  }
  return v;
}

// ─── One tick ────────────────────────────────────────────────────────────────

const defaultDeps = {
  getEvents, getBooks, getEventById,
  insertFvDecisions, pruneFvDecisions, getUnsettledFvMarkets, upsertFvOutcome,
  binance: path => binanceGet(path),
  now: () => Date.now(),
  env: process.env,
};

// Pure: the fv_decisions row for one decision record.
export function decisionRow(event, market, rec, nowMs, currency) {
  const ms = v => (v != null ? new Date(v).toISOString() : null);
  const lv = side => ({
    asks: (side?.asks || []).map(l => [l.price, round(l.size, 4)]),
    bids: (side?.bids || []).map(l => [l.price, round(l.size, 4)]),
  });
  const upMid = rec.up?.ask != null && rec.up?.bid != null ? (rec.up.ask + rec.up.bid) / 2 : null;
  const o1 = parseFloat(market?.outcome1Price);
  const upIsO1 = String(market?.outcome1Id) === String(rec.upOutcomeId);
  const display = Number.isFinite(o1) ? (upIsO1 ? o1 : 1 - o1) : null;
  return {
    ts:              ms(nowMs),
    event_id:        String(event?.id ?? ""),
    market_id:       String(market?.id ?? ""),
    market_type:     rec.marketType,
    asset:           rec.asset,
    engine:          rec.engine,
    window_start:    ms(rec.startMs),
    window_end:      ms(rec.endMs),
    tte_sec:         round(rec.tteSec, 1),
    spot:            rec.spot,
    strike:          rec.strike,
    strike_source:   rec.strikeSource,
    anchor:          rec.anchor,
    basis_bps:       round(rec.basisBps, 2),
    sigma:           round(rec.sigma, 5),
    sigma_raw:       round(rec.sigmaRaw, 5),
    vol_n:           rec.volN,
    fair_p_up:       round(rec.pUp, 5),
    fair_p_up_raw:   round(rec.pUpRaw, 5),
    market_p_up:     round(upMid ?? display, 5),
    fee_rate:        rec.feeRate,
    up_outcome_id:   rec.upOutcomeId,
    down_outcome_id: rec.downOutcomeId,
    up_bid:          rec.up?.bid ?? null,
    up_bid_size:     round(rec.up?.bidSize, 4),
    up_ask:          rec.up?.ask ?? null,
    up_ask_size:     round(rec.up?.askSize, 4),
    down_bid:        rec.down?.bid ?? null,
    down_bid_size:   round(rec.down?.bidSize, 4),
    down_ask:        rec.down?.ask ?? null,
    down_ask_size:   round(rec.down?.askSize, 4),
    book_levels:     rec.engine === "AMM" ? null : { up: lv(rec.up), down: lv(rec.down) },
    book_ts:         ms(rec.bookTsMs),
    quote_age_ms:    rec.quoteAgeMs != null ? Math.round(rec.quoteAgeMs) : null,
    book_currency:   rec.engine === "AMM" ? null : currency,
    edge_up:         round(rec.edgeUp, 5),
    edge_down:       round(rec.edgeDown, 5),
    complement_cost: round(rec.complementCost, 5),
    arb:             !!rec.arb,
    decision:        rec.decision,
    side:            rec.side ?? null,
    edge:            round(rec.edge, 5),
    reason:          rec.reason ? String(rec.reason).slice(0, 300) : null,
  };
}

function round(v, d) {
  if (v == null || !Number.isFinite(Number(v))) return null;
  const m = 10 ** d;
  return Math.round(Number(v) * m) / m;
}

// Returns { decisions: [{ event, market, evaluation }], logged, skipped }.
export async function runFairValueTick(pubKey, deps = {}) {
  const d    = { ...defaultDeps, ...deps };
  const env  = d.env;
  const cfg  = fairValueConfig(env);
  const scfg = strategyConfig(env);
  const lcfg = logConfig(env);
  const nowMs = d.now();

  const events = await d.getEvents(pubKey, { category: "crypto", status: "open", size: 50, currency: "NGN" });
  const items = [];
  const skipped = {};
  for (const event of events || []) {
    for (const market of event.markets || []) {
      if ((market.status || "").toLowerCase() !== "open") continue;
      const spec = fairValueSpec(event, { ...market, engine: market.engine || event.engine }, cfg);
      if (!spec.ok) { skipped[spec.reason] = (skipped[spec.reason] || 0) + 1; continue; }
      items.push({ event, market, spec });
    }
  }
  if (!items.length) return { decisions: [], logged: 0, skipped };

  // Binance: spot + vol per symbol.
  const symbols = [...new Set(items.map(i => i.spec.symbol))];
  let spot = {};
  try { spot = await spots(symbols, d.binance); }
  catch (err) { console.error("[FairValue] Binance spot failed:", err.message); }
  const vol = {};
  await Promise.all(symbols.map(async s => {
    try { vol[s] = realizedVol(await closes1m(s, cfg.volWindowMin + 2, d.binance), cfg); }
    catch (err) { console.error(`[FairValue] Binance klines ${s} failed:`, err.message); }
  }));

  // Bayse books for every CLOB outcome, one request.
  const clob = items.filter(i => i.spec.engine !== "AMM");
  const ids  = clob.flatMap(i => [i.spec.upOutcomeId, i.spec.downOutcomeId]);
  const books = {};
  if (ids.length) {
    try {
      for (const b of await d.getBooks(ids, { depth: lcfg.depth, currency: lcfg.currency })) {
        if (b?.outcomeId) books[String(b.outcomeId)] = normalizeBook(b, lcfg.depth);
      }
    } catch (err) {
      console.error("[FairValue] Bayse books failed:", err.message);
    }
  }

  const rows = [];
  const decisions = [];
  for (const { event, market, spec } of items) {
    let anchor = null;
    try { anchor = await anchorAt(spec.symbol, spec.startMs, nowMs, d.binance); }
    catch (err) { console.error(`[FairValue] anchor ${spec.symbol} failed:`, err.message); }
    const v = vol[spec.symbol];
    const rec = decideFairValue({
      spec, nowMs, anchor,
      spot:     spot[spec.symbol] ?? null,
      sigma:    v?.sigma ?? null,
      sigmaRaw: v?.raw ?? null,
      volN:     v?.n ?? null,
      books:    { up: books[spec.upOutcomeId] || null, down: books[spec.downOutcomeId] || null },
    }, cfg, scfg);
    if (rec.sigma == null && rec.decision === "trade") {
      // No σ means no model. Never trade on the floor alone by accident.
      Object.assign(rec, { decision: "skip", reason: "no volatility estimate", ok: false });
    }
    rows.push(decisionRow(event, market, rec, nowMs, lcfg.currency));
    // decidedAtMs = this tick's fv_decisions.ts, so a live order can be joined
    // back to the decision row it acted on.
    if (rec.decision === "trade") decisions.push({ event, market, evaluation: rec, decidedAtMs: nowMs });
  }

  try { await d.insertFvDecisions(rows); }
  catch (err) { console.error("[FairValue] logging failed:", err.message); }

  const line = rows.map(r =>
    `${r.market_type}${r.engine === "AMM" ? "(AMM)" : ""} p=${r.fair_p_up ?? "—"} ` +
    `${r.decision}${r.edge != null ? ` e=${r.edge.toFixed(3)}` : ""}${r.arb ? " ARB" : ""}`).join(" | ");
  console.log(`[FairValue] ${line}`);

  decisions.sort((a, b) => b.evaluation.edge - a.evaluation.edge);
  return { decisions, logged: rows.length, skipped };
}

// ─── Retention ───────────────────────────────────────────────────────────────

let lastPrune = 0;
export async function maybePrune(deps = {}) {
  const d = { ...defaultDeps, ...deps };
  const lcfg = logConfig(d.env);
  const now = d.now();
  if (now - lastPrune < lcfg.pruneEveryMs) return null;
  lastPrune = now;
  try {
    const r = await d.pruneFvDecisions({ retentionDays: lcfg.retentionDays, maxRows: lcfg.maxRows });
    if (r?.deleted) console.log(`[FairValue] pruned ${r.deleted} log rows`);
    return r;
  } catch (err) {
    console.error("[FairValue] prune failed:", err.message);
    return null;
  }
}
export function _resetPrune() { lastPrune = 0; }

// ─── Settlement of logged markets (calibration) ─────────────────────────────
//
// For logged markets whose window has ended, read the Bayse result (public
// GET event) and, independently, what Binance says: did the 1m typical price
// ending at window end close at or above the one ending at window start? The
// two disagreeing is the resolution-source risk, measured.
export function winnerUp(market, upOutcomeId) {
  const id = market?.resolvedOutcomeId ?? market?.winningOutcomeId;
  if (id != null && id !== "") return String(id) === String(upOutcomeId);
  const lab = String(market?.resolvedOutcome || "").trim().toUpperCase();
  if (!lab) return null;
  const upIsO1 = String(market?.outcome1Id) === String(upOutcomeId);
  if (lab === "YES" || lab === "UP")  return upIsO1 ? true : String(market?.outcome2Id) === String(upOutcomeId) ? false : null;
  if (lab === "NO"  || lab === "DOWN") return upIsO1 ? false : String(market?.outcome2Id) === String(upOutcomeId) ? true : null;
  return null;
}

export async function settleFvOutcomes(pubKey, deps = {}) {
  const d = { ...defaultDeps, ...deps };
  const lcfg = logConfig(d.env);
  const pending = await d.getUnsettledFvMarkets(lcfg.settleBatch);
  let settled = 0;
  for (const m of pending) {
    try {
      const event  = await d.getEventById(pubKey, m.event_id);
      const market = (event?.markets || []).find(x => String(x.id) === String(m.market_id));
      const status = String(market?.status || event?.status || "").toLowerCase();
      const up     = /resolved|settled/.test(status) ? winnerUp(market, m.up_outcome_id) : null;

      let binanceUp = null;
      const startMs = m.window_start ? new Date(m.window_start).getTime() : null;
      const endMs   = m.window_end   ? new Date(m.window_end).getTime()   : null;
      if (startMs && endMs && m.asset) {
        try {
          const sym = `${m.asset}USDT`;
          const a = await anchorAt(sym, startMs, d.now(), d.binance);
          const z = await anchorAt(sym, endMs,   d.now(), d.binance);
          if (a != null && z != null) binanceUp = z >= a;
        } catch { /* leave null */ }
      }

      const ageMs = endMs ? d.now() - endMs : 0;
      const giveUp = up == null && (Number(m.attempts || 0) >= 30 || ageMs > 24 * 3600 * 1000);
      await d.upsertFvOutcome({
        market_id: m.market_id, event_id: m.event_id, up_outcome_id: m.up_outcome_id,
        window_start: m.window_start, window_end: m.window_end,
        up_won: up, binance_up: binanceUp,
        status: up != null ? "resolved" : giveUp ? "unknown" : "pending",
      });
      if (up != null) settled++;
    } catch (err) {
      console.error(`[FairValue] settle ${m.market_id} failed:`, err.message);
    }
  }
  return { checked: pending.length, settled };
}
