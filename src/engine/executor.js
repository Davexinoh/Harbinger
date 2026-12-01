import { placeOrder, getQuote, resolveOutcomeId } from "../bayse/client.js";
import { decrypt }     from "../utils/encryption.js";
import { insertTrade } from "../db/database.js";
import { effectiveMode, MODE_PAPER } from "./tradingMode.js";

const inFlight = new Set();

const defaultDeps = { placeOrder, getQuote, insertTrade, decrypt, env: process.env };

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
  const dedupeKey = `${user.chat_id}:${event.id}:${market.id}`;
  if (inFlight.has(dedupeKey)) throw new Error("Already in flight");
  inFlight.add(dedupeKey);

  try {
    // Use direction from scorer edge analysis — not raw signal direction
    const direction = match.direction || (signals.direction === "UP" ? "YES" : "NO");

    const { outcomeId, outcomeLabel } = resolveOutcomeId(market, direction);
    if (!outcomeId) throw new Error(`Cannot resolve outcomeId for ${direction}`);

    const amount = sizeTrade(user, signals.composite);
    const mode   = effectiveMode(user, d.env);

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

    if (mode === MODE_PAPER) {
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
      const price = parseFloat(quote?.price);
      const qty   = parseFloat(quote?.quantity);
      if (!Number.isFinite(price) || !Number.isFinite(qty) || qty <= 0) {
        throw new Error("Paper: quote returned no usable price/quantity");
      }
      if (quote.completeFill === false) {
        console.log(`[Executor] PAPER ${user.chat_id} — quote is a partial fill`);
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
      };
    } else {
      result = await d.placeOrder(pubKey, secKey, event.id, market.id, orderBody);

      const fillPrice = result?.price
        || result?.order?.price
        || result?.averagePrice
        || (direction === "YES" ? market.outcome1Price : market.outcome2Price)
        || 0.5;

      trade = {
        mode:             "live",
        amount,
        fill_price:       parseFloat(fillPrice) || 0.5,
        quantity:         null,
        fee:              null,
        payout_per_share: null,
        bayse_order_id:   result?.id || result?.order?.id || null,
      };
    }

    await d.insertTrade({
      chat_id:       String(user.chat_id),
      event_id:      event.id,
      market_id:     market.id,
      event_title:   event.title,
      outcome_label: outcomeLabel || direction,
      signal_source: signals.btc15m?.label || "composite",
      side:          "BUY",
      outcome:       direction,
      ...trade,
    });

    return {
      result,
      amount:       trade.amount,
      direction,
      outcomeLabel: outcomeLabel || direction,
      mode:         trade.mode,
      fee:          trade.fee,
      fillPrice:    trade.fill_price,
    };

  } finally {
    inFlight.delete(dedupeKey);
  }
}
