// One-time CBC → GCM re-encryption of the Bayse key columns.
//
// Idempotent: only rows still holding a legacy (non "v2:") value are touched,
// so a second run, or a second instance starting at the same time, finds
// nothing left to do. Each UPDATE is guarded on the old ciphertext, so two
// instances racing can't clobber each other. Logs counts only — never keys,
// chat ids or ciphertext.

export const SECRET_COLUMNS = ["bayse_pub_key", "bayse_sec_key"];

export async function migrateLegacySecrets(query, { encrypt, decrypt, isLegacyCiphertext }, log = console) {
  const counts = { scanned: 0, migrated: 0, failed: 0, skipped: 0 };

  const r = await query(`
    SELECT chat_id, ${SECRET_COLUMNS.join(", ")}
    FROM users
    WHERE ${SECRET_COLUMNS.map(c => `(${c} IS NOT NULL AND ${c} NOT LIKE 'v2:%')`).join(" OR ")}
  `);

  for (const row of r.rows) {
    for (const col of SECRET_COLUMNS) {
      const old = row[col];
      if (!isLegacyCiphertext(old)) continue;
      counts.scanned++;

      let next;
      try {
        next = encrypt(decrypt(old));
      } catch (_) {
        // Wrong ENCRYPTION_KEY or a corrupt value. Leave it exactly as it is.
        counts.failed++;
        continue;
      }

      const u = await query(
        `UPDATE users SET ${col}=$1 WHERE chat_id=$2 AND ${col}=$3`,
        [next, row.chat_id, old]
      );
      if (u.rowCount === 1) counts.migrated++;
      else counts.skipped++; // changed underneath us (re-connect or another instance)
    }
  }

  if (counts.scanned > 0) {
    log.log(
      `[DB] Secret migration CBC→GCM: ${counts.migrated} migrated, ` +
      `${counts.failed} failed, ${counts.skipped} skipped`
    );
  }
  return counts;
}
