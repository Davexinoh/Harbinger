// ─── /fairvalue: is the fair-value edge real and fillable? ───────────────────
//
// Pure summary over the fill-realism log (fv_decisions joined with
// fv_outcomes) and settled fair-value paper trades. Sections:
//
//   EDGE BY TIME TO EXPIRY (CLOB markets with a book). For each bucket:
//     n          logged decisions (one per market per tick)
//     mkts       distinct markets
//     edge p10/p50/p90   best-side edge after fee  (p − ask − fee/share)
//     >fee       share of ticks with edge > 0, i.e. fair p beats ask + fee
//     >MIN       share with edge > MIN_EDGE (would trade)
//     size       median ₦ resting at the best ask when edge > MIN_EDGE
//   COMPLEMENT  ticks where ask(UP) + ask(DOWN) + fees < 1
//   PAPER P&L   settled fair-value paper trades (edgeReport's summary) plus
//               how much of the planned size the top of book could hold
//   CALIBRATION settled markets only. Fair p(up) in buckets vs. actual up
//               rate; logistic slope of outcome on logit(p) (1 = calibrated,
//               < 1 overconfident); Brier of fair p vs. Brier of the market's
//               own mid. The raw (no basis adjustment) p is scored too.
//   BASIS       median Chainlink-vs-Binance basis at window start, and how
//               often Binance's own start→end move disagrees with Bayse's result

import { summarizeEdge, wilson } from "./edgeReport.js";

export const TTE_BUCKETS = [
  { label: "<1m",    lo: 0,    hi: 60 },
  { label: "1–3m",   lo: 60,   hi: 180 },
  { label: "3–5m",   lo: 180,  hi: 300 },
  { label: "5–10m",  lo: 300,  hi: 600 },
  { label: "10–15m", lo: 600,  hi: 900 },
  { label: "15–60m", lo: 900,  hi: 3600 },
  { label: ">60m",   lo: 3600, hi: Infinity },
];

const n = v => (v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);

export function quantile(xs, q) {
  const v = xs.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return null;
  const i = (v.length - 1) * q;
  const lo = Math.floor(i), hi = Math.ceil(i);
  return v[lo] + (v[hi] - v[lo]) * (i - lo);
}

function bestSide(r) {
  const eu = n(r.edge_up), ed = n(r.edge_down);
  if (eu == null && ed == null) return null;
  if (ed == null || (eu != null && eu >= ed)) {
    return { edge: eu, ask: n(r.up_ask), size: n(r.up_ask_size) };
  }
  return { edge: ed, ask: n(r.down_ask), size: n(r.down_ask_size) };
}

export function edgeByTte(rows, { minEdge = 0.02, payout = 100 } = {}) {
  const book = rows.filter(r => r.engine !== "AMM" && bestSide(r) != null);
  return TTE_BUCKETS.map(b => {
    const rs = book.filter(r => { const t = n(r.tte_sec); return t != null && t >= b.lo && t < b.hi; });
    const best = rs.map(bestSide);
    const edges = best.map(s => s.edge);
    const tradeable = best.filter(s => s.edge > minEdge);
    return {
      bucket: b.label,
      n: rs.length,
      markets: new Set(rs.map(r => r.market_id)).size,
      p10: quantile(edges, 0.1), p50: quantile(edges, 0.5), p90: quantile(edges, 0.9),
      overFee: rs.length ? best.filter(s => s.edge > 0).length / rs.length : null,
      overMin: rs.length ? tradeable.length / rs.length : null,
      sizeNgn: quantile(tradeable.map(s => (s.size ?? 0) * (s.ask ?? 0) * payout), 0.5),
    };
  }).filter(b => b.n > 0);
}

