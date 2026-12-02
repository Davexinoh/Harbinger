import pg from "pg";
import { migrateLegacySecrets } from "./secretMigration.js";
const { Pool } = pg;

// Managed Postgres behind a public hostname (Render, Railway's public proxy,
// Supabase, Neon) requires TLS. Railway's private network and local dev speak
// plaintext — handing `pg` an ssl object there fails the connection outright
// with "The server does not support SSL connections".
function sslConfig() {
  if (process.env.PGSSL === "disable") return false;
  if (process.env.PGSSL === "require")  return { rejectUnauthorized: false };

  const url = process.env.DATABASE_URL || "";
  const plaintextHost = /@(localhost|127\.0\.0\.1|\[::1\]|[^/@]*\.railway\.internal)(:\d+)?\//.test(url);
  return plaintextHost ? false : { rejectUnauthorized: false };
}

// Fill-realism log: one row per priced market per engine tick, traded or not
// (engine/fairValueEngine.js). Bounded by FV_LOG_RETENTION_DAYS and
// FV_LOG_MAX_ROWS, pruned hourly. fv_outcomes holds each logged market's result
// once it settles, for calibration. All idempotent.
export const FV_DDL = [
  `CREATE TABLE IF NOT EXISTS fv_decisions (
     id              BIGSERIAL PRIMARY KEY,
     ts              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     event_id        TEXT,
     market_id       TEXT NOT NULL,
     market_type     TEXT,
     asset           TEXT,
     engine          TEXT,
     window_start    TIMESTAMPTZ,
     window_end      TIMESTAMPTZ,
     tte_sec         REAL,
     spot            DOUBLE PRECISION,
     strike          DOUBLE PRECISION,
     strike_source   TEXT,
     anchor          DOUBLE PRECISION,
     basis_bps       REAL,
     sigma           REAL,
     sigma_raw       REAL,
     vol_n           INTEGER,
     fair_p_up       REAL,
     fair_p_up_raw   REAL,
     market_p_up     REAL,
     fee_rate        REAL,
     up_outcome_id   TEXT,
     down_outcome_id TEXT,
     up_bid          REAL,
     up_bid_size     REAL,
     up_ask          REAL,
     up_ask_size     REAL,
     down_bid        REAL,
     down_bid_size   REAL,
     down_ask        REAL,
     down_ask_size   REAL,
     book_levels     JSONB,
     book_ts         TIMESTAMPTZ,
     quote_age_ms    INTEGER,
     book_currency   TEXT,
     edge_up         REAL,
     edge_down       REAL,
     complement_cost REAL,
     arb             BOOLEAN NOT NULL DEFAULT FALSE,
     decision        TEXT NOT NULL,
     side            TEXT,
     edge            REAL,
     reason          TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS fv_decisions_ts     ON fv_decisions (ts)`,
  `CREATE INDEX IF NOT EXISTS fv_decisions_market ON fv_decisions (market_id)`,
  `CREATE INDEX IF NOT EXISTS fv_decisions_window_end ON fv_decisions (window_end)`,
  `CREATE TABLE IF NOT EXISTS fv_outcomes (
     market_id     TEXT PRIMARY KEY,
     event_id      TEXT,
     up_outcome_id TEXT,
     window_start  TIMESTAMPTZ,
     window_end    TIMESTAMPTZ,
     up_won        BOOLEAN,
     binance_up    BOOLEAN,
     status        TEXT NOT NULL DEFAULT 'pending',
     attempts      INTEGER NOT NULL DEFAULT 0,
     checked_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     resolved_at   TIMESTAMPTZ
   )`,
];

