// netlify/functions/publish-series.js
import { connectLambda, getStore } from "@netlify/blobs";

const DEFAULT_PRICE_NLE = 20;
const DEFAULT_ACCESS_DAYS = 30;
const MAX_EPISODE_NUMBER = 200;
const ALLOWED_CATEGORIES = new Set([
  "Drama",
  "Comedy",
  "Action",
  "Romance",
  "Faith",
  "Lifestyle",
]);

function openStore(name) {
  const siteID = process.env.NETLIFY_SITE_ID;
  const token = process.env.NETLIFY_BLOBS_TOKEN;
  if (siteID && token) {
    return getStore({ name, siteID, token });
  }
  return getStore(name);
}

function encodeRepoPath(filePath) {
  return String(filePath || "")
    .replace(/^\/+/, "")
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");
}

function slugifySeriesId(value) {
  return String(value || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function sanitizeUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
  } catch {
    return "";
  }
  return "";
}

function extractProvidedPin(event, body = {}) {
  const headerPin =
    event.headers?.["x-admin-pin"] ||
    event.headers?.["X-Admin-Pin"] ||
    event.headers?.["authorization"]?.replace(/^Bearer\s+/i, "") ||
    "";
  return String(body.pin || body.adminPin || headerPin || "").trim();
}

function normalizeExistingMap(rawMap) {
  const normalized = {};
  if (!rawMap || typeof rawMap !== "object") return normalized;

  for (const [key, val] of Object.entries(rawMap)) {
    const epNum = Number(key);
    if (!Number.isInteger(epNum) || epNum < 1 || epNum > MAX_EPISODE_NUMBER) {
      continue;
    }
    const url =
      typeof val === "string"
        ? sanitizeUrl(val)
        : sanitizeUrl(val?.url || val?.videoUrl);
    if (url) {
      normalized[String(epNum)] = url;
    }
  }
  return normalized;
}

