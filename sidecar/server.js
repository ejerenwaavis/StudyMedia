import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import {
  configureOperationLogger,
  logOp,
  readOpLogs,
  clearOpLogs,
} from './operationLogger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.disable('x-powered-by');

const PORT = Number(process.env.PORT) || 4848;
const HOST = process.env.HOST || '127.0.0.1';
const API_KEY = (process.env.API_KEY || '').trim();
const SIDECAR_ADMIN_KEY = (process.env.SIDECAR_ADMIN_KEY || API_KEY || '').trim();
const YT_DLP_BIN = (process.env.YT_DLP_PATH || 'yt-dlp').trim();
const FFMPEG_LOCATION = (process.env.FFMPEG_PATH || '').trim();
const KOKORO_MODEL_DIR = (process.env.KOKORO_MODEL_DIR || path.join(__dirname, 'models')).trim();
// Lane 1 (YouTube fetcher) is strictly sequential: exactly 1 active yt-dlp process at a time
// so YouTube rate-limit safety is preserved. Finished files wait in the staging buffer.
const MAX_CONCURRENT_JOBS = 1;
const MAX_STAGED_JOBS = Number(process.env.MAX_STAGED_JOBS) || 3;
const STAGED_TTL_MS = 60 * 60_000; // 60 minutes for unacknowledged staged files
const WORK_DIR = path.join(__dirname, 'tmp'); // in-progress yt-dlp files (cleaned on startup)
const STAGED_DIR = path.join(__dirname, 'staged'); // legacy staging folder
const RAW_CACHE_DIR = (process.env.SIDECAR_CACHE_DIR || './sidecar_cache').trim();
const CACHE_DIR = path.isAbsolute(RAW_CACHE_DIR)
  ? RAW_CACHE_DIR
  : path.resolve(__dirname, RAW_CACHE_DIR);
const CACHE_INDEX_PATH = path.join(CACHE_DIR, 'cache-index.json');
const SIDECAR_CACHE_MAX_GB = Math.max(1, Number(process.env.SIDECAR_CACHE_MAX_GB) || 50);
const SIDECAR_CACHE_MAX_BYTES = Math.round(SIDECAR_CACHE_MAX_GB * 1024 * 1024 * 1024);
fs.mkdirSync(WORK_DIR, { recursive: true });
fs.mkdirSync(STAGED_DIR, { recursive: true });
fs.mkdirSync(CACHE_DIR, { recursive: true });
configureOperationLogger(CACHE_DIR);
let draining = false;
let cacheIndex = {}; // `${videoId}_${format}_${quality}` -> cached entry metadata
const MAX_FILESIZE = process.env.MAX_FILESIZE || '1.5G';
const EXTRACT_TIMEOUT_MS = Number(process.env.EXTRACT_TIMEOUT_MS) || 900_000; // 15 minutes
const DUB_TIMEOUT_MS = Number(process.env.DUB_TIMEOUT_MS) || 900_000; // 15 minutes
const JOB_TTL_MS = 15 * 60_000; // 15 minutes for finished/abandoned jobs

function resolveDubPythonBin() {
  const candidates = [
    process.env.PYTHON_BIN,
    path.join(__dirname, '.venv', 'Scripts', 'python.exe'),
    path.join(__dirname, '.venv', 'bin', 'python'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

function isDubbingReady() {
  const workerPath = path.join(__dirname, 'dub_worker.py');
  const modelPath = path.join(KOKORO_MODEL_DIR, 'kokoro-v1.0.onnx');
  const voicesPath = path.join(KOKORO_MODEL_DIR, 'voices-v1.0.bin');
  return fs.existsSync(workerPath) && fs.existsSync(modelPath) && fs.existsSync(voicesPath);
}

const DEFAULT_ORIGINS = ['https://studymedia.aceddivision.com', 'http://localhost:5173'];
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);
const EFFECTIVE_ORIGINS = ALLOWED_ORIGINS.length > 0 ? ALLOWED_ORIGINS : DEFAULT_ORIGINS;

// Defense-in-depth: refuse any TCP connection not originating from local loopback
// (tailscale serve proxies locally via 127.0.0.1)
app.use((req, res, next) => {
  const remote = req.socket?.remoteAddress || '';
  const isLoopback =
    remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (!isLoopback) {
    return res.status(403).json({ error: 'Loopback access only' });
  }
  next();
});

// Security headers on every response + strict Chrome Private Network Access (PNA) for Tailnet
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000');

  const origin = req.headers.origin;
  if (
    origin &&
    EFFECTIVE_ORIGINS.includes(origin) &&
    req.headers['access-control-request-private-network'] === 'true'
  ) {
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
  next();
});

// Allow up to 4MB JSON payloads on /dub/* for 2-hour WebVTT transcripts; 16kb elsewhere
app.use((req, res, next) => {
  const limit = req.path.startsWith('/dub/') ? '4mb' : '16kb';
  return express.json({ limit })(req, res, next);
});
app.use(
  cors({
    origin: (origin, cb) => {
      if (!origin || EFFECTIVE_ORIGINS.includes(origin)) return cb(null, true);
      return cb(new Error('CORS_BLOCKED'));
    },
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'x-api-key', 'x-sidecar-admin-key', 'Range'],
    exposedHeaders: [
      'Content-Length',
      'Content-Range',
      'Accept-Ranges',
      'Content-Disposition',
      'Retry-After',
      'X-Media-Resolution',
      'X-Media-Title',
      'X-Sidecar-Cache',
    ],
  })
);

// Clean JSON error handler (prevents leaking internal stack traces)
app.use((err, req, res, next) => {
  if (err?.message === 'CORS_BLOCKED') {
    return res.status(403).json({ error: 'Origin not allowed' });
  }
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON body' });
  }
  return next(err);
});

// --- In-memory rate limiting, brute-force lockout & async job store ---
const authFailMap = new Map(); // ip -> { count, resetAt }
const extractRateMap = new Map(); // ip -> { count, resetAt }
const jobs = new Map(); // jobId -> extraction job object
const dubJobs = new Map(); // jobId -> AI dubbing job object
let activeJobs = 0;
let activeDubJobs = 0;

