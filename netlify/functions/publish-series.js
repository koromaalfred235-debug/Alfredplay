// netlify/functions/publish-series.js
const DEFAULT_PRICE_NLE = 20;
const DEFAULT_ACCESS_DAYS = 30;
const ALLOWED_CATEGORIES = new Set([
  "Drama",
  "Comedy",
  "Action",
  "Romance",
  "Faith",
  "Lifestyle",
]);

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
  const episodes = rawEpisodes
    .map((ep, index) => {
      const epNum = Number(ep?.ep ?? ep?.num ?? index + 1);
      const epTitle = String(ep?.title || `Episode ${epNum}`).trim();
      const isFree = typeof ep?.free === "boolean" ? ep.free : epNum <= 2;
      const videoUrl = isFree ? sanitizeUrl(ep?.videoUrl) : "";

      return {
        ep: Number.isFinite(epNum) && epNum > 0 ? epNum : index + 1,
        title: epTitle,
        free: isFree,
        ...(videoUrl ? { videoUrl } : {}),
      };
    })
    .filter((ep) => ep.title.length > 0);

  return {
    id,
    title,
    category,
    poster,
    description,
    priceNle: DEFAULT_PRICE_NLE,
    accessDays: DEFAULT_ACCESS_DAYS,
    episodes,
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

  const adminPin = process.env.ADMIN_PIN || "";
  const providedPin = String(body.pin || "").trim();
  if (!adminPin || !providedPin || providedPin !== adminPin) {
    return {
      statusCode: 401,
      headers,
      body: JSON.stringify({ error: "Unauthorized" }),
    };
  }

  const seriesItem = normalizeSeriesItem(body.seriesItem);
  if (!seriesItem) {
    return {
      statusCode: 400,
      headers,
      body: JSON.stringify({ error: "Series title is required" }),
    };
  }

  const githubToken = process.env.GITHUB_TOKEN || "";
  const githubRepo = process.env.GITHUB_REPO || "";
  const githubBranch = process.env.GITHUB_BRANCH || "main";
  const catalogPath = (process.env.CATALOG_PATH || "catalog.json").replace(/^\/+/, "");

  if (!githubToken || !githubRepo) {
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        error: "Missing GITHUB_TOKEN or GITHUB_REPO environment variable",
      }),
    };
  }

  const contentsUrl = `https://api.github.com/repos/${githubRepo}/contents/${encodeURIComponent(
    catalogPath
  )}?ref=${encodeURIComponent(githubBranch)}`;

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
    `https://api.github.com/repos/${githubRepo}/contents/${encodeURIComponent(catalogPath)}`,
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

  return {
    statusCode: 200,
    headers,
    body: JSON.stringify({
      ok: true,
      seriesId: seriesItem.id,
      commitSha: putData.commit?.sha || null,
      message: `Published "${seriesItem.title}" to ${catalogPath}.`,
    }),
  };
}
