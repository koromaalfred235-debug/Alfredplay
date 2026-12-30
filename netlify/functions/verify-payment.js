// Inside verify-payment.js after validating cleanId, seriesId, userEmail, amountNle === 10:
import { getStore } from "@netlify/blobs";

const paymentsStore = getStore("alfredplay-payments");
const existing = await paymentsStore.get(cleanId, { type: "json" });
if (existing && existing.status === "approved") {
  return {
    statusCode: 409,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ error: "This Transaction ID has already been used." }),
  };
}

await paymentsStore.setJSON(cleanId, {
  txId: cleanId,
  method: method || "orange",
  seriesId,
  userEmail: String(userEmail).trim().toLowerCase(),
  amountNle: 10,
  status: "pending_review",
  submittedAt: new Date().toISOString(),
});
