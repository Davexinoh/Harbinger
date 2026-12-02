import fetch from "node-fetch";
import { executeTrade }    from "./executor.js";
import { getActiveUsers, getOpenEventIds, getUser, claimCooldown } from "../db/database.js";
import { decrypt }         from "../utils/encryption.js";
import { sendTradeExecuted, sendTradeFailed } from "../bot/alerts.js";
import { runBTC15mSignal } from "../signals/index.js";
import { MIN_TRADE_GAP_MS } from "./engineLoop.js";
import { isLeader }        from "./leader.js";
import { isHalted }        from "./killSwitch.js";
import { evaluateMarket, strategyConfig, legacyCompositeEnabled } from "./strategy.js";

const SNIPER_TICK_MS   = 10_000;
const FRESH_MAX_PRICE  = 0.58;
const FRESH_MIN_PRICE  = 0.42;

const sniped  = new Set();
let   timer   = null;
let   running = false;

async function fetchBTCMarkets(pubKey) {
  try {
    const url = "https://relay.bayse.markets/v1/pm/events?category=crypto&status=open&size=30&currency=NGN";
    const res = await fetch(url, {
      headers: { "X-Public-Key": pubKey },
    });
    if (!res.ok) return [];
    const data = await res.json();
    return (data?.events || []).filter(e => {
      const title = (e.title || "").toLowerCase();
      return (
        title.includes("bitcoin up or down") &&
        e.engine !== "AMM" &&
        e.markets?.some(m => m.status === "open")
      );
    });
  } catch {
    return [];
  }
}

function isFresh(market) {
  const p = market.outcome1Price || 0.5;
  return p >= FRESH_MIN_PRICE && p <= FRESH_MAX_PRICE;
}

// Pure: which fresh BTC markets the BTC 15m signal alone has edge on, either
// side. Replaces the old "score ≥ 0.56" gate, which could never fire DOWN
// because a bearish btc15m score sits below 0.5.
export function sniperPlan(targets, btcSignal, cfg = strategyConfig()) {
  const fire = [], skipped = [];
  for (const { event, market } of targets) {
    const ev = evaluateMarket(event, market, { btc15m: btcSignal }, cfg, { only: ["btc15m"] });
    if (ev.ok) fire.push({ event, market, evaluation: ev });
    else skipped.push(`${market.id}: ${ev.reason}`);
  }
  return { fire, skipped };
}

export function startSniper() {
  if (running) return;
  if (!legacyCompositeEnabled()) {
    console.log("[Sniper] Off — BTC up/down is priced by the fair-value engine (set LEGACY_COMPOSITE=on for the PR 4 sniper)");
    return;
  }
  running = true;
  console.log("[Sniper] Started — BTC 15m only, scanning every 10s");
  sniperTick();
  timer = setInterval(sniperTick, SNIPER_TICK_MS);
}

export function stopSniper() {
  clearInterval(timer);
  running = false;
}

async function sniperTick() {
  try {
    if (!isLeader()) return;
    if (await isHalted()) return;

    const users = await getActiveUsers();
    if (!users.length) return;

    const pubKey = decrypt(users[0].bayse_pub_key)?.trim();
    const events = await fetchBTCMarkets(pubKey);
    if (!events.length) return;

    const targets = [];
    for (const event of events) {
      const market = event.markets.find(m =>
        m.status === "open" &&
        isFresh(m) &&
        !sniped.has(m.id)
      );
      if (market) targets.push({ event, market });
    }

    if (!targets.length) return;

    let btcSignal;
    try {
      btcSignal = await runBTC15mSignal();
    } catch {
      return;
    }

    const cfg = strategyConfig();
    const { fire, skipped } = sniperPlan(targets, btcSignal, cfg);
    if (!fire.length) {
      console.log(`[Sniper] holding — btc15m:${(btcSignal?.score ?? 0.5).toFixed(2)} | ${skipped.join("; ")}`);
      return;
    }

    console.log(
      `[Sniper] ${fire.length}/${targets.length} fresh BTC market(s) clear MIN_EDGE | ` +
      `btc15m:${btcSignal.score.toFixed(2)} ${btcSignal.direction} | firing`
    );
    // Only the BTC 15m signal ran; nothing else is recorded as if it had.
    const signals = { btc15m: btcSignal };

    for (const user of users) {
      for (const { event, market, evaluation } of fire) {
        const excluded = await getOpenEventIds(user.chat_id);
        if (excluded.has(event.id)) continue;

        const fresh = await getUser(user.chat_id);
        if (!fresh?.engine_active) continue;

        const threshold = parseFloat(fresh.threshold) || 0.5;
        if (evaluation.conviction < threshold) continue;

        if (!(await claimCooldown(user.chat_id, MIN_TRADE_GAP_MS))) continue;

        const score = evaluation.composite;
        try {
          const match = {
            event, market, evaluation,
            direction: evaluation.direction,
            edge:      evaluation.edge,
          };

          const result = await executeTrade(fresh, match, { ...signals, composite: score });

          sniped.add(market.id);

          await sendTradeExecuted(fresh.chat_id, {
            title:        "SNIPE: " + event.title,
            direction:    result.direction,
            amount:       result.amount,
            outcomeLabel: result.outcomeLabel,
            composite:    score,
            mode:         result.mode,
            fee:          result.fee,
            fillPrice:    result.fillPrice,
            edge:         result.edge,
            modelProb:    result.modelProb,
          });

          console.log(
            `[Sniper] ${result.mode.toUpperCase()} ${user.chat_id} | ${result.direction} | ` +
            `p=${evaluation.modelProb.toFixed(3)} price=${evaluation.price} edge=${(result.edge ?? evaluation.edge).toFixed(3)} | NGN ${result.amount}`
          );

        } catch (err) {
          if (err?.blocked) {
            console.log(`[Sniper] ${user.chat_id} — blocked: ${err.message}`);
            continue;
          }
          console.error(`[Sniper] ${user.chat_id} failed:`, err.message);
          await sendTradeFailed(user.chat_id, {
            composite: score,
            error:     "Sniper: " + err.message,
          }).catch(() => {});
        }
      }
    }

    if (sniped.size > 500) sniped.clear();

  } catch (err) {
    console.error("[Sniper] Tick error:", err.message);
  }
}