function getClientIp(req) {
  const cfIp = req.headers['cf-connecting-ip'];
  if (typeof cfIp === 'string' && cfIp.trim()) return cfIp.trim();
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function recordAuthFailure(ip) {
  const now = Date.now();
  const entry = authFailMap.get(ip);
  if (!entry || now > entry.resetAt) {
    authFailMap.set(ip, { count: 1, resetAt: now + 15 * 60_000 });
  } else {
    entry.count += 1;
  }
}

function isAuthLocked(ip) {
  const now = Date.now();
  const entry = authFailMap.get(ip);
  if (!entry) return false;
  if (now > entry.resetAt) {
    authFailMap.delete(ip);
    return false;
  }
  return entry.count >= 10;
}

function checkExtractRateLimit(ip) {
  const now = Date.now();
  const entry = extractRateMap.get(ip);
  if (!entry || now > entry.resetAt) {
    extractRateMap.set(ip, { count: 1, resetAt: now + 10 * 60_000 });
    return true;
  }
  // Allow up to 30 jobs per 10 minutes so playlist batch downloads work smoothly
  if (entry.count >= 30) return false;
  entry.count += 1;
  return true;
}

// Constant-time secret key comparison (prevents timing side-channel attacks)
function safeKeyEquals(provided, expected) {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// Enforce API key authentication with brute-force lockout
function requireApiKey(req, res, next) {
  const ip = getClientIp(req);
  if (isAuthLocked(ip)) {
    return res.status(429).json({ error: 'Too many failed auth attempts. Try again later.' });
  }

  const isRangeStreamPath =
    req.method === 'GET' && req.path.startsWith('/extract/download/');
  const provided = (
    req.headers['x-api-key'] ||
    (isRangeStreamPath ? req.query.apiKey : '') ||
    ''
  )
    .toString()
    .trim();
  if (!API_KEY || !provided || !safeKeyEquals(provided, API_KEY)) {
    recordAuthFailure(ip);
    return res.status(401).json({ error: 'Unauthorized' });
  }

  authFailMap.delete(ip);
  next();
}

function hasValidAdminKey(req) {
  const provided = (req.headers['x-sidecar-admin-key'] || '').toString().trim();
  return Boolean(SIDECAR_ADMIN_KEY && provided && safeKeyEquals(provided, SIDECAR_ADMIN_KEY));
}

// Enforce Admin key for Sidecar Library management & forced re-downloads (returns 403 Forbidden)
function requireAdminKey(req, res, next) {
  if (!hasValidAdminKey(req)) {
    return res.status(403).json({ error: 'Forbidden: valid x-sidecar-admin-key required.' });
  }
  next();
}

// Global 1-at-a-time FIFO queue for cache-miss yt-dlp extractions across all users.
// Cache HITs completely bypass this queue and stream immediately from SIDECAR_CACHE_DIR.
const globalYtDlpQueue = [];
let globalYtDlpRunning = false;
// In-flight deduplication map: `${videoId}_${format}_${quality}` -> job
// Prevents spawning duplicate yt-dlp jobs when a client disconnects & reconnects mid-download.
const inFlightDownloads = new Map();

function pumpGlobalYtDlpQueue() {
  if (globalYtDlpRunning) return;
  while (globalYtDlpQueue.length > 0) {
    const entry = globalYtDlpQueue.shift();
    if (!entry || entry.job.state === 'cancelled') continue;
    globalYtDlpRunning = true;
    entry.start(() => {
      globalYtDlpRunning = false;
      pumpGlobalYtDlpQueue();
    });
    return;
  }
}

function enqueueGlobalYtDlp(job, startFn) {
  globalYtDlpQueue.push({ job, start: startFn });
  if (globalYtDlpRunning) {
    job.phase = `Queued on Home Sidecar (#${globalYtDlpQueue.length})...`;
    job.updatedAt = Date.now();
  }
  pumpGlobalYtDlpQueue();
}

// Strict YouTube URL validation (scheme + exact host allowlist + no whitespace/control chars)
function isValidYouTubeUrl(input) {
  if (!input || typeof input !== 'string' || input.length > 300) return false;
  if (/[\r\n\t\0]/.test(input)) return false;
  try {
    const parsed = new URL(input);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const validHosts = ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'];
    return validHosts.includes(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function cleanupJobFiles(jobId) {
  const prefix = `studymedia-${jobId}`;
  for (const dir of [WORK_DIR, STAGED_DIR]) {
    fs.readdir(dir, (err, files) => {
      if (err || !Array.isArray(files)) return;
      for (const file of files) {
        if (file.startsWith(prefix)) {
          fs.unlink(path.join(dir, file), () => {});
        }
      }
    });
  }
}

function countStagedJobs() {
  let n = 0;
  for (const job of jobs.values()) {
    if (job.state === 'ready') n += 1;
  }
  return n;
}

function writeFileAtomic(filePath, contents) {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, contents, 'utf8');
  fs.renameSync(tmp, filePath);
}

/**
 * Sanitize a YouTube video title into a clean, readable cross-platform filename stem:
 * - Strips illegal filesystem chars (/ \ : * ? " < > |) and control chars
 * - Trims leading/trailing dots & spaces and collapses whitespace
 * - Caps length safely at 140 chars while preserving readable title characters (&, -, (), dates)
 */
function sanitizeFilename(rawTitle, fallback = 'StudyMedia Lecture') {
  const cleaned = String(rawTitle || '')
    .replace(/\.(mp4|mp3|m4a|webm|mkv)$/i, '')
    .replace(/[/\\:*?"<>|\x00-\x1F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[. ]+|[. ]+$/g, '')
    .slice(0, 140)
    .replace(/[. ]+$/g, '');

  if (!cleaned) return fallback;
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(cleaned)) {
    return `${cleaned}_lecture`;
  }
  return cleaned;
}

function buildContentDispositionHeader(rawTitle, ext, fallbackStem = 'StudyMedia Lecture') {
  const safeTitle = sanitizeFilename(rawTitle, fallbackStem);
  const cleanExt = ext === 'mp3' ? 'mp3' : 'mp4';
  const fullUtf8Name = `${safeTitle}.${cleanExt}`;
  const asciiFallback =
    safeTitle
      .replace(/[^\x20-\x7E]/g, '')
      .replace(/["\\]/g, '')
      .replace(/\s+/g, ' ')
      .trim() || fallbackStem;
  const rfc5987 = encodeURIComponent(fullUtf8Name)
    .replace(/['()]/g, escape)
    .replace(/\*/g, '%2A');
  return `inline; filename="${asciiFallback}.${cleanExt}"; filename*=UTF-8''${rfc5987}`;
}

function extractYouTubeVideoId(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (host === 'youtu.be') {
      const id = parsed.pathname.split('/').filter(Boolean)[0] || '';
      if (/^[a-zA-Z0-9_-]{11}$/.test(id)) return id;
    }
    const vParam = parsed.searchParams.get('v') || '';
    if (/^[a-zA-Z0-9_-]{11}$/.test(vParam)) return vParam;

    const pathMatch = parsed.pathname.match(/\/(?:shorts|live|embed|v)\/([a-zA-Z0-9_-]{11})/);
    if (pathMatch) return pathMatch[1];
  } catch {
    // ignore URL parse error
  }
  const fallbackMatch = String(rawUrl).match(/(?:v=|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
  if (fallbackMatch) return fallbackMatch[1];
  return crypto.createHash('sha1').update(String(rawUrl)).digest('hex').slice(0, 11);
}

function makeCacheKey(videoId, format, quality) {
  const effQual = format === 'mp3' ? 'audio' : normalizeQuality(quality);
  return `${videoId}_${format}_${effQual}`;
}

function saveCacheIndex() {
  try {
    writeFileAtomic(CACHE_INDEX_PATH, JSON.stringify(cacheIndex, null, 2));
  } catch (err) {
    console.warn(`[Cache] Failed to write cache-index.json: ${err.message}`);
  }
}

function getCacheStats() {
  const entries = Object.values(cacheIndex);
  const totalBytes = entries.reduce((sum, e) => sum + (Number(e?.fileSize) || 0), 0);
  return {
    entries: entries.length,
    totalBytes,
    maxBytes: SIDECAR_CACHE_MAX_BYTES,
    maxGB: SIDECAR_CACHE_MAX_GB,
    cacheDir: CACHE_DIR,
  };
}

function enforceCacheStorageCap(protectedPaths = []) {
  const protectedSet = new Set(protectedPaths.filter(Boolean));
  for (const j of jobs.values()) {
    if (j.filePath && (j.state === 'ready' || j.downloading)) {
      protectedSet.add(j.filePath);
    }
  }

  let totalBytes = 0;
  const entries = [];
  for (const [key, rec] of Object.entries(cacheIndex)) {
    if (!rec?.filePath || !fs.existsSync(rec.filePath)) {
      delete cacheIndex[key];
      continue;
    }
    const size = Number(rec.fileSize) || 0;
    totalBytes += size;
    entries.push({ key, rec, size });
  }

  if (totalBytes <= SIDECAR_CACHE_MAX_BYTES) return;

  // Evict oldest lastAccessedAt entries first until total size is back under SIDECAR_CACHE_MAX_GB
  entries.sort((a, b) => (a.rec.lastAccessedAt || 0) - (b.rec.lastAccessedAt || 0));

  let evicted = 0;
  for (const item of entries) {
    if (totalBytes <= SIDECAR_CACHE_MAX_BYTES) break;
    if (protectedSet.has(item.rec.filePath)) continue;
    try {
      fs.unlinkSync(item.rec.filePath);
    } catch {
      // ignore unlink error
    }
    delete cacheIndex[item.key];
    totalBytes = Math.max(0, totalBytes - item.size);
    evicted += 1;
  }

  if (evicted > 0) {
    saveCacheIndex();
    console.log(
      `[Cache] Evicted ${evicted} oldest cached file(s) to stay under ${SIDECAR_CACHE_MAX_GB} GB cap`
    );
  }
}

function loadCacheIndex() {
  cacheIndex = {};
  try {
    // Clean any leftover .tmp / .part files in CACHE_DIR
    for (const f of fs.readdirSync(CACHE_DIR)) {
      if (f.endsWith('.tmp') || f.endsWith('.part') || f.endsWith('.ytdl')) {
        fs.rmSync(path.join(CACHE_DIR, f), { force: true });
      }
    }
    if (fs.existsSync(CACHE_INDEX_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(CACHE_INDEX_PATH, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        let pruned = false;
        for (const [key, rec] of Object.entries(parsed)) {
          if (!rec || !rec.filePath || !fs.existsSync(rec.filePath)) {
            pruned = true;
            continue;
          }
          const stat = fs.statSync(rec.filePath);
          if (!stat || stat.size <= 0) {
            pruned = true;
            continue;
          }
          cacheIndex[key] = {
            ...rec,
            fileSize: stat.size,
          };
        }
        if (pruned) saveCacheIndex();
      }
    }
    enforceCacheStorageCap();
    const stats = getCacheStats();
    if (stats.entries > 0) {
      console.log(
        `[Cache] Loaded ${stats.entries} cached lecture(s) (${(
          stats.totalBytes /
          (1024 * 1024 * 1024)
        ).toFixed(2)} GB / ${SIDECAR_CACHE_MAX_GB} GB) from ${CACHE_DIR}`
      );
    }
  } catch (err) {
    console.warn(`[Cache] Starting with fresh cache index (${err.message})`);
    cacheIndex = {};
  }
}

/**
 * Cache-first lookup: checks (videoId, format, quality) first, with a secondary fallback on
 * (sanitizedTitle + format). Returns the valid cached entry (updating lastAccessedAt) or null.
 */
function lookupCacheEntry({ videoId, format, quality, title = '' }) {
  const cleanFormat = format === 'mp3' ? 'mp3' : 'mp4';
  const effQual = cleanFormat === 'mp3' ? 'audio' : normalizeQuality(quality);

  const verifyEntry = (key, entry) => {
    if (!entry || !entry.filePath || !fs.existsSync(entry.filePath)) {
      if (key) delete cacheIndex[key];
      return null;
    }
    try {
      const stat = fs.statSync(entry.filePath);
      if (!stat || stat.size <= 0) {
        if (key) delete cacheIndex[key];
        return null;
      }
      entry.fileSize = stat.size;
      entry.lastAccessedAt = Date.now();
      saveCacheIndex();
      return entry;
    } catch {
      return null;
    }
  };

  if (videoId) {
    const exactKey = makeCacheKey(videoId, cleanFormat, effQual);
    const hit = verifyEntry(exactKey, cacheIndex[exactKey]);
    if (hit) return hit;

    // For audio or if 'max' quality is already cached when 1080p/720p wasn't specified separately
    if (cleanFormat === 'mp3') {
      for (const [k, rec] of Object.entries(cacheIndex)) {
        if (rec?.videoId === videoId && rec?.format === 'mp3') {
          const audioHit = verifyEntry(k, rec);
          if (audioHit) return audioHit;
        }
      }
    }
  }

  // Secondary fallback check on sanitizedTitle + format
  const targetSanitized = title ? sanitizeFilename(title, '') : '';
  if (targetSanitized) {
    const candidates = Object.entries(cacheIndex).filter(
      ([, rec]) => rec?.format === cleanFormat && rec?.sanitizedTitle === targetSanitized
    );
    // Prefer exact quality match first
    candidates.sort((a, b) => {
      const aMatch = (a[1].quality || 'max') === effQual ? 0 : 1;
      const bMatch = (b[1].quality || 'max') === effQual ? 0 : 1;
      return aMatch - bMatch || (b[1].lastAccessedAt || 0) - (a[1].lastAccessedAt || 0);
    });
    for (const [k, rec] of candidates) {
      const titleHit = verifyEntry(k, rec);
      if (titleHit) return titleHit;
    }
  }

  return null;
}

function moveFileSyncCrossDevice(src, dest) {
  try {
    fs.renameSync(src, dest);
  } catch {
    fs.copyFileSync(src, dest);
    fs.unlinkSync(src);
  }
}

function storeInSidecarCache({
  videoId,
  title,
  format,
  quality,
  resolution,
  sourceFilePath,
  fileSize,
  subtitles = [],
}) {
  const cleanFormat = format === 'mp3' ? 'mp3' : 'mp4';
  const effQual = cleanFormat === 'mp3' ? 'audio' : normalizeQuality(quality);
  const key = makeCacheKey(videoId, cleanFormat, effQual);
  const sanitizedTitle = sanitizeFilename(title, videoId || 'StudyMedia Lecture');
  const existing = cacheIndex[key];

  let targetFileName = `${sanitizedTitle}.${cleanFormat}`;
  let targetPath = path.join(CACHE_DIR, targetFileName);

  // Avoid overwriting a different video/quality that shares the exact same sanitized title
  const conflictingOwner = Object.entries(cacheIndex).find(
    ([otherKey, rec]) => otherKey !== key && rec?.filePath === targetPath
  );
  if (conflictingOwner || (fs.existsSync(targetPath) && existing?.filePath !== targetPath)) {
    const suffix = cleanFormat === 'mp3' ? `[${videoId}]` : `[${videoId}-${effQual}]`;
    targetFileName = `${sanitizedTitle.slice(0, 120)} ${suffix}.${cleanFormat}`;
    targetPath = path.join(CACHE_DIR, targetFileName);
  }

  moveFileSyncCrossDevice(sourceFilePath, targetPath);

  const now = Date.now();
  const entry = {
    videoId,
    title: title || sanitizedTitle,
    sanitizedTitle,
    format: cleanFormat,
    quality: effQual,
    resolution: resolution || null,
    filePath: targetPath,
    fileSize,
    subtitles: Array.isArray(subtitles) ? subtitles : [],
    createdAt: existing?.createdAt || now,
    lastAccessedAt: now,
  };

  cacheIndex[key] = entry;
  saveCacheIndex();
  enforceCacheStorageCap([targetPath]);
  return entry;
}

// Startup recovery: purge half-written yt-dlp temp files and load persistent SSD cache index
function recoverStorageOnStartup() {
  loadCacheIndex();
  try {
    for (const f of fs.readdirSync(WORK_DIR)) {
      fs.rmSync(path.join(WORK_DIR, f), { force: true, recursive: true });
    }
  } catch {
    // ignore
  }

  let restored = 0;
  try {
    const entries = fs.readdirSync(STAGED_DIR);
    for (const f of entries) {
      if (f.endsWith('.tmp') || f.endsWith('.part') || f.endsWith('.ytdl')) {
        fs.rmSync(path.join(STAGED_DIR, f), { force: true });
      }
    }
    for (const f of fs.readdirSync(STAGED_DIR)) {
      const m = /^studymedia-([a-f0-9]+)\.meta\.json$/.exec(f);
      if (!m) continue;
      const jobId = m[1];
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(STAGED_DIR, f), 'utf8'));
        const mediaPath = path.join(STAGED_DIR, meta.fileName || '');
        const stat = fs.existsSync(mediaPath) ? fs.statSync(mediaPath) : null;
        if (!stat || stat.size <= 0 || (meta.fileSize && stat.size !== meta.fileSize)) {
          throw new Error('incomplete staged media');
        }
        if (Date.now() - (meta.completedAt || 0) > STAGED_TTL_MS) throw new Error('expired');
        jobs.set(jobId, {
          id: jobId,
          url: meta.url || '',
          format: meta.format,
          quality: meta.quality,
          isAudio: meta.format === 'mp3',
          title: meta.title || null,
          state: 'ready',
          percent: 100,
          phase: 'Ready',
          speed: null,
          eta: null,
          error: null,
          rateLimited: false,
          filePath: mediaPath,
          fileSize: stat.size,
          subtitles: Array.isArray(meta.subtitles) ? meta.subtitles : [],
          resolution: meta.resolution || null,
          createdAt: meta.completedAt || Date.now(),
          updatedAt: Date.now(),
          completedAt: meta.completedAt || Date.now(),
          proc: null,
          killTimer: null,
          jobReleased: true,
          downloading: false,
        });
        restored += 1;
      } catch {
        cleanupJobFiles(jobId);
      }
    }
  } catch {
    // ignore
  }
  if (restored > 0) console.log(`[Startup] Restored ${restored} staged file(s) awaiting client download`);
}

function findJobOutputFile(jobId, preferredExt) {
  const tmpDir = WORK_DIR;
  const expected = path.join(tmpDir, `studymedia-${jobId}.${preferredExt}`);
  if (fs.existsSync(expected)) return expected;

  // Fallback: locate a completed FINAL media file matching studymedia-<jobId>.<ext>
  // STRICTLY EXCLUDE unmerged yt-dlp intermediate fragments like .f616.mp4 / .f140.m4a!
  try {
    const prefix = `studymedia-${jobId}.`;
    const candidates = fs
      .readdirSync(tmpDir)
      .filter(
        (f) =>
          f.startsWith(prefix) &&
          !/\.f\d+\.[a-z0-9]+$/i.test(f) &&
          !f.endsWith('.part') &&
          !f.endsWith('.ytdl') &&
          !f.endsWith('.vtt') &&
          !f.endsWith('.srt') &&
          !f.endsWith('.ass') &&
          !f.endsWith('.ttml') &&
          !f.endsWith('.json') &&
          !f.endsWith('.txt')
      );
    if (candidates.length > 0) {
      return path.join(tmpDir, candidates[0]);
    }
  } catch {
    // ignore
  }
  return null;
}

function formatResolutionLabel(width, height) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (h >= 2100 || w >= 3800) return '4K';
  if (h >= 1400 || w >= 2500) return '1440p';
  if (h >= 1000 || w >= 1700) return '1080p';
  if (h >= 700 || w >= 1150) return '720p';
  if (h >= 460) return '480p';
  if (h >= 340) return '360p';
  if (h > 0) return `${h}p`;
  return null;
}

function probeMediaInfo(filePath) {
  try {
    const ffprobeBin = FFMPEG_LOCATION
      ? path.join(
          fs.statSync(FFMPEG_LOCATION).isDirectory()
            ? FFMPEG_LOCATION
            : path.dirname(FFMPEG_LOCATION),
          process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'
        )
      : 'ffprobe';
    const res = spawnSync(
      ffprobeBin,
      [
        '-v',
        'error',
        '-show_entries',
        'stream=codec_type,width,height',
        '-of',
        'json',
        filePath,
      ],
      { encoding: 'utf8', timeout: 8000, windowsHide: true }
    );
    if (res.error || res.status !== 0) {
      return { hasAudio: true, width: 0, height: 0, resolution: null };
    }
    const parsed = JSON.parse(res.stdout || '{}');
    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const hasAudio = streams.some((s) => s.codec_type === 'audio');
    const videoStream = streams.find((s) => s.codec_type === 'video');
    const width = Number(videoStream?.width) || 0;
    const height = Number(videoStream?.height) || 0;
    return {
      hasAudio,
      width,
      height,
      resolution: formatResolutionLabel(width, height),
    };
  } catch {
    return { hasAudio: true, width: 0, height: 0, resolution: null };
  }
}

function formatSubtitleLabel(rawLang) {
  const lang = String(rawLang || '').trim();
  const known = {
    en: 'English',
    'en-US': 'English (US)',
    'en-GB': 'English (UK)',
    'en-CA': 'English (CA)',
    'en-AU': 'English (AU)',
    'en-orig': 'English (Original)',
    es: 'Spanish',
    'es-419': 'Spanish (Latin America)',
    'es-ES': 'Spanish (Spain)',
    'es-MX': 'Spanish (Mexico)',
    'es-US': 'Spanish (US)',
    'es-orig': 'Spanish (Original)',
  };
  if (known[lang]) return known[lang];
  try {
    const dn = new Intl.DisplayNames(['en'], { type: 'language' });
    const base = lang.replace(/-orig$/i, '');
    const display = dn.of(base);
    if (display && display !== base) {
      return /-orig$/i.test(lang) ? `${display} (Original)` : display;
    }
  } catch {
    // fallback below
  }
  return lang.toUpperCase();
}

function collectJobSubtitles(jobId) {
  const tmpDir = WORK_DIR;
  const prefix = `studymedia-${jobId}.`;
  const subtitles = [];
  const seenLangs = new Set();

  try {
    const files = fs
      .readdirSync(tmpDir)
      .filter((f) => f.startsWith(prefix) && f.toLowerCase().endsWith('.vtt'))
      .sort((a, b) => {
        // Prefer clean base codes (en.vtt, es.vtt) before regional/auto variants
        if (a.length !== b.length) return a.length - b.length;
        return a.localeCompare(b);
      });

    for (const file of files) {
      const middle = file.slice(prefix.length, -4); // strip prefix & ".vtt"
      const lang = middle || 'en';
      if (seenLangs.has(lang)) continue;

      const fullPath = path.join(tmpDir, file);
      const vtt = fs.readFileSync(fullPath, 'utf8');
      if (!vtt || !vtt.trim()) continue;

      seenLangs.add(lang);
      subtitles.push({
        lang,
        label: formatSubtitleLabel(lang),
        vtt,
      });
      if (subtitles.length >= 8) break;
    }
  } catch {
    // Gracefully ignore subtitle read issues
  }

  return subtitles;
}

function normalizeQuality(raw) {
  const val = String(raw || '').toLowerCase().trim();
  if (val === '1080p' || val === '720p' || val === 'max') return val;
  return 'max';
}

function buildYtDlpArgs(
  url,
  format,
  quality,
  outTemplate,
  includeSubtitles = false,
  titleFile = '',
  dubLanguage = ''
) {
  const isAudio = format === 'mp3';
  const safeQuality = normalizeQuality(quality);

  // Single-language default: --no-audio-multistreams ensures we NEVER pull multiple dubbed audio streams
  const baseArgs = [
    '--newline',
    '--progress',
    '--no-playlist',
    '--no-exec',
    '--no-audio-multistreams',
    '--restrict-filenames',
    '--max-filesize',
    MAX_FILESIZE,
    ...(titleFile ? ['--print-to-file', 'title', titleFile] : []),
    ...(FFMPEG_LOCATION ? ['--ffmpeg-location', FFMPEG_LOCATION] : []),
  ];

  if (isAudio) {
    return [
      ...baseArgs,
      '-x',
      '--audio-format',
      'mp3',
      '--audio-quality',
      '0',
      '-o',
      outTemplate,
      '--',
      url,
    ];
  }

  // Prefer native MP4-compatible codecs (H.264 video + M4A/AAC audio) to prevent 1.5–2s audio desync
  // on merged YouTube VODs, while preserving the single primary/original audio stream default.
  const heightFilter =
    safeQuality === '720p' ? '[height<=720]' : safeQuality === '1080p' ? '[height<=1080]' : '';
  const formatSelector =
    `bestvideo[vcodec^=avc1]${heightFilter}+bestaudio[acodec^=mp4a][format_note*=original]` +
    `/bestvideo[vcodec^=avc1]${heightFilter}+bestaudio[acodec^=mp4a]` +
    `/bestvideo${heightFilter}+bestaudio[format_note*=original]` +
    `/bestvideo${heightFilter}+bestaudio` +
    `/best${heightFilter}/best`;

  // Only fetch secondary language tracks when explicitly requested via includeDubs / dubLanguage
  const cleanDubLang =
    String(dubLanguage || '')
      .toLowerCase()
      .trim()
      .split('-')[0]
      .replace(/[^a-z]/g, '') || 'en';
  const subLangPattern = `${cleanDubLang},${cleanDubLang}-orig`;

  const subtitleArgs = includeSubtitles
    ? [
        '--write-subs',
        '--write-auto-subs',
        '--sub-langs',
        subLangPattern,
        '--sub-format',
        'vtt/best',
        '--sleep-subtitles',
        '1',
      ]
    : [];

  return [
    ...baseArgs,
    '-f',
    formatSelector,
    '--merge-output-format',
    'mp4',
    '--postprocessor-args',
    'Merger+ffmpeg:-fflags +genpts -avoid_negative_ts make_zero -movflags +faststart',
    ...subtitleArgs,
    '-o',
    outTemplate,
    '--',
    url,
  ];
}

function terminateProc(proc) {
  if (!proc || proc.killed) return;
  try {
    proc.kill('SIGTERM');
    setTimeout(() => {
      try {
        if (!proc.killed) proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, 3000).unref();
  } catch {
    // ignore
  }
}

function parseYtDlpLine(job, rawLine, isStderr = false) {
  const line = String(rawLine || '').trim();
  if (!line) return;

  job.updatedAt = Date.now();

  if (isStderr) {
    job.stderrLines.push(line);
    if (job.stderrLines.length > 25) job.stderrLines.shift();
  }

  // Detect filesize abort printed by yt-dlp (often on stdout!)
  if (/file is larger than max-filesize/i.test(line)) {
    job.hintError = `Video exceeds sidecar filesize limit (${MAX_FILESIZE}). Try MP3 or increase MAX_FILESIZE.`;
    return;
  }

  if (/^ERROR:/i.test(line)) {
    job.hintError = line.replace(/^ERROR:\s*/i, '').trim();
    return;
  }

  // Track video vs audio stream download stages
  if (/^\[youtube\]|^\[info\]/i.test(line)) {
    if (job.state === 'queued') {
      job.state = 'downloading';
      job.phase = 'Fetching lecture metadata...';
    }
    return;
  }

  if (/^\[download\]\s+Destination:/i.test(line)) {
    job.streamCount += 1;
    job.state = 'downloading';
    if (job.isAudio) {
      job.phase = 'Downloading audio...';
    } else if (job.streamCount === 1) {
      job.phase = 'Downloading video...';
    } else {
      job.phase = 'Downloading audio...';
    }
    return;
  }

  // Parse live download percentage, speed, and ETA:
  // e.g. [download]  42.5% of   89.12MiB at    4.23MiB/s ETA 00:18
  const progMatch = line.match(
    /^\[download\]\s+(\d+(?:\.\d+)?)%(?:.*?\bat\s+([^\s]+))?(?:.*?\bETA\s+([^\s]+))?/i
  );
  if (progMatch) {
    const rawPct = parseFloat(progMatch[1]);
    if (!Number.isNaN(rawPct)) {
      job.state = 'downloading';
      job.percent = Math.min(100, Math.max(0, Math.round(rawPct * 10) / 10));
      if (!job.phase || job.phase === 'Starting yt-dlp...' || job.phase === 'Fetching lecture metadata...') {
        job.phase = job.isAudio ? 'Downloading audio...' : 'Downloading video...';
      }
    }
    if (progMatch[2] && !/unknown/i.test(progMatch[2])) {
      job.speed = progMatch[2];
    }
    if (progMatch[3] && !/unknown/i.test(progMatch[3])) {
      job.eta = progMatch[3];
    }
    return;
  }

  if (/^\[(Merger|ExtractAudio|FixupM4a|VideoConvertor|ffmpeg)\]/i.test(line)) {
    job.state = 'merging';
    job.percent = 99;
    job.speed = null;
    job.eta = null;
    job.phase = job.isAudio ? 'Converting to MP3...' : 'Merging audio & video...';
  }
}

function attachLineReader(stream, onLine) {
  let buf = '';
  stream.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    const parts = buf.split(/\r\n|\n|\r/);
    buf = parts.pop() || '';
    for (const part of parts) {
      onLine(part);
    }
  });
  stream.on('end', () => {
    if (buf.trim()) onLine(buf);
  });
}

function createCacheHitJob(cached, { url }) {
  const jobId = crypto.randomBytes(8).toString('hex');
  const now = Date.now();
  const job = {
    id: jobId,
    url,
    videoId: cached.videoId,
    format: cached.format,
    quality: cached.quality,
    isAudio: cached.format === 'mp3',
    title: cached.title || cached.sanitizedTitle,
    sanitizedTitle: cached.sanitizedTitle,
    state: 'ready',
    cacheHit: true,
    isCached: true,
    percent: 100,
    phase: 'Ready (SSD Cache Hit)',
    speed: null,
    eta: null,
    error: null,
    rateLimited: false,
    hintError: null,
    filePath: cached.filePath,
    fileSize: cached.fileSize,
    resolution: cached.resolution || null,
    subtitles: Array.isArray(cached.subtitles) ? cached.subtitles : [],
    streamCount: 0,
    stderrLines: [],
    createdAt: now,
    updatedAt: now,
    completedAt: now,
    proc: null,
    killTimer: null,
    jobReleased: true,
    downloading: false,
  };
  jobs.set(jobId, job);
  console.log(
    `[Job ${jobId}] SSD CACHE HIT (${(cached.fileSize / (1024 * 1024)).toFixed(1)} MB, 0 YouTube requests) -> ${path.basename(
      cached.filePath
    )}`
  );
  return job;
}

function startExtractionJob({
  url,
  titleHint = '',
  format,
  quality = 'max',
  includeDubs = false,
  dubLanguage = '',
  force = false,
}) {
  const isAudio = format === 'mp3';
  const ext = isAudio ? 'mp3' : 'mp4';
  const safeQuality = normalizeQuality(quality);
  const videoId = extractYouTubeVideoId(url);

  if (force && videoId) {
    const exactKey = makeCacheKey(videoId, ext, safeQuality);
    const existing = cacheIndex[exactKey];
    if (existing) {
      if (existing.filePath) {
        try {
          if (fs.existsSync(existing.filePath)) fs.unlinkSync(existing.filePath);
        } catch {
          // ignore ENOENT
        }
      }
      delete cacheIndex[exactKey];
      saveCacheIndex();
      console.log(`[Cache] Force re-download cleared cached entry ${exactKey}`);
    }
  } else {
    // Cache-First Lookup: serve directly from persistent PC SSD cache with ZERO YouTube requests!
    const cached = lookupCacheEntry({
      videoId,
      format: ext,
      quality: safeQuality,
      title: titleHint,
    });
    if (cached) {
      return createCacheHitJob(cached, { url });
    }
  }

  const jobId = crypto.randomBytes(8).toString('hex');
  const outTemplate = path.join(WORK_DIR, `studymedia-${jobId}.%(ext)s`);
  const titleFilePath = path.join(WORK_DIR, `studymedia-${jobId}.title.txt`);

  const job = {
    id: jobId,
    url,
    videoId,
    format: ext,
    quality: safeQuality,
    isAudio,
    title: titleHint ? String(titleHint).trim() : null,
    sanitizedTitle: null,
    state: 'queued', // 'queued' | 'downloading' | 'merging' | 'ready' | 'error' | 'cancelled'
    cacheHit: false,
    isCached: false,
    percent: 0,
    phase: 'Starting yt-dlp...',
    speed: null,
    eta: null,
    error: null,
    rateLimited: false,
    hintError: null,
    filePath: null,
    fileSize: 0,
    subtitles: [],
    streamCount: 0,
    stderrLines: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: null,
    proc: null,
    killTimer: null,
    jobReleased: false,
    downloading: false,
  };

  const releaseJob = () => {
    if (job.jobReleased) return;
    job.jobReleased = true;
    activeJobs = Math.max(0, activeJobs - 1);
    if (job._cacheKey && inFlightDownloads.get(job._cacheKey) === job) {
      inFlightDownloads.delete(job._cacheKey);
    }
    if (typeof job._onGlobalQueueDone === 'function') {
      const doneCb = job._onGlobalQueueDone;
      job._onGlobalQueueDone = null;
      doneCb();
    }
  };

  if (videoId) {
    const cacheKey = makeCacheKey(videoId, ext, safeQuality);
    job._cacheKey = cacheKey;
    inFlightDownloads.set(cacheKey, job);
  }

  jobs.set(jobId, job);
  activeJobs += 1;

  job.killTimer = setTimeout(() => {
    if (job.state === 'ready' || job.state === 'error' || job.state === 'cancelled') return;
    console.error(`[Job ${jobId}] Timed out after ${Math.round(EXTRACT_TIMEOUT_MS / 1000)}s`);
    job.state = 'error';
    job.phase = 'Timed out';
    job.error = `Extraction timed out after ${Math.round(EXTRACT_TIMEOUT_MS / 60_000)} minutes`;
    job.completedAt = Date.now();
    job.updatedAt = Date.now();
    terminateProc(job.proc);
    releaseJob();
    cleanupJobFiles(jobId);
  }, EXTRACT_TIMEOUT_MS);

  const launchAttempt = (includeSubtitles) => {
    const args = buildYtDlpArgs(
      url,
      ext,
      safeQuality,
      outTemplate,
      includeSubtitles,
      titleFilePath,
      dubLanguage
    );
    console.log(
      `[Job ${jobId}] Starting ${ext.toUpperCase()} (${isAudio ? 'audio-0' : safeQuality}${
        includeSubtitles && !isAudio ? `, on-demand-lang:${dubLanguage || 'en'}` : ', single-lang-default'
      }) extraction: ${url}`
    );
    logOp(videoId || 'SYSTEM', 'YT_REQ', `yt-dlp started | ${ext} ${safeQuality}`);

    const proc = spawn(YT_DLP_BIN, args, { windowsHide: true });
    job.proc = proc;

    attachLineReader(proc.stdout, (line) => parseYtDlpLine(job, line, false));
    attachLineReader(proc.stderr, (line) => parseYtDlpLine(job, line, true));

    proc.on('error', (err) => {
      clearTimeout(job.killTimer);
      releaseJob();
      cleanupJobFiles(jobId);
      console.error(`[Job ${jobId}] Failed to spawn yt-dlp:`, err.message);
      job.state = 'error';
      job.phase = 'Launch failed';
      job.error = `yt-dlp failed to launch: ${err.message}`;
      job.completedAt = Date.now();
      job.updatedAt = Date.now();
    });

    proc.on('close', (code) => {
      job.proc = null;

      if (job.state === 'cancelled' || job.state === 'error') {
        clearTimeout(job.killTimer);
        releaseJob();
        cleanupJobFiles(jobId);
        return;
      }

      // Even if yt-dlp returned non-zero because a subtitle language was rate-limited,
      // succeed gracefully whenever the merged media file itself was created cleanly!
      const foundFile = findJobOutputFile(jobId, ext);
      let fileSize = 0;
      if (foundFile) {
        try {
          fileSize = fs.statSync(foundFile).size;
        } catch {
          fileSize = 0;
        }
      }

      // If YouTube rate-limited subtitles BEFORE downloading the video, automatically retry video-only!
      const combinedErr = `${job.hintError || ''} ${job.stderrLines.join(' ')}`;
      if ((!foundFile || fileSize <= 0) && includeSubtitles && !isAudio && /subtitles?/i.test(combinedErr)) {
        console.warn(`[Job ${jobId}] Subtitle fetch hit YouTube error — retrying HD video without subtitles...`);
        job.hintError = null;
        job.stderrLines = [];
        job.streamCount = 0;
        job.percent = 0;
        job.phase = 'Retrying HD video (skipping rate-limited captions)...';
        launchAttempt(false);
        return;
      }

      clearTimeout(job.killTimer);
      releaseJob();

      if (!foundFile || fileSize <= 0) {
        const tailStderr = job.stderrLines
          .filter((l) => !/^WARNING:/i.test(l))
          .slice(-3)
          .join(' | ');
        const fallbackStderr = job.stderrLines.slice(-3).join(' | ');
        const detail =
          job.hintError ||
          tailStderr ||
          fallbackStderr ||
          (code === 0
            ? `yt-dlp finished but output file was not created (likely exceeded MAX_FILESIZE ${MAX_FILESIZE})`
            : `yt-dlp exited with code ${code}`);

        const is429 =
          /HTTP Error 429|429:\s*Too Many Requests|\b429\b|too many requests|rate.?limit|sign in to confirm you['’]re not a bot/i.test(
            `${combinedErr} ${detail}`
          );

        console.error(`[Job ${jobId}] Failed (code ${code}${is429 ? ', 429' : ''}): ${detail}`);
        logOp(
          videoId || 'SYSTEM',
          'YT_ERR',
          `code=${is429 ? 429 : code} | msg="${String(detail || '').replace(/"/g, "'").slice(0, 140)}"`
        );
        cleanupJobFiles(jobId);
        job.state = 'error';
        job.phase = 'Failed';
        job.rateLimited = is429;
        job.error = (is429 ? `[RATE_LIMIT_429] ${detail}` : detail).slice(0, 420);
        job.completedAt = Date.now();
        job.updatedAt = Date.now();
        return;
      }

      // Safety verification: never deliver a silent video-only MP4, and capture exact resolution!
      const mediaProbe = isAudio
        ? { hasAudio: true, width: 0, height: 0, resolution: null }
        : probeMediaInfo(foundFile);

      if (!isAudio && !mediaProbe.hasAudio) {
        const detail =
          'Merged MP4 had no audio stream (audio download or ffmpeg merge failed). Please retry or update yt-dlp.';
        console.error(`[Job ${jobId}] Rejected silent output file: ${path.basename(foundFile)}`);
        cleanupJobFiles(jobId);
        job.state = 'error';
        job.phase = 'Failed';
        job.error = detail;
        job.completedAt = Date.now();
        job.updatedAt = Date.now();
        return;
      }

      const extractedSubtitles = isAudio ? [] : collectJobSubtitles(jobId);

      let extractedTitle = null;
      try {
        if (fs.existsSync(titleFilePath)) {
          const rawTitle = fs.readFileSync(titleFilePath, 'utf8').trim().split(/\r?\n/)[0]?.trim();
          if (rawTitle) extractedTitle = rawTitle;
        }
      } catch {
        // ignore title read failure
      }

      const finalTitle = extractedTitle || job.title || videoId || `Lecture ${jobId}`;

      // Persist completed download into the local SSD cache library (`SIDECAR_CACHE_DIR` + `cache-index.json`)
      // so future requests serve directly from disk with zero YouTube requests!
      let finalPath = foundFile;
      let sanitizedTitle = sanitizeFilename(finalTitle, videoId || `Lecture ${jobId}`);
      try {
        const cachedEntry = storeInSidecarCache({
          videoId,
          title: finalTitle,
          format: ext,
          quality: safeQuality,
          resolution: mediaProbe.resolution,
          sourceFilePath: foundFile,
          fileSize,
          subtitles: extractedSubtitles,
        });
        finalPath = cachedEntry.filePath;
        sanitizedTitle = cachedEntry.sanitizedTitle;
        job.isCached = true;
        logOp(
          videoId || 'SYSTEM',
          'CACHE_SAVE',
          `${(fileSize / (1024 * 1024)).toFixed(1)} MB | file="${path.basename(finalPath)}"`
        );
        // Clean up temporary .vtt / .title.txt files from WORK_DIR
        cleanupJobFiles(jobId);
      } catch (cacheErr) {
        console.warn(`[Job ${jobId}] SSD cache commit failed, serving from tmp: ${cacheErr.message}`);
        finalPath = foundFile;
      }

      const ytElapsedSec = ((Date.now() - job.createdAt) / 1000).toFixed(1);
      logOp(
        videoId || 'SYSTEM',
        'YT_OK',
        `${ytElapsedSec}s | ${(fileSize / (1024 * 1024)).toFixed(1)} MB | merged to cache`
      );

      job.filePath = finalPath;
      job.fileSize = fileSize;
      job.title = finalTitle;
      job.sanitizedTitle = sanitizedTitle;
      job.resolution = mediaProbe.resolution;
      job.videoWidth = mediaProbe.width;
      job.videoHeight = mediaProbe.height;
      job.subtitles = extractedSubtitles;
      job.state = 'ready';
      job.percent = 100;
      job.speed = null;
      job.eta = null;
      job.phase = 'Ready';
      job.completedAt = Date.now();
      job.updatedAt = Date.now();
      console.log(
        `[Job ${jobId}] Cached & Ready (${(fileSize / (1024 * 1024)).toFixed(1)} MB${
          mediaProbe.resolution ? `, ${mediaProbe.resolution}` : ''
        }) -> ${path.basename(finalPath)}`
      );
    });
  };

  // Single-language default: never probe multi-language/dub tracks unless explicitly requested.
  // Route cache misses through the global 1-at-a-time FIFO queue so concurrent users never hit YouTube in parallel.
  const wantExplicitLanguagePass = Boolean(!isAudio && (includeDubs || dubLanguage));
  enqueueGlobalYtDlp(job, (done) => {
    if (job.state === 'cancelled' || job.state === 'error') {
      done();
      return;
    }
    job._onGlobalQueueDone = done;
    launchAttempt(wantExplicitLanguagePass);
  });

  return job;
}

function cleanupDubJobFiles(jobId) {
  const tmpDir = os.tmpdir();
  const prefix = `studymedia-dub-${jobId}`;
  fs.readdir(tmpDir, (err, files) => {
    if (err || !Array.isArray(files)) return;
    for (const file of files) {
      if (file.startsWith(prefix)) {
        fs.unlink(path.join(tmpDir, file), () => {});
      }
    }
  });
}

function startDubbingJob({ vtt, sourceLang, targetLang, voice, totalDurationSec }) {
  const jobId = crypto.randomBytes(8).toString('hex');
  const payloadPath = path.join(os.tmpdir(), `studymedia-dub-${jobId}.json`);
  const outputPath = path.join(os.tmpdir(), `studymedia-dub-${jobId}.mp3`);
  const workerPath = path.join(__dirname, 'dub_worker.py');
  const pythonBin = resolveDubPythonBin();

  const job = {
    id: jobId,
    sourceLang: String(sourceLang || 'en').trim(),
    targetLang: String(targetLang || sourceLang || 'es').trim(),
    voice: String(voice || '').trim(),
    state: 'queued', // 'queued' | 'running' | 'ready' | 'error' | 'cancelled'
    phase: 'Starting AI dubbing...',
    percent: 0,
    error: null,
    filePath: outputPath,
    fileSize: 0,
    stderrLines: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: null,
    proc: null,
    killTimer: null,
    jobReleased: false,
    downloading: false,
  };

  const releaseDubJob = () => {
    if (job.jobReleased) return;
    job.jobReleased = true;
    activeDubJobs = Math.max(0, activeDubJobs - 1);
  };

  dubJobs.set(jobId, job);
  activeDubJobs += 1;

  try {
    fs.writeFileSync(
      payloadPath,
      JSON.stringify({
        vtt,
        sourceLang: job.sourceLang,
        targetLang: job.targetLang,
        voice: job.voice,
        totalDurationSec: Number(totalDurationSec) || 0,
        outputPath,
        modelDir: KOKORO_MODEL_DIR,
        ffmpegPath: FFMPEG_LOCATION,
      }),
      'utf8'
    );
  } catch (err) {
    releaseDubJob();
    job.state = 'error';
    job.phase = 'Failed';
    job.error = `Failed to write dub payload: ${err.message}`;
    job.completedAt = Date.now();
    return job;
  }

  console.log(
    `[Dub ${jobId}] Starting Kokoro-82M dub (${job.sourceLang} -> ${job.targetLang}, voice: ${
      job.voice || 'default'
    })`
  );

  const proc = spawn(pythonBin, [workerPath, payloadPath], {
    windowsHide: true,
    env: {
      ...process.env,
      KOKORO_MODEL_DIR,
      PYTHONIOENCODING: 'utf-8',
    },
  });
  job.proc = proc;
  job.state = 'running';

  job.killTimer = setTimeout(() => {
    if (job.state === 'ready' || job.state === 'error' || job.state === 'cancelled') return;
    console.error(`[Dub ${jobId}] Timed out after ${Math.round(DUB_TIMEOUT_MS / 1000)}s`);
    job.state = 'error';
    job.phase = 'Timed out';
    job.error = `AI dubbing timed out after ${Math.round(DUB_TIMEOUT_MS / 60_000)} minutes`;
    job.completedAt = Date.now();
    job.updatedAt = Date.now();
    terminateProc(proc);
    releaseDubJob();
    cleanupDubJobFiles(jobId);
  }, DUB_TIMEOUT_MS);

  attachLineReader(proc.stdout, (line) => {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;
    job.updatedAt = Date.now();
    try {
      const msg = JSON.parse(trimmed);
      if (msg.phase) job.phase = String(msg.phase);
      if (typeof msg.percent === 'number' && Number.isFinite(msg.percent)) {
        job.percent = Math.min(100, Math.max(0, Math.round(msg.percent)));
      }
      if (job.state === 'queued') job.state = 'running';
    } catch {
      // ignore non-JSON stdout lines
    }
  });

  attachLineReader(proc.stderr, (line) => {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;
    job.updatedAt = Date.now();
    job.stderrLines.push(trimmed);
    if (job.stderrLines.length > 25) job.stderrLines.shift();
  });

  proc.on('error', (err) => {
    clearTimeout(job.killTimer);
    releaseDubJob();
    cleanupDubJobFiles(jobId);
    console.error(`[Dub ${jobId}] Failed to spawn dub_worker.py:`, err.message);
    job.state = 'error';
    job.phase = 'Launch failed';
    job.error = `Failed to launch Python AI dub worker: ${err.message}`;
    job.completedAt = Date.now();
    job.updatedAt = Date.now();
  });

  proc.on('close', (code) => {
    clearTimeout(job.killTimer);
    releaseDubJob();
    job.proc = null;

    // Remove input JSON payload immediately
    fs.unlink(payloadPath, () => {});

    if (job.state === 'cancelled' || job.state === 'error') {
      cleanupDubJobFiles(jobId);
      return;
    }

    let fileSize = 0;
    if (code === 0 && fs.existsSync(outputPath)) {
      try {
        fileSize = fs.statSync(outputPath).size;
      } catch {
        fileSize = 0;
      }
    }

    if (code !== 0 || fileSize <= 0) {
      const explicitLine = job.stderrLines.find((l) => l.startsWith('DUB_ERROR:'));
      const detail = explicitLine
        ? explicitLine.replace(/^DUB_ERROR:\s*/, '').trim()
        : job.stderrLines.slice(-3).join(' | ') || `Dub worker exited with code ${code}`;

      console.error(`[Dub ${jobId}] Failed (code ${code}): ${detail}`);
      cleanupDubJobFiles(jobId);
      job.state = 'error';
      job.phase = 'Failed';
      job.error = detail.slice(0, 450);
      job.completedAt = Date.now();
      job.updatedAt = Date.now();
      return;
    }

    job.fileSize = fileSize;
    job.state = 'ready';
    job.percent = 100;
    job.phase = 'Ready';
    job.completedAt = Date.now();
    job.updatedAt = Date.now();
    console.log(
      `[Dub ${jobId}] Ready (${(fileSize / (1024 * 1024)).toFixed(2)} MB MP3, ${job.targetLang})`
    );
  });

  return job;
}

// Periodic 15-minute TTL sweeper for finished or abandoned extraction & dub jobs
setInterval(() => {
  const now = Date.now();
  for (const [jobId, job] of jobs.entries()) {
    if (job.downloading) continue;
    const refTime = job.completedAt || job.updatedAt || job.createdAt;
    const isTerminal = job.state === 'ready' || job.state === 'error' || job.state === 'cancelled';
    // Staged (ready) files wait up to 60 min for the client's DELETE /extract/ack; others 15 min
    const ttl = job.state === 'ready' ? STAGED_TTL_MS : JOB_TTL_MS;
    if (isTerminal && now - refTime > ttl) {
      cleanupJobFiles(jobId);
      jobs.delete(jobId);
      console.log(`[Job ${jobId}] Expired and cleaned up (TTL)`);
    }
  }
  for (const [jobId, job] of dubJobs.entries()) {
    if (job.downloading) continue;
    const refTime = job.completedAt || job.updatedAt || job.createdAt;
    const isTerminal = job.state === 'ready' || job.state === 'error' || job.state === 'cancelled';
    if (isTerminal && now - refTime > JOB_TTL_MS) {
      cleanupDubJobFiles(jobId);
      dubJobs.delete(jobId);
      console.log(`[Dub ${jobId}] Expired and cleaned up (TTL)`);
    }
  }
}, 60_000).unref();

// Tier 1 Health Check (fast response for StudyMedia's 1.5s ping)
app.get('/health', requireApiKey, (req, res) => {
  const cacheStats = getCacheStats();
  res.json({
    ok: true,
    draining,
    stagedJobs: countStagedJobs(),
    maxStagedJobs: MAX_STAGED_JOBS,
    cacheEntries: cacheStats.entries,
    cacheBytes: cacheStats.totalBytes,
    cacheMaxGB: cacheStats.maxGB,
    status: 'ok',
    service: 'studymedia-sidecar',
    asyncJobs: true,
    dubbingReady: isDubbingReady(),
    activeJobs,
    activeDubJobs,
    maxConcurrentJobs: MAX_CONCURRENT_JOBS,
    maxFilesize: MAX_FILESIZE,
    timeoutSeconds: Math.round(EXTRACT_TIMEOUT_MS / 1000),
  });
});

// Step 1: Start an async extraction job — checks local SSD cache FIRST (0 YouTube requests on hit!)
app.post('/extract/start', requireApiKey, (req, res) => {
  if (draining) {
    return res.status(503).json({
      error: 'Sidecar is draining for maintenance. Retry shortly.',
      code: 'SIDE_CAR_DRAINING',
      retryable: true,
    });
  }

  const {
    url,
    title = '',
    format = 'mp4',
    quality = 'max',
    includeDubs = false,
    dubLanguage = '',
    force = false,
  } = req.body || {};
  if (!isValidYouTubeUrl(url)) {
    return res.status(400).json({ error: 'Invalid YouTube URL' });
  }

  const wantsForce = Boolean(force || String(req.query.force || '').toLowerCase() === 'true');
  if (wantsForce && !hasValidAdminKey(req)) {
    return res.status(403).json({ error: 'Forbidden: admin key required for force re-download.' });
  }

  if (countStagedJobs() >= MAX_STAGED_JOBS) {
    return res.status(503).json({
      error: `Staging buffer full (${MAX_STAGED_JOBS} files awaiting device transfer). Retry shortly.`,
      code: 'STAGING_FULL',
      retryable: true,
    });
  }

  const cleanFormat = format === 'mp3' ? 'mp3' : 'mp4';
  const cleanQuality = normalizeQuality(quality);
  const videoId = extractYouTubeVideoId(url);
  logOp(
    videoId || 'SYSTEM',
    'REQ_RCVD',
    `${cleanFormat} ${cleanQuality}${wantsForce ? ' force=true' : ''} | title="${String(title || '').slice(0, 48)}"`
  );

  // Cache-first check & in-flight deduplication (bypassed ONLY when wantsForce && valid admin key)
  if (!wantsForce) {
    const cachedHit = lookupCacheEntry({
      videoId,
      format: cleanFormat,
      quality: cleanQuality,
      title,
    });
    if (cachedHit) {
      const hitJob = createCacheHitJob(cachedHit, { url });
      res.setHeader('X-Sidecar-Cache', 'HIT');
      return res.status(202).json({
        jobId: hitJob.id,
        state: hitJob.state,
        percent: hitJob.percent,
        phase: hitJob.phase,
        quality: hitJob.quality,
        cacheHit: true,
        title: hitJob.title,
        sanitizedTitle: hitJob.sanitizedTitle,
      });
    }

    if (videoId) {
      const inflightKey = makeCacheKey(videoId, cleanFormat, cleanQuality);
      const existingInFlight = inFlightDownloads.get(inflightKey);
      if (
        existingInFlight &&
        existingInFlight.state !== 'error' &&
        existingInFlight.state !== 'cancelled'
      ) {
        res.setHeader('X-Sidecar-Cache', existingInFlight.state === 'ready' ? 'HIT' : 'MISS');
        return res.status(202).json({
          jobId: existingInFlight.id,
          state: existingInFlight.state,
          percent: existingInFlight.percent,
          phase: existingInFlight.phase,
          quality: existingInFlight.quality,
          deduplicated: true,
          cacheHit: existingInFlight.state === 'ready',
          title: existingInFlight.title || null,
          sanitizedTitle: existingInFlight.sanitizedTitle || null,
        });
      }
    }
  }

  const ip = getClientIp(req);
  if (!checkExtractRateLimit(ip)) {
    res.setHeader('Retry-After', '600');
    return res.status(429).json({
      error: 'YouTube rate limit hit',
      code: 'YOUTUBE_RATE_LIMIT',
      retryAfterSec: 600,
    });
  }

  const job = startExtractionJob({
    url,
    titleHint: String(title || ''),
    format: cleanFormat,
    quality: cleanQuality,
    includeDubs: Boolean(includeDubs),
    dubLanguage: String(dubLanguage || ''),
    force: wantsForce,
  });

  res.setHeader('X-Sidecar-Cache', job.cacheHit ? 'HIT' : 'MISS');
  if (job.cacheHit) {
    logOp(videoId || 'SYSTEM', 'CACHE_HIT', `bytes=${job.fileSize || 0}`);
  } else {
    logOp(videoId || 'SYSTEM', 'CACHE_MISS', `queued_pos=${globalYtDlpQueue.length}`);
  }
  return res.status(202).json({
    jobId: job.id,
    state: job.state,
    percent: job.percent,
    phase: job.phase,
    quality: job.quality,
    cacheHit: Boolean(job.cacheHit),
    title: job.title || null,
    sanitizedTitle: job.sanitizedTitle || null,
  });
});

// Step 2: Poll real-time yt-dlp extraction progress
app.get('/extract/status/:jobId', requireApiKey, (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Extraction job not found or expired' });
  }

  res.setHeader('X-Sidecar-Cache', job.cacheHit ? 'HIT' : 'MISS');
  if (job.state === 'error' && job.rateLimited) {
    res.setHeader('Retry-After', '600');
    return res.status(429).json({
      error: 'YouTube rate limit hit',
      code: 'YOUTUBE_RATE_LIMIT',
      retryAfterSec: 600,
      jobId: job.id,
      state: 'error',
      rateLimited: true,
    });
  }

  return res.json({
    jobId: job.id,
    state: job.state,
    percent: job.percent,
    phase: job.phase,
    speed: job.speed,
    eta: job.eta,
    error: job.error,
    rateLimited: Boolean(job.rateLimited),
    cacheHit: Boolean(job.cacheHit),
    fileSize: job.fileSize,
    format: job.format,
    quality: job.quality,
    resolution: job.resolution || null,
    title: job.title || null,
    sanitizedTitle: job.sanitizedTitle || (job.title ? sanitizeFilename(job.title) : null),
    subtitles:
      job.state === 'ready'
        ? (job.subtitles || []).map(({ lang, label }) => ({ lang, label }))
        : [],
  });
});

// Step 2b: Retrieve extracted multi-language WebVTT subtitle tracks before download cleanup
app.get('/extract/subtitles/:jobId', requireApiKey, (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Extraction job not found or expired' });
  }
  if (job.state !== 'ready') {
    return res.status(409).json({
      error: job.error || `Job is not ready yet (state: ${job.state})`,
    });
  }

  return res.json({
    jobId: job.id,
    subtitles: (job.subtitles || []).map(({ lang, label, vtt }) => ({ lang, label, vtt })),
  });
});

function streamMediaWithRangeSupport(req, res, job, onDone) {
  let stat;
  try {
    stat = fs.statSync(job.filePath);
  } catch {
    onDone?.();
    if (!res.headersSent) {
      res.status(404).json({ error: 'Media file missing on disk' });
    }
    return;
  }

  const totalSize = stat.size;
  res.setHeader('Content-Type', job.isAudio ? 'audio/mpeg' : 'video/mp4');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('X-Sidecar-Cache', job.cacheHit ? 'HIT' : 'MISS');
  if (job.resolution) {
    res.setHeader('X-Media-Resolution', job.resolution);
  }
  if (job.title) {
    res.setHeader('X-Media-Title', encodeURIComponent(job.title));
  }
  res.setHeader(
    'Content-Disposition',
    buildContentDispositionHeader(
      job.title || job.sanitizedTitle,
      job.format,
      job.videoId || `Lecture ${job.id}`
    )
  );

  const rangeHeader = req.headers.range;
  let streamOpts = undefined;

  if (typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=')) {
    const parts = rangeHeader.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : totalSize - 1;

    if (
      Number.isNaN(start) ||
      Number.isNaN(end) ||
      start < 0 ||
      end >= totalSize ||
      start > end
    ) {
      res.status(416);
      res.setHeader('Content-Range', `bytes */${totalSize}`);
      onDone?.();
      res.end();
      return;
    }

    const chunkSize = end - start + 1;
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
    res.setHeader('Content-Length', String(chunkSize));
    streamOpts = { start, end };
  } else {
    res.status(200);
    res.setHeader('Content-Length', String(totalSize));
  }

  const stream = fs.createReadStream(job.filePath, streamOpts);
  const streamStartTs = Date.now();
  const streamTag = job.videoId || 'SYSTEM';
  let bytesSent = 0;
  let streamEndedLogged = false;
  const expectedStreamBytes = streamOpts ? streamOpts.end - streamOpts.start + 1 : totalSize;
  logOp(
    streamTag,
    'STREAM_START',
    `bytes=${expectedStreamBytes} | cache=${job.cacheHit ? 'HIT' : 'MISS'}`
  );
  stream.on('data', (chunk) => {
    bytesSent += chunk.length;
  });
  stream.on('error', (err) => {
    console.error(`[Job ${job.id}] Stream error:`, err.message);
    if (!streamEndedLogged) {
      streamEndedLogged = true;
      logOp(
        streamTag,
        'STREAM_DROP',
        `sent=${(bytesSent / (1024 * 1024)).toFixed(1)}/${(expectedStreamBytes / (1024 * 1024)).toFixed(1)} MB | reason=${err.message}`
      );
    }
    onDone?.();
    if (!res.headersSent) res.status(500).json({ error: 'Failed to stream extracted file' });
  });
  res.on('finish', () => {
    if (!streamEndedLogged) {
      streamEndedLogged = true;
      const elapsedSec = ((Date.now() - streamStartTs) / 1000).toFixed(1);
      logOp(streamTag, 'STREAM_END', `${elapsedSec}s | status=complete | bytes=${bytesSent}`);
    }
    onDone?.();
  });
  res.on('close', () => {
    if (!streamEndedLogged && !res.writableEnded) {
      streamEndedLogged = true;
      logOp(
        streamTag,
        'STREAM_DROP',
        `sent=${(bytesSent / (1024 * 1024)).toFixed(1)}/${(expectedStreamBytes / (1024 * 1024)).toFixed(1)} MB | reason=client_closed`
      );
    }
    onDone?.();
  });
  stream.pipe(res);
}

// Step 3: Stream finished file with sanitized YouTube title, X-Sidecar-Cache, and HTTP Range support
app.get('/extract/download/:jobId', requireApiKey, (req, res) => {
  const jobId = req.params.jobId;
  const job = jobs.get(jobId);
  if (!job) {
    return res.status(404).json({ error: 'Extraction job not found or expired' });
  }
  if (job.state !== 'ready' || !job.filePath || !fs.existsSync(job.filePath)) {
    return res.status(409).json({
      error: job.error || `Job is not ready for download (state: ${job.state})`,
    });
  }

  const keepJobAlive = req.query.keep !== '0';
  job.downloading = true;
  let cleaned = false;
  const onDone = () => {
    if (cleaned) return;
    cleaned = true;
    job.downloading = false;
    if (keepJobAlive) {
      job.completedAt = Date.now();
      return;
    }
    // Clean only transient temp files; cached file in CACHE_DIR is retained!
    cleanupJobFiles(jobId);
    jobs.delete(jobId);
  };

  streamMediaWithRangeSupport(req, res, job, onDone);
});

// Client confirms the file was safely written to the device -> release job slot while retaining SSD cache!
app.delete('/extract/ack/:jobId', requireApiKey, (req, res) => {
  const jobId = req.params.jobId;
  const job = jobs.get(jobId);
  if (job) {
    clearTimeout(job.killTimer);
    jobs.delete(jobId);
  }
  // Only cleans WORK_DIR/STAGED_DIR temp files — cached media in SIDECAR_CACHE_DIR stays cached!
  cleanupJobFiles(jobId);
  return res.json({ ok: true, alreadyGone: !job });
});

// Graceful maintenance drain: refuse new extractions and wait (max 30s) for active file streams
app.post('/admin/drain', requireApiKey, async (req, res) => {
  draining = true;
  const deadline = Date.now() + 30_000;
  const activeStreams = () => [...jobs.values()].filter((j) => j.downloading).length;
  while (activeStreams() > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
  }
  console.log(`[Admin] Drain requested — active streams remaining: ${activeStreams()}`);
  return res.json({
    ok: true,
    draining: true,
    activeStreams: activeStreams(),
    activeJobs,
    stagedJobs: countStagedJobs(),
    safeToRestart: activeStreams() === 0,
  });
});

app.post('/admin/resume', requireApiKey, (req, res) => {
  draining = false;
  return res.json({ ok: true, draining: false });
});

// Optional: Cancel an in-progress extraction job cleanly
app.post('/extract/cancel/:jobId', requireApiKey, (req, res) => {
  const jobId = req.params.jobId;
  const job = jobs.get(jobId);
  if (!job) {
    return res.json({ ok: true, alreadyGone: true });
  }
  clearTimeout(job.killTimer);
  job.state = 'cancelled';
  job.phase = 'Cancelled';
  if (job.proc) {
    terminateProc(job.proc);
  }
  if (!job.jobReleased) {
    job.jobReleased = true;
    activeJobs = Math.max(0, activeJobs - 1);
  }
  cleanupJobFiles(jobId);
  jobs.delete(jobId);
  console.log(`[Job ${jobId}] Cancelled by client`);
  return res.json({ ok: true });
});

// Legacy blocking fallback POST /extract (fixed res.on('close') guard instead of req.on('close'))
app.post('/extract', requireApiKey, (req, res) => {
  const { url, title = '', format = 'mp4', quality = 'max' } = req.body || {};
  if (!isValidYouTubeUrl(url)) {
    return res.status(400).json({ error: 'Invalid YouTube URL' });
  }

  const cleanFormat = format === 'mp3' ? 'mp3' : 'mp4';
  const cleanQuality = normalizeQuality(quality);
  const cachedHit = lookupCacheEntry({
    videoId: extractYouTubeVideoId(url),
    format: cleanFormat,
    quality: cleanQuality,
    title,
  });
  if (!cachedHit) {
    const ip = getClientIp(req);
    if (!checkExtractRateLimit(ip)) {
      return res.status(429).json({ error: 'Extraction rate limit exceeded. Wait a few minutes.' });
    }
    if (activeJobs >= MAX_CONCURRENT_JOBS) {
      return res
        .status(503)
        .json({ error: 'Sidecar is busy with another extraction. Retry shortly.' });
    }
  }

  const job = cachedHit
    ? createCacheHitJob(cachedHit, { url })
    : startExtractionJob({ url, titleHint: String(title || ''), format: cleanFormat, quality: cleanQuality });
  let done = false;

  const pollTimer = setInterval(() => {
    if (done) return;
    if (job.state === 'error' || job.state === 'cancelled') {
      done = true;
      clearInterval(pollTimer);
      const errMsg = job.error || 'Extraction failed';
      cleanupJobFiles(job.id);
      jobs.delete(job.id);
      if (!res.headersSent) res.status(500).json({ error: errMsg });
      return;
    }
    if (job.state === 'ready' && job.filePath && fs.existsSync(job.filePath)) {
      done = true;
      clearInterval(pollTimer);
      job.downloading = true;
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        job.downloading = false;
        cleanupJobFiles(job.id);
        jobs.delete(job.id);
      };
      streamMediaWithRangeSupport(req, res, job, cleanup);
    }
  }, 500);

  // Only abort if the response socket closes before finishing (NOT req.on('close')!)
  res.on('close', () => {
    if (!res.writableEnded && !done) {
      done = true;
      clearInterval(pollTimer);
      clearTimeout(job.killTimer);
      job.state = 'cancelled';
      if (job.proc) terminateProc(job.proc);
      if (!job.jobReleased) {
        job.jobReleased = true;
        activeJobs = Math.max(0, activeJobs - 1);
      }
      cleanupJobFiles(job.id);
      jobs.delete(job.id);
    }
  });
});

// --- Phase 3: Async Kokoro-82M AI Dubbing Endpoints ---
app.post('/dub/start', requireApiKey, async (req, res) => {
  if (activeDubJobs >= 1) {
    return res
      .status(503)
      .json({ error: 'Another AI dubbing job is already running on the Home Sidecar. Retry shortly.' });
  }
  if (!isDubbingReady()) {
    return res
      .status(503)
      .json({ error: 'Kokoro-82M model files or dub_worker.py not found on Home Sidecar.' });
  }

  const {
    vtt: rawVtt = '',
    url = '',
    sourceLang: rawSourceLang = 'en',
    targetLang = 'es',
    voice = '',
    totalDurationSec = 0,
  } = req.body || {};

  let resolvedVtt = typeof rawVtt === 'string' ? rawVtt.trim() : '';
  let resolvedSourceLang = rawSourceLang;

  // Explicit on-demand dub request: if video was downloaded with single-language default (no VTT pre-fetched),
  // fetch captions ONLY now on explicit user dub request!
  if (!resolvedVtt && url && isValidYouTubeUrl(url)) {
    const tempFetchId = crypto.randomBytes(6).toString('hex');
    const fetched = await fetchSubtitlesForQueuedUrl(url, targetLang, tempFetchId);
    if (fetched?.vtt) {
      resolvedVtt = fetched.vtt;
      resolvedSourceLang = fetched.sourceLang || resolvedSourceLang;
    }
  }

  if (!resolvedVtt) {
    return res.status(400).json({
      error:
        'No captions (WebVTT) available for this lecture to synthesize an AI dub.',
    });
  }

  const job = startDubbingJob({
    vtt: resolvedVtt,
    sourceLang: resolvedSourceLang,
    targetLang,
    voice,
    totalDurationSec: Number(totalDurationSec) || 0,
  });

  return res.status(202).json({
    jobId: job.id,
    state: job.state,
    phase: job.phase,
    percent: job.percent,
  });
});

app.get('/dub/status/:jobId', requireApiKey, (req, res) => {
  const job = dubJobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Dubbing job not found or expired' });
  }

  return res.json({
    jobId: job.id,
    state: job.state,
    phase: job.phase,
    percent: job.percent,
    error: job.error,
    fileSize: job.fileSize,
    targetLang: job.targetLang,
    voice: job.voice,
  });
});

app.get('/dub/download/:jobId', requireApiKey, (req, res) => {
  const jobId = req.params.jobId;
  const job = dubJobs.get(jobId);
  if (!job) {
    return res.status(404).json({ error: 'Dubbing job not found or expired' });
  }
  if (job.state !== 'ready' || !job.filePath || !fs.existsSync(job.filePath)) {
    return res.status(409).json({
      error: job.error || `Dub job is not ready for download (state: ${job.state})`,
    });
  }

  job.downloading = true;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    job.downloading = false;
    cleanupDubJobFiles(jobId);
    dubJobs.delete(jobId);
  };

  res.setHeader('Content-Type', 'audio/mpeg');
  if (job.fileSize > 0) {
    res.setHeader('Content-Length', String(job.fileSize));
  }
  res.setHeader(
    'Content-Disposition',
    `inline; filename="dub-${jobId}-${job.targetLang}.mp3"`
  );

  const stream = fs.createReadStream(job.filePath);
  stream.on('error', (err) => {
    console.error(`[Dub ${jobId}] Stream error:`, err.message);
    cleanup();
    if (!res.headersSent) res.status(500).json({ error: 'Failed to stream dubbed MP3' });
  });
  res.on('finish', cleanup);
  res.on('close', cleanup);
  stream.pipe(res);
});

app.post('/dub/cancel/:jobId', requireApiKey, (req, res) => {
  const jobId = req.params.jobId;
  const job = dubJobs.get(jobId);
  if (!job) {
    return res.json({ ok: true, alreadyGone: true });
  }
  clearTimeout(job.killTimer);
  job.state = 'cancelled';
  job.phase = 'Cancelled';
  if (job.proc) terminateProc(job.proc);
  if (!job.jobReleased) {
    job.jobReleased = true;
    activeDubJobs = Math.max(0, activeDubJobs - 1);
  }
  cleanupDubJobFiles(jobId);
  dubJobs.delete(jobId);
  console.log(`[Dub ${jobId}] Cancelled by client`);
  return res.json({ ok: true });
});

// --- Phase 3: Persistent Background Language Queue & 60s Sequential Cron Worker ---
const DUB_QUEUE_FILE = path.join(__dirname, 'dubQueue.json');
const DUB_QUEUE_DIR = path.join(__dirname, 'dubs');
const DUB_QUEUE_RETENTION_MS = 7 * 24 * 60 * 60_000; // Keep completed background dubs for 7 days
let dubQueue = [];
let dubCronRunning = false;

function ensureDubQueueDir() {
  if (!fs.existsSync(DUB_QUEUE_DIR)) {
    fs.mkdirSync(DUB_QUEUE_DIR, { recursive: true });
  }
}

function loadDubQueueFromDisk() {
  try {
    ensureDubQueueDir();
    if (!fs.existsSync(DUB_QUEUE_FILE)) {
      dubQueue = [];
      return;
    }
    const raw = fs.readFileSync(DUB_QUEUE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      dubQueue = [];
      return;
    }
    // Reset any job interrupted mid-run when the PC/sidecar restarted back to 'queued'
    dubQueue = parsed.map((entry) =>
      entry && entry.state === 'running'
        ? { ...entry, state: 'queued', phase: 'Re-queued after sidecar restart', percent: 0 }
        : entry
    );
  } catch (err) {
    console.warn('[DubQueue] Could not read dubQueue.json, starting fresh:', err.message);
    dubQueue = [];
  }
}

function saveDubQueueToDisk() {
  try {
    ensureDubQueueDir();
    const tmpFile = `${DUB_QUEUE_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(dubQueue, null, 2), 'utf8');
    fs.renameSync(tmpFile, DUB_QUEUE_FILE);
  } catch (err) {
    console.error('[DubQueue] Failed to save dubQueue.json:', err.message);
  }
}

function sanitizeQueueEntryForClient(entry) {
  return {
    queueId: entry.queueId,
    videoId: entry.videoId,
    title: entry.title || null,
    url: entry.url || null,
    playlistId: entry.playlistId || null,
    sourceLang: entry.sourceLang || 'en',
    targetLang: entry.targetLang,
    targetLabel: entry.targetLabel || entry.targetLang,
    voice: entry.voice || '',
    dubId: entry.dubId || `dub:${entry.targetLang}:${entry.voice || 'default'}`,
    state: entry.state, // 'queued' | 'running' | 'ready' | 'error'
    phase: entry.phase || '',
    percent: entry.percent || 0,
    error: entry.error || null,
    sizeBytes: entry.sizeBytes || 0,
    r2Key: entry.r2Key || null,
    uploadedToR2: Boolean(entry.uploadedToR2),
    syncedToMongo: Boolean(entry.syncedToMongo),
    hasLocalMp3: Boolean(entry.outputMp3Path && fs.existsSync(entry.outputMp3Path)),
    createdAt: entry.createdAt,
    completedAt: entry.completedAt || null,
  };
}

function isAllowedApiBaseUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const u = new URL(rawUrl);
    if (u.protocol === 'https:' && EFFECTIVE_ORIGINS.includes(u.origin)) return true;
    if (
      u.protocol === 'http:' &&
      (u.hostname === 'localhost' || u.hostname === '127.0.0.1') &&
      EFFECTIVE_ORIGINS.includes(u.origin)
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isAllowedR2PresignedUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'https:' && u.hostname.endsWith('.r2.cloudflarestorage.com');
  } catch {
    return false;
  }
}

function fetchSubtitlesForQueuedUrl(url, targetLang, queueId) {
  return new Promise((resolve) => {
    if (!isValidYouTubeUrl(url)) return resolve(null);
    const tmpPrefix = path.join(os.tmpdir(), `studymedia-qsub-${queueId}`);
    const outTemplate = `${tmpPrefix}.%(ext)s`;
    const tgt = String(targetLang || 'es').toLowerCase().split('-')[0].replace(/[^a-z]/g, '') || 'es';
    const subLangs = `${tgt},${tgt}-orig,en,en-US,en-orig`;
    const args = [
      '--no-playlist',
      '--no-exec',
      '--skip-download',
      '--write-subs',
      '--write-auto-subs',
      '--sub-langs',
      subLangs,
      '--sub-format',
      'vtt/best',
      '-o',
      outTemplate,
      '--',
      url,
    ];
    const proc = spawn(YT_DLP_BIN, args, { windowsHide: true });
    const timer = setTimeout(() => terminateProc(proc), 90_000);

    proc.on('close', () => {
      clearTimeout(timer);
      const tmpDir = os.tmpdir();
      const basePrefix = `studymedia-qsub-${queueId}.`;
      let picked = null;
      try {
        const vtts = fs
          .readdirSync(tmpDir)
          .filter((f) => f.startsWith(basePrefix) && f.toLowerCase().endsWith('.vtt'));
        // Prefer targetLang if present, else English, else first VTT
        const matchingTgt = vtts.find((f) =>
          f.slice(basePrefix.length, -4).toLowerCase().startsWith(tgt)
        );
        const matchingEn = vtts.find((f) =>
          f.slice(basePrefix.length, -4).toLowerCase().startsWith('en')
        );
        const chosen = matchingTgt || matchingEn || vtts[0];
        if (chosen) {
          const langCode = chosen.slice(basePrefix.length, -4) || 'en';
          const vttText = fs.readFileSync(path.join(tmpDir, chosen), 'utf8');
          if (vttText && vttText.trim()) {
            picked = {
              vtt: vttText,
              sourceLang: matchingTgt ? tgt : langCode,
            };
          }
        }
        for (const f of vtts) {
          fs.unlink(path.join(tmpDir, f), () => {});
        }
      } catch {
        // ignore
      }
      resolve(picked);
    });
    proc.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

async function uploadAndSyncQueuedDub(entry, mp3Path, sizeBytes) {
  const mp3Buffer = fs.readFileSync(mp3Path);
  let uploadUrl = isAllowedR2PresignedUrl(entry.r2UploadUrl) ? entry.r2UploadUrl : '';
  let r2Key = entry.r2Key || null;
  const validApiBase = isAllowedApiBaseUrl(entry.apiBaseUrl)
    ? entry.apiBaseUrl.replace(/\/+$/, '')
    : '';
  const authToken = (entry.authToken || '').trim();

  let uploadedToR2 = false;
  let syncedToMongo = false;

  // 1) Try pre-provided R2 Presigned PUT URL first
  if (uploadUrl) {
    try {
      const putRes = await fetch(uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'audio/mpeg' },
        body: mp3Buffer,
      });
      if (putRes.ok) {
        uploadedToR2 = true;
      } else {
        uploadUrl = ''; // likely expired after 15m in queue -> try fresh presign via authToken below
      }
    } catch {
      uploadUrl = '';
    }
  }

  // 2) If not yet uploaded and we have valid API base + JWT token, request a fresh R2 Presigned PUT URL
  if (!uploadedToR2 && validApiBase && authToken) {
    try {
      const presignRes = await fetch(`${validApiBase}/api/r2/upload-url`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          type: 'dub',
          lang: entry.targetLang,
          fileName: `${entry.videoId || entry.queueId}-${entry.targetLang}.mp3`,
          contentType: 'audio/mpeg',
          sizeBytes,
        }),
      });
      if (presignRes.ok) {
        const data = await presignRes.json().catch(() => ({}));
        if (data?.uploadUrl && isAllowedR2PresignedUrl(data.uploadUrl) && data?.r2Key) {
          const putRes = await fetch(data.uploadUrl, {
            method: 'PUT',
            headers: { 'Content-Type': 'audio/mpeg' },
            body: mp3Buffer,
          });
          if (putRes.ok) {
            uploadedToR2 = true;
            r2Key = data.r2Key;
          }
        }
      }
    } catch (err) {
      console.warn(`[DubQueue ${entry.queueId}] R2 upload skipped:`, err.message);
    }
  }

  // 3) If uploaded to R2 and authenticated, sync dub metadata to MongoDB playlists so all devices see "Cloud Ready"
  if (uploadedToR2 && r2Key && validApiBase && authToken && entry.videoId) {
    try {
      const plRes = await fetch(`${validApiBase}/api/playlists`, {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (plRes.ok) {
        const plData = await plRes.json().catch(() => ({}));
        const ownedPlaylists = (plData?.playlists || []).filter((pl) => pl && pl.isOwner !== false);
        const dubMeta = {
          id: entry.dubId,
          lang: entry.targetLang,
          label: entry.targetLabel || entry.targetLang.toUpperCase(),
          voice: entry.voice || '',
          r2Key,
          sizeBytes,
          createdAt: new Date().toISOString(),
        };
        let touched = false;
        const updatedPlaylists = ownedPlaylists.map((pl) => {
          let plChanged = false;
          const nextItems = (pl.items || []).map((item) => {
            const idMatch = item.id === entry.videoId || item.videoId === entry.videoId;
            if (!idMatch) return item;
            plChanged = true;
            touched = true;
            const prevDubs = Array.isArray(item.dubs) ? item.dubs : [];
            return {
              ...item,
              dubs: [...prevDubs.filter((d) => d.id !== entry.dubId), dubMeta],
            };
          });
          return plChanged ? { ...pl, updatedAt: Date.now(), items: nextItems } : pl;
        });

        if (touched) {
          const syncRes = await fetch(`${validApiBase}/api/playlists/sync`, {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${authToken}`,
            },
            body: JSON.stringify({ playlists: updatedPlaylists }),
          });
          syncedToMongo = syncRes.ok;
        }
      }
    } catch (err) {
      console.warn(`[DubQueue ${entry.queueId}] MongoDB playlist sync skipped:`, err.message);
    }
  }

  return { uploadedToR2, r2Key: uploadedToR2 ? r2Key : null, syncedToMongo };
}

