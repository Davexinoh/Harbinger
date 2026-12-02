// ─── Live execution for fair-value trades ─────────────────────────────────────
//
// Everything a REAL fair-value order needs beyond the paper path: the gates,
// the hard caps, the quote re-check and limit price, parsing Bayse's order
// response, the live kill switch, and later reconciliation of an order whose
// fill wasn't final when it came back.
//
// GATES. A fair-value trade goes live only when all three hold:
//   1. TRADING_MODE=live   (operator, environment)
//   2. FV_LIVE=on          (operator, environment; separate from 1 so the PR 4
//                           composite and fair value can't go live together by
//                           accident)
//   3. the user ran /golive and typed the confirmation phrase
// Any other value of either variable means paper. Defaults: both off.
//
// CAPS (environment, enforced here, never by the client). Counted over ALL
// live trades on this server, not per user: the bot runs one replica and one
// operator, and a global cap is the stricter reading.
//   LIVE_MAX_STAKE_NGN       default 1000  stake per order; larger sizes are cut down
//   LIVE_DAILY_LOSS_CAP_NGN  default 5000  realised loss today + stake still at
//                                          risk + this order must stay at or under it
//   LIVE_MAX_OPEN            default 3     pending + open live positions
//   per market               fixed at 1    one live position per market, any user
// "Today" is the calendar day in LIVE_DAY_TZ (default Africa/Lagos).
// The PR 1 guards (DAILY_LOSS_LIMIT_NGN per user, MAX_BALANCE_PCT of the
// Bayse wallet) still apply on top; whichever is tighter wins.
//
// LIVE KILL SWITCH (system_state 'live_kill'). Trips by itself when:
//   • realised live loss today reaches LIVE_DAILY_LOSS_CAP_NGN,
//   • more live positions are open than LIVE_MAX_OPEN (a race got through),
//   • Bayse fills more than the stake that was sent, or more than the cap,
//   • 3 order errors in a row (rejections, timeouts, accepted-but-unpriced).
// It blocks every LIVE order (fair value and PR 4 composite) on every instance
// and survives restarts; paper trading and the fair-value log keep running so
// the calibration record keeps growing. Every admin chat gets a Telegram alert.
// /liveresume (admin) clears it. If the switch can't be read: treated as on.
//
// ORDER. Before every live fair-value order the executor asks Bayse for a
// quote (public endpoint, moves nothing) for the exact stake, recomputes
//     edge = p − quote.price − quote.fee/(quote.quantity × 100)
// and aborts when edge ≤ MIN_EDGE. The order is then a LIMIT with
// timeInForce FAK (fill-and-kill: take what's there now, cancel the rest;
// LIVE_TIF=FOK for all-or-nothing) at a limit price L where
//     L = min( quote.price rounded UP to the 0.01 tick,
//              highest tick at which p − L − fee/share(L) still > MIN_EDGE )
// so even a fill entirely at the limit keeps the edge above MIN_EDGE: no
// slippage can carry the trade below the threshold. Bayse supports LIMIT
// orders with GTC/GTD/FAK/FOK on CLOB markets (docs.bayse.markets
// /api-reference/pm/place-order); fair value never trades AMM markets.

import { getOrder, listOrders, cancelOrder } from "../bayse/client.js";
import {
  getSystemState, setSystemState, bumpSystemCounter, getLiveState,
  insertFvLiveOrder, updateFvLiveOrder, getLiveOrdersToReconcile,
  finalizeTrade, failTrade, failTradeAfterOrder, updateTrade,
} from "../db/database.js";
import { adminChatIds } from "./killSwitch.js";
import { liveTradingAllowed } from "./tradingMode.js";
import { feePerShareAt, bayseFeeFraction } from "./fairValue.js";
import { computeEdge } from "./strategy.js";
import { sendAlert } from "../bot/alerts.js";
import { decrypt } from "../utils/encryption.js";

