import { placeOrder, getQuote, getWalletAssets, resolveOutcomeId } from "../bayse/client.js";
import { decrypt }     from "../utils/encryption.js";
import {
  claimTrade, finalizeTrade, failTrade, failTradeAfterOrder, markTradeUncertain, getExposure,
} from "../db/database.js";
import { effectiveMode, MODE_PAPER } from "./tradingMode.js";
import { evaluateRisk, riskConfig, ngnWallet } from "./riskGuard.js";
import { isHalted } from "./killSwitch.js";
import { strategyConfig, quoteFeePerShare, computeEdge, componentRecord } from "./strategy.js";
import { simulateTopOfBookFill } from "./fairValue.js";
import {
  fvLiveGate, liveConfig, capStake, evaluateLiveCaps, checkQuote, limitPriceFor,
  buildLiveOrder, parseOrderResponse, fillEdge, withLiveLock,
  isLiveKilled, noteOrderError, noteOrderOk, tripLiveKill, checkLiveBreaches,
} from "./liveExec.js";
import { getLiveState, insertFvLiveOrder, updateFvLiveOrder, updateTrade } from "../db/database.js";

// Thrown when a guard declines a trade. Callers treat it as a skip, not a failure.
export class TradeBlocked extends Error {
  constructor(reason) { super(reason); this.name = "TradeBlocked"; this.blocked = true; }
}

const inFlight = new Set();

const defaultDeps = {
  placeOrder, getQuote, getWalletAssets,
  claimTrade, finalizeTrade, failTrade, failTradeAfterOrder, markTradeUncertain, getExposure,
  isHalted: () => isHalted(),
  decrypt, env: process.env,
  // Live fair value (liveExec.js)
  getLiveState, insertFvLiveOrder, updateFvLiveOrder, updateTrade,
  isLiveKilled: () => isLiveKilled(),
  noteOrderError: m => noteOrderError(m),
  noteOrderOk: () => noteOrderOk(),
  tripLiveKill: r => tripLiveKill(r),
  checkLiveBreaches: () => checkLiveBreaches(),
};

// A 4xx from Bayse is a definite rejection: nothing was placed. Anything else
// (timeout, 5xx, network) leaves the outcome unknown.
function definitelyRejected(err) {
  return /^Bayse 4\d\d\b/.test(err?.message || "");
}

// A usable share price is a probability in (0, 1]. Anything else is "no price".
export function validPrice(v) {
  const p = typeof v === "string" ? parseFloat(v) : v;
  return typeof p === "number" && Number.isFinite(p) && p > 0 && p <= 1 ? p : null;
}

// Fill price from a Bayse order response only. Never the market's displayed
// price and never a default: a guessed price makes P&L fiction.
// Bayse's CLOB order carries avgFillPrice; its `price` is the LIMIT price, so
// on a CLOB response `price` is never read as a fill. AMM `price` is the
// average fill (docs.bayse.markets/api-reference/pm/place-order).
export function orderFillPrice(result) {
  const clob = String(result?.engine || "").toUpperCase() === "CLOB";
  const o = result?.order;
  const candidates = [result?.avgFillPrice, o?.avgFillPrice, result?.averagePrice, o?.averagePrice];
  if (!clob) candidates.push(result?.price, o?.price);
  for (const v of candidates) {
    const p = validPrice(v);
    if (p != null) return p;
  }
  return null;
}

export function sizeTrade(user, composite) {
  const threshold = parseFloat(user.threshold)        || 0.5;
  const max       = parseFloat(user.max_trade_amount) || 200;
  const scale     = Math.max(0, Math.min((composite - threshold) / (1 - threshold), 1));
  return Math.max(Math.round(max * (0.5 + 0.5 * scale)), 100);
}

