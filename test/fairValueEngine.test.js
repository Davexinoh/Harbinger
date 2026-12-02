import { test } from "node:test";
import assert   from "node:assert/strict";
import pg       from "pg";

process.env.ENCRYPTION_KEY = "0".repeat(64);
process.env.DATABASE_URL   = "postgres://u:p@localhost:5432/test";

// Intercept every query: nothing here talks to a database.
const queries = [];
let nextRows  = [];
pg.Pool.prototype.query   = async function (sql, params) { queries.push({ sql, params }); return { rows: nextRows, rowCount: nextRows.length }; };
pg.Pool.prototype.connect = async function () {
  return { query: async (sql, params) => { queries.push({ sql, params }); return { rows: [], rowCount: 0 }; }, release() {} };
};

const E  = await import("../src/engine/fairValueEngine.js");
const F  = await import("../src/engine/fairValue.js");
const R  = await import("../src/engine/fvReport.js");
const db = await import("../src/db/database.js");
const { executeTrade } = await import("../src/engine/executor.js");
const { pickFairValue } = await import("../src/engine/engineLoop.js");
const { legacyCompositeEnabled, fairValueEnabled } = await import("../src/engine/strategy.js");
const { summarizeEdge } = await import("../src/engine/edgeReport.js");
const { registerCommands } = await import("../src/bot/commands.js");

// ─── Fixtures (shapes from live public Bayse / Binance responses) ────────────

const START = Date.UTC(2026, 11, 1, 23, 45);
const END   = START + 15 * 60_000;
const NOW   = START + 5 * 60_000;
const H_END = Date.UTC(2026, 11, 2, 0, 0);

const btcEvent = {
  id: "e-btc", title: "Bitcoin Up or Down - 15 minutes?", engine: "CLOB", status: "open",
  assetSymbolPair: "BTCUSDT_CHAINLINK_TWAP_60", countdownType: "FIFTEEN_MINUTES",
  slug: `btc-up-or-down-15m-${START}`, closingDate: new Date(END - 60_000).toISOString(),
  eventThreshold: 59497.75,
  markets: [{
    id: "m-btc", status: "open", feePercentage: 10, marketThreshold: 59497.75, minimumOrderAmount: 100,
    outcome1Id: "btc-up", outcome1Label: "Up", outcome1Price: 0.5,
    outcome2Id: "btc-down", outcome2Label: "Down", outcome2Price: 0.5,
  }],
};
const ethHourly = {
  id: "e-eth", title: "Will Ethereum be above $1,661.6937 by 12:00 AM GMT?", engine: "AMM", status: "open",
  assetSymbolPair: "ETHUSDT_CHAINLINK_TWAP_60", countdownType: "HOURLY",
  slug: "eth-up-or-down-1h-december-1-2026-11pm-gmt", closingDate: new Date(H_END - 60_000).toISOString(),
  markets: [{
    id: "m-eth", status: "open", feePercentage: 5, marketThreshold: 1661.6937,
    outcome1Id: "eth-up", outcome1Label: "Up", outcome1Price: 0.3,
    outcome2Id: "eth-down", outcome2Label: "Down", outcome2Price: 0.7,
  }],
};
const doge = { ...btcEvent, id: "e-doge", assetSymbolPair: "DOGEUSDT_CHAINLINK_TWAP_60",
  markets: [{ ...btcEvent.markets[0], id: "m-doge" }] };
const sports = { id: "e-s", title: "Arsenal vs Chelsea", engine: "CLOB",
  markets: [{ id: "m-s", status: "open", outcome1Id: "a", outcome2Id: "b", outcome1Label: "Yes", outcome2Label: "No" }] };

const ANCHOR = { BTCUSDT: 59566.42, ETHUSDT: 1663.285 };
const kline = (openMs, typical) => [openMs, String(typical), String(typical), String(typical), String(typical), "1"];

