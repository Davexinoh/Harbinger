// ─── Risk guards ──────────────────────────────────────────────────────────────
//
// Every trade, paper or live, passes these checks before Bayse is called.
// Paper runs them too, so paper results reflect what live would actually do.
//
//   1. Daily-loss cap (per user, per mode). Worst case is assumed: every open
//      or pending position loses its whole stake. A trade is refused when
//        realised loss in the last 24h + stake still at risk + this trade
//      would exceed DAILY_LOSS_LIMIT_NGN.
//
//   2. Balance cap (live only). Bayse's NGN wallet must be readable, wagering
//      must be ACTIVE, and the trade must be at most MAX_BALANCE_PCT of the
//      available balance. An unreadable balance blocks the trade: fail closed.
//
// The checks are pure (evaluateRisk) so they can be tested without a database.

export const DEFAULTS = {
  DAILY_LOSS_LIMIT_NGN: 1000,
  MAX_BALANCE_PCT:      0.10,
};

function num(v, fallback) {
  const n = parseFloat(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function riskConfig(env = process.env) {
  const pct = num(env.MAX_BALANCE_PCT, DEFAULTS.MAX_BALANCE_PCT);
  return {
    dailyLossLimit: num(env.DAILY_LOSS_LIMIT_NGN, DEFAULTS.DAILY_LOSS_LIMIT_NGN),
    // A percentage above 100% is a typo, not a policy.
    maxBalancePct:  pct > 1 ? DEFAULTS.MAX_BALANCE_PCT : pct,
  };
}

// Pick the NGN wallet out of GET /v1/wallet/assets.
export function ngnWallet(assetsResponse) {
  const assets = assetsResponse?.assets;
  if (!Array.isArray(assets)) return null;
  return assets.find(a => (a?.symbol || "").toUpperCase() === "NGN") || null;
}

// exposure: { realisedNet24h, openStake } in NGN.
// wallet:   the NGN asset from Bayse, or null (live only).
export function evaluateRisk({ amount, mode, exposure, wallet, cfg }) {
  const a = Number(amount);
  if (!Number.isFinite(a) || a <= 0) return { ok: false, reason: "Invalid trade amount" };

  const realisedLoss = Math.max(0, -(Number(exposure?.realisedNet24h) || 0));
  const openStake    = Math.max(0, Number(exposure?.openStake) || 0);
  const worstCase    = realisedLoss + openStake + a;

  if (worstCase > cfg.dailyLossLimit) {
    return {
      ok: false,
      reason:
        `Daily loss cap: ₦${realisedLoss.toFixed(0)} lost (24h) + ₦${openStake.toFixed(0)} at risk ` +
        `+ ₦${a.toFixed(0)} would exceed ₦${cfg.dailyLossLimit.toFixed(0)}`,
    };
  }

  if (mode === "live") {
    if (!wallet) return { ok: false, reason: "Balance unreadable — live trade blocked" };
    if ((wallet.wagerActivity || "").toUpperCase() !== "ACTIVE") {
      return { ok: false, reason: "Bayse wagering is not ACTIVE on this wallet" };
    }
    const bal = Number(wallet.availableBalance);
    if (!Number.isFinite(bal) || bal <= 0) return { ok: false, reason: "No available NGN balance" };
    const cap = bal * cfg.maxBalancePct;
    if (a > cap) {
      return {
        ok: false,
        reason: `Balance cap: ₦${a.toFixed(0)} is over ${(cfg.maxBalancePct * 100).toFixed(0)}% of ₦${bal.toFixed(0)} available`,
      };
    }
  }

  return { ok: true };
}
