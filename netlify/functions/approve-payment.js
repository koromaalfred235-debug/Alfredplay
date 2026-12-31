// netlify/functions/approve-payment.js
import { connectLambda, getStore } from "@netlify/blobs";

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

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

function getAdminPin() {
  return String(process.env.ADMIN_PIN || "").trim();
}

function isAuthorized(event, body = {}) {
  const configuredPin = getAdminPin();
  if (!configuredPin) {
    return { ok: false, error: "ADMIN_PIN is not configured in Netlify." };
  }

  const headerPin =
    event.headers?.["x-admin-pin"] ||
    event.headers?.["X-Admin-Pin"] ||
    event.headers?.["authorization"]?.replace(/^Bearer\s+/i, "") ||
    "";

  const providedPin = String(
    body.adminPin || body.pin || headerPin || ""
  ).trim();

  if (!providedPin || providedPin !== configuredPin) {
    return { ok: false, error: "Invalid Admin PIN." };
  }

  return { ok: true };
}

export async function handler(event) {
  const headers = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  };

  if (event.httpMethod !== "POST" && event.httpMethod !== "GET") {
    return {
      statusCode: 405,
      headers,
      body: JSON.stringify({ error: "Method Not Allowed" }),
    };
  }

  let body = {};
  if (event.httpMethod === "POST") {
    try {
      body = JSON.parse(event.body || "{}");
    } catch {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ error: "Invalid JSON request body." }),
      };
    }
  } else {
    body = event.queryStringParameters || {};
  }

  const auth = isAuthorized(event, body);
  if (!auth.ok) {
    return {
      statusCode: 401,
      headers,
      body: JSON.stringify({ error: auth.error }),
    };
  }

  try {
    connectLambda(event);
    const paymentsStore = openStore("alfredplay-payments");
    const unlocksStore = openStore("alfredplay-unlocks");

    // GET: list all payment receipts (newest first) for the Admin panel
    if (event.httpMethod === "GET") {
      const { blobs = [] } = await paymentsStore.list();
      const payments = [];

      for (const item of blobs) {
        const record = await paymentsStore.get(item.key, { type: "json" });
        if (record) payments.push(record);
      }

      payments.sort((a, b) =>
        String(b.submittedAt || "").localeCompare(String(a.submittedAt || ""))
      );

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ ok: true, payments }),
      };
    }

    // POST: approve or reject a specific transaction
    const txId = String(body.txId || "").trim().toUpperCase();
    const action = String(body.action || "approve").trim().toLowerCase();

    if (!txId) {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ error: "Missing txId." }),
      };
    }

    if (action !== "approve" && action !== "reject") {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ error: "Action must be 'approve' or 'reject'." }),
      };
    }

    const existing = await paymentsStore.get(txId, { type: "json" });
    if (!existing) {
      return {
        statusCode: 404,
        headers,
        body: JSON.stringify({ error: `Payment ${txId} not found.` }),
      };
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (action === "reject") {
      if (existing.status === "approved") {
        return {
          statusCode: 409,
          headers,
          body: JSON.stringify({
            error: `Payment ${txId} is already approved and cannot be rejected.`,
          }),
        };
      }

      const updated = {
        ...existing,
        status: "rejected",
        reviewedAt: existing.reviewedAt || nowIso,
      };
      await paymentsStore.setJSON(txId, updated);

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({
          ok: true,
          status: "rejected",
          txId,
          message: `Payment ${txId} rejected.`,
        }),
      };
    }

    // Approve & grant 30-day series-wide access
    const customerKey = normalizeContactKey(existing.userEmail || existing.phone);
    const seriesId = String(existing.seriesId || "").trim().toLowerCase();
    const unlockKey = customerKey && seriesId ? `${customerKey}:${seriesId}` : "";

    let existingUnlock = null;
    if (unlockKey) {
      existingUnlock = await unlocksStore.get(unlockKey, { type: "json" });
    }

    const existingExpMs = new Date(
      existingUnlock?.expiresAt || existing.expiresAt || 0
    ).getTime();
    const hasActiveExpiry = existing.status === "approved" && existingExpMs > nowMs;
    const expiresAt = hasActiveExpiry
      ? new Date(existingExpMs).toISOString()
      : new Date(nowMs + THIRTY_DAYS_MS).toISOString();

    const updatedPayment = {
      ...existing,
      userEmail: customerKey || existing.userEmail,
      phone: customerKey || existing.phone,
      seriesId,
      status: "approved",
      reviewedAt: existing.reviewedAt || nowIso,
      expiresAt,
    };

    await paymentsStore.setJSON(txId, updatedPayment);

    if (unlockKey) {
      await unlocksStore.setJSON(unlockKey, {
        txId,
        userEmail: customerKey,
        seriesId,
        status: "active",
        unlockedAllEpisodes: true,
        approvedAt: existingUnlock?.approvedAt || nowIso,
        expiresAt,
      });
    }

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        ok: true,
        status: "approved",
        txId,
        seriesId,
        userEmail: customerKey,
        expiresAt,
        message: `Payment ${txId} approved. Series unlocked for 30 days.`,
      }),
    };
  } catch (err) {
    console.error("approve-payment error:", err);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        error: "Storage error while processing payment approval.",
        detail: err?.message || String(err),
      }),
    };
  }
}