export async function executeTrade(user, match, signals, deps = defaultDeps) {
  const d = { ...defaultDeps, ...deps };

  const pubKey = d.decrypt(user.bayse_pub_key)?.trim();
  const secKey = d.decrypt(user.bayse_sec_key)?.trim();
  if (!pubKey || !secKey) throw new Error("Missing keys");

  const { event, market } = match;
  const ev = match.evaluation;
  // Every trade must come through strategy.evaluateMarket. No evaluation means
  // nobody checked the market is predictable or that the edge clears fees.
  if (!ev?.ok || !Number.isFinite(ev.modelProb) || !Number.isFinite(ev.edge)) {
    throw new TradeBlocked("No strategy evaluation with positive edge — not trading");
  }
  const cfg = strategyConfig(d.env);
  if (!(ev.edge > cfg.minEdge)) {
    throw new TradeBlocked(`Edge ${ev.edge.toFixed(3)} ≤ MIN_EDGE ${cfg.minEdge}`);
  }

  const isFV = ev.model === "fairvalue";
  const live = effectiveMode(user, d.env) !== MODE_PAPER;
  // Fair-value trades go live only with a third switch, FV_LIVE=on, on top of
  // TRADING_MODE=live and the user's /golive (liveExec.js). Without it a
  // /golive user gets no fair-value trades at all, as before.
  if (isFV && live) {
    const gate = fvLiveGate(user, d.env);
    if (!gate.ok) {
      throw new TradeBlocked(`Fair-value strategy is paper-only unless FV_LIVE=on (${gate.reasons.join("; ")})`);
    }
  }
  if (live && (await d.isLiveKilled())) {
    throw new TradeBlocked("Live kill switch is on — live orders blocked (/livecheck, /liveresume)");
  }
  const lcfg = isFV && live ? liveConfig(d.env) : null;

  const dedupeKey = `${user.chat_id}:${event.id}:${market.id}`;
  if (inFlight.has(dedupeKey)) throw new Error("Already in flight");
  inFlight.add(dedupeKey);

  // Live fair-value placements run one at a time: the global caps are
  // read-then-act.
  const serial = lcfg ? withLiveLock : fn => fn();
  try {
    return await serial(() => runTrade());
  } finally {
    inFlight.delete(dedupeKey);
  }

  async function runTrade() {
    // Use direction from scorer edge analysis — not raw signal direction
    const direction = ev.direction;

    const { outcomeId, outcomeLabel } = resolveOutcomeId(market, direction);
    if (!outcomeId) throw new Error(`Cannot resolve outcomeId for ${direction}`);

    // Sized on two-sided conviction (0.5 + |composite − 0.5|), not raw
    // bullishness, so a bearish trade is sized like a bullish one.
    let amount = sizeTrade(user, ev.conviction ?? signals.composite);
    const mode   = effectiveMode(user, d.env);

    // ── Live fair value: hard caps, server-side ──
    if (lcfg) {
      const capped = capStake(amount, lcfg, ev.minOrder || 100);
      if (capped == null) throw new TradeBlocked(`LIVE_MAX_STAKE_NGN ₦${lcfg.maxStake} is under the minimum order`);
      amount = capped;
      const st = await d.getLiveState({ tz: lcfg.dayTz, marketId: market.id });
      const caps = evaluateLiveCaps({ amount, cfg: lcfg, state: st });
      if (!caps.ok) throw new TradeBlocked(caps.reason);
    }

    // ── Guards: kill switch, daily-loss cap, balance cap ──
    if (await d.isHalted()) throw new TradeBlocked("Kill switch is on — all trading halted");

    const exposure = await d.getExposure(String(user.chat_id), mode);
    let wallet = null;
    if (mode !== MODE_PAPER) {
      try { wallet = ngnWallet(await d.getWalletAssets(pubKey)); }
      catch (err) { console.error(`[Executor] ${user.chat_id} balance read failed:`, err.message); }
    }
    const risk = evaluateRisk({ amount, mode, exposure, wallet, cfg: riskConfig(d.env) });
    if (!risk.ok) throw new TradeBlocked(risk.reason);

    // ── Reserve the row before touching Bayse. Postgres refuses a second
    //    pending/open position in the same market, across every instance. ──
    const tradeId = await d.claimTrade({
      chat_id:       String(user.chat_id),
      event_id:      event.id,
      market_id:     market.id,
      event_title:   event.title,
      outcome_label: outcomeLabel || direction,
      signal_source: ev.signalSource || signals?.btc15m?.label || "composite",
      side:          "BUY",
      outcome:       direction,
      outcome_id:    String(outcomeId),
      amount,
      mode,
      model_prob:          ev.modelProb,
      entry_price:         ev.price,
      entry_fee_per_share: ev.feePerShare,
      edge:                ev.edge,
      edge_fee_source:     ev.feeSource || "default",
      market_type:         ev.marketType,
      signal_components:   isFV ? fvRecord(ev) : componentRecord(ev, signals),
      strategy:            isFV ? "fairvalue" : null,
    });
    if (tradeId == null) throw new TradeBlocked("Already holding a position in this market");

    const orderBody = {
      side:      "BUY",
      outcomeId: String(outcomeId),
      amount,
      type:      "MARKET",
      currency:  "NGN",
    };

    console.log(
      `[Executor] ${mode.toUpperCase()} ${user.chat_id} → "${event.title.slice(0, 40)}" | ` +
      `${direction} | outcomeId:${outcomeId} | ₦${amount}`
    );

    let trade;
    let result;

    if (mode === MODE_PAPER && isFV) {
      // Simulated against the book the decision saw: fills at the best ask
      // only, capped at the size resting there. No quote call, no book walk.
      const fill = simulateTopOfBookFill({
        stake: amount, ask: ev.price, askSize: ev.askSize, feeRate: ev.feeRate,
        feePct: cfg.feePct, payout: ev.payout || 100, minOrder: ev.minOrder || 100,
      });
      if (!fill.ok) {
        const why = `Paper: ${fill.reason} (wanted ₦${amount})`;
        await d.failTrade(tradeId, "skipped", why).catch(() => {});
        throw new TradeBlocked(why);
      }
      const fillEdge = computeEdge(ev.modelProb, fill.price, fill.feePerShare);
      result = { paper: true, simulated: "top_of_book", fill };
      trade = {
        mode:                MODE_PAPER,
        amount:              fill.filled,
        fill_price:          fill.price,
        quantity:            fill.quantity,
        fee:                 fill.fee,
        payout_per_share:    fill.payout,
        bayse_order_id:      null,
        entry_price:         fill.price,
        entry_fee_per_share: fill.feePerShare,
        edge:                fillEdge,
        edge_fee_source:     "book",
        fill_shortfall:      fill.shortfall,
      };
      if (fill.shortfall > 0) {
        console.log(`[Executor] PAPER ${user.chat_id} — top of book held ₦${fill.filled} of ₦${amount} (shortfall ₦${fill.shortfall})`);
      }
    } else if (mode === MODE_PAPER) {
      try {
        // Same request shape as the order, minus `type`. Quote is read-only.
        const quote = await d.getQuote(pubKey, event.id, market.id, {
          side:      "BUY",
          outcomeId: String(outcomeId),
          amount,
          currency:  "NGN",
        });

        if (quote?.tradeGoesOverMaxLiability) {
          throw new Error("Paper: trade exceeds Bayse max liability — a live order would be rejected");
        }
        const price = validPrice(quote?.price);
        const qty   = parseFloat(quote?.quantity);
        if (price == null || !Number.isFinite(qty) || qty <= 0) {
          throw new Error("Paper: quote returned no usable price/quantity");
        }
        if (quote.completeFill === false) {
          console.log(`[Executor] PAPER ${user.chat_id} — quote is a partial fill`);
        }

        // Re-check the edge on the real quote: actual price after slippage
        // and Bayse's actual fee. The screen used the displayed price and
        // FEE_PCT; this is the number that decides.
        const feePS = quoteFeePerShare(quote);
        if (feePS == null) throw new Error("Paper: quote returned no usable fee");
        const quoteEdge = computeEdge(ev.modelProb, price, feePS);
        if (!(quoteEdge > cfg.minEdge)) {
          const why = `Edge on quote ${quoteEdge.toFixed(3)} ≤ MIN_EDGE ${cfg.minEdge} ` +
                      `(p=${ev.modelProb.toFixed(3)} price=${price.toFixed(4)} fee=${feePS.toFixed(4)})`;
          await d.failTrade(tradeId, "skipped", why).catch(() => {});
          throw new TradeBlocked(why);
        }

        result = { paper: true, quote };
        trade = {
          mode:             MODE_PAPER,
          amount:           parseFloat(quote.amount) || amount,
          fill_price:       price,
          quantity:         qty,
          fee:              parseFloat(quote.fee) || 0,
          // Winning share pays 1 unit of the base currency: ₦100 for NGN.
          payout_per_share: parseFloat(quote.currencyBaseMultiplier) || 100,
          bayse_order_id:   null,
          entry_price:         price,
          entry_fee_per_share: feePS,
          edge:                quoteEdge,
          edge_fee_source:     "quote",
        };
      } catch (err) {
        // Paper never touches money, so any failure simply frees the market.
        if (!err?.blocked) await d.failTrade(tradeId, "error", err.message).catch(() => {});
        throw err;
      }
    } else if (lcfg) {
      ({ trade, result } = await placeFvLive({
        d, user, pubKey, secKey, event, market, ev, outcomeId, direction, amount, tradeId, lcfg, cfg, match,
      }));
    } else {
      // Last check right before money moves.
      if ((await d.isHalted()) || (await d.isLiveKilled())) {
        await d.failTrade(tradeId, "error", "halted before order").catch(() => {});
        throw new TradeBlocked("Kill switch is on — all trading halted");
      }
      try {
        result = await d.placeOrder(pubKey, secKey, event.id, market.id, orderBody);
      } catch (err) {
        if (definitelyRejected(err)) {
          await d.failTrade(tradeId, "error", err.message).catch(() => {});
        } else {
          // Outcome unknown. Keep the row 'pending' so this market stays
          // blocked and its stake counts against the daily cap.
          await d.markTradeUncertain(tradeId, err.message).catch(() => {});
          console.error(`[Executor] LIVE ${user.chat_id} order outcome UNKNOWN (trade ${tradeId}) — left pending`);
        }
        throw err;
      }

      const orderId   = result?.id || result?.order?.id || null;
      const fillPrice = orderFillPrice(result);
      if (fillPrice == null) {
        // The order went through but we can't price it. Record it as an error
        // with the order id so it can be reconciled by hand; never guess.
        const msg = `Order ${orderId || "(no id)"} accepted but Bayse returned no fill price — trade marked error, check it on Bayse`;
        await d.failTradeAfterOrder(tradeId, { bayse_order_id: orderId, amount }, msg).catch(() => {});
        console.error(`[Executor] LIVE ${user.chat_id} trade ${tradeId}: ${msg}`);
        throw new Error(msg);
      }

      trade = {
        mode:             "live",
        amount,
        fill_price:       fillPrice,
        quantity:         null,
        fee:              null,
        payout_per_share: null,
        bayse_order_id:   orderId,
      };
    }

    await d.finalizeTrade(tradeId, trade);
    if (lcfg) await d.checkLiveBreaches().catch(err => console.error("[Executor] breach check failed:", err.message));

    return {
      tradeId,
      result,
      edge:         trade.edge ?? ev.edge,
      modelProb:    ev.modelProb,
      amount:       trade.amount,
      direction,
      outcomeLabel: outcomeLabel || direction,
      mode:         trade.mode,
      fee:          trade.fee,
      fillPrice:    trade.fill_price,
      shortfall:    trade.fill_shortfall ?? 0,
    };
  }
}