// Live fair-value orders (engine/liveExec.js): one row per live order, keyed
// by its trade. Holds the decision it acted on (decided_at joins
// fv_decisions on market_id + ts), the quote, the limit sent, and the fill as
// Bayse reported it, so fill realism can be measured against paper.
export const LIVE_DDL = [
  `CREATE TABLE IF NOT EXISTS fv_live_orders (
     trade_id          INTEGER PRIMARY KEY,
     chat_id           TEXT,
     event_id          TEXT,
     market_id         TEXT NOT NULL,
     outcome_id        TEXT,
     direction         TEXT,
     decided_at        TIMESTAMPTZ,
     model_prob        REAL,
     fee_rate          REAL,
     decision_ask      REAL,
     decision_ask_size REAL,
     decision_edge     REAL,
     quote_price       REAL,
     quote_qty         REAL,
     quote_fee         REAL,
     quote_amount      REAL,
     quote_complete    BOOLEAN,
     quote_edge        REAL,
     limit_price       REAL,
     time_in_force     TEXT,
     requested_amount  REAL,
     order_id          TEXT,
     order_status      TEXT,
     engine            TEXT,
     filled_amount     REAL,
     avg_fill_price    REAL,
     fee               REAL,
     quantity          REAL,
     quantity_source   TEXT,
     fill_edge         REAL,
     attempts          INTEGER NOT NULL DEFAULT 0,
     last_error        TEXT,
     raw               JSONB,
     created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS fv_live_orders_status ON fv_live_orders (order_status)`,
];

// Order states the reconciler keeps polling. Everything else is final.
export const LIVE_OPEN_ORDER_STATES = ["submitting", "unknown", "pending", "open", "partial_filled", "unpriced"];

export const FV_COLUMNS = [
  "ts", "event_id", "market_id", "market_type", "asset", "engine", "window_start", "window_end",
  "tte_sec", "spot", "strike", "strike_source", "anchor", "basis_bps", "sigma", "sigma_raw", "vol_n",
  "fair_p_up", "fair_p_up_raw", "market_p_up", "fee_rate", "up_outcome_id", "down_outcome_id",
  "up_bid", "up_bid_size", "up_ask", "up_ask_size", "down_bid", "down_bid_size", "down_ask",
  "down_ask_size", "book_levels", "book_ts", "quote_age_ms", "book_currency", "edge_up", "edge_down",
  "complement_cost", "arb", "decision", "side", "edge", "reason",
];

let pool;
export function getPool() {
  if (!pool) {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: sslConfig(),
    });
    pool.on("error", err => console.error("[DB] Pool error:", err.message));
  }
  return pool;
}

