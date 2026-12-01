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
       market_type, signal_components)
    SELECT $1::text, $2::text, $3::text, $4::text, $5::text,
           $6::text, $7::text, $8::text, $9::real, 'pending', $10::text, $11::text,
           $12::real, $13::real, $14::real, $15::real, $16::text,
           $17::text, $18::jsonb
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
      edge_fee_source=COALESCE($11, edge_fee_source)
    WHERE id=$1
  `, [id, t.amount, t.fill_price ?? null, t.quantity ?? null, t.fee ?? null,
      t.payout_per_share ?? null, t.bayse_order_id || null,
      t.entry_price ?? null, t.entry_fee_per_share ?? null, t.edge ?? null,
      t.edge_fee_source ?? null]);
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
           model_prob, entry_price, entry_fee_per_share, edge, edge_fee_source
    FROM trades
    WHERE mode='paper' AND status='resolved'
    ORDER BY resolved_at ASC
  `);
  return r.rows;
}
