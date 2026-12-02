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
export function orderFillPrice(result) {
  for (const v of [result?.averagePrice, result?.price, result?.order?.averagePrice, result?.order?.price]) {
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
  // Fair-value trades are paper-only until live execution is built and the
  // paper record justifies it. This holds even with TRADING_MODE=live and a
  // user who ran /golive.
  if (isFV && effectiveMode(user, d.env) !== MODE_PAPER) {
    throw new TradeBlocked("Fair-value strategy is paper-only; live execution is not built");
  }

  const dedupeKey = `${user.chat_id}:${event.id}:${market.id}`;
  if (inFlight.has(dedupeKey)) throw new Error("Already in flight");
  inFlight.add(dedupeKey);

  try {
    // Use direction from scorer edge analysis — not raw signal direction
    const direction = ev.direction;

    const { outcomeId, outcomeLabel } = resolveOutcomeId(market, direction);
    if (!outcomeId) throw new Error(`Cannot resolve outcomeId for ${direction}`);

    // Sized on two-sided conviction (0.5 + |composite − 0.5|), not raw
    // bullishness, so a bearish trade is sized like a bullish one.
    const amount = sizeTrade(user, ev.conviction ?? signals.composite);
    const mode   = effectiveMode(user, d.env);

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
    } else {
      // Last check right before money moves.
      if (await d.isHalted()) {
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

  } finally {
    inFlight.delete(dedupeKey);
  }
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