export async function initSchema() {
  const client = await getPool().connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        chat_id            TEXT PRIMARY KEY,
        username           TEXT,
        bayse_pub_key      TEXT,
        bayse_sec_key      TEXT,
        threshold          REAL    NOT NULL DEFAULT 0.50,
        max_trade_amount   REAL    NOT NULL DEFAULT 200,
        preferred_category TEXT    NOT NULL DEFAULT 'all',
        engine_active      INTEGER NOT NULL DEFAULT 0,
        setup_step         TEXT,
        created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS trades (
        id             SERIAL PRIMARY KEY,
        chat_id        TEXT    NOT NULL,
        event_id       TEXT    NOT NULL,
        market_id      TEXT    NOT NULL,
        event_title    TEXT    NOT NULL,
        outcome_label  TEXT,
        signal_source  TEXT,
        side           TEXT    NOT NULL DEFAULT 'BUY',
        outcome        TEXT    NOT NULL,
        amount         REAL    NOT NULL,
        fill_price     REAL,
        status         TEXT    NOT NULL DEFAULT 'open',
        pnl            REAL,
        bayse_order_id TEXT,
        executed_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        resolved_at    TIMESTAMPTZ
      );
    `);

    // Live migrations
    const migrations = [
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS preferred_category TEXT NOT NULL DEFAULT 'all'`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS max_trade_amount REAL NOT NULL DEFAULT 200`,
      `ALTER TABLE trades ADD COLUMN IF NOT EXISTS outcome_label TEXT`,
      `ALTER TABLE trades ADD COLUMN IF NOT EXISTS bayse_order_id TEXT`,
      `ALTER TABLE trades ADD COLUMN IF NOT EXISTS fill_price REAL`,
      // Paper mode. Existing users land on 'paper' via the column default, so
      // deploying this switches everyone off live trading until they opt in.
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS trading_mode TEXT NOT NULL DEFAULT 'paper'`,
      // Trades placed before this column existed were real orders.
      `ALTER TABLE trades ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'live'`,
      `ALTER TABLE trades ADD COLUMN IF NOT EXISTS quantity REAL`,
      `ALTER TABLE trades ADD COLUMN IF NOT EXISTS fee REAL`,
      `ALTER TABLE trades ADD COLUMN IF NOT EXISTS payout_per_share REAL`,
      // Update existing users threshold to 0.50 if still at old default 0.60
      `UPDATE users SET threshold = 0.50 WHERE threshold = 0.60`,
      // Risk guards. Cooldown lives in Postgres so a restart can't reset it.
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS last_trade_at TIMESTAMPTZ`,
      `ALTER TABLE trades ADD COLUMN IF NOT EXISTS last_error TEXT`,
      `CREATE TABLE IF NOT EXISTS system_state (
         key        TEXT PRIMARY KEY,
         value      TEXT NOT NULL,
         updated_by TEXT,
         updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       )`,
      // The Bayse outcome ID actually bought. The resolver settles on this,
      // not on label matching. NULL on trades placed before this column.
      `ALTER TABLE trades ADD COLUMN IF NOT EXISTS outcome_id TEXT`,
      // Strategy record (see engine/strategy.js). What the model believed at
      // entry, so settled trades can measure calibration and EV per market
      // type. NULL on trades placed before these columns existed.
      //   model_prob          model probability the bought side wins
      //   entry_price         share price the edge was computed on (quote price in paper)
      //   entry_fee_per_share fee in probability units (₦ per ₦1 of payout)
      //   edge                model_prob − entry_price − entry_fee_per_share
      //   edge_fee_source     'quote' (real Bayse fee) or 'default' (FEE_PCT)
      //   market_type         e.g. BTC_UPDOWN_15M
      //   signal_components   JSON: components used, raw signal scores, composite, p_up
      `ALTER TABLE trades ADD COLUMN IF NOT EXISTS model_prob REAL`,
      `ALTER TABLE trades ADD COLUMN IF NOT EXISTS entry_price REAL`,
      `ALTER TABLE trades ADD COLUMN IF NOT EXISTS entry_fee_per_share REAL`,
      `ALTER TABLE trades ADD COLUMN IF NOT EXISTS edge REAL`,
      `ALTER TABLE trades ADD COLUMN IF NOT EXISTS edge_fee_source TEXT`,
      `ALTER TABLE trades ADD COLUMN IF NOT EXISTS market_type TEXT`,
      `ALTER TABLE trades ADD COLUMN IF NOT EXISTS signal_components JSONB`,
      // Fair-value strategy (engine/fairValue.js). strategy is 'fairvalue' or
      // NULL (PR 4 composite / legacy). Paper fair-value fills are capped at
      // the top-of-book size: requested_amount is what sizing wanted,
      // fill_shortfall what the top level couldn't hold.
      `ALTER TABLE trades ADD COLUMN IF NOT EXISTS strategy TEXT`,
      `ALTER TABLE trades ADD COLUMN IF NOT EXISTS requested_amount REAL`,
      `ALTER TABLE trades ADD COLUMN IF NOT EXISTS fill_shortfall REAL`,
      ...FV_DDL,
      ...LIVE_DDL,
    ];

    for (const m of migrations) {
      try { await client.query(m); } catch (_) {}
    }

    // One pending-or-open position per user per market, enforced by Postgres.
    // This is the dedupe: a second instance, a restart, or the engine and the
    // sniper racing each other all hit the same unique index.
    // If old duplicate open rows exist the index can't be built. Say so loudly
    // rather than swallowing it: without it, dedupe falls back to the claim
    // query alone.
    try {
      await client.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS trades_one_active_per_market
        ON trades (chat_id, market_id)
        WHERE status IN ('pending', 'open')
      `);
    } catch (err) {
      console.error(
        "[DB] Could not create trades_one_active_per_market (duplicate open trades?):",
        err.message
      );
    }

    // Re-encrypt any Bayse keys still in the legacy CBC format as GCM.
    // Imported lazily so this module stays importable without ENCRYPTION_KEY.
    // A failure here is logged and startup continues: decrypt() still reads
    // CBC, so unmigrated rows keep working and the next start retries them.
    try {
      const enc = await import("../utils/encryption.js");
      await migrateLegacySecrets((sql, params) => client.query(sql, params), enc);
    } catch (err) {
      console.error("[DB] Secret migration failed:", err.message);
    }

    console.log("[DB] Schema ready");
  } finally {
    client.release();
  }
}