function pruneOldDubQueueEntries() {
  const now = Date.now();
  let changed = false;
  dubQueue = dubQueue.filter((entry) => {
    const isTerminal = entry.state === 'ready' || entry.state === 'error';
    const refTs = entry.completedAt || entry.createdAt || now;
    if (isTerminal && now - refTs > DUB_QUEUE_RETENTION_MS) {
      if (entry.vttPath) fs.unlink(entry.vttPath, () => {});
      if (entry.outputMp3Path) fs.unlink(entry.outputMp3Path, () => {});
      changed = true;
      return false;
    }
    return true;
  });
  if (changed) saveDubQueueToDisk();
}

async function processNextQueuedDub() {
  if (dubCronRunning || activeJobs > 0 || activeDubJobs > 0) return;
  if (!isDubbingReady()) return;

  pruneOldDubQueueEntries();
  const nextEntry = dubQueue.find((e) => e && e.state === 'queued');
  if (!nextEntry) return;

  dubCronRunning = true;
  activeDubJobs += 1;
  nextEntry.state = 'running';
  nextEntry.phase = 'Preparing captions...';
  nextEntry.percent = 2;
  nextEntry.error = null;
  saveDubQueueToDisk();

  const queueId = nextEntry.queueId;
  const payloadPath = path.join(os.tmpdir(), `studymedia-qdub-${queueId}.json`);
  ensureDubQueueDir();
  const outputMp3Path = path.join(DUB_QUEUE_DIR, `${queueId}.mp3`);

  try {
    let vttText = '';
    let sourceLang = nextEntry.sourceLang || 'en';
    if (nextEntry.vttPath && fs.existsSync(nextEntry.vttPath)) {
      vttText = fs.readFileSync(nextEntry.vttPath, 'utf8');
    } else if (nextEntry.url) {
      nextEntry.phase = 'Fetching YouTube captions...';
      const fetchedSub = await fetchSubtitlesForQueuedUrl(
        nextEntry.url,
        nextEntry.targetLang,
        queueId
      );
      if (fetchedSub?.vtt) {
        vttText = fetchedSub.vtt;
        sourceLang = fetchedSub.sourceLang || sourceLang;
      }
    }

    if (!vttText || !vttText.trim()) {
      throw new Error('No WebVTT captions available for background AI dubbing.');
    }

    fs.writeFileSync(
      payloadPath,
      JSON.stringify({
        vtt: vttText,
        sourceLang,
        targetLang: nextEntry.targetLang,
        voice: nextEntry.voice || '',
        totalDurationSec: Number(nextEntry.totalDurationSec) || 0,
        outputPath: outputMp3Path,
        modelDir: KOKORO_MODEL_DIR,
        ffmpegPath: FFMPEG_LOCATION,
      }),
      'utf8'
    );

    const workerPath = path.join(__dirname, 'dub_worker.py');
    const pythonBin = resolveDubPythonBin();
    console.log(
      `[DubQueue ${queueId}] Starting background dub for ${nextEntry.videoId} (${sourceLang} -> ${nextEntry.targetLang})`
    );

    await new Promise((resolve, reject) => {
      const stderrLines = [];
      const proc = spawn(pythonBin, [workerPath, payloadPath], {
        windowsHide: true,
        env: {
          ...process.env,
          KOKORO_MODEL_DIR,
          PYTHONIOENCODING: 'utf-8',
        },
      });

      const killTimer = setTimeout(() => {
        terminateProc(proc);
        reject(new Error(`Background dub timed out after ${Math.round(DUB_TIMEOUT_MS / 60_000)}m`));
      }, DUB_TIMEOUT_MS);

      attachLineReader(proc.stdout, (line) => {
        try {
          const msg = JSON.parse(String(line || '').trim());
          if (msg.phase) nextEntry.phase = String(msg.phase);
          if (typeof msg.percent === 'number' && Number.isFinite(msg.percent)) {
            nextEntry.percent = Math.min(99, Math.max(0, Math.round(msg.percent)));
          }
        } catch {
          // ignore non-JSON
        }
      });

      attachLineReader(proc.stderr, (line) => {
        const t = String(line || '').trim();
        if (t) {
          stderrLines.push(t);
          if (stderrLines.length > 25) stderrLines.shift();
        }
      });

      proc.on('error', (err) => {
        clearTimeout(killTimer);
        reject(new Error(`Failed to launch dub_worker.py: ${err.message}`));
      });

      proc.on('close', (code) => {
        clearTimeout(killTimer);
        fs.unlink(payloadPath, () => {});
        let size = 0;
        if (code === 0 && fs.existsSync(outputMp3Path)) {
          try {
            size = fs.statSync(outputMp3Path).size;
          } catch {
            size = 0;
          }
        }
        if (code !== 0 || size <= 0) {
          const explicit = stderrLines.find((l) => l.startsWith('DUB_ERROR:'));
          const detail = explicit
            ? explicit.replace(/^DUB_ERROR:\s*/, '').trim()
            : stderrLines.slice(-3).join(' | ') || `Dub worker exited with code ${code}`;
          return reject(new Error(detail));
        }
        resolve(size);
      });
    });

    const sizeBytes = fs.statSync(outputMp3Path).size;
    nextEntry.outputMp3Path = outputMp3Path;
    nextEntry.sizeBytes = sizeBytes;
    nextEntry.phase = 'Uploading to Cloud Vault...';
    nextEntry.percent = 98;

    const cloudRes = await uploadAndSyncQueuedDub(nextEntry, outputMp3Path, sizeBytes);
    nextEntry.uploadedToR2 = cloudRes.uploadedToR2;
    nextEntry.syncedToMongo = cloudRes.syncedToMongo;
    if (cloudRes.r2Key) nextEntry.r2Key = cloudRes.r2Key;

    // Scrub transient credentials & input VTT file once completed
    nextEntry.authToken = '';
    nextEntry.r2UploadUrl = '';
    if (nextEntry.vttPath) {
      fs.unlink(nextEntry.vttPath, () => {});
      nextEntry.vttPath = null;
    }

    nextEntry.state = 'ready';
    nextEntry.percent = 100;
    nextEntry.phase = cloudRes.uploadedToR2 ? 'Ready (Cloud Vault + Local)' : 'Ready';
    nextEntry.completedAt = Date.now();
    saveDubQueueToDisk();
    console.log(
      `[DubQueue ${queueId}] Completed (${(sizeBytes / (1024 * 1024)).toFixed(2)} MB, R2=${
        cloudRes.uploadedToR2
      })`
    );
  } catch (err) {
    fs.unlink(payloadPath, () => {});
    if (fs.existsSync(outputMp3Path)) fs.unlink(outputMp3Path, () => {});
    nextEntry.authToken = '';
    nextEntry.r2UploadUrl = '';
    if (nextEntry.vttPath) {
      fs.unlink(nextEntry.vttPath, () => {});
      nextEntry.vttPath = null;
    }
    nextEntry.state = 'error';
    nextEntry.phase = 'Failed';
    nextEntry.error = String(err?.message || 'Background dub failed').slice(0, 420);
    nextEntry.completedAt = Date.now();
    saveDubQueueToDisk();
    console.error(`[DubQueue ${queueId}] Failed:`, nextEntry.error);
  } finally {
    activeDubJobs = Math.max(0, activeDubJobs - 1);
    dubCronRunning = false;
    // If more queued items remain and sidecar is still idle, schedule next item after 5s breather
    if (dubQueue.some((e) => e && e.state === 'queued')) {
      setTimeout(() => {
        processNextQueuedDub().catch(() => {});
      }, 5000).unref();
    }
  }
}

