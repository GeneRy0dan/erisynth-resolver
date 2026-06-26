import { createHmac, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import http from "node:http";
import { Readable } from "node:stream";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const PORT = Number(process.env.PORT || 8000);
const HOST = "0.0.0.0";
const VERSION = "3.5.0-koyeb-direct-first";
const MEDIA_RESOLVER_KEY = process.env.MEDIA_RESOLVER_KEY || "";
const MEDIA_PUBLIC_URL = String(process.env.MEDIA_PUBLIC_URL || "").replace(/\/+$/, "");
const YTDLP_BIN = process.env.YTDLP_BIN || "yt-dlp";
const ALLOWED_ORIGINS = new Set(String(process.env.ALLOWED_ORIGINS || "https://erisynth.ligtas.workers.dev,http://localhost:5173,http://localhost:3000")
  .split(",").map((value) => value.trim()).filter(Boolean));
const MAX_CACHE = Math.max(50, Math.min(1000, Number(process.env.STREAM_CACHE_SIZE || 250)));
const MAX_CONCURRENT_RESOLVES = Math.max(1, Math.min(3, Number(process.env.MAX_CONCURRENT_RESOLVES || 2)));
const PUBLIC_PROXY_TTL_SECONDS = Math.max(120, Math.min(1800, Number(process.env.PUBLIC_PROXY_TTL_SECONDS || 900)));

const streamCache = new Map();
const pending = new Map();
const rateBuckets = new Map();
let activeResolves = 0;
const resolveQueue = [];

function clean(value, max = 240) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
}
function cacheKey(track) {
  return `${track.source}:${track.id}:${track.title}:${track.artist}:${track.query || ""}`;
}
function remember(key, entry) {
  streamCache.delete(key);
  streamCache.set(key, entry);
  while (streamCache.size > MAX_CACHE) streamCache.delete(streamCache.keys().next().value);
}
function expiryFromUrl(url) {
  try {
    const expire = Number(new URL(url).searchParams.get("expire") || 0) * 1000;
    if (expire > Date.now()) return Math.max(Date.now() + 60_000, expire - 90_000);
  } catch {}
  return Date.now() + 18 * 60_000;
}
function base64url(value) {
  return Buffer.from(value).toString("base64url");
}
function fromBase64url(value) {
  return Buffer.from(value, "base64url").toString("utf8");
}
function signingKey() {
  if (!MEDIA_RESOLVER_KEY) throw new Error("MEDIA_RESOLVER_KEY is not configured.");
  return MEDIA_RESOLVER_KEY;
}
function signPayload(payload) {
  const encoded = base64url(JSON.stringify(payload));
  const signature = createHmac("sha256", signingKey()).update(encoded).digest("base64url");
  return `${encoded}.${signature}`;
}
function verifyToken(token) {
  const [encoded, supplied] = String(token || "").split(".");
  if (!encoded || !supplied) throw new Error("Invalid playback token.");
  const expected = createHmac("sha256", signingKey()).update(encoded).digest("base64url");
  const left = Buffer.from(supplied);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) throw new Error("Invalid playback token.");
  const payload = JSON.parse(fromBase64url(encoded));
  if (!payload.exp || payload.exp < Date.now()) throw new Error("Playback token expired.");
  return payload;
}
function publicBase(req) {
  if (MEDIA_PUBLIC_URL) return MEDIA_PUBLIC_URL;
  const proto = clean(req.headers["x-forwarded-proto"] || "https", 20).split(",")[0];
  const host = clean(req.headers["x-forwarded-host"] || req.headers.host || `localhost:${PORT}`, 300).split(",")[0];
  return `${proto}://${host}`;
}
function isAuthorized(req) {
  if (!MEDIA_RESOLVER_KEY) return false;
  return req.headers["x-erisynth-media-key"] === MEDIA_RESOLVER_KEY;
}
function clientIp(req) {
  return clean(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown", 120).split(",")[0].trim();
}
function rateAllowed(req, limit = 90, windowMs = 60_000) {
  const key = clientIp(req);
  const timestamp = Date.now();
  const bucket = rateBuckets.get(key);
  if (!bucket || bucket.resetAt <= timestamp) {
    rateBuckets.set(key, { count: 1, resetAt: timestamp + windowMs });
    return true;
  }
  bucket.count += 1;
  return bucket.count <= limit;
}
function cors(req, headers = {}) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers.Vary = "Origin";
  }
  headers["Access-Control-Allow-Headers"] = "Range, Accept, Content-Type";
  headers["Access-Control-Allow-Methods"] = "GET, HEAD, POST, OPTIONS";
  headers["Cross-Origin-Resource-Policy"] = "cross-origin";
  headers["X-Content-Type-Options"] = "nosniff";
  return headers;
}
function sendJson(req, res, status, body, extra = {}) {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, cors(req, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(payload.length),
    "Cache-Control": "no-store",
    ...extra,
  }));
  res.end(payload);
}
async function readJson(req, maxBytes = 64_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("Request body is too large.");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
async function withResolveSlot(task) {
  if (activeResolves >= MAX_CONCURRENT_RESOLVES) await new Promise((resolve) => resolveQueue.push(resolve));
  activeResolves += 1;
  try { return await task(); }
  finally {
    activeResolves -= 1;
    const next = resolveQueue.shift();
    if (next) next();
  }
}
async function runYtDlp(args, timeoutMs = 35_000) {
  return withResolveSlot(async () => execFileAsync(YTDLP_BIN, args, {
    timeout: timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, PYTHONUNBUFFERED: "1" },
  }));
}
async function resolveStream(track, forceRefresh = false) {
  const key = cacheKey(track);
  if (forceRefresh) {
    streamCache.delete(key);
    pending.delete(key);
  }
  const cached = streamCache.get(key);
  if (cached && cached.expiresAt > Date.now() + 25_000) return cached.url;
  if (pending.has(key)) return pending.get(key);

  const task = (async () => {
    const youtubeId = track.id.replace(/^youtube-/, "");
    const target = track.source === "youtube" && /^[\w-]{6,20}$/.test(youtubeId)
      ? `https://www.youtube.com/watch?v=${youtubeId}`
      : `ytsearch1:${track.query || `${track.title} ${track.artist} official audio`}`;
    const { stdout } = await runYtDlp([
      "--no-playlist",
      "--no-warnings",
      "--no-check-formats",
      "--socket-timeout", "10",
      "--retries", "2",
      "--extractor-retries", "2",
      "-g",
      "-f", "bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio[ext=webm]/bestaudio/best",
      target,
    ]);
    const url = String(stdout || "").split("\n").map((line) => line.trim()).find(Boolean);
    if (!url) throw new Error("yt-dlp did not return an audio stream.");
    remember(key, { url, expiresAt: expiryFromUrl(url), updatedAt: Date.now() });
    return url;
  })();

  pending.set(key, task);
  try { return await task; }
  finally { pending.delete(key); }
}
function trackFromUrl(url) {
  return {
    id: clean(url.searchParams.get("id"), 180),
    title: clean(url.searchParams.get("title"), 180),
    artist: clean(url.searchParams.get("artist"), 180),
    source: clean(url.searchParams.get("source") || "catalog", 30),
    query: clean(url.searchParams.get("query"), 320),
  };
}
async function fetchUpstream(track, range, forceRefresh = false) {
  const url = await resolveStream(track, forceRefresh);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  try {
    const headers = { "User-Agent": "Mozilla/5.0", Accept: "audio/*,*/*;q=0.8" };
    if (range) headers.Range = range;
    return await fetch(url, { headers, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}
async function pipeAudio(req, res, track) {
  let upstream = await fetchUpstream(track, req.headers.range, false);
  if (!upstream.ok && upstream.status !== 206 && [401, 403, 404, 410].includes(upstream.status)) {
    streamCache.delete(cacheKey(track));
    upstream = await fetchUpstream(track, req.headers.range, true);
  }
  if (!upstream.ok && upstream.status !== 206) throw new Error(`Audio source returned ${upstream.status}`);
  const headers = cors(req, { "Cache-Control": "private, no-store" });
  for (const name of ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
    const value = upstream.headers.get(name);
    if (value) headers[name] = value;
  }
  res.writeHead(upstream.status, headers);
  if (req.method === "HEAD" || !upstream.body) return res.end();
  Readable.fromWeb(upstream.body).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || `localhost:${PORT}`}`);
  if (req.method === "OPTIONS") {
    res.writeHead(204, cors(req));
    return res.end();
  }
  if (!rateAllowed(req)) return sendJson(req, res, 429, { error: "Too many requests." }, { "Retry-After": "60" });

  try {
    if (url.pathname === "/" || url.pathname === "/api/health") {
      let ytDlp = false;
      try { await runYtDlp(["--version"], 8_000); ytDlp = true; } catch {}
      return sendJson(req, res, 200, {
        ok: ytDlp,
        version: VERSION,
        service: "erisynth-reaolver",
        mode: "direct-first-with-signed-proxy-fallback",
        providers: { youtube: ytDlp, ytDlp },
        cacheEntries: streamCache.size,
        activeResolves,
      }, { "Cache-Control": "public, max-age=20" });
    }

    if (url.pathname === "/api/stream" && req.method === "GET") {
      if (!isAuthorized(req)) return sendJson(req, res, 401, { error: "Unauthorized media resolver request." });
      const track = trackFromUrl(url);
      if (!track.id || !track.title) return sendJson(req, res, 400, { error: "Track ID and title are required." });
      const directUrl = await resolveStream(track, Boolean(url.searchParams.get("r")));
      const expiresIn = PUBLIC_PROXY_TTL_SECONDS;
      const token = signPayload({ ...track, exp: Date.now() + expiresIn * 1000 });
      const proxyUrl = `${publicBase(req)}/api/public/audio?token=${encodeURIComponent(token)}`;
      return sendJson(req, res, 200, {
        url: directUrl,
        proxyUrl,
        expiresIn,
        transport: "direct-with-signed-proxy-fallback",
        warmed: true,
      });
    }

    if (url.pathname === "/api/prefetch" && req.method === "POST") {
      if (!isAuthorized(req)) return sendJson(req, res, 401, { error: "Unauthorized media resolver request." });
      const body = await readJson(req);
      const tracks = Array.isArray(body?.tracks) ? body.tracks.slice(0, 4) : [];
      const results = await Promise.allSettled(tracks.map((item) => resolveStream({
        id: clean(item?.id, 180),
        title: clean(item?.title, 180),
        artist: clean(item?.artist, 180),
        source: clean(item?.source || "catalog", 30),
        query: clean(item?.playbackQuery || item?.query, 320),
      })));
      return sendJson(req, res, 200, { ok: true, warmed: results.filter((item) => item.status === "fulfilled").length, total: tracks.length });
    }

    if (url.pathname === "/api/public/audio" && (req.method === "GET" || req.method === "HEAD")) {
      const payload = verifyToken(url.searchParams.get("token"));
      return await pipeAudio(req, res, {
        id: clean(payload.id, 180),
        title: clean(payload.title, 180),
        artist: clean(payload.artist, 180),
        source: clean(payload.source || "catalog", 30),
        query: clean(payload.query, 320),
      });
    }

    if (url.pathname === "/api/audio" && (req.method === "GET" || req.method === "HEAD")) {
      if (!isAuthorized(req)) return sendJson(req, res, 401, { error: "Unauthorized media resolver request." });
      const track = trackFromUrl(url);
      if (!track.id || !track.title) return sendJson(req, res, 400, { error: "Track ID and title are required." });
      return await pipeAudio(req, res, track);
    }

    return sendJson(req, res, 404, { error: "Not found." });
  } catch (error) {
    console.error("Resolver error", error);
    if (!res.headersSent) return sendJson(req, res, 503, { error: error instanceof Error ? error.message : "Resolver failed." });
    res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Erisynth Koyeb resolver ${VERSION} listening on ${HOST}:${PORT}`);
});