// ─── Users ────────────────────────────────────────────────────────────────────

export async function upsertUser(chatId, username) {
  await getPool().query(`
    INSERT INTO users (chat_id, username)
    VALUES ($1, $2)
    ON CONFLICT (chat_id) DO UPDATE SET username = EXCLUDED.username
  `, [String(chatId), username || null]);
}

export async function getUser(chatId) {
  const r = await getPool().query(
    "SELECT * FROM users WHERE chat_id=$1",
    [String(chatId)]
  );
  return r.rows[0] || null;
}

export async function updateUser(chatId, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  const set  = keys.map((k, i) => `${k}=$${i + 1}`).join(", ");
  await getPool().query(
    `UPDATE users SET ${set} WHERE chat_id=$${keys.length + 1}`,
    [...keys.map(k => fields[k]), String(chatId)]
  );
}

export async function getActiveUsers() {
  const r = await getPool().query(`
    SELECT * FROM users
    WHERE engine_active = 1
      AND bayse_pub_key IS NOT NULL
      AND bayse_sec_key IS NOT NULL
  `);
  return r.rows;
}

// ─── Trades ───────────────────────────────────────────────────────────────────

export async function insertTrade(t) {
  const r = await getPool().query(`
    INSERT INTO trades
      (chat_id, event_id, market_id, event_title, outcome_label,
       signal_source, side, outcome, amount, fill_price, status, bayse_order_id,
       mode, quantity, fee, payout_per_share)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
    RETURNING id
  `, [
    t.chat_id, t.event_id, t.market_id, t.event_title,
    t.outcome_label || null, t.signal_source || null,
    t.side || "BUY", t.outcome, t.amount,
    t.fill_price || null, "open", t.bayse_order_id || null,
    t.mode || "live", t.quantity ?? null, t.fee ?? null, t.payout_per_share ?? null,
  ]);
  return r.rows[0];
}

export async function updateTrade(id, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  const set  = keys.map((k, i) => `${k}=$${i + 1}`).join(", ");
  await getPool().query(
    `UPDATE trades SET ${set} WHERE id=$${keys.length + 1}`,
    [...keys.map(k => fields[k]), id]
  );
}

export async function getRecentTrades(chatId, limit = 10) {
  const r = await getPool().query(
    "SELECT * FROM trades WHERE chat_id=$1 ORDER BY executed_at DESC LIMIT $2",
    [String(chatId), limit]
  );
  return r.rows;
}

export async function getOpenTrades() {
  const r = await getPool().query(`
    SELECT t.*, u.bayse_pub_key, u.bayse_sec_key
    FROM trades t
    JOIN users u ON u.chat_id = t.chat_id
    WHERE t.status = 'open'
      AND u.bayse_pub_key IS NOT NULL
      AND u.bayse_sec_key IS NOT NULL
    ORDER BY t.executed_at ASC
  `);
  return r.rows;
}

export async function getOpenEventIds(chatId) {
  const r = await getPool().query(
    "SELECT event_id FROM trades WHERE chat_id=$1 AND status='open'",
    [String(chatId)]
  );
  return new Set(r.rows.map(row => row.event_id));
}

// ─── Risk guards ──────────────────────────────────────────────────────────────

// Atomic cooldown: succeeds for exactly one caller per user per gap, across
// every instance. Returns true if this caller may trade now.
export async function claimCooldown(chatId, gapMs) {
  const r = await getPool().query(`
    UPDATE users SET last_trade_at = NOW()
    WHERE chat_id = $1
      AND (last_trade_at IS NULL OR last_trade_at <= NOW() - ($2::int * INTERVAL '1 millisecond'))
    RETURNING chat_id
  `, [String(chatId), Math.round(gapMs)]);
  return r.rowCount === 1;
}