loadDubQueueFromDisk();

// Background cron checks every 60 seconds when idle
setInterval(() => {
  processNextQueuedDub().catch(() => {});
}, 60_000).unref();

// Resume any pending queued dubs 10s after sidecar startup
setTimeout(() => {
  processNextQueuedDub().catch(() => {});
}, 10_000).unref();

app.post('/dub/queue', requireApiKey, (req, res) => {
  if (!isDubbingReady()) {
    return res
      .status(503)
      .json({ error: 'Kokoro-82M model files or dub_worker.py not found on Home Sidecar.' });
  }

  const {
    videoId = '',
    title = '',
    url = '',
    playlistId = '',
    sourceLang = 'en',
    targetLang = 'es',
    targetLabel = '',
    voice = '',
    totalDurationSec = 0,
    vtt = '',
    r2UploadUrl = '',
    r2Key = '',
    apiBaseUrl = '',
    authToken = '',
  } = req.body || {};

  const cleanVideoId = String(videoId || '').trim();
  const cleanTargetLang =
    String(targetLang || 'es')
      .toLowerCase()
      .trim()
      .split('-')[0] || 'es';
  const cleanVoice = String(voice || '').trim();

  if (!cleanVideoId) {
    return res.status(400).json({ error: 'videoId is required to enqueue a background dub.' });
  }
  if ((!vtt || !String(vtt).trim()) && !isValidYouTubeUrl(url)) {
    return res
      .status(400)
      .json({ error: 'Either WebVTT captions (vtt) or a valid YouTube url is required.' });
  }

  // Deduplicate active queued/running job for the exact same videoId + targetLang + voice
  const existing = dubQueue.find(
    (e) =>
      e &&
      (e.state === 'queued' || e.state === 'running') &&
      e.videoId === cleanVideoId &&
      e.targetLang === cleanTargetLang &&
      (e.voice || '') === cleanVoice
  );
  if (existing) {
    const position =
      dubQueue.filter((e) => e.state === 'queued' || e.state === 'running').indexOf(existing) + 1;
    return res.status(200).json({
      queueId: existing.queueId,
      deduplicated: true,
      position,
      item: sanitizeQueueEntryForClient(existing),
    });
  }

  const queueId = crypto.randomBytes(8).toString('hex');
  ensureDubQueueDir();
  let vttPath = null;
  if (vtt && typeof vtt === 'string' && vtt.trim()) {
    vttPath = path.join(DUB_QUEUE_DIR, `${queueId}.vtt`);
    fs.writeFileSync(vttPath, vtt, 'utf8');
  }

  const dubId = `dub:${cleanTargetLang}:${cleanVoice || 'default'}`;
  const entry = {
    queueId,
    videoId: cleanVideoId,
    title: String(title || '').slice(0, 200),
    url: isValidYouTubeUrl(url) ? url : '',
    playlistId: String(playlistId || '').slice(0, 120),
    sourceLang: String(sourceLang || 'en').trim(),
    targetLang: cleanTargetLang,
    targetLabel: String(targetLabel || cleanTargetLang.toUpperCase()).slice(0, 60),
    voice: cleanVoice,
    dubId,
    totalDurationSec: Number(totalDurationSec) || 0,
    vttPath,
    r2UploadUrl: isAllowedR2PresignedUrl(r2UploadUrl) ? r2UploadUrl : '',
    r2Key: String(r2Key || '').slice(0, 300) || null,
    apiBaseUrl: isAllowedApiBaseUrl(apiBaseUrl) ? apiBaseUrl : '',
    authToken: String(authToken || '').trim(),
    state: 'queued',
    phase: 'Queued for background dub',
    percent: 0,
    error: null,
    outputMp3Path: null,
    sizeBytes: 0,
    uploadedToR2: false,
    syncedToMongo: false,
    createdAt: Date.now(),
    completedAt: null,
  };

  dubQueue.push(entry);
  saveDubQueueToDisk();

  const position = dubQueue.filter((e) => e.state === 'queued' || e.state === 'running').length;
  console.log(
    `[DubQueue ${queueId}] Enqueued ${cleanVideoId} -> ${cleanTargetLang} (${cleanVoice || 'default'}), position #${position}`
  );

  // Kick idle worker gently after 3s if nothing else is running
  setTimeout(() => {
    processNextQueuedDub().catch(() => {});
  }, 3000).unref();

  return res.status(202).json({
    queueId,
    state: 'queued',
    position,
    item: sanitizeQueueEntryForClient(entry),
  });
});