// ─── Live fair-value order ──────────────────────────────────────────────────
//
// Row already claimed 'pending'. Quote → edge on the quote → limit price →
// record → order → parse. Returns { trade, result } for an order that filled
// (fully or partly); otherwise frees or holds the row and throws.
async function placeFvLive({ d, user, pubKey, secKey, event, market, ev, outcomeId, direction, amount, tradeId, lcfg, cfg, match }) {
  const free = (status, why) => d.failTrade(tradeId, status, why).catch(() => {});

  let quote;
  try {
    quote = await d.getQuote(pubKey, event.id, market.id, {
      side: "BUY", outcomeId: String(outcomeId), amount, currency: "NGN",
    });
  } catch (err) {
    await free("error", `Live quote failed: ${err.message}`);
    throw err;
  }
  const q = checkQuote(quote, { p: ev.modelProb, minEdge: cfg.minEdge });
  if (!q.ok) {
    await free("skipped", q.reason);
    throw new TradeBlocked(q.reason);
  }
  const lim = limitPriceFor({
    quotePrice: q.price, p: ev.modelProb, minEdge: cfg.minEdge, feeRate: ev.feeRate ?? null,
    quoteFeeFraction: q.amount > 0 ? q.fee / q.amount : 0, tick: lcfg.tick,
  });
  if (!lim) {
    const why = `No limit price keeps edge > MIN_EDGE ${cfg.minEdge} (quote ${q.price.toFixed(4)})`;
    await free("skipped", why);
    throw new TradeBlocked(why);
  }
  const body = buildLiveOrder({ outcomeId, amount, limit: lim.limit, tif: lcfg.tif });

  // Record before the order: an order we can't track is not sent.
  try {
    await d.insertFvLiveOrder({
      trade_id: tradeId, chat_id: String(user.chat_id), event_id: String(event.id),
      market_id: String(market.id), outcome_id: String(outcomeId), direction,
      decided_at: match?.decidedAtMs ?? null,
      model_prob: ev.modelProb, fee_rate: ev.feeRate ?? null,
      decision_ask: ev.price ?? null, decision_ask_size: ev.askSize ?? null, decision_edge: ev.edge,
      quote_price: q.price, quote_qty: q.qty, quote_fee: q.fee, quote_amount: q.amount,
      quote_complete: q.completeFill, quote_edge: q.edge,
      limit_price: lim.limit, time_in_force: lcfg.tif, requested_amount: amount,
      order_status: "submitting",
    });
  } catch (err) {
    await free("error", `Could not record live order: ${err.message}`);
    throw err;
  }

  // Last check right before money moves.
  if ((await d.isHalted()) || (await d.isLiveKilled())) {
    await free("error", "halted before order");
    await d.updateFvLiveOrder(tradeId, { order_status: "not_sent" }).catch(() => {});
    throw new TradeBlocked("Kill switch is on — order not sent");
  }

  console.log(
    `[Executor] LIVE-FV ${user.chat_id} → "${event.title.slice(0, 40)}" | ${direction} | ` +
    `₦${amount} LIMIT ${lim.limit} ${lcfg.tif} | quote ${q.price.toFixed(4)} edge ${q.edge.toFixed(3)}`
  );

  let result;
  try {
    result = await d.placeOrder(pubKey, secKey, event.id, market.id, body);
  } catch (err) {
    if (definitelyRejected(err)) {
      await free("error", err.message);
      await d.updateFvLiveOrder(tradeId, { order_status: "rejected", last_error: err.message }).catch(() => {});
    } else {
      // Outcome unknown: row stays 'pending' (market blocked, stake counted);
      // the reconciler looks the order up by market + outcome.
      await d.markTradeUncertain(tradeId, err.message).catch(() => {});
      await d.updateFvLiveOrder(tradeId, { order_status: "unknown", last_error: err.message }).catch(() => {});
      console.error(`[Executor] LIVE-FV ${user.chat_id} order outcome UNKNOWN (trade ${tradeId}) — left pending`);
    }
    await d.noteOrderError(err.message);
    throw err;
  }

  const parsed = parseOrderResponse(result, { requested: amount, payout: 100, feeRate: ev.feeRate ?? null });
  const fe = fillEdge(ev.modelProb, parsed);
  await d.updateFvLiveOrder(tradeId, {
    order_id: parsed.id, order_status: parsed.status || parsed.kind, engine: parsed.engine,
    filled_amount: parsed.filledAmount, avg_fill_price: parsed.avgFillPrice, fee: parsed.fee,
    quantity: parsed.quantity, quantity_source: parsed.quantitySource, fill_edge: fe, raw: result,
  }).catch(err => console.error(`[Executor] LIVE-FV record update failed:`, err.message));
  if (parsed.anomalies?.length) {
    await d.tripLiveKill(`trade ${tradeId}: ${parsed.anomalies.join("; ")}`);
  }
  const oid = parsed.id || "(no id)";

  switch (parsed.kind) {
    case "rejected": {
      const msg = `Bayse rejected live order ${oid}`;
      await free("error", msg);
      await d.noteOrderError(msg);
      throw new Error(msg);
    }
    case "unpriced": {
      // PR 3 fail-closed: never open on a guessed price. The row stays
      // 'pending' (market blocked, stake counted) and the reconciler asks
      // Bayse for the order until it is priced or gives up and marks it error.
      const msg = `Order ${oid} accepted but Bayse returned no fill price (${parsed.why}) — held pending, reconciling`;
      await d.markTradeUncertain(tradeId, msg).catch(() => {});
      await d.updateTrade(tradeId, { bayse_order_id: parsed.id }).catch(() => {});
      await d.updateFvLiveOrder(tradeId, { order_status: "unpriced" }).catch(() => {});
      await d.noteOrderError(msg);
      console.error(`[Executor] LIVE-FV ${user.chat_id} trade ${tradeId}: ${msg}`);
      throw new Error(msg);
    }
    case "no_fill": {
      await d.noteOrderOk();
      const why = `Live ${lcfg.tif} order ${oid} found nothing at limit ${lim.limit}; nothing filled`;
      await free("skipped", why);
      throw new TradeBlocked(why);
    }
    case "resting": {
      await d.noteOrderOk();
      await d.updateTrade(tradeId, { bayse_order_id: parsed.id }).catch(() => {});
      throw new TradeBlocked(`Live order ${oid} accepted (${parsed.status}), not filled yet — reconciling`);
    }
    default: break; // filled / partial
  }

  await d.noteOrderOk();
  if (parsed.kind === "partial" || parsed.shortfall > 0) {
    console.log(`[Executor] LIVE-FV ${user.chat_id} partial: ₦${parsed.filledAmount} of ₦${amount} (${parsed.status})`);
  }
  return {
    result,
    trade: {
      mode:                "live",
      amount:              parsed.filledAmount,
      fill_price:          parsed.avgFillPrice,
      quantity:            parsed.quantity,
      fee:                 parsed.fee,
      payout_per_share:    100,
      bayse_order_id:      parsed.id,
      entry_price:         parsed.avgFillPrice,
      entry_fee_per_share: parsed.fee / (parsed.quantity * 100),
      edge:                fe,
      edge_fee_source:     "fill",
      fill_shortfall:      parsed.shortfall ?? 0,
    },
  };
}

// What a fair-value trade believed at entry (signal_components JSONB).
export function fvRecord(ev) {
  const r = (v, d = 6) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);
  return {
    model:      "fairvalue",
    spot:       ev.spot, strike: ev.strike, strike_source: ev.strikeSource,
    anchor:     ev.anchor, basis_bps: r(ev.basisBps, 2),
    sigma:      r(ev.sigma, 5), tte_sec: r(ev.tteSec, 1),
    p_up:       r(ev.pUp, 5), p_up_raw: r(ev.pUpRaw, 5),
    edge_up:    r(ev.edgeUp, 5), edge_down: r(ev.edgeDown, 5),
    ask:        ev.price, ask_size: ev.askSize, fee_rate: ev.feeRate,
    arb:        !!ev.arb,
  };
}
