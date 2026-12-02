// ─── /edge: does the paper record show an edge? ───────────────────────────────
//
// Pure summary of settled paper trades, grouped by market_type. For each group:
//   n              settled trades (distinct markets in brackets: several users
//                  taking the same signal on the same market are ONE
//                  independent observation, not several)
//   hit            share of trades that won, with a 95% Wilson interval
//   break-even     average of entry_price + entry_fee_per_share: the hit-rate
//                  these trades needed just to break even after fees
//   model p        average model probability at entry (calibration: compare
//                  with hit; if hit ≈ break-even while model p is far above it,
//                  the model is overconfident and MODEL_SLOPE should come down)
//   edge           average edge at entry (model p − price − fee)
//   EV/₦100        realised P&L per ₦100 staked, after fees (paper P&L is net)
//
// An edge is only credible when the LOWER end of the hit interval is above
// break-even, counted on distinct markets.

export function wilson(wins, n, z = 1.96) {
  if (!n) return { lo: null, hi: null };
  const p  = wins / n;
  const d  = 1 + z * z / n;
  const c  = p + z * z / (2 * n);
  const r  = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return { lo: (c - r) / d, hi: (c + r) / d };
}

function avg(xs) {
  const v = xs.filter(Number.isFinite);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

const LEGACY = "legacy (no strategy record)";

function summarize(rows) {
  const n       = rows.length;
  const wins    = rows.filter(r => Number(r.pnl) > 0).length;
  const staked  = rows.reduce((a, r) => a + (Number(r.amount) || 0), 0);
  const pnl     = rows.reduce((a, r) => a + (Number(r.pnl) || 0), 0);
  const markets = new Set(rows.map(r => r.market_id)).size;
  const num     = k => rows.map(r => (r[k] == null ? NaN : Number(r[k])));
  const be      = rows.map(r =>
    r.entry_price == null || r.entry_fee_per_share == null
      ? NaN : Number(r.entry_price) + Number(r.entry_fee_per_share));
  return {
    n, wins, markets,
    hitRate:   n ? wins / n : null,
    ci:        wilson(wins, n),
    breakEven: avg(be),
    modelProb: avg(num("model_prob")),
    edge:      avg(num("edge")),
    staked, pnl,
    evPer100:  staked > 0 ? pnl / staked * 100 : null,
  };
}

export function summarizeEdge(rows) {
  const groups = new Map();
  for (const r of rows) {
    // Fair-value trades are grouped apart from PR 4 composite trades on the
    // same market type.
    const k = r.market_type
      ? (r.strategy === "fairvalue" ? `FV ${r.market_type}` : r.market_type)
      : LEGACY;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const byType = [...groups.entries()]
    .map(([type, rs]) => ({ type, ...summarize(rs) }))
    .sort((a, b) => b.n - a.n);
  return { total: summarize(rows), byType };
}

const pct = v => (v == null ? "—" : `${(v * 100).toFixed(1)}%`);
const pp  = v => (v == null ? "—" : `${v >= 0 ? "+" : ""}${(v * 100).toFixed(1)}pp`);
const ngn = v => (v == null ? "—" : `${v >= 0 ? "+" : "-"}₦${Math.abs(v).toFixed(2)}`);

function block(label, s) {
  const credible = s.ci.lo != null && s.breakEven != null && s.ci.lo > s.breakEven;
  return (
    `${label}\n` +
    `  n ${s.n} (${s.markets} markets)  hit ${pct(s.hitRate)} [${pct(s.ci.lo)}–${pct(s.ci.hi)}]\n` +
    `  break-even ${pct(s.breakEven)}  model p ${pct(s.modelProb)}  edge ${pp(s.edge)}\n` +
    `  EV/₦100 ${ngn(s.evPer100)}  net ${ngn(s.pnl)}` +
    (credible ? `  ✅ CI above break-even` : "") + `\n`
  );
}

export function formatEdgeReport(summary) {
  if (!summary.total.n) {
    return `HARBINGER  //  edge\n\nNo settled paper trades yet.`;
  }
  return (
    `HARBINGER  //  edge (settled PAPER trades)\n\n` +
    block("ALL", summary.total) + `\n` +
    summary.byType.map(g => block(g.type, g)).join("\n") +
    `\nTrust a type only when the low end of its hit interval clears ` +
    `break-even, on a few hundred distinct markets or more.`
  );
}
