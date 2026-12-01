# Harbinger

> *The market moves. We saw it coming.*

Harbinger is an autonomous signal-to-trade engine for [Bayse](https://bayse.markets) prediction markets. It watches crypto momentum, order flow, and live news, and trades when signals converge. No manual input. No guesswork. The engine decides.

---

## How It Works

Every 60 seconds, four signal workers run in parallel.

**Crypto momentum** (35%) reads BTC, ETH, and SOL from Binance. For each symbol it compares the last hour against the previous 24 hours and casts a bull or bear vote. Three symbols agreeing is a strong read; a split is noise.

**BTC 15m** (30%) pulls thirty 15-minute candles for BTCUSDT and computes a 14-period RSI alongside 5-candle price momentum and volume against its 10-candle mean. Oversold and turning up is the high-conviction case. So is overbought and turning down. Thin volume pulls the score back toward neutral.

**Market pressure** (20%) reads Bayse's own order book — the average YES price across up to ten open CLOB crypto markets. When the book leans, that lean is information.

**News sentiment** (15%) scores live headlines from CoinDesk, Cointelegraph, Nairametrics, and BBC Sport Africa against a bullish/bearish vocabulary, weighted by source. Feeds get four seconds to answer or they're skipped.

The four scores combine into one weighted composite between 0 and 1. Direction is decided by majority vote across the four workers. Any worker that fails degrades to a neutral 0.5 rather than stalling the tick.

---

## Signals → Decision → Trade

When the composite crosses the user's confidence threshold, the engine looks for a market worth taking.

It considers CLOB markets only — AMM events are excluded outright — priced between 10¢ and 90¢, skipping any event where the user already holds an open position. Each candidate is scored on **edge**: how far the market's price sits from 50¢ in the direction the signal points. A signal reading UP against a market pricing YES at 30¢ is edge. The same signal against YES at 85¢ is not, and the engine passes. Nothing is entered below 5¢ of edge, regardless of how strong the composite is. Bitcoin short-horizon markets get a ranking bonus.

Position size scales with conviction, from half the user's maximum at threshold toward the full amount as the composite approaches 1, with a ₦100 floor. Orders are placed as NGN market orders. A five-minute cooldown separates trades per user.

**The sniper** runs a tighter loop alongside the main engine, scanning every 10 seconds for freshly opened *Bitcoin Up or Down* markets still priced between 42¢ and 58¢. When the BTC 15m signal alone clears 0.56, it fires on those directly — the edge in a 15-minute market decays too fast to wait for the next 60-second tick.

---

## Paper Mode (default)

Harbinger starts in **paper mode**. The engine runs every signal, picks every market and sizes every trade exactly as it would live, but instead of placing an order it asks Bayse for a **quote** — the real price, fee and share count — and records that as a paper trade. The resolver settles paper trades against real outcomes, so `/pnl` shows what the strategy would actually have made **after fees**.

Real-money trading needs two switches, both on:

1. The operator sets `TRADING_MODE=live`. Anything else — unset, a typo — means paper.
2. The user runs `/golive` and replies with the exact phrase `GO LIVE`.

`/paper` switches a user back at any time. `/mode` shows the current mode. Deploying this change moves every existing user to paper until they opt in again.

---

## Risk Guards

Every trade, paper or live, passes these before Bayse is called:

- **Kill switch.** `/halt` from a chat in `ADMIN_CHAT_IDS` stops all trading for everyone, on every instance, and survives restarts. `/unhalt` clears it. `KILL_SWITCH=1` halts at boot. If the switch can't be read, trading is treated as halted.
- **Daily-loss cap.** Per user, per mode: realised loss in the last 24h, plus every open or pending stake counted as lost, plus the new trade, must stay within `DAILY_LOSS_LIMIT_NGN` (default ₦1,000).
- **Balance cap (live).** The trade must be at most `MAX_BALANCE_PCT` (default 10%) of the NGN wallet's available balance, read from `GET /v1/wallet/assets`. Wagering must be `ACTIVE`. An unreadable balance blocks the trade.
- **One position per market.** A trade row is reserved as `pending` before Bayse is called, and a unique index allows one pending or open row per user per market.
- **Persisted cooldown.** The five-minute gap between trades is stored in Postgres and claimed atomically.
- **Single leader.** A Postgres advisory lock makes one instance the leader; only it runs the engine, sniper and resolver.

A live order that fails with a Bayse 4xx frees the market. Any other failure (timeout, 5xx) leaves the row `pending` with `last_error` set, because the order may have gone through. Check those rows against Bayse by hand.

---

## What Users See

Harbinger is entirely Telegram-native. No website, no dashboard.

Users connect their Bayse API keys through a guided flow. Keys are validated with a signed read-only Bayse call, encrypted with AES-256-GCM before storage, and never logged; the message carrying the secret key is deleted from the chat as soon as it is read. Once connected, users set a confidence threshold and maximum trade size, type `/run`, and the engine takes over — messaging on every trade with the market, the side, the size, and the signal breakdown behind it.

---

## Commands

`/start` `/connect` `/disconnect` `/setup` `/run` `/pause` `/resume` `/stop` `/status` `/signals` `/category` `/markets` `/trades` `/pnl` `/mode` `/paper` `/golive` `/cancel`

Operator only: `/halt` `/unhalt`

---

## Stack

Node.js 22 · Express · PostgreSQL · Telegram Bot API · Bayse Markets API · Binance public API · RSS

Deployed on Railway as a single always-on worker. No paid AI APIs.

### Running locally

```bash
npm install
cp .env.example .env    # fill in TELEGRAM_BOT_TOKEN, DATABASE_URL, ENCRYPTION_KEY
npm start
```

Run the tests (no network, Bayse is mocked):

```bash
npm test
```

Verify all four signal sources resolve before enabling live trading:

```bash
npm run smoke -- <bayse_public_key>
```

---

## Current Limitations

Worth stating plainly, since this engine moves real money:

- **Exactly one instance may poll per bot token.** Telegram allows a single `getUpdates` consumer, so a second replica produces 409 conflicts. The advisory lock stops it trading twice, but not the polling conflict.
- **Uncertain live orders need a manual check.** Rows left `pending` after a timeout or 5xx are not reconciled against Bayse automatically yet.

## Roadmap

- **Community signal.** Crowd polls posted to Telegram groups during the warmup zone, feeding group consensus back into the composite as a fifth input, with a calibration record tracked over time. Designed, not yet built.
- Reconcile `pending` live trades against `GET /v1/pm/orders`.

---

## Built By

[@dontfadedave](https://twitter.com/dontfadedave) — Davexinoh Labs
Powered by [Bayse Markets](https://bayse.markets)
