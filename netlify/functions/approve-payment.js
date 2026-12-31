// netlify/functions/verify-payment.js
import { connectLambda, getStore } from "@netlify/blobs";

const REQUIRED_AMOUNT_NLE = 20;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const ALLOWED_METHODS = new Set(["Orange Money", "Afrimoney"]);

function normalizeContactKey(raw) {
  return String(raw || "").trim().replace(/\s+/g, "").toLowerCase();
}

function openStore(name) {
  const siteID = process.env.NETLIFY_SITE_ID;
  const token = process.env.NETLIFY_BLOBS_TOKEN;
  if (siteID && token) {
    return getStore({ name, siteID, token });
  }
  return getStore(name);
}

export async function handler(event) {
  const headers = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  };

  if (event.httpMethod !== "POST") {
    return {
      statusCode: 405,
      headers,
      body: JSON.stringify({ error: "Method Not Allowed" }),
    };
  }

  let body = {};
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return {
      statusCode: 400,
      headers,
      body: JSON.stringify({ error: "Invalid JSON request body" }),
    };
  }

  const method = String(body.method || "").trim();
  const txId = String(body.txId || "").trim().toUpperCase();
  const seriesId = String(body.seriesId || "").trim().toLowerCase();
  const customerKey = normalizeContactKey(body.phone || body.userEmail);
  const amountNle = Number(body.amountNle);

  if (!ALLOWED_METHODS.has(method)) {
    return {
      statusCode: 400,
      headers,
      body: JSON.stringify({ error: "Select Orange Money or Afrimoney." }),
    };
  }

  if (!/^[A-Z0-9._-]{6,40}$/.test(txId)) {
    return {
      statusCode: 400,
      headers,
      body: JSON.stringify({ error: "Invalid SMS Transaction ID." }),
    };
  }

  if (!/^[a-z0-9-]{2,80}$/.test(seriesId)) {
    return {
      statusCode: 400,
      headers,
      body: JSON.stringify({ error: "Invalid series identifier." }),
    };
  }

  if (!customerKey || customerKey.length < 7) {
    return {
      statusCode: 400,
      headers,
      body: JSON.stringify({ error: "Enter a valid phone number." }),
    };
  }

  if (amountNle !== REQUIRED_AMOUNT_NLE) {
    return {
      statusCode: 400,
      headers,
      body: JSON.stringify({
        error: `Series unlock requires exactly NLe ${REQUIRED_AMOUNT_NLE}.`,
      }),
    };
  }

  try {
    connectLambda(event);

    const paymentsStore = openStore("alfredplay-payments");
    const existing = await paymentsStore.get(txId, { type: "json" });

    if (existing) {
      if (existing.status === "approved") {
        const unlocksStore = openStore("alfredplay-unlocks");
        const unlockKey = `${existing.userEmail}:${existing.seriesId}`;
        const unlockRecord = await unlocksStore.get(unlockKey, { type: "json" });
        const expiresAt =
          unlockRecord?.expiresAt ||
          existing.expiresAt ||
          new Date(Date.now() + THIRTY_DAYS_MS).toISOString();

        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({
            status: "unlocked",
            txId,
            seriesId: existing.seriesId,
            expiresAt,
            message: "Transaction already approved. Full series is unlocked for 30 days.",
          }),
        };
      }

      if (existing.status === "rejected") {
        return {
          statusCode: 409,
          headers,
          body: JSON.stringify({
            error: "This Transaction ID was rejected. Submit a valid SMS receipt.",
          }),
        };
      }

      return {
        statusCode: 202,
        headers,
        body: JSON.stringify({
          status: "pending_review",
          txId,
          seriesId: existing.seriesId,
          message: `Receipt ${txId} is already pending admin approval.`,
        }),
      };
    }

    const nowIso = new Date().toISOString();
    const record = {
      txId,
      method,
      seriesId,
      userEmail: customerKey,
      phone: customerKey,
      amountNle: REQUIRED_AMOUNT_NLE,
      status: "pending_review",
      submittedAt: nowIso,
      expiresAt: new Date(Date.now() + THIRTY_DAYS_MS).toISOString(),
    };

    await paymentsStore.setJSON(txId, record);

    return {
      statusCode: 202,
      headers,
      body: JSON.stringify({
        status: "pending_review",
        txId,
        seriesId,
        amountNle: REQUIRED_AMOUNT_NLE,
        message: `Receipt ${txId} submitted for NLe ${REQUIRED_AMOUNT_NLE}. Once approved, ALL episodes unlock for 30 days.`,
      }),
    };
  } catch (err) {
    console.error("verify-payment error:", err);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        error: "Storage error while verifying payment.",
        detail: err?.message || String(err),
      }),
    };
  }
}