app.get('/dub/queue/status', requireApiKey, (req, res) => {
  const filterVideoId = String(req.query.videoId || '').trim();
  const filtered = filterVideoId
    ? dubQueue.filter((e) => e && e.videoId === filterVideoId)
    : dubQueue;
  return res.json({
    cronRunning: dubCronRunning,
    pendingCount: dubQueue.filter((e) => e && (e.state === 'queued' || e.state === 'running'))
      .length,
    items: filtered.map(sanitizeQueueEntryForClient),
  });
});

app.get('/dub/queue/download/:queueId', requireApiKey, (req, res) => {
  const entry = dubQueue.find((e) => e && e.queueId === req.params.queueId);
  if (!entry) {
    return res.status(404).json({ error: 'Queued dub entry not found' });
  }
  if (entry.state !== 'ready' || !entry.outputMp3Path || !fs.existsSync(entry.outputMp3Path)) {
    return res.status(409).json({
      error: entry.error || `Queued dub is not ready yet (state: ${entry.state})`,
    });
  }

  res.setHeader('Content-Type', 'audio/mpeg');
  if (entry.sizeBytes > 0) {
    res.setHeader('Content-Length', String(entry.sizeBytes));
  }
  res.setHeader(
    'Content-Disposition',
    `inline; filename="dub-${entry.queueId}-${entry.targetLang}.mp3"`
  );

  const stream = fs.createReadStream(entry.outputMp3Path);
  stream.on('error', () => {
    if (!res.headersSent) res.status(500).json({ error: 'Failed to stream queued dub MP3' });
  });
  stream.pipe(res);
});

