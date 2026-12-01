import { getEvents } from "../bayse/client.js";
import { evaluateMarket, strategyConfig } from "./strategy.js";

const CACHE_TTL  = 2 * 60 * 1000;
const MIN_PRICE  = 0.10;
const MAX_PRICE  = 0.90;

let eventCache = { data: null, ts: 0 };

export function isTradeable(event, market) {
  if ((event.engine  || "").toUpperCase() === "AMM") return false;
  if ((market.engine || "").toUpperCase() === "AMM") return false;
  if (market.status !== "open")                       return false;
  const p = market.outcome1Price;
  if (p == null || p < MIN_PRICE || p > MAX_PRICE)   return false;
  return true;
}

// Pure selection over a list of events (no network): every tradeable market is
// evaluated by strategy.evaluateMarket, both sides priced, and the market with
// the largest edge above MIN_EDGE whose conviction clears the user's threshold
// wins. Returns { match, skips } where skips counts the reasons markets were
// passed over (logged as one line, not one per market).
export function pickBest(events, signals, {
  threshold = 0.5,
  excluded  = new Set(),
  cfg       = strategyConfig(),
} = {}) {
  const skips = {};
  const skip  = reason => { skips[reason] = (skips[reason] || 0) + 1; };
  const candidates = [];

  for (const event of events) {
    if (excluded.has(event.id)) { skip("already holding this event"); continue; }
    for (const market of event.markets || []) {
      if (!isTradeable(event, market)) continue;

      const ev = evaluateMarket(event, market, signals, cfg);
      if (!ev.ok) {
        // Edge failures carry numbers; bucket them so the log stays short.
        skip(ev.reason.startsWith("edge ") ? `edge ≤ MIN_EDGE (${ev.marketType})` : `${ev.marketType}: ${ev.reason}`);
        continue;
      }
      if (ev.conviction < threshold) {
        skip(`conviction below user threshold (${ev.marketType})`);
        continue;
      }
      candidates.push({ event, market, evaluation: ev });
    }
  }

  if (!candidates.length) return { match: null, skips };

  candidates.sort((a, b) => b.evaluation.edge - a.evaluation.edge);
  const best = candidates[0];
  return {
    match: {
      event:      best.event,
      market:     best.market,
      edge:       best.evaluation.edge,
      direction:  best.evaluation.direction,
      evaluation: best.evaluation,
    },
    skips,
  };
}

async function loadEvents(pubKey) {
  const now = Date.now();
  if (!eventCache.data || now - eventCache.ts > CACHE_TTL) {
    const categories = ["crypto", "sports", "finance", "politics", "entertainment"];
    const results    = await Promise.all(
      categories.map(c =>
        getEvents(pubKey, { category: c, size: 50, currency: "NGN" }).catch(() => [])
      )
    );

    const seen = new Set();
    const all  = [];
    categories.forEach((cat, i) => {
      for (const e of results[i] || []) {
        if (!seen.has(e.id)) {
          seen.add(e.id);
          all.push({ ...e, _category: cat });
        }
      }
    });

    eventCache = { data: all, ts: now };
    console.log(`[Scorer] Cache refreshed — ${all.length} events`);
  }
  return eventCache.data;
}

export async function findMarket(
  pubKey,
  preferred      = null,
  excluded       = new Set(),
  strictCategory = false,
  signals        = {},
  { threshold = 0.5, cfg = strategyConfig() } = {}
) {
  const events = await loadEvents(pubKey);

  let pool = preferred
    ? events.filter(e =>
        e._category?.toLowerCase() === preferred.toLowerCase() ||
        e.category?.toLowerCase()  === preferred.toLowerCase()
      )
    : events;

  if (strictCategory && preferred && pool.length === 0) {
    console.log(`[Scorer] No events in "${preferred}" — not falling back`);
    return null;
  }
  if (!strictCategory && preferred && pool.length === 0) pool = events;

  const { match, skips } = pickBest(pool, signals, { threshold, excluded, cfg });

  const skipLine = Object.entries(skips).map(([r, n]) => `${n}× ${r}`).join("; ");
  if (!match) {
    console.log(`[Scorer] No trade (preferred: ${preferred || "all"}) — skipped: ${skipLine || "nothing tradeable"}`);
    return null;
  }

  const e = match.evaluation;
  console.log(
    `[Scorer] Selected "${match.event.title}" | ${e.marketType} | ${e.direction} | ` +
    `p=${e.modelProb.toFixed(3)} price=${e.price.toFixed(3)} fee=${e.feePerShare.toFixed(3)} ` +
    `edge=${e.edge.toFixed(3)}` + (skipLine ? ` | skipped: ${skipLine}` : "")
  );
  return match;
}
