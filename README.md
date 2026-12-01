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

Every tick the engine scores every open CLOB market (AMM excluded, 10¢–90¢) and asks two questions.

**1. Can any signal predict this market?** Signals are only applied where they mean something:

| Signal | Used on |
|---|---|
| BTC / ETH / SOL momentum (Binance ~2h + 24h) | that same asset's *up or down* markets only |
| BTC 15m (RSI + 5-candle momentum) | Bitcoin *up or down* only |
| RSS sentiment (keyword count, mostly crypto feeds) | crypto *up or down* markets, as a small term |
| Market pressure (avg YES price of Bayse crypto markets) | never: it predicts a market from its own prices. Still logged and recorded. |

Sports, politics, entertainment, finance, threshold markets ("Will BTC hit $X?") and titles naming two assets are skipped with a logged reason. Nothing in the signal set predicts them.

**2. Is there edge after fees, on either side?** The applicable scores are averaged (weights momentum 0.35, BTC 15m 0.30, sentiment 0.15, renormalised over those that apply) into a composite `c`, and mapped to a probability with one explicit, linear calibration:

```
p_up = clamp(0.5 + MODEL_SLOPE × (c − 0.5), 0.05, 0.95)        p_down = 1 − p_up
edge = p − price − fee_per_share
```

`fee_per_share` is the fee in price units: from the Bayse quote in paper mode (`fee / (shares × ₦100)`), otherwise `FEE_PCT × price / (1 − FEE_PCT)`. `edge > 0` is exactly "expected value after fees is positive". Both outcomes are priced and the larger edge is taken, so a bearish model buys DOWN/NO. A trade fires only when `edge > MIN_EDGE`. In paper mode the edge is checked again on the real quote; if slippage or the fee erases it the trade is recorded as `skipped`.

`MODEL_SLOPE = 1` takes the composite at face value. It is **uncalibrated**: the Phase 0 backtest found the BTC 15m signal at chance (a true slope near 0). Paper data is what fits it; see `/edge`.

The user's threshold applies to two-sided conviction `0.5 + |c − 0.5|`, and position size scales with it, from half the user's maximum at threshold toward the full amount, with a ₦100 floor. Orders are NGN market orders. A five-minute cooldown separates trades per user.

**The sniper** scans every 10 seconds for freshly opened *Bitcoin Up or Down* markets priced 42¢–58¢ and runs the same edge test with the BTC 15m signal alone, in either direction.

### What each trade records

`model_prob` (for the side bought), `entry_price`, `entry_fee_per_share`, `edge`, `edge_fee_source` (`quote` or `default`), `market_type` (e.g. `BTC_UPDOWN_15M`) and `signal_components` (JSON: components used, raw scores, composite, `p_up`). Paper and live.

### `/edge` (operator only)

Summarises settled **paper** trades by market type: trades (and distinct markets), hit-rate with a 95% interval, break-even hit-rate (average `price + fee`), average model probability, average edge at entry, and realised EV per ₦100 after fees. A market type has shown an edge only when the **low end** of its hit interval is above break-even, counted on distinct markets. Rough sample sizes at break-even 52.5%: an observed 60% needs ~115 independent markets, 57.5% ~265, 55% ~1,070.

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

Operator only: `/halt` `/unhalt` `/edge`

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
