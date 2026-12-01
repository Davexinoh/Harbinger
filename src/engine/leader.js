// ─── Single leader ────────────────────────────────────────────────────────────
//
// Two instances running the engine at once (a rolling deploy, a second replica)
// means two orders for every signal. A Postgres session advisory lock makes
// exactly one instance the leader; only the leader runs the engine, sniper and
// resolver ticks. The others keep retrying and take over if the leader dies,
// because Postgres drops a session lock when its connection closes.

const LOCK_KEY  = 0x4842_4e47; // "HBNG"
const RETRY_MS  = 15_000;

let client  = null;
let leader  = false;
let timer   = null;
let stopped = false;

export function isLeader() {
  return leader;
}

async function tryAcquire(getPool) {
  if (leader || stopped) return;
  try {
    const c = client || await getPool().connect();
    client = c;
    const r = await c.query("SELECT pg_try_advisory_lock($1) AS ok", [LOCK_KEY]);
    if (r.rows[0]?.ok) {
      leader = true;
      console.log("[Leader] Acquired — this instance runs the engine");
      c.on("error", err => {
        console.error("[Leader] Lock connection lost — stepping down:", err.message);
        leader = false;
        try { c.release(err); } catch (_) {}
        client = null;
      });
    }
  } catch (err) {
    console.error("[Leader] Acquire failed:", err.message);
    if (client) { try { client.release(err); } catch (_) {} }
    client = null;
    leader = false;
  }
}

export async function startLeaderElection(getPool) {
  stopped = false;
  await tryAcquire(getPool);
  if (!leader) console.log("[Leader] Another instance is leader — standing by");
  timer = setInterval(() => tryAcquire(getPool), RETRY_MS);
  timer.unref?.();
}

export async function stopLeaderElection() {
  stopped = true;
  clearInterval(timer);
  if (client) {
    try { if (leader) await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]); } catch (_) {}
    try { client.release(); } catch (_) {}
  }
  client = null;
  leader = false;
}

// For tests.
export const _internal = { LOCK_KEY, tryAcquire, reset() { client = null; leader = false; stopped = false; } };
