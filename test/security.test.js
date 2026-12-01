import { test } from "node:test";
import assert   from "node:assert/strict";
import crypto   from "node:crypto";

// encryption.js validates the key at import time.
const KEY_HEX = "11".repeat(32);
process.env.ENCRYPTION_KEY = KEY_HEX;

const enc = await import("../src/utils/encryption.js");
const { encrypt, decrypt, isLegacyCiphertext } = enc;
const { migrateLegacySecrets } = await import("../src/db/secretMigration.js");
const { validateKeys } = await import("../src/bayse/client.js");
const { CONNECT_RE } = await import("../src/bot/commands.js");

// What the old encrypt() wrote: AES-256-CBC, "iv:ciphertext".
function legacyCbc(text) {
  const iv = crypto.randomBytes(16);
  const c  = crypto.createCipheriv("aes-256-cbc", Buffer.from(KEY_HEX, "hex"), iv);
  return iv.toString("hex") + ":" + Buffer.concat([c.update(text, "utf8"), c.final()]).toString("hex");
}

// ─── Encryption ──────────────────────────────────────────────────────────────

test("GCM round trip in v2:iv:tag:ct hex format", () => {
  const v = encrypt("sk_live_secret");
  const parts = v.split(":");
  assert.equal(parts.length, 4);
  assert.equal(parts[0], "v2");
  assert.match(parts[1], /^[0-9a-f]{24}$/);   // 12-byte IV
  assert.match(parts[2], /^[0-9a-f]{32}$/);   // 16-byte tag
  assert.match(parts[3], /^[0-9a-f]+$/);
  assert.equal(decrypt(v), "sk_live_secret");
  assert.notEqual(encrypt("sk_live_secret"), v, "fresh IV each time");
  assert.equal(isLegacyCiphertext(v), false);
});

test("GCM rejects a tampered ciphertext or tag", () => {
  const [p, iv, tag, ct] = encrypt("sk_live_secret").split(":");
  const flip = h => (h[0] === "0" ? "1" : "0") + h.slice(1);
  assert.throws(() => decrypt([p, iv, tag, flip(ct)].join(":")));
  assert.throws(() => decrypt([p, iv, flip(tag), ct].join(":")));
  assert.throws(() => decrypt([p, iv, ct].join(":")), /format/);
});

test("legacy CBC values still decrypt", () => {
  const v = legacyCbc("pk_live_public");
  assert.equal(isLegacyCiphertext(v), true);
  assert.equal(decrypt(v), "pk_live_public");
  assert.equal(decrypt(null), null);
  assert.equal(isLegacyCiphertext(null), false);
});

// ─── Migration ───────────────────────────────────────────────────────────────

// Minimal in-memory stand-in for the two queries the migration issues.
function mockDb(rows) {
  const users = rows.map(r => ({ ...r }));
  const log = [];
  const query = async (sql, params = []) => {
    log.push(sql.trim().split(/\s+/)[0]);
    if (/^\s*SELECT/i.test(sql)) {
      const legacy = v => v != null && !v.startsWith("v2:");
      return { rows: users.filter(u => legacy(u.bayse_pub_key) || legacy(u.bayse_sec_key)).map(u => ({ ...u })) };
    }
    const col = /SET (\w+)=\$1/.exec(sql)[1];
    const [next, chatId, old] = params;
    const u = users.find(x => x.chat_id === chatId && x[col] === old);
    if (!u) return { rowCount: 0 };
    u[col] = next;
    return { rowCount: 1 };
  };
  return { users, query, log };
}
const quiet = { log() {} };