function binanceMock({ spot = { BTCUSDT: 59566.42, ETHUSDT: 1663.285 }, fail = false } = {}) {
  const calls = [];
  const fn = async path => {
    calls.push(path);
    if (fail) throw new Error("Binance 451");
    if (path.startsWith("/ticker/price")) {
      return Object.entries(spot).map(([symbol, price]) => ({ symbol, price: String(price) }));
    }
    const m = /symbol=(\w+)&interval=1m(?:&startTime=(\d+))?&limit=(\d+)/.exec(path);
    if (!m) throw new Error("unexpected " + path);
    const [, sym, startTime, limit] = m;
    if (startTime) return [kline(Number(startTime), ANCHOR[sym] ?? 100)];
    const base = spot[sym] ?? 100;
    return Array.from({ length: Number(limit) }, (_, i) => kline(NOW - (limit - i) * 60_000, base * Math.exp((i % 2 ? -1 : 1) * 0.0006)));
  };
  fn.calls = calls;
  return fn;
}

const bookRow = (outcomeId, asks, bids, ts = new Date(NOW - 2000).toISOString()) => ({
  marketId: "m-btc", outcomeId, timestamp: ts, lastTradedPrice: 0.5, lastTradedSide: "BUY",
  asks: asks.map(([price, quantity]) => ({ price, quantity, total: 1 })),
  bids: bids.map(([price, quantity]) => ({ price, quantity, total: 1 })),
});

function tickDeps(o = {}) {
  const logged = [];
  const bookCalls = [];
  return {
    logged, bookCalls,
    deps: {
      env: {},
      now: () => NOW,
      getEvents: async () => [btcEvent, ethHourly, doge, sports],
      getBooks: async (ids, opts) => {
        bookCalls.push({ ids, opts });
        return [
          bookRow("btc-up",   [[0.45, 300], [0.46, 50]], [[0.43, 100]]),
          bookRow("btc-down", [[0.57, 200]],             [[0.55, 100]]),
        ];
      },
      insertFvDecisions: async rows => { logged.push(...rows); },
      binance: binanceMock(),
      ...o,
    },
  };
}

// ─── Tick: pricing, books, logging ───────────────────────────────────────────

test("one tick logs one row per eligible market, traded or not", async () => {
  const { deps, logged, bookCalls } = tickDeps();
  const r = await E.runFairValueTick("pk", deps);

  assert.equal(logged.length, 2, "BTC 15m CLOB + ETH 1h AMM; DOGE and sports skipped");
  assert.equal(r.logged, 2);
  assert.ok(r.skipped["DOGE not in FV_ASSETS"]);

  // books: both BTC outcomes in one NGN request, AMM not asked for
  assert.equal(bookCalls.length, 1);
  assert.deepEqual(bookCalls[0].ids, ["btc-up", "btc-down"]);
  assert.equal(bookCalls[0].opts.currency, "NGN");

  const btc = logged.find(x => x.market_id === "m-btc");
  assert.equal(btc.market_type, "BTC_UPDOWN_15M");
  assert.equal(btc.engine, "CLOB");
  assert.equal(btc.strike, 59497.75);
  assert.equal(btc.strike_source, "marketThreshold");
  assert.equal(btc.anchor, 59566.42);
  assert.equal(btc.spot, 59566.42);
  assert.equal(btc.fair_p_up, 0.5, "spot back at the start in Binance terms");
  assert.ok(btc.fair_p_up_raw > 0.6, "raw strike would say Up");
  assert.ok(btc.basis_bps < -11 && btc.basis_bps > -12);
  assert.ok(btc.sigma > 0.2);
  assert.equal(btc.tte_sec, 600);
  assert.equal(btc.window_end, new Date(END).toISOString());
  assert.deepEqual([btc.up_bid, btc.up_bid_size, btc.up_ask, btc.up_ask_size], [0.43, 100, 0.45, 300]);
  assert.deepEqual([btc.down_bid, btc.down_bid_size, btc.down_ask, btc.down_ask_size], [0.55, 100, 0.57, 200]);
  assert.deepEqual(btc.book_levels.up.asks, [[0.45, 300], [0.46, 50]]);
  assert.equal(btc.quote_age_ms, 2000);
  assert.equal(btc.book_currency, "NGN");
  assert.equal(btc.decision, "trade");
  assert.equal(btc.side, "YES");
  assert.ok(btc.edge > 0.02);
  assert.equal(btc.arb, false);

  const eth = logged.find(x => x.market_id === "m-eth");
  assert.equal(eth.engine, "AMM");
  assert.equal(eth.decision, "skip");
  assert.match(eth.reason, /AMM/);
  assert.ok(eth.fair_p_up != null, "AMM still priced for calibration");
  assert.equal(eth.market_p_up, 0.3);
  assert.equal(eth.book_levels, null);

  assert.equal(r.decisions.length, 1);
  assert.equal(r.decisions[0].market.id, "m-btc");
  assert.equal(r.decisions[0].evaluation.model, "fairvalue");
});

