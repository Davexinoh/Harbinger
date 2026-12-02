import { encrypt, decrypt } from "../utils/encryption.js";
import { validateKeys }     from "../bayse/client.js";
import { runAllSignals }    from "../signals/index.js";
import {
  upsertUser, getUser, updateUser,
  getRecentTrades, getPnL, getSettledPaperTrades, getFvReportData,
  getLiveState, getLiveUserCounts,
} from "../db/database.js";
import { liveConfig, liveKillState, clearLiveKill, formatLiveCheck } from "../engine/liveExec.js";
import { summarizeEdge, formatEdgeReport } from "../engine/edgeReport.js";
import { summarizeFairValue, formatFairValueReport } from "../engine/fvReport.js";
import { strategyConfig } from "../engine/strategy.js";
import { getEngineStatus }  from "../engine/engineLoop.js";
import { isHalted, setHalted, isAdmin } from "../engine/killSwitch.js";
import { riskConfig }       from "../engine/riskGuard.js";
import {
  effectiveMode, liveTradingAllowed,
  MODE_LIVE, MODE_PAPER, GO_LIVE_PHRASE,
} from "../engine/tradingMode.js";

// Matches "/connect" and "/connect@BotName", optionally followed by args.
export const CONNECT_RE = /^\/connect(?:@\w+)?(?:\s|$)/;

const CATEGORIES = ["sports", "crypto", "politics", "entertainment", "finance", "all"];

const STEP = {
  PUB:       "pub",
  SEC:       "sec",
  THRESHOLD: "threshold",
  LIMIT:     "limit",
  CATEGORY:  "category",
  GO_LIVE:   "golive",
};

function modeLine(user) {
  return effectiveMode(user) === MODE_LIVE
    ? `Mode         LIVE  (real money)`
    : `Mode         PAPER (no real money)`;
}

function bar(score = 0.5) {
  const f = Math.round(Math.max(0, Math.min(1, score)) * 10);
  return "█".repeat(f) + "░".repeat(10 - f) + ` ${(score * 100).toFixed(0)}%`;
}

function arrow(direction) {
  if (!direction) return "→";
  const d = direction.toUpperCase();
  if (["UP","YES","BULLISH"].includes(d)) return "↑";
  if (["DOWN","NO","BEARISH"].includes(d)) return "↓";
  return "→";
}