function normalizeSeriesItem(input) {
  const title = String(input?.title || "").trim();
  if (!title) return null;

  const id = slugifySeriesId(input?.id || title) || `series-${Date.now()}`;
  const rawCategory = String(input?.category || "Drama").trim();
  const category = ALLOWED_CATEGORIES.has(rawCategory) ? rawCategory : "Drama";
  const description = String(input?.description || "").trim();
  const poster =
    sanitizeUrl(input?.poster) ||
    `https://placehold.co/600x900/141418/d4af37?text=${encodeURIComponent(title)}`;

  const rawEpisodes = Array.isArray(input?.episodes) ? input.episodes : [];
  const episodes = [];
  const privatePaidEpisodes = {};
  const seenEpisodes = new Set();

  rawEpisodes.forEach((ep, index) => {
    const candidateNum = Number(ep?.ep ?? ep?.num ?? index + 1);
    const validEpNum =
      Number.isInteger(candidateNum) &&
      candidateNum >= 1 &&
      candidateNum <= MAX_EPISODE_NUMBER
        ? candidateNum
        : index + 1;

    if (seenEpisodes.has(validEpNum)) return;
    seenEpisodes.add(validEpNum);

    const rawUrl = sanitizeUrl(ep?.videoUrl || ep?.url);

    // Skip completely empty slots (so 30- or 40-episode dramas leave blanks safely)
    if (!rawUrl && !String(ep?.title || "").trim()) {
      return;
    }

    const epTitle = String(ep?.title || `Episode ${validEpNum}`).trim();
    const isFree = typeof ep?.free === "boolean" ? ep.free : validEpNum <= 2;

    if (isFree) {
      episodes.push({
        ep: validEpNum,
        title: epTitle,
        free: true,
        ...(rawUrl ? { videoUrl: rawUrl } : {}),
      });
    } else {
      // Public catalog entry WITHOUT exposing the private paid MP4 link
      episodes.push({
        ep: validEpNum,
        title: epTitle,
        free: false,
      });

      // Save the paid MP4 link privately for Netlify Blobs (alfredplay-episodes)
      if (rawUrl) {
        privatePaidEpisodes[String(validEpNum)] = rawUrl;
      }
    }
  });

  episodes.sort((a, b) => a.ep - b.ep);

  return {
    seriesItem: {
      id,
      title,
      category,
      poster,
      description,
      priceNle: DEFAULT_PRICE_NLE,
      accessDays: DEFAULT_ACCESS_DAYS,
      episodes,
    },
    privatePaidEpisodes,
  };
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

  const adminPin = String(process.env.ADMIN_PIN || "").trim();
  const providedPin = extractProvidedPin(event, body);
  if (!adminPin || !providedPin || providedPin !== adminPin) {
    return {
      statusCode: 401,
      headers,
      body: JSON.stringify({ error: "Unauthorized" }),
    };
  }

  const normalized = normalizeSeriesItem(body.seriesItem);
  if (!normalized) {
    return {
      statusCode: 400,
      headers,
      body: JSON.stringify({ error: "Series title is required" }),
    };
  }

  const { seriesItem, privatePaidEpisodes } = normalized;

  const githubToken = process.env.GITHUB_TOKEN || "";
  const githubRepo = process.env.GITHUB_REPO || "";
  const githubBranch = process.env.GITHUB_BRANCH || "main";
  const encodedCatalogPath = encodeRepoPath(
    process.env.CATALOG_PATH || "catalog.json"
  );

  if (!githubToken || !githubRepo || !encodedCatalogPath) {
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        error: "Missing GITHUB_TOKEN, GITHUB_REPO, or valid CATALOG_PATH",
      }),
    };
  }

  const contentsUrl = `https://api.github.com/repos/${githubRepo}/contents/${encodedCatalogPath}?ref=${encodeURIComponent(
    githubBranch
  )}`;

  const ghHeaders = {
    Authorization: `Bearer ${githubToken}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "AlfredPlay-Publish-Series",
  };

  let existingSha = null;
  let catalog = { series: [] };

  const getRes = await fetch(contentsUrl, { headers: ghHeaders });
  if (getRes.ok) {
    const fileData = await getRes.json();
    existingSha = fileData.sha || null;
    if (fileData.content) {
      try {
        const decoded = Buffer.from(fileData.content, "base64").toString("utf8");
        const parsed = JSON.parse(decoded);
        if (Array.isArray(parsed.series)) {
          catalog = parsed;
        }
      } catch {
        catalog = { series: [] };
      }
    }
  } else if (getRes.status !== 404) {
    const errText = await getRes.text();
    return {
      statusCode: 502,
      headers,
      body: JSON.stringify({
        error: "Failed to read catalog.json from GitHub",
        details: errText.slice(0, 300),
      }),
    };
  }

  const existingIndex = catalog.series.findIndex((item) => item.id === seriesItem.id);
  if (existingIndex >= 0) {
    catalog.series[existingIndex] = seriesItem;
  } else {
    catalog.series.unshift(seriesItem);
  }

  const updatedContentBase64 = Buffer.from(
    JSON.stringify(catalog, null, 2) + "\n",
    "utf8"
  ).toString("base64");

  const putBody = {
    message: `Publish series: ${seriesItem.title}`,
    content: updatedContentBase64,
    branch: githubBranch,
    ...(existingSha ? { sha: existingSha } : {}),
  };

  const putRes = await fetch(
    `https://api.github.com/repos/${githubRepo}/contents/${encodedCatalogPath}`,
    {
      method: "PUT",
      headers: {
        ...ghHeaders,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(putBody),
    }
  );

  if (!putRes.ok) {
    const errText = await putRes.text();
    return {
      statusCode: 502,
      headers,
      body: JSON.stringify({
        error: "Failed to update catalog.json on GitHub",
        details: errText.slice(0, 300),
      }),
    };
  }

  const putData = await putRes.json();

  // Save private paid episode MP4 URLs to Netlify Blobs (alfredplay-episodes)
  let totalPaidEpisodesInStore = 0;
  try {
    connectLambda(event);
    const episodesStore = openStore("alfredplay-episodes");
    const rawExistingMap = await episodesStore.get(seriesItem.id, { type: "json" });
    const mergedMap = {
      ...normalizeExistingMap(rawExistingMap),
      ...privatePaidEpisodes,
    };

    if (Object.keys(mergedMap).length > 0) {
      await episodesStore.setJSON(seriesItem.id, mergedMap);
    }
    totalPaidEpisodesInStore = Object.keys(mergedMap).length;
  } catch (err) {
    console.error("Failed to save paid episode URLs to Blobs:", err);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        error: "Published to catalog.json, but failed to save paid episode URLs.",
        detail: err?.message || String(err),
      }),
    };
  }

  return {
    statusCode: 200,
    headers,
    body: JSON.stringify({
      ok: true,
      seriesId: seriesItem.id,
      episodeCount: seriesItem.episodes.length,
      paidEpisodesSaved: Object.keys(privatePaidEpisodes).length,
      totalPaidEpisodesInStore,
      commitSha: putData.commit?.sha || null,
      message: `Published "${seriesItem.title}" (${seriesItem.episodes.length} episodes) to catalog.`,
    }),
  };
}