test("Binance down: rows still logged with a reason, nothing traded", async () => {
  const { deps, logged } = tickDeps({ binance: binanceMock({ fail: true }) });
  const r = await E.runFairValueTick("pk", deps);
  assert.equal(r.decisions.length, 0);
  assert.equal(logged.length, 2);
  for (const row of logged) {
    assert.equal(row.decision, "skip");
    assert.match(row.reason, /no spot price/);
  }
});

test("a logging failure never breaks the tick", async () => {
  const { deps } = tickDeps({ insertFvDecisions: async () => { throw new Error("db down"); } });
  const r = await E.runFairValueTick("pk", deps);
  assert.equal(r.decisions.length, 1);
});

test("Binance fallback base is tried when the first is geo-blocked", async () => {
  const seen = [];
  const fetchImpl = async url => {
    seen.push(url);
    if (url.startsWith("https://a")) return { ok: false, status: 451 };
    return { ok: true, json: async () => [{ symbol: "BTCUSDT", price: "1" }] };
  };
  const out = await E.binanceGet("/ticker/price", { fetchImpl, bases: ["https://a", "https://b"] });
  assert.deepEqual(seen, ["https://a/ticker/price", "https://b/ticker/price"]);
  assert.equal(out[0].price, "1");
  await assert.rejects(E.binanceGet("/x", { fetchImpl: async () => ({ ok: false, status: 451 }), bases: ["https://a"] }), /451/);
});

// ─── SQL: DDL, insert, retention ─────────────────────────────────────────────

test("schema creates the log tables and trade columns idempotently", async () => {
  queries.length = 0;
  await db.initSchema();
  const sql = queries.map(q => q.sql).join("\n");
  assert.match(sql, /CREATE TABLE IF NOT EXISTS fv_decisions/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS fv_outcomes/);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS fv_decisions_ts/);
  for (const col of ["strategy TEXT", "requested_amount REAL", "fill_shortfall REAL"]) {
    assert.match(sql, new RegExp(`ALTER TABLE trades ADD COLUMN IF NOT EXISTS ${col}`), col);
  }
  for (const c of db.FV_COLUMNS) assert.match(sql, new RegExp(`\\b${c}\\b`), c);
});

test("insert SQL: one tuple per row, placeholders match params, levels as JSONB", async () => {
  const { deps, logged } = tickDeps();
  await E.runFairValueTick("pk", deps);
  const { text, params } = db.fvInsertSql(logged);
  const ph = [...text.matchAll(/\$(\d+)/g)].map(m => +m[1]);
  assert.equal(Math.max(...ph), params.length);
  assert.equal(params.length, logged.length * db.FV_COLUMNS.length);
  assert.match(text, /::jsonb/);
  const i = db.FV_COLUMNS.indexOf("book_levels");
  assert.equal(typeof params[i], "string");
  assert.deepEqual(JSON.parse(params[i]).up.asks[0], [0.45, 300]);

  const q = [];
  const n = await db.insertFvDecisions(logged, async (t, p) => { q.push({ t, p }); return { rowCount: logged.length }; });
  assert.equal(n, 2);
  assert.equal(await db.insertFvDecisions([], async () => { throw new Error("no"); }), 0);
});