// Reserve a trade row before Bayse is called. Returns the row id, or null if
// this user already has a pending or open position in this market.
export async function claimTrade(t) {
  const r = await getPool().query(`
    INSERT INTO trades
      (chat_id, event_id, market_id, event_title, outcome_label,
       signal_source, side, outcome, amount, status, mode, outcome_id,
       model_prob, entry_price, entry_fee_per_share, edge, edge_fee_source,
       market_type, signal_components, strategy, requested_amount)
    SELECT $1::text, $2::text, $3::text, $4::text, $5::text,
           $6::text, $7::text, $8::text, $9::real, 'pending', $10::text, $11::text,
           $12::real, $13::real, $14::real, $15::real, $16::text,
           $17::text, $18::jsonb, $19::text, $9::real
    WHERE NOT EXISTS (
      SELECT 1 FROM trades
      WHERE chat_id=$1::text AND market_id=$3::text AND status IN ('pending','open')
    )
    ON CONFLICT DO NOTHING
    RETURNING id
  `, [
    t.chat_id, t.event_id, t.market_id, t.event_title,
    t.outcome_label || null, t.signal_source || null,
    t.side || "BUY", t.outcome, t.amount, t.mode || "live", t.outcome_id ?? null,
    t.model_prob ?? null, t.entry_price ?? null, t.entry_fee_per_share ?? null,
    t.edge ?? null, t.edge_fee_source ?? null, t.market_type ?? null,
    t.signal_components != null ? JSON.stringify(t.signal_components) : null,
    t.strategy ?? null,
  ]);
  return r.rows[0]?.id ?? null;
}

// Pending → open once Bayse has quoted (paper) or filled (live).
export async function finalizeTrade(id, t) {
  await getPool().query(`
    UPDATE trades SET
      status='open', amount=$2, fill_price=$3, quantity=$4, fee=$5,
      payout_per_share=$6, bayse_order_id=$7, executed_at=NOW(),
      entry_price=COALESCE($8, entry_price),
      entry_fee_per_share=COALESCE($9, entry_fee_per_share),
      edge=COALESCE($10, edge),
      edge_fee_source=COALESCE($11, edge_fee_source),
      fill_shortfall=COALESCE($12, fill_shortfall)
    WHERE id=$1
  `, [id, t.amount, t.fill_price ?? null, t.quantity ?? null, t.fee ?? null,
      t.payout_per_share ?? null, t.bayse_order_id || null,
      t.entry_price ?? null, t.entry_fee_per_share ?? null, t.edge ?? null,
      t.edge_fee_source ?? null, t.fill_shortfall ?? null]);
}

// status 'error': Bayse definitely refused, nothing was placed. The row stops
// blocking the market. Leave a row 'pending' instead when the outcome is
// unknown (timeout, 5xx): it keeps blocking re-entry until someone checks.
export async function failTrade(id, status, error) {
  await getPool().query(
    "UPDATE trades SET status=$2, last_error=$3 WHERE id=$1",
    [id, status, String(error || "").slice(0, 500)]
  );
}

// A live order Bayse accepted but whose response carried no fill price. Money
// may have moved, so keep the order id for reconciliation, but don't open a
// position on a guessed price.
export async function failTradeAfterOrder(id, t, error) {
  await getPool().query(`
    UPDATE trades SET status='error', last_error=$2, bayse_order_id=$3, amount=$4
    WHERE id=$1
  `, [id, String(error || "").slice(0, 500), t.bayse_order_id || null, t.amount]);
}

export async function markTradeUncertain(id, error) {
  await getPool().query(
    "UPDATE trades SET last_error=$2 WHERE id=$1",
    [id, String(error || "").slice(0, 500)]
  );
}

// Inputs to the daily-loss cap, per mode.
export async function getExposure(chatId, mode) {
  const r = await getPool().query(`
    SELECT
      COALESCE(SUM(pnl)    FILTER (WHERE status='resolved' AND resolved_at > NOW() - INTERVAL '24 hours'), 0) AS realised_net_24h,
      COALESCE(SUM(amount) FILTER (WHERE status IN ('pending','open')), 0) AS open_stake
    FROM trades
    WHERE chat_id=$1 AND mode=$2
  `, [String(chatId), mode]);
  return {
    realisedNet24h: parseFloat(r.rows[0]?.realised_net_24h) || 0,
    openStake:      parseFloat(r.rows[0]?.open_stake)       || 0,
  };
}