// =========================================================================
// Admin-Only Sidecar SSD Library Management API (x-sidecar-admin-key)
// =========================================================================

app.get('/api/cache', requireAdminKey, (req, res) => {
  let pruned = false;
  let totalBytes = 0;
  const items = [];

  for (const [key, entry] of Object.entries(cacheIndex)) {
    if (!entry || !entry.filePath || !fs.existsSync(entry.filePath)) {
      delete cacheIndex[key];
      pruned = true;
      continue;
    }
    let statSize = Number(entry.fileSize) || 0;
    try {
      statSize = fs.statSync(entry.filePath).size;
    } catch {
      delete cacheIndex[key];
      pruned = true;
      continue;
    }
    totalBytes += statSize;
    items.push({
      key,
      videoId: entry.videoId,
      title: entry.title || entry.sanitizedTitle || entry.videoId,
      sanitizedTitle: entry.sanitizedTitle || sanitizeFilename(entry.title || entry.videoId),
      format: entry.format || 'mp4',
      quality: entry.quality || 'max',
      fileName: path.basename(entry.filePath),
      fileSize: statSize,
      createdAt: Number(entry.createdAt) || 0,
      lastAccessedAt: Number(entry.lastAccessedAt) || 0,
    });
  }

  if (pruned) saveCacheIndex();
  items.sort((a, b) => (b.lastAccessedAt || 0) - (a.lastAccessedAt || 0));

  return res.json({
    totalBytes,
    maxBytes: SIDECAR_CACHE_MAX_BYTES,
    maxGb: SIDECAR_CACHE_MAX_GB,
    count: items.length,
    items,
  });
});