// Logistic regression y ~ a + b·logit(p) by Newton's method. Returns
// { a, b } or null when it can't be fitted (too few points / one class).
export function calibrationSlope(points) {
  const pts = points
    .map(([p, y]) => [n(p), y ? 1 : 0])
    .filter(([p]) => p != null && p > 0 && p < 1)
    .map(([p, y]) => [Math.log(p / (1 - p)), y]);
  if (pts.length < 10) return null;
  const ys = new Set(pts.map(x => x[1]));
  if (ys.size < 2) return null;
  // Damped Newton from the null model (a = b = 0): halve the step until the
  // log-likelihood improves, so separated or extreme data can't blow it up.
  const ll = (a, b) => pts.reduce((s, [x, y]) => {
    const z = a + b * x;
    return s + y * z - (z > 0 ? z + Math.log1p(Math.exp(-z)) : Math.log1p(Math.exp(z)));
  }, 0);
  let a = 0, b = 0, cur = ll(a, b);
  for (let it = 0; it < 100; it++) {
    let g0 = 0, g1 = 0, h00 = 0, h01 = 0, h11 = 0;
    for (const [x, y] of pts) {
      const q = 1 / (1 + Math.exp(-(a + b * x)));
      const w = q * (1 - q);
      g0 += y - q; g1 += (y - q) * x;
      h00 += w; h01 += w * x; h11 += w * x * x;
    }
    const det = h00 * h11 - h01 * h01;
    if (!(Math.abs(det) > 1e-12)) return null;
    const da = ( h11 * g0 - h01 * g1) / det;
    const db = (-h01 * g0 + h00 * g1) / det;
    let t = 1, next;
    for (let k = 0; k < 30; k++, t /= 2) {
      next = ll(a + t * da, b + t * db);
      if (next >= cur - 1e-12) break;
    }
    a += t * da; b += t * db;
    const gain = next - cur;
    cur = next;
    if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(b) > 1e3) return null;
    if (Math.abs(t * da) < 1e-9 && Math.abs(t * db) < 1e-9) break;
    if (Math.abs(gain) < 1e-12 && it > 0) break;
  }
  return { a, b };
}

function brier(points) {
  const v = points.filter(([p]) => n(p) != null);
  if (!v.length) return null;
  return v.reduce((s, [p, y]) => s + (Number(p) - (y ? 1 : 0)) ** 2, 0) / v.length;
}

export function calibration(rows) {
  const settled = rows.filter(r => r.up_won === true || r.up_won === false);
  const buckets = [];
  for (let i = 0; i < 10; i++) {
    const lo = i / 10, hi = (i + 1) / 10;
    const rs = settled.filter(r => { const p = n(r.fair_p_up); return p != null && p >= lo && (p < hi || (i === 9 && p <= 1)); });
    if (!rs.length) continue;
    const ups = rs.filter(r => r.up_won).length;
    buckets.push({
      range: `${(lo * 100).toFixed(0)}–${(hi * 100).toFixed(0)}%`,
      n: rs.length,
      markets: new Set(rs.map(r => r.market_id)).size,
      meanP: rs.reduce((s, r) => s + Number(r.fair_p_up), 0) / rs.length,
      upRate: ups / rs.length,
    });
  }
  const pts    = settled.map(r => [r.fair_p_up, r.up_won]);
  const ptsRaw = settled.map(r => [r.fair_p_up_raw, r.up_won]);
  const ptsMkt = settled.filter(r => n(r.market_p_up) != null).map(r => [r.market_p_up, r.up_won]);
  return {
    n: settled.length,
    markets: new Set(settled.map(r => r.market_id)).size,
    buckets,
    slope:     calibrationSlope(pts),
    slopeRaw:  calibrationSlope(ptsRaw),
    brier:     brier(pts),
    brierRaw:  brier(ptsRaw),
    brierMkt:  brier(ptsMkt),
    brierMktN: ptsMkt.length,
  };
}

export function basisSummary(rows) {
  const perMarket = new Map();
  for (const r of rows) if (!perMarket.has(r.market_id)) perMarket.set(r.market_id, r);
  const ms = [...perMarket.values()];
  const both = ms.filter(r => (r.up_won === true || r.up_won === false) && (r.binance_up === true || r.binance_up === false));
  const disagree = both.filter(r => r.up_won !== r.binance_up).length;
  return {
    medianBps: quantile(ms.map(r => n(r.basis_bps)).filter(v => v != null), 0.5),
    compared: both.length,
    disagree,
    disagreeRate: both.length ? disagree / both.length : null,
  };
}

export function summarizeFairValue({ decisions = [], trades = [] }, { minEdge = 0.02 } = {}) {
  const shortfalls = trades.map(t => n(t.fill_shortfall) ?? 0);
  const requested  = trades.reduce((s, t) => s + (n(t.requested_amount) ?? n(t.amount) ?? 0), 0);
  const filled     = trades.reduce((s, t) => s + (n(t.amount) ?? 0), 0);
  return {
    rows:       decisions.length,
    markets:    new Set(decisions.map(r => r.market_id)).size,
    traded:     decisions.filter(r => r.decision === "trade").length,
    arb:        decisions.filter(r => r.arb).length,
    arbMarkets: new Set(decisions.filter(r => r.arb).map(r => r.market_id)).size,
    tte:        edgeByTte(decisions, { minEdge }),
    calib:      calibration(decisions),
    basis:      basisSummary(decisions),
    paper:      summarizeEdge(trades).total,
    fill: {
      trades:     trades.length,
      capped:     shortfalls.filter(s => s > 0).length,
      fillRatio:  requested > 0 ? filled / requested : null,
    },
  };
}

