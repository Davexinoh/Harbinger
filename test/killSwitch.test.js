import { test } from "node:test";
import assert   from "node:assert/strict";
import { isHalted, envHalted, isAdmin } from "../src/engine/killSwitch.js";

test("env KILL_SWITCH halts regardless of the DB", async () => {
  assert.equal(envHalted({ KILL_SWITCH: "1" }), true);
  assert.equal(await isHalted({ env: { KILL_SWITCH: "true" }, getSystemState: async () => ({ value: "off" }) }), true);
});

test("DB switch on halts, off runs", async () => {
  assert.equal(await isHalted({ env: {}, getSystemState: async () => ({ value: "on" }) }), true);
  assert.equal(await isHalted({ env: {}, getSystemState: async () => ({ value: "off" }) }), false);
  assert.equal(await isHalted({ env: {}, getSystemState: async () => null }), false);
});

test("unreadable DB fails closed", async () => {
  assert.equal(await isHalted({ env: {}, getSystemState: async () => { throw new Error("down"); } }), true);
});

test("only listed chat IDs are admins", () => {
  const env = { ADMIN_CHAT_IDS: " 111, 222 " };
  assert.equal(isAdmin(111, env), true);
  assert.equal(isAdmin("222", env), true);
  assert.equal(isAdmin(333, env), false);
  assert.equal(isAdmin(111, {}), false);
});