test("retention deletes by age, then caps the row count", async () => {
  const q = [];
  await db.pruneFvDecisions({ retentionDays: 14, maxRows: 100000 },
    async (t, p) => { q.push({ t, p }); return { rowCount: 3 }; });
  assert.match(q[0].t, /DELETE FROM fv_decisions WHERE ts < NOW\(\)/);
  assert.deepEqual(q[0].p, [14]);
  assert.match(q[1].t, /ORDER BY id DESC OFFSET \$1 LIMIT 1/);
  assert.deepEqual(q[1].p, [100000]);
  assert.match(q[2].t, /DELETE FROM fv_outcomes/);
});

test("prune runs at most hourly; log config defaults and bounds", async () => {
  E._resetPrune();
  let calls = 0, now = 1_000_000_000;
  const deps = { env: {}, now: () => now, pruneFvDecisions: async a => { calls++; assert.deepEqual(a, { retentionDays: 14, maxRows: 100000 }); return { deleted: 0 }; } };
  await E.maybePrune(deps);
  await E.maybePrune(deps);
  assert.equal(calls, 1);
  now += 3_600_001;
  await E.maybePrune(deps);
  assert.equal(calls, 2);
  const c = E.logConfig({ FV_LOG_MAX_ROWS: "10", FV_LOG_RETENTION_DAYS: "3", FV_BOOK_CURRENCY: "usd" });
  assert.equal(c.maxRows, 100000, "below the floor falls back");
  assert.equal(c.retentionDays, 3);
  assert.equal(c.currency, "USD");
});

// ─── Settlement for calibration ──────────────────────────────────────────────

test("winnerUp reads resolvedOutcomeId, then the YES/NO label", () => {
  const m = { outcome1Id: "u", outcome2Id: "d" };
  assert.equal(E.winnerUp({ ...m, resolvedOutcomeId: "u" }, "u"), true);
  assert.equal(E.winnerUp({ ...m, resolvedOutcomeId: "d" }, "u"), false);
  assert.equal(E.winnerUp({ ...m, resolvedOutcome: "NO" }, "u"), false);
  assert.equal(E.winnerUp({ ...m, resolvedOutcome: "YES" }, "u"), true);
  assert.equal(E.winnerUp({ ...m, resolvedOutcome: "YES" }, "d"), false);
  assert.equal(E.winnerUp({ ...m, resolvedOutcome: "" }, "u"), null);
});

test("settle records Bayse's result and Binance's own start→end move", async () => {
  const up = [];
  const deps = {
    env: {}, now: () => END + 10 * 60_000,
    getUnsettledFvMarkets: async () => [
      { market_id: "m-btc", event_id: "e-btc", up_outcome_id: "btc-up", asset: "BTC",
        window_start: new Date(START).toISOString(), window_end: new Date(END).toISOString(), attempts: 0 },
      { market_id: "m-open", event_id: "e-open", up_outcome_id: "x", asset: "BTC",
        window_start: null, window_end: new Date(END).toISOString(), attempts: 30 },
    ],
    getEventById: async (pk, id) => id === "e-btc"
      ? { markets: [{ id: "m-btc", status: "resolved", resolvedOutcome: "NO", resolvedOutcomeId: "btc-down", outcome1Id: "btc-up", outcome2Id: "btc-down" }] }
      : { markets: [{ id: "m-open", status: "open" }] },
    upsertFvOutcome: async o => up.push(o),
    binance: async path => {
      const t = Number(/startTime=(\d+)/.exec(path)[1]);
      return [kline(t, t === START - 60_000 ? 100 : 99)];   // Binance fell too
    },
  };
  const r = await E.settleFvOutcomes("pk", deps);
  assert.deepEqual(r, { checked: 2, settled: 1 });
  assert.equal(up[0].up_won, false);
  assert.equal(up[0].binance_up, false);
  assert.equal(up[0].status, "resolved");
  assert.equal(up[1].up_won, null);
  assert.equal(up[1].status, "unknown", "gives up after 30 attempts");
});

// ─── Executor: depth-capped paper fills, paper-only ──────────────────────────

async function fvEvaluation(books) {
  const { deps } = tickDeps(books ? { getBooks: async () => books } : {});
  const r = await E.runFairValueTick("pk", deps);
  return r.decisions[0];
}