const pct = v => (v == null ? "—" : `${(v * 100).toFixed(1)}%`);
const pp  = v => (v == null ? "—" : `${v >= 0 ? "+" : ""}${(v * 100).toFixed(1)}`);
const f2  = v => (v == null ? "—" : v.toFixed(2));
const f3  = v => (v == null ? "—" : v.toFixed(3));
const ngn = v => (v == null ? "—" : `₦${Math.round(v)}`);
const sngn = v => (v == null ? "—" : `${v >= 0 ? "+" : "-"}₦${Math.abs(v).toFixed(2)}`);

export function formatFairValueReport(s, { days = 7, minEdge = 0.02 } = {}) {
  if (!s.rows) return `HARBINGER  //  fair value\n\nNo fair-value decisions logged in the last ${days} days.`;
  const lines = [];
  lines.push(`HARBINGER  //  fair value (last ${days}d)`);
  lines.push(`${s.rows} ticks · ${s.markets} markets · ${s.traded} trade signals`);
  lines.push("");
  lines.push(`EDGE AFTER FEE by time to expiry (pp; >fee = edge>0, >MIN = edge>${minEdge})`);
  lines.push(`tte     n/mkts    p10/p50/p90       >fee   >MIN   size@ask`);
  for (const b of s.tte) {
    lines.push(
      `${b.bucket.padEnd(7)} ${`${b.n}/${b.markets}`.padEnd(9)} ` +
      `${`${pp(b.p10)}/${pp(b.p50)}/${pp(b.p90)}`.padEnd(17)} ` +
      `${pct(b.overFee).padEnd(6)} ${pct(b.overMin).padEnd(6)} ${ngn(b.sizeNgn)}`);
  }
  lines.push(`Complement arb (askUp+askDown+fees<1): ${s.arb} ticks, ${s.arbMarkets} markets`);
  lines.push("");

  const p = s.paper;
  lines.push(`PAPER (settled fair-value trades)`);
  if (!p.n) lines.push(`none yet`);
  else {
    lines.push(`n ${p.n} (${p.markets} mkts)  hit ${pct(p.hitRate)} [${pct(p.ci.lo)}–${pct(p.ci.hi)}]  break-even ${pct(p.breakEven)}`);
    lines.push(`model p ${pct(p.modelProb)}  edge ${pp(p.edge)}pp  EV/₦100 ${sngn(p.evPer100)}  net ${sngn(p.pnl)}`);
    lines.push(`top-of-book capped ${s.fill.capped}/${s.fill.trades}  filled ${pct(s.fill.fillRatio)} of planned ₦`);
  }
  lines.push("");

  const c = s.calib;
  lines.push(`CALIBRATION (${c.n} ticks on ${c.markets} settled markets)`);
  if (!c.n) lines.push(`no settled markets yet`);
  else {
    for (const b of c.buckets) {
      lines.push(`${b.range.padEnd(8)} n ${String(b.n).padEnd(5)} (${b.markets} mkts)  p ${pct(b.meanP)}  up ${pct(b.upRate)}`);
    }
    lines.push(`slope ${f2(c.slope?.b)} (raw K: ${f2(c.slopeRaw?.b)})  ·  1 = calibrated, <1 overconfident`);
    lines.push(`Brier fair ${f3(c.brier)}  raw ${f3(c.brierRaw)}  market mid ${f3(c.brierMkt)}  (lower is better)`);
  }
  lines.push("");
  const bs = s.basis;
  lines.push(`BASIS Chainlink vs Binance at start: median ${bs.medianBps == null ? "—" : bs.medianBps.toFixed(1) + " bps"}`);
  lines.push(`Binance move vs Bayse result disagree: ${bs.disagree}/${bs.compared} (${pct(bs.disagreeRate)})`);
  lines.push("");
  lines.push(`Ticks of one market are correlated: judge on distinct markets.`);
  return lines.join("\n");
}

export { wilson };
