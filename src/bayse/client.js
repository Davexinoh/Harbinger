import crypto from "crypto";
import fetch  from "node-fetch";

const BASE = "https://relay.bayse.markets";

export async function signedRequest(pubKey, secKey, method, path, body = null) {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const bodyStr   = body ? JSON.stringify(body) : "";
  const bodyHash  = bodyStr
    ? crypto.createHash("sha256").update(bodyStr, "utf8").digest("hex")
    : "";
  const payload   = `${timestamp}.${method}.${path}.${bodyHash}`;
  const signature = crypto
    .createHmac("sha256", secKey)
    .update(payload, "utf8")
    .digest("base64");

  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "X-Public-Key": pubKey,
      "X-Timestamp":  timestamp,
      "X-Signature":  signature,
      "Content-Type": "application/json",
    },
    body: bodyStr || undefined,
  });

  const text = await res.text();
  if (!res.ok) throw new Error(`Bayse ${res.status}: ${text}`);
  return JSON.parse(text);
}

export async function readRequest(pubKey, path) {
  // Public market data needs no key; only send one when there is one.
  const res = await fetch(`${BASE}${path}`, {
    headers: pubKey ? { "X-Public-Key": pubKey } : {},
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Bayse ${res.status}: ${text}`);
  return JSON.parse(text);
}

export async function getEvents(pubKey, { status = "open", category, size = 50, page = 1, currency = "NGN" } = {}) {
  const q = new URLSearchParams({ status, size, page, currency });
  if (category) q.set("category", category);
  const data = await readRequest(pubKey, `/v1/pm/events?${q}`);
  return data?.events || [];
}

export async function getEventById(pubKey, eventId) {
  return readRequest(pubKey, `/v1/pm/events/${eventId}`);
}

// Public order books (CLOB only), one entry per outcome. No auth.
// GET /v1/pm/books?outcomeId[]=…&outcomeId[]=…&depth=…&currency=NGN|USD
// Each entry: { marketId, outcomeId, timestamp, bids[], asks[] (price,
// quantity in shares, total), lastTradedPrice, lastTradedSide }. NGN and USD
// are separate books with different depth.
export async function getBooks(outcomeIds, { depth = 3, currency = "NGN" } = {}, fetchImpl = fetch) {
  const q = new URLSearchParams();
  for (const id of outcomeIds) q.append("outcomeId[]", String(id));
  q.set("depth", String(depth));
  q.set("currency", currency);
  const res  = await fetchImpl(`${BASE}/v1/pm/books?${q}`);
  const text = await res.text();
  if (!res.ok) throw new Error(`Bayse books ${res.status}: ${text.slice(0, 200)}`);
  const data = JSON.parse(text);
  return Array.isArray(data) ? data : [];
}

export async function placeOrder(pubKey, secKey, eventId, marketId, body) {
  const path = `/v1/pm/events/${eventId}/markets/${marketId}/orders`;
  return signedRequest(pubKey, secKey, "POST", path, body);
}

// Read-only price check. No signature: Bayse treats quotes as public, and the
// public key is sent only so Bayse can personalise the profit estimate.
// Places nothing and moves no money.
export async function getQuote(pubKey, eventId, marketId, body) {
  const path = `/v1/pm/events/${eventId}/markets/${marketId}/quote`;
  const res  = await fetch(`${BASE}${path}`, {
    method:  "POST",
    headers: {
      "Content-Type": "application/json",
      ...(pubKey ? { "X-Public-Key": pubKey } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Bayse quote ${res.status}: ${text}`);
  return JSON.parse(text);
}

// One order. Read auth (public key). GET returns the order object itself
// (no { engine, order } wrapper, unlike POST). docs: /api-reference/pm/get-order
export async function getOrder(pubKey, orderId) {
  return readRequest(pubKey, `/v1/pm/orders/${encodeURIComponent(orderId)}`);
}

// The caller's orders, filtered. Read auth. Returns { orders: [...], ... }.
// docs: /api-reference/pm/list-orders
export async function listOrders(pubKey, { marketId, outcomeId, eventId, side, status, currency, page = 1, size = 20 } = {}) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries({ marketId, outcomeId, eventId, side, status, currency, page, size })) {
    if (v != null && v !== "") q.set(k, String(v));
  }
  return readRequest(pubKey, `/v1/pm/orders?${q}`);
}

