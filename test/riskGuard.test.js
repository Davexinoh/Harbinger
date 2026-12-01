import { test } from "node:test";
import assert   from "node:assert/strict";
import { evaluateRisk, riskConfig, ngnWallet, DEFAULTS } from "../src/engine/riskGuard.js";

const cfg    = { dailyLossLimit: 1000, maxBalancePct: 0.10 };
const wallet = { symbol: "NGN", availableBalance: 10_000, wagerActivity: "ACTIVE" };
const clean  = { realisedNet24h: 0, openStake: 0 };

test("config defaults and bad values fall back", () => {
  assert.deepEqual(riskConfig({}), { dailyLossLimit: DEFAULTS.DAILY_LOSS_LIMIT_NGN, maxBalancePct: DEFAULTS.MAX_BALANCE_PCT });
  assert.equal(riskConfig({ MAX_BALANCE_PCT: "60" }).maxBalancePct, DEFAULTS.MAX_BALANCE_PCT);
  assert.equal(riskConfig({ DAILY_LOSS_LIMIT_NGN: "-5" }).dailyLossLimit, DEFAULTS.DAILY_LOSS_LIMIT_NGN);
  assert.equal(riskConfig({ DAILY_LOSS_LIMIT_NGN: "2500" }).dailyLossLimit, 2500);
});

test("worst case counts realised loss, open stake and the new trade", () => {
  assert.equal(evaluateRisk({ amount: 400, mode: "paper", exposure: { realisedNet24h: -300, openStake: 300 }, cfg }).ok, true);
  assert.equal(evaluateRisk({ amount: 401, mode: "paper", exposure: { realisedNet24h: -300, openStake: 300 }, cfg }).ok, false);
});

test("realised profit does not raise the cap", () => {
  assert.equal(evaluateRisk({ amount: 1001, mode: "paper", exposure: { realisedNet24h: 5000, openStake: 0 }, cfg }).ok, false);
});

test("live needs a readable, active wallet and respects the balance cap", () => {
  assert.equal(evaluateRisk({ amount: 100, mode: "live", exposure: clean, wallet: null, cfg }).ok, false);
  assert.equal(evaluateRisk({ amount: 100, mode: "live", exposure: clean, wallet: { ...wallet, wagerActivity: "SUSPENDED" }, cfg }).ok, false);
  assert.equal(evaluateRisk({ amount: 1000, mode: "live", exposure: clean, wallet, cfg }).ok, true);
  assert.equal(evaluateRisk({ amount: 1001, mode: "live", exposure: clean, wallet: { ...wallet }, cfg: { ...cfg, dailyLossLimit: 5000 } }).ok, false);
});

test("paper ignores the wallet", () => {
  assert.equal(evaluateRisk({ amount: 100, mode: "paper", exposure: clean, wallet: null, cfg }).ok, true);
});

test("invalid amount refused", () => {
  for (const a of [0, -1, NaN, "x"]) assert.equal(evaluateRisk({ amount: a, mode: "paper", exposure: clean, cfg }).ok, false);
});

test("ngnWallet picks NGN from /v1/wallet/assets", () => {
  assert.equal(ngnWallet({ assets: [{ symbol: "USD" }, { symbol: "ngn", availableBalance: 5 }] }).availableBalance, 5);
  assert.equal(ngnWallet({}), null);
  assert.equal(ngnWallet({ assets: [{ symbol: "USD" }] }), null);
});