export async function getSystemState(key) {
  const r = await getPool().query("SELECT * FROM system_state WHERE key=$1", [key]);
  return r.rows[0] || null;
}

export async function setSystemState(key, value, by) {
  await getPool().query(`
    INSERT INTO system_state (key, value, updated_by, updated_at)
    VALUES ($1, $2, $3, NOW())
    ON CONFLICT (key) DO UPDATE
      SET value=EXCLUDED.value, updated_by=EXCLUDED.updated_by, updated_at=NOW()
  `, [key, value, by || null]);
}

// Atomic +1 on a numeric system_state value. Returns the new value.
export async function bumpSystemCounter(key) {
  const r = await getPool().query(`
    INSERT INTO system_state (key, value, updated_by, updated_at)
    VALUES ($1, '1', 'auto', NOW())
    ON CONFLICT (key) DO UPDATE
      SET value = (COALESCE(NULLIF(system_state.value, '')::int, 0) + 1)::text,
          updated_by = 'auto', updated_at = NOW()
    RETURNING value
  `, [key]);
  return parseInt(r.rows[0]?.value, 10);
}

// ─── Live caps (engine/liveExec.js) ──────────────────────────────────────────

// Pure: SQL for the live-cap state. Every live trade on the server counts
// (not just fair value, not per user). "Today" starts at local midnight in tz.
export function liveStateSql() {
  const today = `(date_trunc('day', NOW() AT TIME ZONE $1) AT TIME ZONE $1)`;
  return `
    SELECT
      COUNT(*) FILTER (WHERE status IN ('pending','open'))::int                         AS open_count,
      COALESCE(SUM(amount) FILTER (WHERE status IN ('pending','open')), 0)               AS open_stake,
      COALESCE(SUM(pnl) FILTER (WHERE status='resolved' AND resolved_at >= ${today}), 0) AS realised_today,
      COUNT(*) FILTER (WHERE status='resolved' AND resolved_at >= ${today})::int         AS settled_today,
      COUNT(*) FILTER (WHERE executed_at >= ${today})::int                               AS placed_today,
      COUNT(*) FILTER (WHERE status IN ('pending','open') AND market_id = $2::text)::int AS market_open
    FROM trades
    WHERE mode='live'
  `;
}

export async function getLiveState({ tz = "Africa/Lagos", marketId = null } = {}, query = (t, p) => getPool().query(t, p)) {
  const r = await query(liveStateSql(), [tz, marketId]);
  const row = r.rows[0] || {};
  return {
    openCount:     parseInt(row.open_count, 10) || 0,
    openStake:     parseFloat(row.open_stake) || 0,
    realisedToday: parseFloat(row.realised_today) || 0,
    settledToday:  parseInt(row.settled_today, 10) || 0,
    placedToday:   parseInt(row.placed_today, 10) || 0,
    marketOpen:    parseInt(row.market_open, 10) || 0,
  };
}

export async function getLiveUserCounts() {
  const r = await getPool().query(`
    SELECT COUNT(*) FILTER (WHERE trading_mode='live')::int                       AS live,
           COUNT(*) FILTER (WHERE trading_mode='live' AND engine_active=1)::int   AS live_active
    FROM users
  `);
  return { live: r.rows[0]?.live || 0, liveActive: r.rows[0]?.live_active || 0 };
}

const LIVE_ORDER_COLS = [
  "trade_id", "chat_id", "event_id", "market_id", "outcome_id", "direction", "decided_at",
  "model_prob", "fee_rate", "decision_ask", "decision_ask_size", "decision_edge",
  "quote_price", "quote_qty", "quote_fee", "quote_amount", "quote_complete", "quote_edge",
  "limit_price", "time_in_force", "requested_amount", "order_id", "order_status", "engine",
  "filled_amount", "avg_fill_price", "fee", "quantity", "quantity_source", "fill_edge",
  "attempts", "last_error", "raw",
];

