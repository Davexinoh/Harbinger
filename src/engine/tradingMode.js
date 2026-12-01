// ─── Trading mode ─────────────────────────────────────────────────────────────
//
// Harbinger runs in PAPER mode unless two independent switches are both on:
//
//   1. The operator has set TRADING_MODE=live in the environment.
//   2. The user has opted in with /golive and typed the confirmation phrase.
//
// In paper mode the engine still runs every signal, picks every market, and
// sizes every trade exactly as it would live. Instead of placing an order it
// asks Bayse for a quote (real price, real fee, real share count) and records
// that as a paper trade. The resolver settles paper trades against real market
// outcomes, so /pnl shows what the strategy would actually have made after fees.
//
// Anything other than the exact string "live" means paper. A typo, an unset
// variable, or a stale deploy all fail safe.

export const MODE_PAPER = "paper";
export const MODE_LIVE  = "live";

export const GO_LIVE_PHRASE = "GO LIVE";

export function liveTradingAllowed(env = process.env) {
  return (env.TRADING_MODE || "").trim().toLowerCase() === MODE_LIVE;
}

export function effectiveMode(user, env = process.env) {
  if (!liveTradingAllowed(env)) return MODE_PAPER;
  return user?.trading_mode === MODE_LIVE ? MODE_LIVE : MODE_PAPER;
}