export const LIVE_DEFAULTS = {
  LIVE_MAX_STAKE_NGN:      1000,
  LIVE_DAILY_LOSS_CAP_NGN: 5000,
  LIVE_MAX_OPEN:           3,
  LIVE_MAX_PER_MARKET:     1,      // not configurable
  LIVE_MAX_CONSEC_ERRORS:  3,      // not configurable
  LIVE_TIF:                "FAK",
  LIVE_TICK:               0.01,
  LIVE_RESTING_CANCEL_SEC: 60,     // cancel any remainder still resting after this
  LIVE_UNKNOWN_GIVEUP_SEC: 600,    // stop reconciling an order we can't find / price
  LIVE_DAY_TZ:             "Africa/Lagos",
};

export const KEYS = {
  KILL:   "live_kill",
  REASON: "live_kill_reason",
  ERRORS: "live_consec_errors",
};

const TERMINAL = new Set(["filled", "cancelled", "canceled", "rejected", "expired"]);
const RESTING  = new Set(["pending", "open", "partial_filled"]);

function num(v, fallback, { min = 0, int = false } = {}) {
  const n = int ? parseInt(v, 10) : parseFloat(v);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

function on(v) {
  return ["on", "1", "true", "yes"].includes(String(v ?? "").trim().toLowerCase());
}

export function fvLiveEnabled(env = process.env) {
  return on(env.FV_LIVE);
}

export function liveConfig(env = process.env) {
  const D = LIVE_DEFAULTS;
  const tif = String(env.LIVE_TIF || "").trim().toUpperCase();
  return {
    fvLive:          fvLiveEnabled(env),
    maxStake:        num(env.LIVE_MAX_STAKE_NGN, D.LIVE_MAX_STAKE_NGN),
    dailyLossCap:    num(env.LIVE_DAILY_LOSS_CAP_NGN, D.LIVE_DAILY_LOSS_CAP_NGN),
    maxOpen:         num(env.LIVE_MAX_OPEN, D.LIVE_MAX_OPEN, { int: true }),
    maxPerMarket:    D.LIVE_MAX_PER_MARKET,
    maxConsecErrors: D.LIVE_MAX_CONSEC_ERRORS,
    // Only the two immediate-or-cancel modes. A resting GTC order could fill
    // minutes later on a model that has moved on.
    tif:             tif === "FOK" ? "FOK" : "FAK",
    tick:            D.LIVE_TICK,
    restingCancelSec: num(env.LIVE_RESTING_CANCEL_SEC, D.LIVE_RESTING_CANCEL_SEC),
    unknownGiveUpSec: D.LIVE_UNKNOWN_GIVEUP_SEC,
    dayTz:           (env.LIVE_DAY_TZ || "").trim() || D.LIVE_DAY_TZ,
  };
}

// The three gates, each reported, so /livecheck and the executor agree.
export function fvLiveGate(user, env = process.env) {
  const gates = {
    tradingMode: liveTradingAllowed(env),
    fvLive:      fvLiveEnabled(env),
    userLive:    user?.trading_mode === "live",
  };
  const reasons = [];
  if (!gates.tradingMode) reasons.push("TRADING_MODE is not live");
  if (!gates.fvLive)      reasons.push("FV_LIVE is not on");
  if (!gates.userLive)    reasons.push("user has not run /golive");
  return { ok: reasons.length === 0, gates, reasons };
}

// ─── Caps ─────────────────────────────────────────────────────────────────────

// Stake after the per-order cap. null when the cap leaves less than Bayse's
// minimum order.
export function capStake(amount, cfg, minOrder = 100) {
  const a = Math.min(Number(amount) || 0, cfg.maxStake);
  const r = Math.floor(a);
  return r >= minOrder ? r : null;
}

// state: { openCount, openStake, realisedToday, marketOpen } over live trades.
export function evaluateLiveCaps({ amount, cfg, state }) {
  const a = Number(amount);
  if (!Number.isFinite(a) || a <= 0) return { ok: false, reason: "Invalid live stake" };
  if (a > cfg.maxStake) {
    return { ok: false, reason: `Stake ₦${a} over LIVE_MAX_STAKE_NGN ₦${cfg.maxStake}` };
  }
  const marketOpen = Number(state?.marketOpen) || 0;
  if (marketOpen >= cfg.maxPerMarket) {
    return { ok: false, reason: "Per-market limit: a live position is already pending or open in this market" };
  }
  const openCount = Number(state?.openCount) || 0;
  if (openCount >= cfg.maxOpen) {
    return { ok: false, reason: `LIVE_MAX_OPEN: ${openCount} live positions open (cap ${cfg.maxOpen})` };
  }
  const lossToday = Math.max(0, -(Number(state?.realisedToday) || 0));
  const atRisk    = Math.max(0, Number(state?.openStake) || 0);
  if (lossToday + atRisk + a > cfg.dailyLossCap) {
    return {
      ok: false,
      reason: `LIVE_DAILY_LOSS_CAP_NGN: ₦${lossToday.toFixed(0)} lost today + ₦${atRisk.toFixed(0)} at risk ` +
              `+ ₦${a.toFixed(0)} would exceed ₦${cfg.dailyLossCap.toFixed(0)}`,
    };
  }
  return { ok: true };
}

// A cap that has actually been crossed (not merely approached): trips the
// kill switch. null when nothing is breached.
export function detectBreach({ cfg, state }) {
  const lossToday = Math.max(0, -(Number(state?.realisedToday) || 0));
  if (cfg.dailyLossCap >= 0 && lossToday > 0 && lossToday >= cfg.dailyLossCap) {
    return `realised live loss today ₦${lossToday.toFixed(0)} reached LIVE_DAILY_LOSS_CAP_NGN ₦${cfg.dailyLossCap}`;
  }
  const openCount = Number(state?.openCount) || 0;
  if (openCount > cfg.maxOpen) {
    return `${openCount} live positions open, over LIVE_MAX_OPEN ${cfg.maxOpen}`;
  }
  return null;
}

// ─── Quote → edge → limit price ──────────────────────────────────────────────

export function validPrice(v) {
  const p = typeof v === "string" ? parseFloat(v) : v;
  return typeof p === "number" && Number.isFinite(p) && p > 0 && p <= 1 ? p : null;
}

function finite(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// Validate a Bayse quote and price the edge on it. p is the model probability
// of the side being bought.
export function checkQuote(quote, { p, minEdge }) {
  if (!quote || typeof quote !== "object") return { ok: false, reason: "Live: no quote" };
  if (quote.tradeGoesOverMaxLiability) {
    return { ok: false, reason: "Live: quote exceeds Bayse max liability" };
  }
  const price = validPrice(quote.price);
  const qty   = finite(quote.quantity);
  const fee   = finite(quote.fee);
  const pay   = finite(quote.currencyBaseMultiplier) || 100;
  if (price == null || !(qty > 0)) return { ok: false, reason: "Live: quote returned no usable price/quantity" };
  // CLOB buys report the fee separately (deducted from shares). A quote with
  // no fee can't be priced: refuse rather than assume zero.
  if (fee == null || fee < 0) return { ok: false, reason: "Live: quote returned no usable fee" };
  const feePS = fee / (qty * pay);
  const edge  = computeEdge(p, price, feePS);
  const out = {
    price, qty, fee, feePS, edge, payout: pay,
    amount: finite(quote.amount),
    completeFill: quote.completeFill !== false,
  };
  if (!(edge > minEdge)) {
    return {
      ...out, ok: false, edgeTooLow: true,
      reason: `Edge on quote ${edge.toFixed(3)} ≤ MIN_EDGE ${minEdge} ` +
              `(p=${p.toFixed(3)} price=${price.toFixed(4)} fee=${feePS.toFixed(4)})`,
    };
  }
  return { ...out, ok: true };
}

const toTicks = (x, tick) => x / tick;
const fromTicks = (n, tick) => Math.round(n * tick * 1e6) / 1e6;

// Fee per share (probability units) at price L, at least as large as what the
// quote itself charged, so the worst-case check is never kinder than Bayse.
export function worstFeePerShare(L, { feeRate, quoteFeeFraction = 0 }) {
  const formula = feeRate != null ? bayseFeeFraction(L, feeRate) : 0;
  const f = Math.max(formula, quoteFeeFraction || 0);
  return f < 1 ? f * L / (1 - f) : Infinity;
}

// The limit price (see header). null when no tick keeps the edge.
export function limitPriceFor({ quotePrice, p, minEdge, feeRate, quoteFeeFraction = 0, tick = 0.01 }) {
  const lo = 1, hi = Math.round(0.99 / tick);
  const ceilQ = Math.min(hi, Math.ceil(toTicks(quotePrice, tick) - 1e-9));
  for (let n = ceilQ; n >= lo; n--) {
    const L = fromTicks(n, tick);
    if (p - L - worstFeePerShare(L, { feeRate, quoteFeeFraction }) > minEdge) {
      return { limit: L, ceilQuote: fromTicks(ceilQ, tick), atQuote: n === ceilQ };
    }
  }
  return null;
}

export function buildLiveOrder({ outcomeId, amount, limit, tif }) {
  return {
    side:        "BUY",
    outcomeId:   String(outcomeId),
    amount,
    type:        "LIMIT",
    price:       limit,
    timeInForce: tif,
    postOnly:    false,
    currency:    "NGN",
  };
}

// ─── Order response ──────────────────────────────────────────────────────────
//
// Bayse (place-order / get-order docs): { engine: "CLOB"|"AMM", order: {...} }
// from POST; GET /v1/pm/orders/{id} returns the order object itself. CLOB
// fields used: id, status, amount, price (the LIMIT price, NOT a fill),
// filledSize ("amount filled so far"), remainingSize, avgFillPrice, fee,
// quantity ("shares received"). AMM: price is the average fill price.
//
// kind:
//   filled     filled > 0 and priced, order done
//   partial    filled > 0 and priced, remainder still resting
//   no_fill    nothing filled, order done (FAK/FOK found no liquidity at L)
//   resting    nothing filled yet, order still live (pending/open)
//   rejected   Bayse rejected the order
//   unpriced   filled (or can't tell) but no fill price: fail closed, never guess
export function parseOrderResponse(result, { requested, payout = 100, feeRate = null } = {}) {
  const o = result?.order && typeof result.order === "object" ? result.order : (result || {});
  const engine = (result?.engine || o.engine || "").toUpperCase() || null;
  const id     = o.id ?? result?.id ?? null;
  const status = o.status != null ? String(o.status).toLowerCase() : null;

  const avg = validPrice(o.avgFillPrice) ?? validPrice(o.averagePrice)
           ?? (engine === "AMM" ? validPrice(o.price) : null);

  let filled = finite(o.filledSize);
  if (filled == null && engine === "AMM" && status === "filled") filled = finite(o.amount);
  const remaining = finite(o.remainingSize);
  let fee = finite(o.fee);
  if (fee != null && fee < 0) fee = null;
  let quantity = finite(o.quantity);
  if (!(quantity > 0)) quantity = null;

  const base = { id: id != null ? String(id) : null, status, engine, avgFillPrice: avg,
                 filledAmount: filled, remaining, fee, quantity, quantitySource: quantity != null ? "bayse" : null,
                 feeSource: fee != null ? "bayse" : null, anomalies: [] };

  if (status === "rejected") return { ...base, kind: "rejected" };

  const terminal = status != null && TERMINAL.has(status);
  const resting  = status != null && RESTING.has(status);

  if (filled == null || status == null) {
    // Can't tell how much filled. A filled status with a price but no size is
    // still not enough: P&L depends on the amount.
    if (status != null && (status === "cancelled" || status === "canceled" || status === "expired") && avg == null) {
      return { ...base, filledAmount: 0, kind: "no_fill" };
    }
    if (resting && avg == null) return { ...base, filledAmount: 0, kind: "resting" };
    return { ...base, kind: "unpriced", why: "order response carries no filled size/status" };
  }

  if (filled <= 0) {
    if (terminal) return { ...base, filledAmount: 0, kind: "no_fill" };
    return { ...base, filledAmount: 0, kind: "resting" };
  }

  if (avg == null) return { ...base, kind: "unpriced", why: "filled but no fill price" };

  // Fee: Bayse's, else its formula at the fill price (logged as estimated).
  if (fee == null && feeRate != null) {
    fee = Math.round(bayseFeeFraction(avg, feeRate) * filled * 100) / 100;
    base.feeSource = "estimated";
  }
  if (quantity == null && fee != null) {
    quantity = Math.round(((filled - fee) / (avg * payout)) * 1e6) / 1e6;
    base.quantitySource = "derived";
  }
  if (quantity == null) return { ...base, kind: "unpriced", why: "filled but no share count or fee" };

  if (requested != null && filled > requested * 1.01 + 0.01) {
    base.anomalies.push(`filled ₦${filled} more than the ₦${requested} sent`);
  }
  // Cross-check units: net shares × price × payout ≈ filled − fee.
  if (base.quantitySource === "bayse" && fee != null) {
    const implied = quantity * avg * payout + fee;
    if (Math.abs(implied - filled) > Math.max(1, 0.05 * filled)) {
      base.anomalies.push(`units mismatch: quantity×price×${payout}+fee=₦${implied.toFixed(2)} vs filledSize ₦${filled}`);
    }
  }

  return {
    ...base, fee, quantity,
    kind: resting ? "partial" : "filled",
    shortfall: requested != null ? Math.max(0, Math.round((requested - filled) * 100) / 100) : null,
  };
}

// Edge actually captured, on Bayse's fill and fee.
export function fillEdge(p, parsed, payout = 100) {
  if (!(parsed?.avgFillPrice > 0) || !(parsed?.quantity > 0) || parsed.fee == null) return null;
  return computeEdge(p, parsed.avgFillPrice, parsed.fee / (parsed.quantity * payout));
}

// ─── Live kill switch & error streak ─────────────────────────────────────────

const killDeps = () => ({ getSystemState, setSystemState, bumpSystemCounter, env: process.env, alert: sendAlert });

export async function isLiveKilled(deps = {}) {
  const d = { ...killDeps(), ...deps };
  try {
    const row = await d.getSystemState(KEYS.KILL);
    return row?.value === "on";
  } catch (err) {
    console.error("[Live] Could not read live kill switch — treating as on:", err.message);
    return true;
  }
}

export async function liveKillState(deps = {}) {
  const d = { ...killDeps(), ...deps };
  let k, r, e, readable = true;
  try {
    [k, r, e] = await Promise.all([KEYS.KILL, KEYS.REASON, KEYS.ERRORS].map(key => d.getSystemState(key)));
  } catch (_) { readable = false; }
  return {
    // Unreadable reads as on, like the executor.
    on:        readable ? k?.value === "on" : true,
    readable,
    reason:    r?.value || null,
    by:        k?.updated_by || null,
    at:        k?.updated_at || null,
    errors:    parseInt(e?.value, 10) || 0,
  };
}

export async function alertAdmins(text, deps = {}) {
  const d = { ...killDeps(), ...deps };
  const ids = [...adminChatIds(d.env)];
  if (!ids.length) console.error(`[Live] No ADMIN_CHAT_IDS for alert: ${text}`);
  await Promise.all(ids.map(id => Promise.resolve(d.alert(id, text)).catch(() => {})));
}

export async function tripLiveKill(reason, deps = {}) {
  const d = { ...killDeps(), ...deps };
  const already = await isLiveKilled(d);
  if (!already) {
    try {
      await d.setSystemState(KEYS.KILL, "on", "auto");
      await d.setSystemState(KEYS.REASON, String(reason).slice(0, 400), "auto");
    } catch (err) {
      console.error("[Live] Could not persist live kill:", err.message);
    }
  }
  console.error(`[Live] KILL SWITCH ${already ? "(already on) " : ""}— ${reason}`);
  if (!already) {
    await alertAdmins(
      `🛑 HARBINGER  //  LIVE KILL SWITCH ON\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `${reason}\n\n` +
      `All live orders are blocked. Paper trading and the\n` +
      `fair-value log keep running. Open positions are untouched.\n\n` +
      `→ /livecheck for state   → /liveresume to clear`, d);
  }
  return !already;
}

export async function clearLiveKill(by, deps = {}) {
  const d = { ...killDeps(), ...deps };
  await d.setSystemState(KEYS.KILL, "off", String(by));
  await d.setSystemState(KEYS.REASON, "", String(by));
  await d.setSystemState(KEYS.ERRORS, "0", String(by));
}

export async function noteOrderError(message, deps = {}) {
  const d = { ...killDeps(), ...deps };
  let n = null;
  try { n = await d.bumpSystemCounter(KEYS.ERRORS); }
  catch (err) { console.error("[Live] error counter failed:", err.message); }
  const max = LIVE_DEFAULTS.LIVE_MAX_CONSEC_ERRORS;
  // An unreadable counter can't prove the streak is short: count it as a trip.
  if (n == null || n >= max) {
    await tripLiveKill(`${n ?? "?"} consecutive live order errors (last: ${String(message).slice(0, 200)})`, d);
  }
  return n;
}

export async function noteOrderOk(deps = {}) {
  const d = { ...killDeps(), ...deps };
  try { await d.setSystemState(KEYS.ERRORS, "0", "auto"); } catch (_) {}
}

// Checks the live state for a crossed cap and trips the switch. Safe to call
// every minute.
export async function checkLiveBreaches(deps = {}) {
  const d = { getLiveState, env: process.env, ...killDeps(), ...deps };
  const cfg = liveConfig(d.env);
  const state = await d.getLiveState({ tz: cfg.dayTz });
  const why = detectBreach({ cfg, state });
  if (why) await tripLiveKill(why, d);
  return { state, breach: why };
}

// ─── Serialise live placement ─────────────────────────────────────────────────
// The engine runs users concurrently. Global caps (open count, per market) are
// read-then-act, so live placements go one at a time on this instance. One
// Railway replica + the leader lock make that sufficient.
let chain = Promise.resolve();
export function withLiveLock(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

// ─── Reconciliation ───────────────────────────────────────────────────────────
//
// Runs every resolver tick. Picks up fv_live_orders rows whose order isn't
// final: submitted with no answer (timeout), accepted but unpriced, resting,
// or partially filled. Uses GET /v1/pm/orders/{id}, or for a timed-out
// submission, GET /v1/pm/orders filtered by market+outcome to find it.
const reconcileDeps = () => ({
  getLiveOrdersToReconcile, updateFvLiveOrder, getOrder, listOrders, cancelOrder,
  finalizeTrade, failTrade, failTradeAfterOrder, updateTrade, decrypt,
  now: () => Date.now(), env: process.env, ...killDeps(),
});

function ageSec(row, nowMs) {
  const t = Date.parse(row.created_at);
  return Number.isFinite(t) ? (nowMs - t) / 1000 : Infinity;
}

export function pickSubmittedOrder(orders, row, slackMs = 30_000) {
  const since = Date.parse(row.created_at) - slackMs;
  const hits = (orders || []).filter(o =>
    (String(o?.side || "").toUpperCase() === "BUY") &&
    (!o.marketId || String(o.marketId) === String(row.market_id)) &&
    (!Number.isFinite(since) || !(Date.parse(o.createdAt) < since)));
  return hits.length === 1 ? hits[0] : null;
}

export async function reconcileLiveOrders(deps = {}) {
  const d = { ...reconcileDeps(), ...deps };
  const cfg = liveConfig(d.env);
  const rows = await d.getLiveOrdersToReconcile();
  const out = [];
  for (const row of rows || []) {
    try { out.push(await reconcileOne(row, d, cfg)); }
    catch (err) {
      console.error(`[Live] reconcile trade ${row.trade_id}:`, err.message);
      await d.updateFvLiveOrder(row.trade_id, { attempts: (row.attempts || 0) + 1, last_error: err.message }).catch(() => {});
      out.push({ trade_id: row.trade_id, action: "error", error: err.message });
    }
  }
  return out;
}

async function reconcileOne(row, d, cfg) {
  const nowMs = d.now();
  const age = ageSec(row, nowMs);
  const pub = d.decrypt(row.bayse_pub_key)?.trim();
  const attempts = (row.attempts || 0) + 1;

  let orderId = row.order_id;
  let raw = null;
  if (!orderId) {
    const list = await d.listOrders(pub, { marketId: row.market_id, outcomeId: row.outcome_id, side: "BUY", currency: "NGN" });
    const hit = pickSubmittedOrder(list?.orders ?? list, row);
    if (!hit) {
      if (age > cfg.unknownGiveUpSec) {
        const msg = `Live order for trade ${row.trade_id} not found on Bayse ${Math.round(age)}s after a failed submit — check by hand`;
        await d.failTradeAfterOrder(row.trade_id, { bayse_order_id: null, amount: row.requested_amount }, msg);
        await d.updateFvLiveOrder(row.trade_id, { order_status: "lost", attempts, last_error: msg });
        await alertAdmins(`⚠️ HARBINGER  //  live order unaccounted\n\n${msg}`, d);
        return { trade_id: row.trade_id, action: "gave_up" };
      }
      await d.updateFvLiveOrder(row.trade_id, { attempts });
      return { trade_id: row.trade_id, action: "not_found_yet" };
    }
    orderId = String(hit.id);
    raw = hit;
  } else {
    raw = await d.getOrder(pub, orderId);
  }

  const parsed = parseOrderResponse(raw, { requested: row.requested_amount, feeRate: row.fee_rate });
  const fe = fillEdge(Number(row.model_prob), parsed);
  const common = {
    order_id: orderId, order_status: parsed.status || parsed.kind, attempts,
    filled_amount: parsed.filledAmount, avg_fill_price: parsed.avgFillPrice, fee: parsed.fee,
    quantity: parsed.quantity, quantity_source: parsed.quantitySource, fill_edge: fe,
    raw: raw ?? null,
  };

  if (parsed.anomalies?.length) {
    await tripLiveKill(`trade ${row.trade_id}: ${parsed.anomalies.join("; ")}`, d);
  }

  if (parsed.kind === "filled" || parsed.kind === "partial") {
    const fill = {
      mode: "live", amount: parsed.filledAmount, fill_price: parsed.avgFillPrice,
      quantity: parsed.quantity, fee: parsed.fee, payout_per_share: 100,
      bayse_order_id: orderId, entry_price: parsed.avgFillPrice,
      entry_fee_per_share: parsed.fee / (parsed.quantity * 100), edge: fe,
      edge_fee_source: "fill", fill_shortfall: parsed.shortfall,
    };
    if (row.trade_status === "pending") await d.finalizeTrade(row.trade_id, fill);
    else await d.updateTrade(row.trade_id, {
      amount: fill.amount, fill_price: fill.fill_price, quantity: fill.quantity, fee: fill.fee,
      entry_price: fill.entry_price, entry_fee_per_share: fill.entry_fee_per_share,
      edge: fill.edge, fill_shortfall: fill.fill_shortfall, bayse_order_id: orderId,
    });
    if (parsed.kind === "partial" && age > cfg.restingCancelSec) {
      await cancelRemainder(row, orderId, d);
    }
    await d.updateFvLiveOrder(row.trade_id, common);
    return { trade_id: row.trade_id, action: parsed.kind === "partial" ? "partial" : "filled" };
  }

  if (parsed.kind === "no_fill" || parsed.kind === "rejected") {
    await d.failTrade(row.trade_id, parsed.kind === "rejected" ? "error" : "skipped",
      `Live order ${orderId} ${parsed.status || parsed.kind}, nothing filled`);
    await d.updateFvLiveOrder(row.trade_id, common);
    return { trade_id: row.trade_id, action: parsed.kind };
  }

  if (parsed.kind === "resting") {
    if (age > cfg.restingCancelSec) await cancelRemainder(row, orderId, d);
    await d.updateFvLiveOrder(row.trade_id, common);
    return { trade_id: row.trade_id, action: "resting" };
  }

  // unpriced
  if (age > cfg.unknownGiveUpSec) {
    const msg = `Order ${orderId} still has no fill price after ${Math.round(age)}s — trade marked error, check it on Bayse`;
    await d.failTradeAfterOrder(row.trade_id, { bayse_order_id: orderId, amount: row.requested_amount }, msg);
    await d.updateFvLiveOrder(row.trade_id, { ...common, order_status: "unpriced_gave_up", last_error: msg });
    await alertAdmins(`⚠️ HARBINGER  //  live order unpriced\n\n${msg}`, d);
    return { trade_id: row.trade_id, action: "gave_up" };
  }
  await d.updateFvLiveOrder(row.trade_id, { ...common, order_status: "unpriced" });
  return { trade_id: row.trade_id, action: "unpriced" };
}

async function cancelRemainder(row, orderId, d) {
  const sec = d.decrypt(row.bayse_sec_key)?.trim();
  const pub = d.decrypt(row.bayse_pub_key)?.trim();
  try {
    await d.cancelOrder(pub, sec, orderId);
    console.log(`[Live] cancelled resting remainder of ${orderId} (trade ${row.trade_id})`);
  } catch (err) {
    // 404 / NOT_FOUND once the order is terminal is fine; the next GET shows it.
    console.error(`[Live] cancel ${orderId} failed:`, err.message);
  }
}

// ─── /livecheck ──────────────────────────────────────────────────────────────

const yes = b => (b ? "✅" : "❌");
const ngn = v => `₦${(Number(v) || 0).toFixed(0)}`;

export function formatLiveCheck({ env = process.env, admin = null, users = {}, globalHalted = false, kill = {}, state = {}, minEdge = 0.02, risk = {} }) {
  const cfg = liveConfig(env);
  const gate = fvLiveGate(admin, env);
  const lossToday = Math.max(0, -(Number(state.realisedToday) || 0));
  const headroom  = Math.max(0, cfg.dailyLossCap - lossToday - (Number(state.openStake) || 0));
  const blockers = [];
  if (!gate.gates.tradingMode) blockers.push("TRADING_MODE≠live");
  if (!gate.gates.fvLive) blockers.push("FV_LIVE≠on");
  if (!(users.liveActive > 0)) blockers.push("no /golive user with the engine on");
  if (globalHalted) blockers.push("global kill switch");
  if (kill.on) blockers.push("live kill switch");
  if ((Number(state.openCount) || 0) >= cfg.maxOpen) blockers.push("LIVE_MAX_OPEN reached");
  if (headroom < 100) blockers.push("no daily-loss headroom");
  return (
    `HARBINGER  //  live check\n\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    `GATES\n` +
    `${yes(gate.gates.tradingMode)} TRADING_MODE=live\n` +
    `${yes(gate.gates.fvLive)} FV_LIVE=on\n` +
    `${yes(gate.gates.userLive)} you are on /golive\n` +
    `   users on /golive: ${users.live ?? 0} (${users.liveActive ?? 0} with engine on)\n\n` +
    `KILL SWITCHES\n` +
    `${globalHalted ? "🛑" : "✅"} global /halt: ${globalHalted ? "ON" : "off"}\n` +
    `${kill.on ? "🛑" : "✅"} live kill: ${kill.on ? "ON" : "off"}` +
    (kill.on && kill.reason ? `\n   ${kill.reason}` : "") +
    (kill.on && kill.by ? `\n   by ${kill.by}${kill.at ? ` at ${new Date(kill.at).toISOString()}` : ""}` : "") +
    `\n   consecutive order errors: ${kill.errors ?? 0}/${cfg.maxConsecErrors}\n\n` +
    `CAPS\n` +
    `LIVE_MAX_STAKE_NGN       ${ngn(cfg.maxStake)}\n` +
    `LIVE_DAILY_LOSS_CAP_NGN  ${ngn(cfg.dailyLossCap)}\n` +
    `LIVE_MAX_OPEN            ${cfg.maxOpen}\n` +
    `per market               ${cfg.maxPerMarket}\n` +
    `order                    LIMIT ${cfg.tif} at quote, MIN_EDGE ${minEdge}\n` +
    (risk.dailyLossLimit != null ? `DAILY_LOSS_LIMIT_NGN     ${ngn(risk.dailyLossLimit)} per user (PR 1)\n` : "") +
    (risk.maxBalancePct != null ? `MAX_BALANCE_PCT          ${(risk.maxBalancePct * 100).toFixed(0)}% of wallet (PR 1)\n` : "") +
    `\nTODAY (${cfg.dayTz}, live trades)\n` +
    `Realised P&L   ${(Number(state.realisedToday) || 0) >= 0 ? "+" : ""}₦${(Number(state.realisedToday) || 0).toFixed(2)}` +
    ` (${state.settledToday ?? 0} settled)\n` +
    `Open           ${state.openCount ?? 0}  (${ngn(state.openStake)} at risk)\n` +
    `Placed today   ${state.placedToday ?? 0}\n` +
    `Loss headroom  ${ngn(headroom)}\n\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
    (blockers.length
      ? `Fair-value live: OFF — ${blockers.join(", ")}`
      : `Fair-value live: ARMED. Real orders will be placed.`)
  );
}