test("migration re-encrypts legacy columns to v2 and is idempotent", async () => {
  const db = mockDb([
    { chat_id: "1", bayse_pub_key: legacyCbc("pk_1"), bayse_sec_key: legacyCbc("sk_1") },
    { chat_id: "2", bayse_pub_key: encrypt("pk_2"),   bayse_sec_key: legacyCbc("sk_2") },
    { chat_id: "3", bayse_pub_key: encrypt("pk_3"),   bayse_sec_key: encrypt("sk_3") },
    { chat_id: "4", bayse_pub_key: null,              bayse_sec_key: null },
  ]);
  const before3 = { ...db.users[2] };

  const first = await migrateLegacySecrets(db.query, enc, quiet);
  assert.deepEqual(first, { scanned: 3, migrated: 3, failed: 0, skipped: 0 });
  for (const u of db.users.slice(0, 3)) {
    assert.ok(u.bayse_pub_key.startsWith("v2:"));
    assert.ok(u.bayse_sec_key.startsWith("v2:"));
  }
  assert.equal(decrypt(db.users[0].bayse_pub_key), "pk_1");
  assert.equal(decrypt(db.users[0].bayse_sec_key), "sk_1");
  assert.equal(decrypt(db.users[1].bayse_sec_key), "sk_2");
  assert.deepEqual(db.users[2], before3, "already-v2 row untouched");
  assert.deepEqual(db.users[3], { chat_id: "4", bayse_pub_key: null, bayse_sec_key: null });

  const snapshot = JSON.stringify(db.users);
  db.log.length = 0;
  const second = await migrateLegacySecrets(db.query, enc, quiet);
  assert.deepEqual(second, { scanned: 0, migrated: 0, failed: 0, skipped: 0 });
  assert.equal(JSON.stringify(db.users), snapshot);
  assert.deepEqual(db.log, ["SELECT"], "second run issues no UPDATE");
});

test("migration leaves undecryptable values alone and logs counts only", async () => {
  const db = mockDb([{ chat_id: "9", bayse_pub_key: "deadbeef:00", bayse_sec_key: legacyCbc("sk_9") }]);
  const lines = [];
  const counts = await migrateLegacySecrets(db.query, enc, { log: l => lines.push(l) });
  assert.deepEqual(counts, { scanned: 2, migrated: 1, failed: 1, skipped: 0 });
  assert.equal(db.users[0].bayse_pub_key, "deadbeef:00");
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /sk_9|chat|deadbeef/);
});

test("migration skips a row changed underneath it", async () => {
  const db = mockDb([{ chat_id: "5", bayse_pub_key: null, bayse_sec_key: legacyCbc("sk_5") }]);
  const racing = async (sql, params) => {
    if (/^\s*UPDATE/.test(sql)) db.users[0].bayse_sec_key = encrypt("sk_new");
    return db.query(sql, params);
  };
  const counts = await migrateLegacySecrets(racing, enc, quiet);
  assert.deepEqual(counts, { scanned: 1, migrated: 0, failed: 0, skipped: 1 });
  assert.equal(decrypt(db.users[0].bayse_sec_key), "sk_new");
});

// ─── /connect ────────────────────────────────────────────────────────────────

test("/connect regex is anchored and ignores /disconnect", () => {
  for (const ok of ["/connect", "/connect@HarbingerBot", "/connect now"]) {
    assert.ok(CONNECT_RE.test(ok), ok);
  }
  for (const no of ["/disconnect", "/disconnect@HarbingerBot", "/connectx", "please /connect", " /connect"]) {
    assert.ok(!CONNECT_RE.test(no), no);
  }
});

test("validateKeys signs a read-only wallet call", async () => {
  const seen = [];
  const r = await validateKeys("pk", "sk", async (...a) => { seen.push(a); return { assets: [] }; });
  assert.deepEqual(r, { valid: true });
  assert.deepEqual(seen, [["pk", "sk", "GET", "/v1/wallet/assets"]]);
});

test("validateKeys rejects on 401/403, stays undecided otherwise", async () => {
  for (const status of [401, 403]) {
    const r = await validateKeys("pk", "sk", async () => { throw new Error(`Bayse ${status}: unauthorized`); });
    assert.equal(r.valid, false);
    assert.equal(r.rejected, true);
    assert.match(r.error, new RegExp(String(status)));
  }
  const net = await validateKeys("pk", "sk", async () => { throw new Error("fetch failed"); });
  assert.equal(net.valid, false);
  assert.equal(net.rejected, false);
  const s5 = await validateKeys("pk", "sk", async () => { throw new Error("Bayse 502: bad gateway"); });
  assert.equal(s5.rejected, false);
});
