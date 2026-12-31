// netlify/functions/verify-payment.js
import { getStore } from "@netlify/blobs";

const REQUIRED_AMOUNT_NLE = 20;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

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
      body: JSON.stringify({ error: "Invalid JSON request body." }),
    };
  }

  const cleanId = String(body.txId || "").trim().toUpperCase();
  const method = String(body.method || "Orange Money").trim();
  const seriesId = String(body.seriesId || "").trim().toLowerCase();
  const userEmail = String(body.phone || body.userEmail || "").trim().toLowerCase();
  const amountNle = Number(body.amountNle);

  if (!cleanId || !seriesId || !userEmail) {
    return {
      statusCode: 400,
      headers,
      body: JSON.stringify({ error: "Missing txId, seriesId, or phone/email." }),
    };
  }

  if (amountNle !== REQUIRED_AMOUNT_NLE) {
    return {
      statusCode: 400,
      headers,
      body: JSON.stringify({ error: `Amount must be NLe ${REQUIRED_AMOUNT_NLE}.` }),
    };
  }

  const paymentsStore = getStore("alfredplay-payments");
  const existing = await paymentsStore.get(cleanId, { type: "json" });

  if (existing && existing.status === "approved") {
    return {
      statusCode: 409,
      headers,
      body: JSON.stringify({ error: "This Transaction ID has already been used." }),
    };
  }

  await paymentsStore.setJSON(cleanId, {
    txId: cleanId,
    method,
    seriesId,
    userEmail,
    amountNle: REQUIRED_AMOUNT_NLE,
    status: "pending_review",
    submittedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + THIRTY_DAYS_MS).toISOString(),
  });

  return {
    statusCode: 202,
    headers,
    body: JSON.stringify({
      status: "pending_review",
      txId: cleanId,
      seriesId,
      amountNle: REQUIRED_AMOUNT_NLE,
      message: `Receipt ${cleanId} submitted. Pending admin approval.`,
    }),
  };
}
