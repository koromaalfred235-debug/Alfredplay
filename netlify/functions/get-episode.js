// netlify/functions/get-episode.js
import { connectLambda, getStore } from "@netlify/blobs";

const MAX_EPISODE_NUMBER = 200;

function openStore(name) {
  const siteID = process.env.NETLIFY_SITE_ID;
  const token = process.env.NETLIFY_BLOBS_TOKEN;
  if (siteID && token) {
    return getStore({ name, siteID, token });
  }
  return getStore(name);
}

function parsePaidEpisodeUrls() {
  const raw = process.env.PAID_EPISODE_URLS || "{}";
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function normalizeContactKey(raw) {
  return String(raw || "").trim().replace(/\s+/g, "").toLowerCase();
}

async function resolveEpisodeUrl(seriesId, episodeNumber) {
  // 1. Check Netlify Blobs first (supports 1-60+ episodes, sparse/gapped numbers)
  const episodesStore = openStore("alfredplay-episodes");
  const seriesEpisodes = (await episodesStore.get(seriesId, { type: "json" })) || {};
  const blobEntry = seriesEpisodes[String(episodeNumber)];
  const blobUrl =
    typeof blobEntry === "string"
      ? blobEntry.trim()
      : String(blobEntry?.url || blobEntry?.videoUrl || "").trim();

  // 2. Fallback to PAID_EPISODE_URLS env var
  const paidUrls = parsePaidEpisodeUrls();
  const episodeKey = `${seriesId}:${episodeNumber}`;
  return blobUrl || String(paidUrls[episodeKey] || "").trim();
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
  const userEmail = normalizeContactKey(params.phone || params.userEmail);

  if (
    !seriesId ||
    !Number.isInteger(episodeNumber) ||
    episodeNumber < 1 ||
    episodeNumber > MAX_EPISODE_NUMBER
  ) {
    return {
      statusCode: 400,
      headers,
      body: JSON.stringify({ error: "Missing or invalid seriesId or episode." }),
    };
  }

  const isFreeEpisode = episodeNumber <= 2;

  if (!isFreeEpisode && !userEmail) {
    return {
      statusCode: 401,
      headers,
      body: JSON.stringify({
        ok: false,
        unlocked: false,
        error: "Phone or email is required to unlock.",
      }),
    };
  }

  try {
    connectLambda(event);

    let expiresAt = null;

    if (!isFreeEpisode) {
      const unlocksStore = openStore("alfredplay-unlocks");
      const unlockKey = `${userEmail}:${seriesId}`;
      const unlockRecord = await unlocksStore.get(unlockKey, { type: "json" });
      expiresAt = unlockRecord?.expiresAt || null;
      const expiresMs = expiresAt ? Date.parse(expiresAt) : NaN;
      const status = String(unlockRecord?.status || "active").toLowerCase();

      if (
        !unlockRecord ||
        status === "revoked" ||
        status === "rejected" ||
        !Number.isFinite(expiresMs) ||
        expiresMs <= Date.now()
      ) {
        return {
          statusCode: 403,
          headers,
          body: JSON.stringify({
            ok: false,
            unlocked: false,
            error: "Access expired or not approved yet.",
          }),
        };
      }
    }

    const videoUrl = await resolveEpisodeUrl(seriesId, episodeNumber);

    if (!videoUrl) {
      return {
        statusCode: 404,
        headers,
        body: JSON.stringify({
          ok: false,
          unlocked: !isFreeEpisode,
          error: `Episode ${episodeNumber} URL is not configured yet.`,
        }),
      };
    }

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        ok: true,
        unlocked: true,
        free: isFreeEpisode,
        seriesId,
        episode: episodeNumber,
        expiresAt,
        videoUrl,
      }),
    };
  } catch (err) {
    console.error("get-episode error:", err);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        error: "Failed to load episode.",
        detail: err?.message || String(err),
      }),
    };
  }
}
