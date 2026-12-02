import { runAllSignals }             from "../signals/index.js";
import { findMarket }                from "./scorer.js";
import { executeTrade }              from "./executor.js";
import { getActiveUsers, getOpenEventIds, getUser, claimCooldown } from "../db/database.js";
import { isLeader }                  from "./leader.js";
import { isHalted }                  from "./killSwitch.js";
import { decrypt }                   from "../utils/encryption.js";
import { sendTradeExecuted, sendTradeFailed } from "../bot/alerts.js";
import { legacyCompositeEnabled, fairValueEnabled } from "./strategy.js";
import { runFairValueTick, settleFvOutcomes, maybePrune } from "./fairValueEngine.js";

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
  console.log(
    `[Engine] Started — tick every 60s | fair value ${fairValueEnabled() ? "ON" : "off"} | ` +
    `PR 4 composite ${legacyCompositeEnabled() ? "ON" : "off"}`
  );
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

    // Bayse market data and books are public; a key is sent when there is one.
    const pubKey = users.length ? decrypt(users[0].bayse_pub_key)?.trim() : undefined;

    // Fair value: priced and logged once per tick for every eligible market,
    // whatever any user does with it, and even with no active user, so the
    // fill-realism and calibration record keeps growing.
    let fvDecisions = [];
    if (fairValueEnabled()) {
      try {
        ({ decisions: fvDecisions } = await runFairValueTick(pubKey));
      } catch (err) {
        console.error("[Engine] Fair-value tick failed:", err.message);
      }
      settleFvOutcomes(pubKey).catch(err => console.error("[Engine] FV settle failed:", err.message));
      maybePrune().catch(() => {});
    }

    if (!users.length) return;

    let signals = null;
    if (legacyCompositeEnabled()) {
      signals = await runAllSignals(pubKey);
      console.log(`[Engine] composite=${signals.composite.toFixed(3)} | ${users.length} active users`);
    }

    for (const user of users) {
      if (locks.get(user.chat_id)) continue;
      locks.set(user.chat_id, true);
      processUser(user, signals, pubKey, fvDecisions)
        .finally(() => locks.delete(user.chat_id));
    }
  } catch (err) {
    console.error("[Engine] Tick error:", err.message);
  }
}

// Pure: the fair-value decision this user may take, or null. Decisions arrive
// sorted by edge; crypto markets only, so a user who picked another category
// is left alone.
export function pickFairValue(decisions, { preferred = null, excluded = new Set() } = {}) {
  if (preferred && preferred !== "crypto") return null;
  return decisions.find(x => !excluded.has(x.event.id)) || null;
}

async function processUser(user, signals, pubKey, fvDecisions = []) {
  let composite = signals?.composite ?? 0.5;
  try {
    const fresh = await getUser(user.chat_id);
    if (!fresh?.engine_active) return;

    const excluded  = await getOpenEventIds(fresh.chat_id);
    const preferred = fresh.preferred_category && fresh.preferred_category !== "all"
      ? fresh.preferred_category
      : null;

    let match = null;
    const fv = pickFairValue(fvDecisions, { preferred, excluded });
    if (fv) {
      match = { ...fv, direction: fv.evaluation.direction, edge: fv.evaluation.edge };
    } else if (signals) {
      // PR 4 composite (LEGACY_COMPOSITE=on). The threshold is checked per
      // market inside findMarket, against two-sided conviction.
      const threshold = parseFloat(fresh.threshold) || 0.5;
      match = await findMarket(pubKey, preferred, excluded, true, signals, { threshold });
    }
    if (!match) {
      console.log(`[Engine] ${user.chat_id} — no market (category: ${preferred || "all"})`);
      return;
    }
    const isFV = match.evaluation?.model === "fairvalue";
    composite = isFV ? match.evaluation.modelProb : composite;

    // Atomic, persisted cooldown. Claimed before the trade so a failing trade
    // still waits out the gap instead of hammering Bayse.
    if (!(await claimCooldown(user.chat_id, MIN_TRADE_GAP_MS))) {
      console.log(`[Engine] ${user.chat_id} — cooldown active`);
      return;
    }

    const result = await executeTrade(fresh, match, signals || {});

    await sendTradeExecuted(fresh.chat_id, {
      title:        (isFV ? "FAIR VALUE: " : "") + match.event.title,
      direction:    result.direction,
      amount:       result.amount,
      outcomeLabel: result.outcomeLabel,
      composite:    isFV ? undefined : match.evaluation.composite,
      edge:         result.edge,
      modelProb:    result.modelProb,
      mode:         result.mode,
      fee:          result.fee,
      fillPrice:    result.fillPrice,
      shortfall:    result.shortfall,
    });

  } catch (err) {
    if (err?.blocked) {
      console.log(`[Engine] ${user.chat_id} — blocked: ${err.message}`);
      return;
    }
    console.error(`[Engine] ${user.chat_id} failed:`, err.message);
    await sendTradeFailed(user.chat_id, {
      composite,
      error:     err.message,
    }).catch(() => {});
  }
}
