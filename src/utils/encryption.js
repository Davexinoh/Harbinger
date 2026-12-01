import crypto from "crypto";

// Trim before validating. A trailing newline or space picked up while pasting
// the value into a dashboard is the usual reason this check fails, and
// whitespace is never valid hex — so trimming can only rescue a bad value, it
// can never alter the bytes of a good one.
const rawKey = (process.env.ENCRYPTION_KEY || "").trim();

if (!/^[0-9a-fA-F]{64}$/.test(rawKey)) {
  // Describe the shape of what we got, never the value itself.
  const detail =
    rawKey.length === 0
      ? "it is empty or unset"
      : `got ${rawKey.length} character(s)` +
        (/^[0-9a-fA-F]*$/.test(rawKey) ? "" : ", including non-hex characters");

  throw new Error(
    `ENCRYPTION_KEY must be exactly 64 hex characters (32 bytes) — ${detail}. ` +
    "Generate one with: " +
    "node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\""
  );
}

const KEY = Buffer.from(rawKey, "hex");

// Current format: AES-256-GCM, "v2:<iv>:<tag>:<ciphertext>", all hex.
// GCM authenticates the ciphertext, so a tampered or truncated value fails to
// decrypt instead of silently yielding garbage.
const GCM_ALG     = "aes-256-gcm";
const GCM_IV_LEN  = 12;
const GCM_TAG_LEN = 16;
const V2          = "v2";

// Legacy format: AES-256-CBC, "<iv>:<ciphertext>". Read-only; never written.
const CBC_ALG = "aes-256-cbc";

export function encrypt(text) {
  const iv        = crypto.randomBytes(GCM_IV_LEN);
  const cipher    = crypto.createCipheriv(GCM_ALG, KEY, iv, { authTagLength: GCM_TAG_LEN });
  const encrypted = Buffer.concat([cipher.update(String(text), "utf8"), cipher.final()]);
  const tag       = cipher.getAuthTag();
  return [V2, iv.toString("hex"), tag.toString("hex"), encrypted.toString("hex")].join(":");
}

// True for a value written by the old CBC encrypt(). Null/empty is not legacy.
export function isLegacyCiphertext(value) {
  return typeof value === "string" && value.length > 0 && !value.startsWith(V2 + ":");
}

export function decrypt(text) {
  if (!text) return null;

  if (text.startsWith(V2 + ":")) {
    const parts = text.split(":");
    if (parts.length !== 4) throw new Error("Invalid encrypted value format");
    const [, ivHex, tagHex, encHex] = parts;
    const iv  = Buffer.from(ivHex, "hex");
    const tag = Buffer.from(tagHex, "hex");
    if (iv.length !== GCM_IV_LEN || tag.length !== GCM_TAG_LEN) {
      throw new Error("Invalid encrypted value format");
    }
    const decipher = crypto.createDecipheriv(GCM_ALG, KEY, iv, { authTagLength: GCM_TAG_LEN });
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(Buffer.from(encHex, "hex")), decipher.final()]).toString("utf8");
  }

  // Legacy CBC.
  const [ivHex, encHex] = text.split(":");
  if (!ivHex || !encHex) throw new Error("Invalid encrypted value format");
  const decipher = crypto.createDecipheriv(CBC_ALG, KEY, Buffer.from(ivHex, "hex"));
  return Buffer.concat([decipher.update(Buffer.from(encHex, "hex")), decipher.final()]).toString("utf8");
}
