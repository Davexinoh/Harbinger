// P&L for a settled trade.
//
// When the trade carries the share count and per-share payout from a Bayse
// quote (every paper trade does), P&L is exact and already net of the fee:
//   won  → quantity × payout_per_share − amount
//   lost → −amount
//
// Older live trades only stored a fill price, so they keep the previous
// estimate, which ignores the fee:
//   won  → amount × (1 − p) / p
// and with no fill price at all a win can't be priced: returns null.
export function computePnl(trade, won) {
  const amount = Number(trade.amount) || 0;
  if (!won) return round2(-amount);

  const qty    = trade.quantity         != null ? Number(trade.quantity)         : null;
  const payout = trade.payout_per_share != null ? Number(trade.payout_per_share) : null;

  if (Number.isFinite(qty) && Number.isFinite(payout) && qty > 0 && payout > 0) {
    return round2(qty * payout - amount);
  }

  // No usable fill price: refuse rather than assume 0.5. The resolver marks
  // such a trade as an error instead of settling it on made-up numbers.
  const p = Number(trade.fill_price);
  if (!Number.isFinite(p) || p <= 0 || p > 1) return null;
  return round2(amount * (1 - p) / p);
}

function round2(n) {
  return parseFloat(n.toFixed(2));
}