function liveVal(k, v) {
  if (v === undefined) return null;
  if (k === "raw" && v != null) return JSON.stringify(v).slice(0, 8000);
  if (k === "decided_at" && typeof v === "number") return new Date(v).toISOString();
  return v;
}

export async function insertFvLiveOrder(rec) {
  const cols = LIVE_ORDER_COLS.filter(c => rec[c] !== undefined);
  const ph = cols.map((c, i) => `$${i + 1}${c === "raw" ? "::jsonb" : ""}`);
  await getPool().query(
    `INSERT INTO fv_live_orders (${cols.join(",")}) VALUES (${ph.join(",")})
     ON CONFLICT (trade_id) DO NOTHING`,
    cols.map(c => liveVal(c, rec[c])));
}

export async function updateFvLiveOrder(tradeId, fields) {
  const keys = Object.keys(fields).filter(k => LIVE_ORDER_COLS.includes(k) && k !== "trade_id" && fields[k] !== undefined);
  if (!keys.length) return;
  const set = keys.map((k, i) => `${k}=$${i + 1}${k === "raw" ? "::jsonb" : ""}`).join(", ");
  await getPool().query(
    `UPDATE fv_live_orders SET ${set}, updated_at=NOW() WHERE trade_id=$${keys.length + 1}`,
    [...keys.map(k => liveVal(k, fields[k])), tradeId]);
}

export async function getLiveOrdersToReconcile(limit = 20) {
  const r = await getPool().query(`
    SELECT o.*, t.status AS trade_status, u.bayse_pub_key, u.bayse_sec_key
    FROM fv_live_orders o
    JOIN trades t ON t.id = o.trade_id
    JOIN users  u ON u.chat_id = t.chat_id
    WHERE o.order_status = ANY($1::text[])
      AND t.status IN ('pending','open')
    ORDER BY o.created_at ASC
    LIMIT $2
  `, [LIVE_OPEN_ORDER_STATES, limit]);
  return r.rows;
}

export async function getPnL(chatId, mode = "live") {
  const r = await getPool().query(`
    SELECT
      COUNT(*)::int                                       AS total,
      SUM(CASE WHEN pnl > 0 THEN 1 ELSE 0 END)::int     AS wins,
      SUM(CASE WHEN pnl <= 0 THEN 1 ELSE 0 END)::int    AS losses,
      COALESCE(SUM(pnl), 0)                              AS net,
      COALESCE(SUM(fee), 0)                              AS fees
    FROM trades
    WHERE chat_id=$1 AND status='resolved' AND mode=$2
  `, [String(chatId), mode]);
  return r.rows[0];
}

// Settled paper trades with their entry record, for the /edge report.
export async function getSettledPaperTrades() {
  const r = await getPool().query(`
    SELECT id, market_id, market_type, outcome, amount, pnl, fee,
           model_prob, entry_price, entry_fee_per_share, edge, edge_fee_source,
           strategy, requested_amount, fill_shortfall
    FROM trades
    WHERE mode='paper' AND status='resolved'
    ORDER BY resolved_at ASC
  `);
  return r.rows;
}

// ─── Fair-value log ───────────────────────────────────────────────────────────

// Pure: the multi-row INSERT for fv_decisions rows (objects keyed by FV_COLUMNS).
export function fvInsertSql(rows) {
  const params = [];
  const tuples = rows.map(r => {
    const ph = FV_COLUMNS.map(c => {
      const v = r[c];
      params.push(c === "book_levels" && v != null ? JSON.stringify(v) : (v === undefined ? null : v));
      return `$${params.length}${c === "book_levels" ? "::jsonb" : ""}`;
    });
    return `(${ph.join(",")})`;
  });
  return {
    text: `INSERT INTO fv_decisions (${FV_COLUMNS.join(",")}) VALUES ${tuples.join(",")}`,
    params,
  };
}

export async function insertFvDecisions(rows, query = (t, p) => getPool().query(t, p)) {
  if (!rows?.length) return 0;
  const { text, params } = fvInsertSql(rows);
  const r = await query(text, params);
  return r?.rowCount ?? rows.length;
}

