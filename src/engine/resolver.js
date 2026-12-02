import { getPool, updateTrade, getOpenTrades } from "../db/database.js";
import { getEventById }     from "../bayse/client.js";
import { decrypt }          from "../utils/encryption.js";
import { sendTradeSettled } from "../bot/alerts.js";
import { computePnl }       from "./pnl.js";
import { isLeader }         from "./leader.js";
import { reconcileLiveOrders, checkLiveBreaches } from "./liveExec.js";

let timer = null;

const UP_LABELS = ["YES", "UP"];

// true / false once the market has a winner, null when it can't be decided.
// Settles on the outcome ID that was bought. Label matching is kept only for
// trades placed before outcome_id was recorded.
export function didTradeWin(trade, market) {
  const winnerId = market?.winningOutcomeId ?? market?.resolvedOutcomeId;
  if (winnerId == null || winnerId === "") return null;
  const winner = String(winnerId);

  if (trade.outcome_id != null && trade.outcome_id !== "") {
    return String(trade.outcome_id) === winner;
  }

  // Legacy trade: no outcome_id stored. Map the winner to a label and compare.
  const o1Wins = winner === String(market.outcome1Id);
  const o2Wins = winner === String(market.outcome2Id);
  if (!o1Wins && !o2Wins) return null;
  const winLabel  = ((o1Wins ? market.outcome1Label : market.outcome2Label) || "").toUpperCase();
  const userLabel = (trade.outcome_label || trade.outcome || "").toUpperCase();
  if (!winLabel || !userLabel) return null;
  return userLabel === winLabel ||
    (UP_LABELS.includes(userLabel) && UP_LABELS.includes(winLabel));
}

export function startResolver() {
  getPool().query(`
    UPDATE trades SET status='stale', resolved_at=NOW()
    WHERE status='open' AND executed_at < NOW() - INTERVAL '7 days'
  `).then(r => {
    if (r.rowCount > 0) console.log(`[Resolver] Marked ${r.rowCount} stale trades`);
  }).catch(() => {});

  timer = setInterval(resolve, 60 * 1000); // check every 1 min
  console.log("[Resolver] Started");
  setTimeout(resolve, 20_000);
}

export function stopResolver() {
  if (timer) clearInterval(timer);
}

async function resolve() {
  try {
    if (!isLeader()) return;

    // Live orders whose fill wasn't final when they came back (timeout,
    // unpriced, resting, partial). Runs whatever TRADING_MODE is now.
    await reconcileLiveOrders().catch(err => console.error("[Resolver] live reconcile:", err.message));

    const trades = await getOpenTrades();
    if (!trades.length) return;

    for (const trade of trades) {
      try {
        const pubKey = decrypt(trade.bayse_pub_key)?.trim();
        const event  = await getEventById(pubKey, trade.event_id);
        if (!event) continue;

        const market = (event?.markets || []).find(m => String(m.id) === String(trade.market_id));
        if (!market) {
          // Never fall back to another market in the event: that settles the
          // trade on someone else's result.
          console.log(`[Resolver] Trade ${trade.id} — market not in event, skipping`);
          continue;
        }

        const status  = (market.status || event.status || "").toLowerCase();
        const settled = ["resolved", "settled", "closed", "completed"].some(s => status.includes(s));
        if (!settled) continue;

        const won = didTradeWin(trade, market);
        if (won === null) {
          console.log(`[Resolver] Trade ${trade.id} — no winner yet or can't match outcome, skipping`);
          continue;
        }

        const pnl = computePnl(trade, won);
        if (pnl === null) {
          await updateTrade(trade.id, {
            status:      "error",
            last_error:  "Settled as a win but trade has no fill price; P&L not computed",
            resolved_at: new Date().toISOString(),
          });
          console.error(`[Resolver] Trade ${trade.id} — won but no fill price, marked error`);
          continue;
        }

        await updateTrade(trade.id, {
          status:      "resolved",
          pnl,
          resolved_at: new Date().toISOString(),
        });

        await sendTradeSettled(trade.chat_id, {
          title:   trade.event_title,
          outcome: trade.outcome_label || trade.outcome,
          amount:  trade.amount,
          pnl,
          paper:   trade.mode === "paper",
        });

        console.log(`[Resolver] Trade ${trade.id} | ${won ? "WON" : "LOST"} | pnl:${pnl}`);

      } catch (err) {
        console.error(`[Resolver] Trade ${trade.id}:`, err.message);
      }
    }
    // A settled live loss may have crossed LIVE_DAILY_LOSS_CAP_NGN.
    if (trades.some(t => t.mode === "live")) {
      await checkLiveBreaches().catch(err => console.error("[Resolver] live breach check:", err.message));
    }
  } catch (err) {
    console.error("[Resolver] Error:", err.message);
  }
}
