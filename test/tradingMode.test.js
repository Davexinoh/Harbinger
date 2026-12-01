import { test } from "node:test";
import assert   from "node:assert/strict";
import { effectiveMode, liveTradingAllowed } from "../src/engine/tradingMode.js";

test("unset TRADING_MODE is paper, even for an opted-in user", () => {
  assert.equal(liveTradingAllowed({}), false);
  assert.equal(effectiveMode({ trading_mode: "live" }, {}), "paper");
});

test("anything but the exact word 'live' fails safe to paper", () => {
  for (const v of ["", "paper", "LIVEE", "true", "1", "production"]) {
    assert.equal(effectiveMode({ trading_mode: "live" }, { TRADING_MODE: v }), "paper", v);
  }
});

test("operator live + user not opted in is paper", () => {
  const env = { TRADING_MODE: "live" };
  assert.equal(effectiveMode({ trading_mode: "paper" }, env), "paper");
  assert.equal(effectiveMode({}, env), "paper");
  assert.equal(effectiveMode(null, env), "paper");
});

test("live only when both switches are on", () => {
  assert.equal(effectiveMode({ trading_mode: "live" }, { TRADING_MODE: " Live " }), "live");
});