// Age-based retention, then a hard row cap (newest kept). Outcomes are tiny but
// still pruned after 90 days.
export async function pruneFvDecisions({ retentionDays, maxRows }, query = (t, p) => getPool().query(t, p)) {
  const a = await query(
    `DELETE FROM fv_decisions WHERE ts < NOW() - ($1::real * INTERVAL '1 day')`, [retentionDays]);
  const b = await query(
    `DELETE FROM fv_decisions WHERE id <= (
       SELECT id FROM fv_decisions ORDER BY id DESC OFFSET $1 LIMIT 1)`, [maxRows]);
  await query(`DELETE FROM fv_outcomes WHERE window_end < NOW() - INTERVAL '90 days'`, []);
  return { deleted: (a?.rowCount || 0) + (b?.rowCount || 0) };
}

// Logged markets whose window ended ≥ 2 min ago with no final result yet,
// not re-checked within the last 2 minutes.
export async function getUnsettledFvMarkets(limit = 8) {
  const r = await getPool().query(`
    SELECT d.market_id, MAX(d.event_id) AS event_id, MAX(d.up_outcome_id) AS up_outcome_id,
           MAX(d.asset) AS asset, MAX(d.window_start) AS window_start, MAX(d.window_end) AS window_end,
           COALESCE(MAX(o.attempts), 0) AS attempts
    FROM fv_decisions d
    LEFT JOIN fv_outcomes o ON o.market_id = d.market_id
    WHERE d.window_end < NOW() - INTERVAL '2 minutes'
      AND d.window_end > NOW() - INTERVAL '2 days'
      AND (o.market_id IS NULL
           OR (o.status = 'pending' AND o.checked_at < NOW() - INTERVAL '2 minutes'))
    GROUP BY d.market_id
    ORDER BY MAX(d.window_end) DESC
    LIMIT $1
  `, [limit]);
  return r.rows;
}

export async function upsertFvOutcome(o) {
  await getPool().query(`
    INSERT INTO fv_outcomes
      (market_id, event_id, up_outcome_id, window_start, window_end, up_won, binance_up,
       status, attempts, checked_at, resolved_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,NOW(), CASE WHEN $8='resolved' THEN NOW() END)
    ON CONFLICT (market_id) DO UPDATE SET
      up_won      = COALESCE(EXCLUDED.up_won, fv_outcomes.up_won),
      binance_up  = COALESCE(EXCLUDED.binance_up, fv_outcomes.binance_up),
      status      = EXCLUDED.status,
      attempts    = fv_outcomes.attempts + 1,
      checked_at  = NOW(),
      resolved_at = COALESCE(fv_outcomes.resolved_at, EXCLUDED.resolved_at)
  `, [o.market_id, o.event_id, o.up_outcome_id, o.window_start, o.window_end,
      o.up_won, o.binance_up, o.status]);
}

// Inputs to /fairvalue: the last `days` of decisions (lean columns) joined with
// each market's result, plus settled fair-value paper trades.
export async function getFvReportData(days = 7, limit = 200_000) {
  const d = await getPool().query(`
    SELECT d.market_id, d.market_type, d.engine, d.tte_sec, d.fair_p_up, d.fair_p_up_raw,
           d.market_p_up, d.fee_rate, d.up_ask, d.up_ask_size, d.down_ask, d.down_ask_size,
           d.edge_up, d.edge_down, d.edge, d.side, d.decision, d.arb, d.basis_bps,
           d.quote_age_ms, o.up_won, o.binance_up
    FROM fv_decisions d
    LEFT JOIN fv_outcomes o ON o.market_id = d.market_id AND o.status = 'resolved'
    WHERE d.ts > NOW() - ($1::real * INTERVAL '1 day')
    ORDER BY d.id DESC
    LIMIT $2
  `, [days, limit]);
  const t = await getPool().query(`
    SELECT id, market_id, market_type, outcome, amount, pnl, fee, model_prob, entry_price,
           entry_fee_per_share, edge, edge_fee_source, strategy, requested_amount, fill_shortfall
    FROM trades
    WHERE mode='paper' AND status='resolved' AND strategy='fairvalue'
    ORDER BY resolved_at ASC
  `);
  return { decisions: d.rows, trades: t.rows };
}
