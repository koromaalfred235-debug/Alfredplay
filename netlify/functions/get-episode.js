// netlify/functions/get-episode.js
import { getStore } from "@netlify/blobs";

function parsePaidEpisodeUrls() {
  const raw = process.env.PAID_EPISODE_URLS || "{}";
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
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

  let params = {};
  if (event.httpMethod === "GET") {
    params = event.queryStringParameters || {};
  } else {
    try {
      params = JSON.parse(event.body || "{}");
    } catch {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ error: "Invalid JSON request body." }),
      };
    }
  }

  const seriesId = String(params.seriesId || "").trim().toLowerCase();
  const episodeNumber = Number(params.episode ?? params.ep ?? 0);
  const userEmail = String(params.phone || params.userEmail || "")
    .trim()
    .toLowerCase();

  if (!seriesId || !Number.isFinite(episodeNumber) || episodeNumber < 1) {
    return {
      statusCode: 400,
      headers,
      body: JSON.stringify({ error: "Missing or invalid seriesId or episode." }),
    };
  }

  const paidUrls = parsePaidEpisodeUrls();
  const episodeKey = `${seriesId}:${episodeNumber}`;
  const videoUrl = paidUrls[episodeKey];

  if (!videoUrl) {
    return {
      statusCode: 404,
      headers,
      body: JSON.stringify({ error: "Episode URL is not configured." }),
    };
  }

  if (!userEmail) {
    return {
      statusCode: 401,
      headers,
      body: JSON.stringify({ error: "Phone or email is required to unlock." }),
    };
  }

  const unlocksStore = getStore("alfredplay-unlocks");
  const unlockKey = `${userEmail}:${seriesId}`;
  const unlockRecord = await unlocksStore.get(unlockKey, { type: "json" });
  const expiresAt = unlockRecord?.expiresAt || null;

  if (!expiresAt || Date.parse(expiresAt) <= Date.now()) {
    return {
      statusCode: 403,
      headers,
      body: JSON.stringify({ error: "Access expired or not approved yet." }),
    };
  }

  return {
    statusCode: 200,
    headers,
    body: JSON.stringify({
      ok: true,
      seriesId,
      episode: episodeNumber,
      expiresAt,
      videoUrl,
    }),
  };
}