function execDeps(env = {}) {
  const calls = { claim: [], final: [], fail: [], quote: 0, order: 0 };
  return {
    calls,
    deps: {
      env, decrypt: v => v,
      isHalted: async () => false,
      getExposure: async () => ({ realisedNet24h: 0, openStake: 0 }),
      getWalletAssets: async () => ({ assets: [{ symbol: "NGN", availableBalance: 50_000, wagerActivity: "ACTIVE" }] }),
      claimTrade: async t => { calls.claim.push(t); return 11; },
      finalizeTrade: async (id, t) => { calls.final.push(t); },
      failTrade: async (id, s, e) => { calls.fail.push({ s, e }); },
      markTradeUncertain: async () => {}, failTradeAfterOrder: async () => {},
      getQuote: async () => { calls.quote++; throw new Error("no quote for FV"); },
      placeOrder: async () => { calls.order++; throw new Error("no orders"); },
    },
  };
}
const user = (o = {}) => ({ chat_id: 7, bayse_pub_key: "pk", bayse_sec_key: "sk", threshold: 0.5, max_trade_amount: 1000, ...o });

test("paper fair-value fill is simulated at the best ask, within top-of-book size", async () => {
  const m = await fvEvaluation();
  const { deps, calls } = execDeps();
  const r = await executeTrade(user({ max_trade_amount: 200 }), m, {}, deps);
  assert.equal(r.mode, "paper");
  assert.equal(calls.quote, 0);
  assert.equal(calls.order, 0);
  const c = calls.claim[0];
  assert.equal(c.strategy, "fairvalue");
  assert.equal(c.signal_source, "fairvalue");
  assert.equal(c.outcome_id, "btc-up");
  assert.equal(c.signal_components.model, "fairvalue");
  assert.equal(c.signal_components.strike, 59497.75);
  const f = calls.final[0];
  assert.equal(f.fill_price, 0.45);
  assert.equal(f.edge_fee_source, "book");
  assert.equal(f.fill_shortfall, 0);
  assert.equal(f.amount, c.amount);
  assert.equal(f.payout_per_share, 100);
});

test("paper fair-value fill is capped at the top level and records the shortfall", async () => {
  const m = await fvEvaluation([
    bookRow("btc-up",   [[0.45, 4], [0.46, 5000]], [[0.43, 100]]),   // ₦180 at the top
    bookRow("btc-down", [[0.57, 200]], [[0.55, 100]]),
  ]);
  const { deps, calls } = execDeps();
  const r = await executeTrade(user({ max_trade_amount: 1000 }), m, {}, deps);
  const f = calls.final[0];
  assert.equal(f.amount, 180);
  assert.ok(f.fill_shortfall > 0);
  assert.equal(f.amount + f.fill_shortfall, calls.claim[0].amount);
  assert.equal(r.shortfall, f.fill_shortfall);
});

test("top of book under the minimum order: trade skipped, market freed", async () => {
  const m = await fvEvaluation([
    bookRow("btc-up",   [[0.45, 1]], [[0.43, 100]]),                  // ₦45 at the top
    bookRow("btc-down", [[0.57, 200]], [[0.55, 100]]),
  ]);
  const { deps, calls } = execDeps();
  await assert.rejects(executeTrade(user(), m, {}, deps), e => e.blocked && /minimum order/.test(e.message));
  assert.equal(calls.fail[0].s, "skipped");
  assert.equal(calls.final.length, 0);
});

test("fair value never goes live without FV_LIVE=on, even with TRADING_MODE=live and /golive", async () => {
  const m = await fvEvaluation();
  const { deps, calls } = execDeps({ TRADING_MODE: "live" });
  await assert.rejects(executeTrade(user({ trading_mode: "live" }), m, {}, deps), e => e.blocked && /paper-only/.test(e.message));
  assert.equal(calls.claim.length, 0);
  assert.equal(calls.order, 0);
});

// ─── Engine glue and flags ───────────────────────────────────────────────────

