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

const { wilson, summarizeEdge, formatEdgeReport } = await import("../src/engine/edgeReport.js");
const db = await import("../src/db/database.js");
const { registerCommands } = await import("../src/bot/commands.js");

const row = (o) => ({ market_id: "m", market_type: "BTC_UPDOWN_15M", amount: 100, pnl: -100,
  model_prob: 0.6, entry_price: 0.5, entry_fee_per_share: 0.025, edge: 0.075, ...o });

// ─── Summary math ────────────────────────────────────────────────────────────

test("wilson interval brackets the rate and narrows with n", () => {
  const a = wilson(55, 100), b = wilson(550, 1000);
  assert.ok(a.lo < 0.55 && a.hi > 0.55);
  assert.ok(b.hi - b.lo < a.hi - a.lo);
  assert.deepEqual(wilson(0, 0), { lo: null, hi: null });
});

test("summarizeEdge groups by market type with hit-rate, break-even, edge and EV/₦100", () => {
  const rows = [
    row({ market_id: "a", pnl: 90 }), row({ market_id: "a", pnl: 90 }),  // two users, one market
    row({ market_id: "b", pnl: -100 }),
    row({ market_id: "c", pnl: 90 }),
    row({ market_id: "x", market_type: "ETH_UPDOWN", pnl: -100, edge: 0.03 }),
    row({ market_id: "y", market_type: null, model_prob: null, entry_price: null, entry_fee_per_share: null, edge: null, pnl: 50 }),
  ];
  const s = summarizeEdge(rows);
  assert.equal(s.total.n, 6);
  const btc = s.byType.find(g => g.type === "BTC_UPDOWN_15M");
  assert.equal(btc.n, 4);
  assert.equal(btc.markets, 3, "distinct markets, not trades");
  assert.equal(btc.wins, 3);
  assert.equal(btc.hitRate, 0.75);
  assert.equal(btc.breakEven, 0.525);
  assert.equal(btc.modelProb, 0.6);
  assert.equal(btc.edge, 0.075);
  assert.equal(btc.evPer100, (90 + 90 - 100 + 90) / 400 * 100);
  const legacy = s.byType.find(g => g.type.startsWith("legacy"));
  assert.equal(legacy.n, 1);
  assert.equal(legacy.edge, null);
});

test("formatEdgeReport handles empty and populated data", () => {
  assert.match(formatEdgeReport(summarizeEdge([])), /No settled paper trades/);
  const txt = formatEdgeReport(summarizeEdge([row({ pnl: 90 }), row({ market_id: "z" })]));
  assert.match(txt, /BTC_UPDOWN_15M/);
  assert.match(txt, /break-even 52\.5%/);
  assert.match(txt, /EV\/₦100/);
});

// ─── Schema and SQL ──────────────────────────────────────────────────────────

test("migrations add every strategy column idempotently", async () => {
  queries.length = 0;
  await db.initSchema();
  const sql = queries.map(q => q.sql).join("\n");
  for (const col of ["model_prob REAL", "entry_price REAL", "entry_fee_per_share REAL", "edge REAL",
                     "edge_fee_source TEXT", "market_type TEXT", "signal_components JSONB"]) {
    assert.match(sql, new RegExp(`ALTER TABLE trades ADD COLUMN IF NOT EXISTS ${col}`), col);
  }
});

test("claimTrade writes the strategy record; placeholders match params", async () => {
  queries.length = 0; nextRows = [{ id: 9 }];
  const id = await db.claimTrade({
    chat_id: "1", event_id: "e", market_id: "m", event_title: "t", outcome: "NO", amount: 100,
    mode: "paper", outcome_id: "down", model_prob: 0.6, entry_price: 0.5, entry_fee_per_share: 0.026,
    edge: 0.074, edge_fee_source: "default", market_type: "BTC_UPDOWN_15M", signal_components: { used: {} },
  });
  assert.equal(id, 9);
  const { sql, params } = queries[0];
  const maxPh = Math.max(...[...sql.matchAll(/\$(\d+)/g)].map(m => +m[1]));
  assert.equal(maxPh, params.length);
  assert.equal(params[11], 0.6);
  assert.equal(params[16], "BTC_UPDOWN_15M");
  assert.equal(params[17], JSON.stringify({ used: {} }));
  nextRows = [];
});

test("finalizeTrade keeps the claim's edge unless the quote overrides it", async () => {
  queries.length = 0;
  await db.finalizeTrade(1, { amount: 100, fill_price: 0.51, edge: 0.05, edge_fee_source: "quote" });
  const { sql, params } = queries[0];
  assert.match(sql, /edge=COALESCE\(\$10, edge\)/);
  assert.equal(params.length, 12);
  assert.equal(params[9], 0.05);
  assert.match(sql, /fill_shortfall=COALESCE\(\$12, fill_shortfall\)/);
});

test("getSettledPaperTrades reads only resolved paper trades", async () => {
  queries.length = 0;
  await db.getSettledPaperTrades();
  assert.match(queries[0].sql, /mode='paper' AND status='resolved'/);
});

// ─── /edge command ───────────────────────────────────────────────────────────

function fakeBot() {
  const handlers = [], sent = [];
  return {
    handlers, sent,
    onText(re, fn) { handlers.push([re, fn]); },
    on() {},
    async sendMessage(chatId, text) { sent.push({ chatId, text }); },
    async deleteMessage() {},
  };
}

test("/edge is admin-only and replies with the report", async () => {
  const bot = fakeBot();
  registerCommands(bot);
  const [, handler] = bot.handlers.find(([re]) => re.test("/edge"));
  process.env.ADMIN_CHAT_IDS = "111";

  await handler({ chat: { id: 222 }, text: "/edge" });
  assert.equal(bot.sent.length, 0, "non-admin gets nothing");

  nextRows = [row({ pnl: 90 })];
  await handler({ chat: { id: 111 }, text: "/edge" });
  assert.equal(bot.sent.length, 1);
  assert.match(bot.sent[0].text, /HARBINGER  \/\/  edge/);
  nextRows = [];
  delete process.env.ADMIN_CHAT_IDS;
});