// Cancel a resting order (write auth, signed). Used only to kill a remainder
// that is still on the book after a live fair-value order.
// docs: /api-reference/pm/cancel-order
export async function cancelOrder(pubKey, secKey, orderId) {
  return signedRequest(pubKey, secKey, "DELETE", `/v1/pm/orders/${encodeURIComponent(orderId)}`);
}

export async function getPortfolio(pubKey) {
  return readRequest(pubKey, "/v1/pm/portfolio");
}

// Wallet balances. Read auth only (public key); moves nothing.
export async function getWalletAssets(pubKey) {
  return readRequest(pubKey, "/v1/wallet/assets");
}

// Proves the key pair works with a signed, read-only call. Wallet assets moves
// nothing. Unlike the old unsigned portfolio read, this fails on a wrong secret.
//   { valid: true }
//   { valid: false, rejected: true,  error }  Bayse said 401/403: bad keys
//   { valid: false, rejected: false, error }  couldn't tell (network, 5xx)
export async function validateKeys(pubKey, secKey, request = signedRequest) {
  try {
    await request(pubKey, secKey, "GET", "/v1/wallet/assets");
    return { valid: true };
  } catch (err) {
    const status = Number((/^Bayse (\d{3})\b/.exec(err?.message || "") || [])[1]) || null;
    if (status === 401 || status === 403) {
      return { valid: false, rejected: true, status,
               error: `Bayse rejected these keys (HTTP ${status}). Check the public and secret key are a matching, active pair.` };
    }
    return { valid: false, rejected: false, status,
             error: "Couldn't reach Bayse to verify the keys. Nothing was saved." };
  }
}

// Resolves which outcomeId to buy based on direction
// For BTC 15m: outcome1Label = "Up", outcome2Label = "Down"
// direction "YES" or "UP" → buy Up outcome
// direction "NO" or "DOWN" → buy Down outcome
export function resolveOutcomeId(market, direction) {
  const wantUp  = ["YES", "UP", "OVER", "WIN", "TRUE", "HIGHER"].includes(
    (direction || "").toUpperCase()
  );

  const l1 = (market.outcome1Label || "").toUpperCase();
  const l2 = (market.outcome2Label || "").toUpperCase();

  const upLabels   = ["YES", "UP", "OVER", "WIN", "TRUE", "HIGHER", "RISE"];
  const downLabels = ["NO", "DOWN", "UNDER", "LOSS", "FALSE", "LOWER", "FALL"];

  if (wantUp) {
    // Find the UP outcome
    if (upLabels.some(u => l1.includes(u)))
      return { outcomeId: market.outcome1Id, outcomeLabel: market.outcome1Label };
    if (upLabels.some(u => l2.includes(u)))
      return { outcomeId: market.outcome2Id, outcomeLabel: market.outcome2Label };
    // Fallback — outcome1 is usually YES/Up on Bayse
    return { outcomeId: market.outcome1Id, outcomeLabel: market.outcome1Label || "Up" };
  } else {
    // Find the DOWN outcome
    if (downLabels.some(d => l1.includes(d)))
      return { outcomeId: market.outcome1Id, outcomeLabel: market.outcome1Label };
    if (downLabels.some(d => l2.includes(d)))
      return { outcomeId: market.outcome2Id, outcomeLabel: market.outcome2Label };
    // Fallback — outcome2 is usually NO/Down on Bayse
    return { outcomeId: market.outcome2Id, outcomeLabel: market.outcome2Label || "Down" };
  }
}
