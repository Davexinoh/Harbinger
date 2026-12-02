let bot = null;
export function setBot(b) { bot = b; }

export async function sendAlert(chatId, text) {
  if (!bot) return;
  try {
    await bot.sendMessage(chatId, text);
  } catch (err) {
    console.error("[Alert] Failed:", err.message);
  }
}

export async function sendTradeExecuted(chatId, { title, direction, amount, outcomeLabel, composite, mode, fee, fillPrice, edge, modelProb, shortfall }) {
  if (!bot) return;
  const dir   = direction === "YES" ? "↑ YES" : "↓ NO";
  const paper = mode === "paper";
  const head  = paper
    ? `📝 HARBINGER  //  paper trade (no real money)`
    : `✅ HARBINGER  //  trade executed`;
  const extra = paper || fillPrice != null
    ? `Price        ${fillPrice != null ? (fillPrice * 100).toFixed(1) + "¢" : "—"}\n` +
      `Fee          ₦${fee != null ? Number(fee).toFixed(2) : "—"}\n`
    : "";
  try {
    await bot.sendMessage(chatId,
      `${head}\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `${title}\n\n` +
      `Direction    ${dir}\n` +
      `Fill         ${outcomeLabel || direction}\n` +
      `Amount       ₦${amount}\n` +
      extra + `\n` +
      (Number.isFinite(composite) ? `Composite    ${(composite * 100).toFixed(0)}%\n` : "") +
      (shortfall > 0 ? `Top of book  ₦${Number(shortfall).toFixed(2)} short of the planned size\n` : "") +
      (Number.isFinite(modelProb) ? `Model p      ${(modelProb * 100).toFixed(1)}%\n` : "") +
      (Number.isFinite(edge) ? `Edge         ${(edge * 100).toFixed(1)}pp after fee\n` : "") +
      `\n━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `→ /trades to track this position`
    );
  } catch (err) {
    console.error("[Alert] sendTradeExecuted failed:", err.message);
  }
}

export async function sendTradeFailed(chatId, { composite, error }) {
  if (!bot) return;
  try {
    await bot.sendMessage(chatId,
      `⚠️ HARBINGER  //  trade failed\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `Confidence    ${(composite * 100).toFixed(0)}%\n` +
      `Error         ${error}\n\n` +
      `Engine continues running.`
    );
  } catch (err) {
    console.error("[Alert] sendTradeFailed failed:", err.message);
  }
}

export async function sendTradeSettled(chatId, { title, outcome, amount, pnl, paper = false, currency = "NGN" }) {
  if (!bot) return;
  const won     = pnl > 0;
  const pushed  = pnl === 0;
  const icon    = won ? "✅" : pushed ? "⚪" : "❌";
  const result  = won ? "WON" : pushed ? "PUSHED" : "LOST";
  const pnlSign = pnl >= 0 ? "+" : "";

  try {
    await bot.sendMessage(chatId,
      `${icon} HARBINGER  //  ${paper ? "paper trade settled" : "trade settled"}\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `${title}\n\n` +
      `Outcome      ${outcome}\n` +
      `Amount       ₦${amount}\n` +
      `Result       ${result}\n` +
      `P&L          ${pnlSign}₦${Math.abs(pnl).toFixed(2)}\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `→ /pnl for full performance`
    );
  } catch (err) {
    console.error("[Alert] sendTradeSettled failed:", err.message);
  }
}

export async function sendSignalBroadcast(chatId, signals) {
  if (!bot) return;
  const comp  = signals.composite;
  const state = comp >= 0.75 ? "🔥 HOT — trade incoming" 
    : comp >= 0.6 ? "⚡ WARM — watching closely" 
    : "◼ MONITORING";

  function bar(score = 0.5) {
    const f = Math.round(Math.max(0, Math.min(1, score)) * 10);
    return "█".repeat(f) + "░".repeat(10 - f) + ` ${(score * 100).toFixed(0)}%`;
  }

  function arrow(d) {
    if (!d) return "→";
    const u = d.toUpperCase();
    if (["UP","YES","BULLISH"].includes(u)) return "↑";
    if (["DOWN","NO","BEARISH"].includes(u)) return "↓";
    return "→";
  }

  try {
    await bot.sendMessage(chatId,
      `⚡ HARBINGER  //  signal update\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `Crypto    ${bar(signals.crypto?.score)}  ${arrow(signals.crypto?.direction)}\n` +
      `BTC 15m   ${bar(signals.btc15m?.score)}  ${arrow(signals.btc15m?.direction)}\n` +
      `Sentiment ${bar(signals.sentiment?.score)}  ${arrow(signals.sentiment?.direction)}\n` +
      `Sports    ${bar(signals.sports?.score)}  ${arrow(signals.sports?.direction)}\n\n` +
      `━━━━━━━━━━━━━━━━━━━━━━━━\n\n` +
      `Composite ${bar(comp)}\n\n` +
      `${state}`
    );
  } catch (err) {
    console.error("[Alert] sendSignalBroadcast failed:", err.message);
  }
}
