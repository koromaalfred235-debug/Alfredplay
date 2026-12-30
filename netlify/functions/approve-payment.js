// netlify/functions/approve-payment.js
import { getStore } from "@netlify/blobs";

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

export async function handler(event) {
  const headers = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  };

  if (event.httpMethod === "GET") {
    const pin = event.queryStringParameters?.pin || "";
    if (!pin || pin !== process.env.ADMIN_PIN) {
      return { statusCode: 401, headers, body: JSON.stringify({ error: "Unauthorized" }) };
    }

    const paymentsStore = getStore("alfredplay-payments");
    const { blobs } = await paymentsStore.list();
    const items = await Promise.all(
      blobs.map(async (b) => paymentsStore.get(b.key, { type: "json" }))
    );

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ payments: items.filter(Boolean) }),
    };
  }

  if (event.httpMethod !== "POST") {
    return { statusCode: 405, headers, body: JSON.stringify({ error: "Method Not Allowed" }) };
  }

  const { pin, txId, action } = JSON.parse(event.body || "{}");
  if (!pin || pin !== process.env.ADMIN_PIN) {
    return { statusCode: 401, headers, body: JSON.stringify({ error: "Unauthorized" }) };
  }

  const cleanTx = String(txId || "").trim().toUpperCase();
  if (!cleanTx || !["approve", "reject"].includes(action)) {
    return { statusCode: 400, headers, body: JSON.stringify({ error: "Invalid txId or action" }) };
  }

  const paymentsStore = getStore("alfredplay-payments");
  const record = await paymentsStore.get(cleanTx, { type: "json" });
  if (!record) {
    return { statusCode: 404, headers, body: JSON.stringify({ error: "Payment record not found" }) };
  }

  if (action === "reject") {
    record.status = "rejected";
    record.reviewedAt = new Date().toISOString();
    await paymentsStore.setJSON(cleanTx, record);
    return { statusCode: 200, headers, body: JSON.stringify({ ok: true, record }) };
  }

  const expiresAt = new Date(Date.now() + THIRTY_DAYS_MS).toISOString();
  record.status = "approved";
  record.expiresAt = expiresAt;
  record.reviewedAt = new Date().toISOString();
  await paymentsStore.setJSON(cleanTx, record);

  const unlocksStore = getStore("alfredplay-unlocks");
  const unlockKey = `${record.userEmail}:${record.seriesId}`;
  await unlocksStore.setJSON(unlockKey, {
    userEmail: record.userEmail,
    seriesId: record.seriesId,
    txId: cleanTx,
    method: record.method,
    amountNle: record.amountNle,
    expiresAt,
  });

  return {
    statusCode: 200,
    headers,
    body: JSON.stringify({ ok: true, record, expiresAt }),
  };
}