app.delete('/api/cache/:key', requireAdminKey, (req, res) => {
  const key = decodeURIComponent(req.params.key || '').trim();
  const entry = cacheIndex[key];
  if (!entry) {
    return res.status(404).json({ error: 'Cache entry not found.' });
  }
  if (entry.filePath) {
    try {
      fs.unlinkSync(entry.filePath);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        console.warn(`[Cache] Could not delete ${entry.filePath}: ${err.message}`);
      }
    }
  }
  delete cacheIndex[key];
  saveCacheIndex();
  return res.json({ ok: true, deletedKey: key });
});

app.patch('/api/cache/:key', requireAdminKey, (req, res) => {
  const key = decodeURIComponent(req.params.key || '').trim();
  const entry = cacheIndex[key];
  if (!entry) {
    return res.status(404).json({ error: 'Cache entry not found.' });
  }
  const rawTitle = String(req.body?.title || '').trim();
  if (!rawTitle) {
    return res.status(400).json({ error: 'Title is required.' });
  }
  const nextSanitized = sanitizeFilename(rawTitle, entry.videoId || 'StudyMedia Lecture');
  const ext = entry.format === 'mp3' ? 'mp3' : 'mp4';
  const nextFileName = `${entry.videoId}_${ext}_${entry.quality || 'max'}_${nextSanitized}.${ext}`;
  const nextFilePath = path.join(CACHE_DIR, nextFileName);

  if (entry.filePath && entry.filePath !== nextFilePath && fs.existsSync(entry.filePath)) {
    try {
      fs.renameSync(entry.filePath, nextFilePath);
    } catch (err) {
      return res.status(500).json({ error: `Failed to rename cached file: ${err.message}` });
    }
  }

  entry.title = rawTitle;
  entry.sanitizedTitle = nextSanitized;
  entry.filePath = nextFilePath;
  entry.fileName = nextFileName;
  entry.lastAccessedAt = Date.now();
  cacheIndex[key] = entry;
  saveCacheIndex();

  return res.json({
    ok: true,
    item: {
      key,
      videoId: entry.videoId,
      title: entry.title,
      sanitizedTitle: entry.sanitizedTitle,
      format: entry.format,
      quality: entry.quality,
      fileName: entry.fileName,
      fileSize: entry.fileSize,
      createdAt: entry.createdAt,
      lastAccessedAt: entry.lastAccessedAt,
    },
  });
});

