// ─── Kill switch ──────────────────────────────────────────────────────────────
//
// Two ways to halt every trade, paper and live, for every user:
//
//   • KILL_SWITCH=1 (or "true") in the environment. Needs a redeploy to clear.
//   • /halt from an operator chat (ADMIN_CHAT_IDS). Stored in Postgres, so it
//     survives restarts and applies to every instance. /unhalt clears it.
//
// The executor checks the switch immediately before calling Bayse, and the
// engine and sniper check it at the start of every tick. If the database can't
// be read, trading is treated as halted: fail closed.

import { getSystemState, setSystemState } from "../db/database.js";

const KEY = "kill_switch";

export function envHalted(env = process.env) {
  return ["1", "true", "yes", "on"].includes((env.KILL_SWITCH || "").trim().toLowerCase());
}

export function adminChatIds(env = process.env) {
  return new Set(
    (env.ADMIN_CHAT_IDS || "").split(",").map(s => s.trim()).filter(Boolean)
  );
}

export function isAdmin(chatId, env = process.env) {
  return adminChatIds(env).has(String(chatId));
}

const defaultDeps = { getSystemState, env: process.env };

export async function isHalted(deps = defaultDeps) {
  const d = { ...defaultDeps, ...deps };
  if (envHalted(d.env)) return true;
  try {
    const row = await d.getSystemState(KEY);
    return row?.value === "on";
  } catch (err) {
    console.error("[Kill] Could not read kill switch — treating as halted:", err.message);
    return true;
  }
}

export async function setHalted(on, by, deps = { setSystemState }) {
  await deps.setSystemState(KEY, on ? "on" : "off", String(by));
}