test("pickFairValue respects the user's category and open positions", () => {
  const d = [{ event: { id: "a" }, evaluation: { edge: 0.1 } }, { event: { id: "b" }, evaluation: { edge: 0.05 } }];
  assert.equal(pickFairValue(d).event.id, "a");
  assert.equal(pickFairValue(d, { excluded: new Set(["a"]) }).event.id, "b");
  assert.equal(pickFairValue(d, { preferred: "crypto" }).event.id, "a");
  assert.equal(pickFairValue(d, { preferred: "sports" }), null);
  assert.equal(pickFairValue([], {}), null);
});

test("flags: fair value on and PR 4 composite off by default", () => {
  assert.equal(fairValueEnabled({}), true);
  assert.equal(fairValueEnabled({ FAIR_VALUE: "off" }), false);
  assert.equal(legacyCompositeEnabled({}), false);
  assert.equal(legacyCompositeEnabled({ LEGACY_COMPOSITE: "on" }), true);
});

// ─── Report ──────────────────────────────────────────────────────────────────

function lcg(seed) { let s = seed; return () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296); }

test("calibration slope ≈ 1 on calibrated data, < 1 when overconfident", () => {
  const rnd = lcg(42);
  const cal = [], over = [];
  for (let i = 0; i < 4000; i++) {
    const p = 0.05 + 0.9 * rnd();
    const y = rnd() < p;
    cal.push([p, y]);
    // overconfident: reported p pushed away from 0.5
    const q = Math.min(0.99, Math.max(0.01, 0.5 + 1.8 * (p - 0.5)));
    over.push([q, y]);
  }
  const a = R.calibrationSlope(cal), b = R.calibrationSlope(over);
  assert.ok(Math.abs(a.b - 1) < 0.15, `calibrated slope ${a.b}`);
  assert.ok(b.b < 0.8, `overconfident slope ${b.b}`);
  assert.equal(R.calibrationSlope([[0.6, true]]), null);
});

test("edge-by-TTE buckets, >fee share, size at the ask, arb count", () => {
  const rows = [
    { market_id: "a", engine: "CLOB", tte_sec: 700, edge_up: 0.05, edge_down: -0.1, up_ask: 0.4, up_ask_size: 10, down_ask: 0.62, down_ask_size: 5, decision: "trade", arb: false },
    { market_id: "a", engine: "CLOB", tte_sec: 640, edge_up: -0.01, edge_down: -0.03, up_ask: 0.5, up_ask_size: 10, down_ask: 0.52, down_ask_size: 5, decision: "no_edge", arb: false },
    { market_id: "b", engine: "CLOB", tte_sec: 100, edge_up: -0.2, edge_down: 0.01, up_ask: 0.7, up_ask_size: 1, down_ask: 0.28, down_ask_size: 3, decision: "no_edge", arb: true },
    { market_id: "c", engine: "AMM", tte_sec: 100, fair_p_up: 0.3 },
  ];
  const s = R.summarizeFairValue({ decisions: rows, trades: [] });
  const b10 = s.tte.find(b => b.bucket === "10–15m");
  assert.equal(b10.n, 2);
  assert.equal(b10.markets, 1);
  assert.equal(b10.overFee, 0.5);
  assert.equal(b10.overMin, 0.5);
  assert.equal(b10.sizeNgn, 400);       // 10 shares × ₦40
  const b1 = s.tte.find(b => b.bucket === "1–3m");
  assert.equal(b1.overFee, 1);
  assert.equal(b1.overMin, 0);
  assert.equal(s.arb, 1);
  assert.equal(s.traded, 1);
  assert.equal(s.tte.reduce((a, b) => a + b.n, 0), 3, "AMM rows have no book");
});