// =========================================================================
// Structured Operation Log Endpoints (`operationlog.txt`)
// =========================================================================

// Lightweight fire-and-forget endpoint for client (tablet/phone) lifecycle events
app.post('/api/logs/client', requireApiKey, (req, res) => {
  const { videoId = 'SYSTEM', stage = 'CLIENT_EVENT', details = '' } = req.body || {};
  const allowedStage = String(stage || 'CLIENT_EVENT')
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, '')
    .slice(0, 24);
  logOp(videoId, allowedStage || 'CLIENT_EVENT', String(details || '').slice(0, 260));
  return res.json({ ok: true });
});

app.get('/api/logs', requireAdminKey, (req, res) => {
  const lines = Number(req.query.lines) || 200;
  const videoId = String(req.query.videoId || '').trim();
  const result = readOpLogs({ lines, videoId });
  return res.json(result);
});

app.delete('/api/logs', requireAdminKey, (req, res) => {
  const ok = clearOpLogs();
  logOp('SYSTEM', 'LOGS_CLEARED', 'Admin cleared operationlog.txt');
  return res.json({ ok });
});

// Reject all unknown routes cleanly
app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

recoverStorageOnStartup();

app.listen(PORT, HOST, () => {
  console.log(`StudyMedia sidecar listening securely on http://${HOST}:${PORT}`);
  console.log(
    `Allowed CORS origins: ${EFFECTIVE_ORIGINS.join(', ')} | Max filesize: ${MAX_FILESIZE} | Timeout: ${Math.round(
      EXTRACT_TIMEOUT_MS / 1000
    )}s`
  );
  if (!API_KEY) {
    console.warn('WARNING: API_KEY is not set in .env — all requests will return 401 Unauthorized.');
  }
});
