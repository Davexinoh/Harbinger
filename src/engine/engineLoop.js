import { runAllSignals }             from "../signals/index.js";
import { findMarket }                from "./scorer.js";
import { executeTrade }              from "./executor.js";
import { getActiveUsers, getOpenEventIds, getUser, claimCooldown } from "../db/database.js";
import { isLeader }                  from "./leader.js";
import { isHalted }                  from "./killSwitch.js";
import { decrypt }                   from "../utils/encryption.js";
import { sendTradeExecuted, sendTradeFailed } from "../bot/alerts.js";

const TICK_MS = 60_000;
export const MIN_TRADE_GAP_MS = 5 * 60 * 1000;

let timer       = null;
let running     = false;
let activeCount = 0;

// Stops one instance overlapping itself on a slow tick. Cross-instance and
// cross-restart safety comes from the leader lock, the Postgres cooldown and
// the unique index on open positions, not from this map.
const locks = new Map();

export function startEngine() {
  if (running) return;
  running = true;
  console.log("[Engine] Started — tick every 60s");
  tick();
  timer = setInterval(tick, TICK_MS);
}

export function stopEngine() {
  clearInterval(timer);
  running = false;
}

export function getEngineStatus() {
  return { running, activeUsers: activeCount };
}

async function tick() {
  try {
    if (!isLeader()) return;
    if (await isHalted()) { console.log("[Engine] Kill switch on — skipping tick"); return; }

    const users = await getActiveUsers();
    activeCount = users.length;
    if (!users.length) return;

    const pubKey  = decrypt(users[0].bayse_pub_key)?.trim();
    const signals = await runAllSignals(pubKey);

    console.log(`[Engine] composite=${signals.composite.toFixed(3)} | ${users.length} active users`);

    for (const user of users) {
      if (locks.get(user.chat_id)) continue;
      locks.set(user.chat_id, true);
      processUser(user, signals, pubKey)
        .finally(() => locks.delete(user.chat_id));
    }
  } catch (err) {
    console.error("[Engine] Tick error:", err.message);
  }
}

async function processUser(user, signals, pubKey) {
  try {
    const fresh = await getUser(user.chat_id);
    if (!fresh?.engine_active) return;

    // The threshold is checked per market inside findMarket, against
    // two-sided conviction (0.5 + |composite − 0.5|). Gating here on the raw
    // composite only ever let bullish setups through.
    const threshold = parseFloat(fresh.threshold) || 0.5;

    const excluded  = await getOpenEventIds(fresh.chat_id);
    const preferred = fresh.preferred_category && fresh.preferred_category !== "all"
      ? fresh.preferred_category
      : null;

    const match = await findMarket(pubKey, preferred, excluded, true, signals, { threshold });
    if (!match) {
      console.log(`[Engine] ${user.chat_id} — no market (category: ${preferred || "all"})`);
      return;
    }

    // Atomic, persisted cooldown. Claimed before the trade so a failing trade
    // still waits out the gap instead of hammering Bayse.
    if (!(await claimCooldown(user.chat_id, MIN_TRADE_GAP_MS))) {
      console.log(`[Engine] ${user.chat_id} — cooldown active`);
      return;
    }

    const result = await executeTrade(fresh, match, signals);

    await sendTradeExecuted(fresh.chat_id, {
      title:        match.event.title,
      direction:    result.direction,
      amount:       result.amount,
      outcomeLabel: result.outcomeLabel,
      composite:    match.evaluation.composite,
      edge:         result.edge,
      modelProb:    result.modelProb,
      mode:         result.mode,
      fee:          result.fee,
      fillPrice:    result.fillPrice,
    });

  } catch (err) {
    if (err?.blocked) {
      console.log(`[Engine] ${user.chat_id} — blocked: ${err.message}`);
      return;
    }
    console.error(`[Engine] ${user.chat_id} failed:`, err.message);
    await sendTradeFailed(user.chat_id, {
      composite: signals.composite,
      error:     err.message,
    }).catch(() => {});
  }
}