export function registerCommands(bot) {

  // /start
  bot.onText(/\/start/, async msg => {
    const chatId = msg.chat.id;
    await upsertUser(chatId, msg.from?.username);
    const user      = await getUser(chatId);
    const connected = user?.bayse_pub_key;
    const running   = user?.engine_active;

    if (connected && running) {
      return bot.sendMessage(chatId,
        `"The market knows before you do.\nHarbinger just listens first."\n\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
        `HARBINGER  //  engine online\n\n` +
        `Your engine is running. Signals are live.\n` +
        `Trades fire automatically when confidence\n` +
        `crosses your threshold.\n\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
        `→ /status    engine overview\n` +
        `→ /signals   live signal report\n` +
        `→ /trades    recent trade history\n` +
        `→ /pnl       performance summary\n` +
        `→ /stop      halt the engine`
      );
    }

    if (connected && !running) {
      return bot.sendMessage(chatId,
        `"The market knows before you do.\nHarbinger just listens first."\n\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
        `HARBINGER  //  engine offline\n\n` +
        `Your keys are connected but the engine\n` +
        `is not running. Start it when ready.\n\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
        `→ /run       start the engine\n` +
        `→ /setup     reconfigure settings\n` +
        `→ /signals   check live signals\n` +
        `→ /status    engine overview`
      );
    }

    return bot.sendMessage(chatId,
      `"The market knows before you do.\nHarbinger just listens first."\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `HARBINGER\n\n` +
      `An autonomous signal engine built for\n` +
      `Bayse prediction markets.\n\n` +
      `It watches 4 live data sources — crypto\n` +
      `momentum, a BTC 15-minute signal, news\n` +
      `sentiment, and Bayse market pressure —\n` +
      `then computes a composite confidence score\n` +
      `every 60 seconds.\n\n` +
      `When the score crosses your threshold,\n` +
      `it trades. New accounts start in PAPER\n` +
      `mode: quotes only, no real money, until\n` +
      `you opt in with /golive.\n\n` +
      `No charts. No manual entries.\n` +
      `No emotion. Just signals → trades.\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `What Harbinger tracks:\n\n` +
      `⬡ Crypto momentum  — BTC, ETH, SOL\n` +
      `⬡ BTC 15m signal   — RSI + volume + trend\n` +
      `⬡ News sentiment   — 4 live RSS feeds\n` +
      `⬡ Market pressure  — Bayse crypto YES prices\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `Your keys. Your trades. Your edge.\n\n` +
      `→ /connect   link your Bayse API keys\n` +
      `→ /setup     configure your engine\n` +
      `→ /run       start the engine (paper)`
    );
  });

  // /connect — anchored so /disconnect (and "/connectx") don't trigger it.
  bot.onText(CONNECT_RE, async msg => {
    await upsertUser(msg.chat.id, msg.from?.username);
    await updateUser(msg.chat.id, { setup_step: STEP.PUB });
    return bot.sendMessage(msg.chat.id,
      `HARBINGER  //  key setup\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `Step 1 of 2 — Public Key\n\n` +
      `Send your Bayse PUBLIC key.\n` +
      `Starts with pk_live_...\n\n` +
      `Find it at app.bayse.markets\n` +
      `→ Settings → API Keys\n\n` +
      `/cancel to abort`
    );
  });

  // /disconnect
  bot.onText(/\/disconnect/, async msg => {
    await updateUser(msg.chat.id, {
      bayse_pub_key: null,
      bayse_sec_key: null,
      engine_active: 0,
      setup_step:    null,
    });
    return bot.sendMessage(msg.chat.id,
      `HARBINGER  //  disconnected\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `Keys removed. Engine stopped.\n` +
      `All credentials wiped from storage.\n\n` +
      `→ /connect to reconnect`
    );
  });

  // /setup
  bot.onText(/\/setup/, async msg => {
    const user = await getUser(msg.chat.id);
    if (!user?.bayse_pub_key) {
      return bot.sendMessage(msg.chat.id,
        `No keys connected.\n\n→ /connect to add your Bayse API keys first.`
      );
    }
    await updateUser(msg.chat.id, { setup_step: STEP.THRESHOLD });
    return bot.sendMessage(msg.chat.id,
      `HARBINGER  //  setup  [1/3]\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `Confidence Threshold\n\n` +
      `The minimum composite signal score\n` +
      `required before a trade fires.\n\n` +
      `  0.55 — more trades, more risk\n` +
      `  0.65 — balanced (recommended)\n` +
      `  0.80 — conservative, fewer trades\n\n` +
      `Current: ${user.threshold || 0.5}\n\n` +
      `Send a number between 0.5 and 0.95:`
    );
  });

  // /run
  bot.onText(/\/run/, async msg => {
    const user = await getUser(msg.chat.id);
    if (!user?.bayse_pub_key || !user?.bayse_sec_key) {
      return bot.sendMessage(msg.chat.id,
        `No keys connected.\n\n→ /connect to add your Bayse API keys first.`
      );
    }
    await updateUser(msg.chat.id, { engine_active: 1, setup_step: null });
    return bot.sendMessage(msg.chat.id,
      `HARBINGER  //  engine online\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `${modeLine(user)}\n\n` +
      `Signals are live. Watching markets.\n` +
      `Trades fire when composite confidence\n` +
      `crosses your threshold.\n\n` +
      `→ /status    check engine state\n` +
      `→ /signals   live signal report\n` +
      `→ /pause     pause without stopping\n` +
      `→ /stop      halt the engine`
    );
  });

  // /pause
  bot.onText(/\/pause/, async msg => {
    await updateUser(msg.chat.id, { engine_active: 0 });
    return bot.sendMessage(msg.chat.id,
      `HARBINGER  //  paused\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `Engine paused. No trades will fire.\n` +
      `Signals are still running.\n\n` +
      `→ /resume to continue`
    );
  });

  // /resume
  bot.onText(/\/resume/, async msg => {
    const user = await getUser(msg.chat.id);
    if (!user?.bayse_pub_key) {
      return bot.sendMessage(msg.chat.id, `No keys connected.\n\n→ /connect first.`);
    }
    await updateUser(msg.chat.id, { engine_active: 1 });
    return bot.sendMessage(msg.chat.id,
      `HARBINGER  //  resumed\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `Engine is back online.\n` +
      `Watching for signal breach.\n\n` +
      `→ /status to check engine state`
    );
  });

  // /stop
  bot.onText(/\/stop/, async msg => {
    await updateUser(msg.chat.id, { engine_active: 0, setup_step: null });
    return bot.sendMessage(msg.chat.id,
      `HARBINGER  //  engine offline\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `Engine stopped. No trades will fire.\n` +
      `Your keys remain connected.\n\n` +
      `→ /run to restart`
    );
  });

  // /status
  bot.onText(/\/status/, async msg => {
    const user   = await getUser(msg.chat.id);
    const engine = getEngineStatus();
    const halted = await isHalted();
    const state  = halted
      ? "HALTED  ⛔ (operator kill switch)"
      : user?.engine_active ? "ONLINE  ▶" : "OFFLINE  ◼";
    const cat    = user?.preferred_category || "all";
    const risk   = riskConfig();

    return bot.sendMessage(msg.chat.id,
      `HARBINGER  //  status\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `Engine       ${state}\n` +
      `${modeLine(user)}\n` +
      `Threshold    ${user?.threshold || 0.5}\n` +
      `Max trade    ₦${user?.max_trade_amount || 200}\n` +
      `Category     ${cat}\n` +
      `Loss cap     ₦${risk.dailyLossLimit.toFixed(0)} / 24h (worst case)\n` +
      `Balance cap  ${(risk.maxBalancePct * 100).toFixed(0)}% per live trade\n` +
      `Active users ${engine.activeUsers}\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `→ /signals   live signal report\n` +
      `→ /trades    recent history\n` +
      `→ /pnl       performance`
    );
  });

  // /signals
  bot.onText(/\/signals/, async msg => {
    await bot.sendMessage(msg.chat.id, `HARBINGER  //  scanning signals...`);
    try {
      const user    = await getUser(msg.chat.id);
      const pubKey  = user?.bayse_pub_key ? decrypt(user.bayse_pub_key) : null;
      const signals = await runAllSignals(pubKey);
      const comp    = signals.composite;
      const state   = comp >= 0.7 ? "🔥 HOT" : comp >= 0.6 ? "⚡ WARM" : "◼ WATCHING";

      return bot.sendMessage(msg.chat.id,
        `HARBINGER  //  signal report\n\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
        `Crypto    ${bar(signals.crypto.score)}  ${arrow(signals.crypto.direction)}\n` +
        `BTC 15m   ${bar(signals.btc15m.score)}  ${arrow(signals.btc15m.direction)}\n` +
        `Sentiment ${bar(signals.sentiment.score)}  ${arrow(signals.sentiment.direction)}\n` +
        `Pressure  ${bar(signals.pressure.score)}  ${arrow(signals.pressure.direction)}\n\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
        `Composite ${bar(comp)}\n\n` +
        `${state}`
      );
    } catch (err) {
      return bot.sendMessage(msg.chat.id, `Signal fetch failed: ${err.message}`);
    }
  });

  // /category
  bot.onText(/\/category/, async msg => {
    const user = await getUser(msg.chat.id);
    await updateUser(msg.chat.id, { setup_step: STEP.CATEGORY });
    return bot.sendMessage(msg.chat.id,
      `HARBINGER  //  category\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `Set your preferred market category.\n` +
      `Harbinger will only trade markets\n` +
      `in this category when set.\n\n` +
      `Current: ${user?.preferred_category || "all"}\n\n` +
      CATEGORIES.map((c, i) => `  ${i + 1}. ${c}`).join("\n") +
      `\n\nSend the category name:`
    );
  });

  // /markets
  bot.onText(/\/markets/, async msg => {
    const user = await getUser(msg.chat.id);
    await bot.sendMessage(msg.chat.id, `HARBINGER  //  fetching markets...`);
    try {
      const pubKey = user?.bayse_pub_key ? decrypt(user.bayse_pub_key) : null;
      const res    = await fetch(`https://relay.bayse.markets/v1/pm/events?status=open&size=8&currency=NGN`, {
        headers: pubKey ? { "X-Public-Key": pubKey } : {},
      });
      const data   = await res.json();
      const events = data?.events || [];
      if (!events.length) {
        return bot.sendMessage(msg.chat.id, `HARBINGER  //  no open markets found.`);
      }
      const lines = events.map((e, i) => {
        const m   = e.markets?.find(mk => mk.status === "open");
        const yes = m ? `${(m.outcome1Price * 100).toFixed(0)}¢` : "—";
        const no  = m ? `${(m.outcome2Price * 100).toFixed(0)}¢` : "—";
        return `${i + 1}. ${e.title.slice(0, 42)}\n   YES ${yes}  NO ${no}  [${e.engine}]`;
      });
      return bot.sendMessage(msg.chat.id,
        `HARBINGER  //  open markets\n\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
        lines.join("\n\n")
      );
    } catch (err) {
      return bot.sendMessage(msg.chat.id, `Error fetching markets: ${err.message}`);
    }
  });

  // /trades
  bot.onText(/\/trades/, async msg => {
    const trades = await getRecentTrades(String(msg.chat.id), 8);
    if (!trades.length) {
      return bot.sendMessage(msg.chat.id,
        `HARBINGER  //  no trades yet\n\n` +
        `→ /run to start the engine`
      );
    }
    const lines = trades.map((t, i) => {
      const icon = t.status === "resolved"
        ? (t.pnl > 0 ? "✅" : "❌")
        : "⏳";
      const pnl  = t.pnl != null
        ? `  ${t.pnl > 0 ? "+" : ""}₦${Math.abs(t.pnl).toFixed(0)}`
        : "";
      const tag  = t.mode === "paper" ? " [paper]" : "";
      return `${i + 1}. ${icon} ${t.event_title.slice(0, 35)}${tag}\n   ${t.outcome} · ₦${t.amount}${pnl}`;
    });
    return bot.sendMessage(msg.chat.id,
      `HARBINGER  //  recent trades\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      lines.join("\n\n") +
      `\n\n→ /pnl for full performance`
    );
  });

  // /pnl
  bot.onText(/\/pnl/, async msg => {
    const [live, paper] = await Promise.all([
      getPnL(String(msg.chat.id), MODE_LIVE),
      getPnL(String(msg.chat.id), MODE_PAPER),
    ]);
    if ((!live || live.total === 0) && (!paper || paper.total === 0)) {
      return bot.sendMessage(msg.chat.id,
        `HARBINGER  //  no data yet\n\n` +
        `P&L tracks once markets resolve.\n` +
        `Keep the engine running.\n\n` +
        `→ /trades to see open positions`
      );
    }
    const block = (label, p, showFees) => {
      if (!p || p.total === 0) return `${label}\nNo settled trades yet.\n`;
      const net  = Number(p.net);
      const rate = ((p.wins / p.total) * 100).toFixed(1);
      return (
        `${label}\n` +
        `Trades      ${p.total}\n` +
        `Wins        ${p.wins}  (${rate}%)\n` +
        `Losses      ${p.losses}\n` +
        (showFees ? `Fees paid   ₦${Number(p.fees).toFixed(2)}\n` : "") +
        `Net P&L     ${net >= 0 ? "+" : "-"}₦${Math.abs(net).toFixed(2)}\n`
      );
    };

    return bot.sendMessage(msg.chat.id,
      `HARBINGER  //  performance\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      block("LIVE  (real money)", live, false) + `\n` +
      block("PAPER (simulated, after fees)", paper, true) + `\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `→ /trades for detailed history`
    );
  });

  // /mode
  bot.onText(/^\/mode\b/, async msg => {
    const user = await getUser(msg.chat.id);
    const allowed = liveTradingAllowed();
    return bot.sendMessage(msg.chat.id,
      `HARBINGER  //  trading mode\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `${modeLine(user)}\n\n` +
      `Paper mode runs the full engine but only asks Bayse\n` +
      `for a quote. No order is placed and no money moves.\n` +
      `/pnl shows what it would have made, after fees.\n\n` +
      (allowed
        ? `→ /golive   switch to real-money trading\n→ /paper    switch back to paper`
        : `Live trading is switched off on this bot.`)
    );
  });

  // /paper
  bot.onText(/^\/paper\b/, async msg => {
    await updateUser(msg.chat.id, { trading_mode: MODE_PAPER, setup_step: null });
    return bot.sendMessage(msg.chat.id,
      `HARBINGER  //  paper mode\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `Switched to PAPER. No real orders will be placed.\n` +
      `Open live positions are not affected.`
    );
  });

  // /golive — two-step: explain, then require the exact phrase
  bot.onText(/^\/golive\b/, async msg => {
    if (!liveTradingAllowed()) {
      return bot.sendMessage(msg.chat.id,
        `Live trading is switched off on this bot.\nThe engine runs in paper mode only.`
      );
    }
    const user = await getUser(msg.chat.id);
    if (!user?.bayse_pub_key || !user?.bayse_sec_key) {
      return bot.sendMessage(msg.chat.id, `No keys connected.\n\n→ /connect first.`);
    }
    await updateUser(msg.chat.id, { setup_step: STEP.GO_LIVE });
    return bot.sendMessage(msg.chat.id,
      `HARBINGER  //  go live?\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `Live mode places REAL orders on Bayse with your money.\n` +
      `Bayse charges a fee on every trade, and the engine\n` +
      `can lose. Check your paper results in /pnl first.\n\n` +
      `To confirm, reply exactly:\n${GO_LIVE_PHRASE}\n\n` +
      `/cancel to stay on paper`
    );
  });

  // /halt — operator kill switch. Stops every trade, paper and live, for
  // every user, on every instance, and survives restarts.
  bot.onText(/^\/halt\b/, async msg => {
    if (!isAdmin(msg.chat.id)) return;
    await setHalted(true, msg.chat.id);
    console.log(`[Kill] HALT by ${msg.chat.id}`);
    return bot.sendMessage(msg.chat.id,
      `HARBINGER  //  HALTED\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `Kill switch ON. No trades will be placed for anyone.\n` +
      `Open positions are not touched.\n\n` +
      `→ /unhalt to resume`
    );
  });

  // /unhalt
  bot.onText(/^\/unhalt\b/, async msg => {
    if (!isAdmin(msg.chat.id)) return;
    await setHalted(false, msg.chat.id);
    console.log(`[Kill] UNHALT by ${msg.chat.id}`);
    const stillEnv = await isHalted();
    return bot.sendMessage(msg.chat.id, stillEnv
      ? `Database switch cleared, but KILL_SWITCH is set in the environment.\nTrading stays halted until it's removed.`
      : `HARBINGER  //  resumed\n\nKill switch OFF. Users with the engine on will trade again.`
    );
  });

  // /edge — operator only. Hit-rate, break-even, edge at entry and realised
  // EV per ₦100 for settled paper trades, by market type.
  bot.onText(/^\/edge\b/, async msg => {
    if (!isAdmin(msg.chat.id)) return;
    try {
      const rows = await getSettledPaperTrades();
      const text = formatEdgeReport(summarizeEdge(rows));
      return bot.sendMessage(msg.chat.id, text.slice(0, 4000));
    } catch (err) {
      return bot.sendMessage(msg.chat.id, `Edge report failed: ${err.message}`);
    }
  });

  // /fairvalue [days] — operator only. Fill-realism log + calibration for the
  // fair-value strategy: edge after fee by time to expiry, how often it beats
  // the fee, size resting at the ask, complement arbs, paper P&L, calibration.
  bot.onText(/^\/fairvalue\b(?:@\w+)?\s*(\d+)?/, async (msg, m) => {
    if (!isAdmin(msg.chat.id)) return;
    try {
      const days = Math.min(Math.max(parseInt(m?.[1], 10) || 7, 1), 30);
      const { minEdge } = strategyConfig();
      const data = await getFvReportData(days);
      const text = formatFairValueReport(summarizeFairValue(data, { minEdge }), { days, minEdge });
      return bot.sendMessage(msg.chat.id, text.slice(0, 4000));
    } catch (err) {
      return bot.sendMessage(msg.chat.id, `Fair-value report failed: ${err.message}`);
    }
  });

  // /livecheck — operator only. Every switch between fair value and a real
  // order: the three gates, both kill switches, the caps, today's live P&L.
  bot.onText(/^\/livecheck\b/, async msg => {
    if (!isAdmin(msg.chat.id)) return;
    try {
      const cfg = liveConfig();
      const [admin, users, globalHalted, kill, state] = await Promise.all([
        getUser(msg.chat.id), getLiveUserCounts(), isHalted(), liveKillState(),
        getLiveState({ tz: cfg.dayTz }),
      ]);
      const text = formatLiveCheck({
        admin, users, globalHalted, kill, state,
        minEdge: strategyConfig().minEdge, risk: riskConfig(),
      });
      return bot.sendMessage(msg.chat.id, text.slice(0, 4000));
    } catch (err) {
      return bot.sendMessage(msg.chat.id, `Live check failed: ${err.message}`);
    }
  });

  // /liveresume — operator only. Clears the live kill switch and the order
  // error streak. A cap still breached trips it again within a minute.
  bot.onText(/^\/liveresume\b/, async msg => {
    if (!isAdmin(msg.chat.id)) return;
    await clearLiveKill(msg.chat.id);
    console.log(`[Live] kill switch cleared by ${msg.chat.id}`);
    return bot.sendMessage(msg.chat.id,
      `HARBINGER  //  live kill cleared\n\n` +
      `Live orders may resume if every gate is on.\n` +
      `A cap that is still breached trips it again.\n\n→ /livecheck`);
  });

  // /cancel
  bot.onText(/\/cancel/, async msg => {
    await updateUser(msg.chat.id, { setup_step: null });
    return bot.sendMessage(msg.chat.id,
      `Cancelled.\n\n→ /start to go back to the beginning`
    );
  });

  // ─── Message handler ──────────────────────────────────────────────────────
  bot.on("message", async msg => {
    if (!msg.text || msg.text.startsWith("/")) return;
    const chatId = msg.chat.id;
    const user   = await getUser(chatId);
    if (!user?.setup_step) return;

    const text = msg.text.trim();

    switch (user.setup_step) {

      case STEP.PUB: {
        if (!text.startsWith("pk_")) {
          return bot.sendMessage(chatId,
            `Invalid key format.\nMust start with pk_live_...\n\nTry again or /cancel to abort.`
          );
        }
        await updateUser(chatId, { bayse_pub_key: encrypt(text), setup_step: STEP.SEC });
        return bot.sendMessage(chatId,
          `HARBINGER  //  key setup  [2/2]\n\n` +
          `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
          `Step 2 of 2 — Secret Key\n\n` +
          `Now send your Bayse SECRET key.\n` +
          `Starts with sk_live_...\n\n` +
          `This key is encrypted and never\n` +
          `exposed outside your engine. Harbinger\n` +
          `deletes your message as soon as it reads it.\n\n` +
          `/cancel to abort`
        );
      }

      case STEP.SEC: {
        // Whatever was sent at this step may be a secret: take it out of the
        // chat history straight away. Best effort — Telegram can refuse
        // (message too old, missing rights) and that must not block setup.
        bot.deleteMessage(chatId, msg.message_id).catch(() => {});

        if (!text.startsWith("sk_")) {
          return bot.sendMessage(chatId,
            `Invalid key format.\nMust start with sk_live_...\n\nTry again or /cancel to abort.`
          );
        }
        const pub   = decrypt(user.bayse_pub_key);
        const check = await validateKeys(pub, text);
        if (!check.valid) {
          // Step 1 already overwrote the public key, so a rejected pair must
          // not leave the old secret paired with the new public key.
          if (check.rejected) {
            await updateUser(chatId, {
              bayse_pub_key: null, bayse_sec_key: null, engine_active: 0, setup_step: null,
            });
          }
          return bot.sendMessage(chatId,
            `Key validation failed.\n${check.error}\n\n` +
            (check.rejected ? `No keys are stored now and the engine is off.\n→ /connect to start again.` : `Send the secret key again, or /cancel.`)
          );
        }
        await updateUser(chatId, { bayse_sec_key: encrypt(text), setup_step: null });
        return bot.sendMessage(chatId,
          `HARBINGER  //  connected\n\n` +
          `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
          `Keys verified and encrypted.\n` +
          `Your credentials are stored securely.\n\n` +
          `→ /setup     configure your engine\n` +
          `→ /run       start trading now`
        );
      }

      case STEP.THRESHOLD: {
        const v = parseFloat(text);
        if (isNaN(v) || v < 0.5 || v > 0.95) {
          return bot.sendMessage(chatId,
            `Must be between 0.5 and 0.95\n\nTry again:`
          );
        }
        await updateUser(chatId, { threshold: v, setup_step: STEP.LIMIT });
        return bot.sendMessage(chatId,
          `HARBINGER  //  setup  [2/3]\n\n` +
          `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
          `Threshold set to ${v}\n\n` +
          `Max Trade Amount\n\n` +
          `The maximum NGN amount per trade.\n` +
          `Harbinger scales trade size with\n` +
          `signal strength — this is the ceiling.\n\n` +
          `Minimum: ₦100\n\n` +
          `Send an amount in NGN:`
        );
      }

      case STEP.LIMIT: {
        const v = parseFloat(text);
        if (isNaN(v) || v < 100) {
          return bot.sendMessage(chatId,
            `Minimum is ₦100\n\nTry again:`
          );
        }
        await updateUser(chatId, { max_trade_amount: v, setup_step: STEP.CATEGORY });
        return bot.sendMessage(chatId,
          `HARBINGER  //  setup  [3/3]\n\n` +
          `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
          `Max trade set to ₦${v}\n\n` +
          `Market Category\n\n` +
          `Harbinger will only trade markets\n` +
          `in your preferred category.\n\n` +
          CATEGORIES.map((c, i) => `  ${i + 1}. ${c}`).join("\n") +
          `\n\nSend the category name:`
        );
      }

      case STEP.GO_LIVE: {
        if (text !== GO_LIVE_PHRASE || !liveTradingAllowed()) {
          await updateUser(chatId, { setup_step: null });
          return bot.sendMessage(chatId,
            `Not confirmed. You're still on PAPER.\n\n→ /golive to try again`
          );
        }
        await updateUser(chatId, { trading_mode: MODE_LIVE, setup_step: null });
        return bot.sendMessage(chatId,
          `HARBINGER  //  LIVE\n\n` +
          `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
          `Real-money trading is on.\n` +
          `→ /paper at any time to switch back`
        );
      }

      case STEP.CATEGORY: {
        const v = text.toLowerCase();
        if (!CATEGORIES.includes(v)) {
          return bot.sendMessage(chatId,
            `Invalid category.\n\nOptions: ${CATEGORIES.join(", ")}\n\nTry again:`
          );
        }
        await updateUser(chatId, { preferred_category: v, setup_step: null });
        return bot.sendMessage(chatId,
          `HARBINGER  //  setup complete\n\n` +
          `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
          `Category set to ${v}.\n` +
          `Your engine is configured and ready.\n\n` +
          `→ /run to start trading`
        );
      }
    }
  });
}