test("report: calibration buckets, Brier vs market, basis disagreement, paper fills", () => {
  const rows = [];
  for (let i = 0; i < 20; i++) {
    rows.push({ market_id: `m${i}`, engine: "CLOB", tte_sec: 300, fair_p_up: i < 10 ? 0.2 : 0.8, fair_p_up_raw: 0.5,
      market_p_up: 0.5, up_won: i < 10 ? i < 2 : i < 18, binance_up: i === 2 ? true : i < 10 ? i < 2 : i < 18,
      basis_bps: -11, edge_up: 0, edge_down: 0, up_ask: 0.5, down_ask: 0.5 });
  }
  const trades = [
    { market_id: "m1", market_type: "BTC_UPDOWN_15M", strategy: "fairvalue", amount: 180, requested_amount: 300, fill_shortfall: 120, pnl: 200, model_prob: 0.6, entry_price: 0.45, entry_fee_per_share: 0.03, edge: 0.12 },
    { market_id: "m2", market_type: "BTC_UPDOWN_15M", strategy: "fairvalue", amount: 100, requested_amount: 100, fill_shortfall: 0, pnl: -100, model_prob: 0.6, entry_price: 0.45, entry_fee_per_share: 0.03, edge: 0.12 },
  ];
  const s = R.summarizeFairValue({ decisions: rows, trades });
  assert.equal(s.calib.n, 20);
  assert.equal(s.calib.buckets.length, 2);
  assert.ok(s.calib.brier < s.calib.brierMkt, "fair p beats a 50/50 market mid here");
  assert.equal(s.basis.medianBps, -11);
  assert.equal(s.basis.compared, 20);
  assert.equal(s.basis.disagree, 1);
  assert.equal(s.fill.capped, 1);
  assert.equal(s.fill.fillRatio, 280 / 400);
  assert.equal(s.paper.n, 2);
  const txt = R.formatFairValueReport(s);
  for (const re of [/EDGE AFTER FEE/, /PAPER/, /CALIBRATION/, /slope/, /Brier/, /BASIS/, /capped 1\/2/]) assert.match(txt, re);
  assert.ok(txt.length < 4000);
  assert.match(R.formatFairValueReport(R.summarizeFairValue({})), /No fair-value decisions/);
});

test("/edge shows fair-value trades apart from PR 4 trades of the same type", () => {
  const s = summarizeEdge([
    { market_id: "a", market_type: "BTC_UPDOWN_15M", strategy: "fairvalue", amount: 100, pnl: 10 },
    { market_id: "b", market_type: "BTC_UPDOWN_15M", strategy: null, amount: 100, pnl: -100 },
  ]);
  assert.deepEqual(s.byType.map(g => g.type).sort(), ["BTC_UPDOWN_15M", "FV BTC_UPDOWN_15M"]);
});

test("/fairvalue is admin-only and replies with the report", async () => {
  const sent = [], handlers = [];
  const bot = { onText(re, fn) { handlers.push([re, fn]); }, on() {}, async sendMessage(id, text) { sent.push({ id, text }); }, async deleteMessage() {} };
  registerCommands(bot);
  const [re, handler] = handlers.find(([r]) => r.test("/fairvalue"));
  process.env.ADMIN_CHAT_IDS = "111";
  await handler({ chat: { id: 222 }, text: "/fairvalue" }, "/fairvalue".match(re));
  assert.equal(sent.length, 0);
  queries.length = 0;
  nextRows = [];
  await handler({ chat: { id: 111 }, text: "/fairvalue 3" }, "/fairvalue 3".match(re));
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /fair value/);
  assert.deepEqual(queries[0].params[0], 3, "days argument reaches the query");
  delete process.env.ADMIN_CHAT_IDS;
});

test("getBooks: one public GET, every outcome as outcomeId[], depth and currency", async () => {
  const { getBooks } = await import("../src/bayse/client.js");
  let url;
  const out = await getBooks(["u", "d"], { depth: 3, currency: "NGN" },
    async u => { url = u; return { ok: true, text: async () => JSON.stringify([{ outcomeId: "u" }]) }; });
  const q = new URL(url);
  assert.equal(q.pathname, "/v1/pm/books");
  assert.deepEqual(q.searchParams.getAll("outcomeId[]"), ["u", "d"]);
  assert.equal(q.searchParams.get("depth"), "3");
  assert.equal(q.searchParams.get("currency"), "NGN");
  assert.equal(out.length, 1);
  await assert.rejects(getBooks(["u"], {}, async () => ({ ok: false, status: 404, text: async () => "nope" })), /Bayse books 404/);
});
