import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.disable('x-powered-by');

const PORT = Number(process.env.PORT) || 4848;
const HOST = process.env.HOST || '127.0.0.1';
const API_KEY = (process.env.API_KEY || '').trim();
const YT_DLP_BIN = (process.env.YT_DLP_PATH || 'yt-dlp').trim();
const FFMPEG_LOCATION = (process.env.FFMPEG_PATH || '').trim();
const KOKORO_MODEL_DIR = (process.env.KOKORO_MODEL_DIR || path.join(__dirname, 'models')).trim();
const MAX_CONCURRENT_JOBS = Number(process.env.MAX_CONCURRENT_JOBS) || 2;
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

// Allow up to 4MB JSON payloads on /dub/start for 2-hour WebVTT transcripts; 16kb elsewhere
app.use((req, res, next) => {
  const limit = req.path === '/dub/start' ? '4mb' : '16kb';
  return express.json({ limit })(req, res, next);
});
app.use(
  cors({
    origin: (origin, cb) => {
      if (!origin || EFFECTIVE_ORIGINS.includes(origin)) return cb(null, true);
      return cb(new Error('CORS_BLOCKED'));
    },
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'x-api-key'],
    exposedHeaders: ['Content-Length', 'Content-Disposition', 'X-Media-Resolution', 'X-Media-Title'],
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

  const provided = (req.headers['x-api-key'] || '').toString().trim();
  if (!API_KEY || !provided || !safeKeyEquals(provided, API_KEY)) {
    recordAuthFailure(ip);
    return res.status(401).json({ error: 'Unauthorized' });
  }

  authFailMap.delete(ip);
  next();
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
  const tmpDir = os.tmpdir();
  const prefix = `studymedia-${jobId}`;
  fs.readdir(tmpDir, (err, files) => {
    if (err || !Array.isArray(files)) return;
    for (const file of files) {
      if (file.startsWith(prefix)) {
        fs.unlink(path.join(tmpDir, file), () => {});
      }
    }
  });
}

function findJobOutputFile(jobId, preferredExt) {
  const tmpDir = os.tmpdir();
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
  const tmpDir = os.tmpdir();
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

function buildYtDlpArgs(url, format, quality, outTemplate, includeSubtitles = true, titleFile = '') {
  const isAudio = format === 'mp3';
  const safeQuality = normalizeQuality(quality);

  const baseArgs = [
    '--newline',
    '--progress',
    '--no-playlist',
    '--no-exec',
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

  // Separate best video + native AAC (m4a) audio merged cleanly via ffmpeg for universal playback
  // (avoids silent Opus-in-MP4 on Android/Safari and guarantees crisp HD video + audio)
  const formatSelector =
    safeQuality === '720p'
      ? 'bv*[height<=720]+ba[ext=m4a]/bv*[height<=720]+ba/b[height<=720]'
      : safeQuality === '1080p'
      ? 'bv*[height<=1080]+ba[ext=m4a]/bv*[height<=1080]+ba/b[height<=1080]'
      : 'bv*+ba[ext=m4a]/bv*+ba/b';

  const subtitleArgs = includeSubtitles
    ? [
        '--write-subs',
        '--write-auto-subs',
        '--sub-langs',
        'en,en-US,en-GB,en-orig,es,es-419,es-ES,es-orig',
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

function startExtractionJob({ url, format, quality = 'max' }) {
  const isAudio = format === 'mp3';
  const ext = isAudio ? 'mp3' : 'mp4';
  const safeQuality = normalizeQuality(quality);
  const jobId = crypto.randomBytes(8).toString('hex');
  const outTemplate = path.join(os.tmpdir(), `studymedia-${jobId}.%(ext)s`);
  const titleFilePath = path.join(os.tmpdir(), `studymedia-${jobId}.title.txt`);

  const job = {
    id: jobId,
    url,
    format: ext,
    quality: safeQuality,
    isAudio,
    title: null,
    state: 'queued', // 'queued' | 'downloading' | 'merging' | 'ready' | 'error' | 'cancelled'
    percent: 0,
    phase: 'Starting yt-dlp...',
    speed: null,
    eta: null,
    error: null,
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
  };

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
    const args = buildYtDlpArgs(url, ext, safeQuality, outTemplate, includeSubtitles, titleFilePath);
    console.log(
      `[Job ${jobId}] Starting ${ext.toUpperCase()} (${isAudio ? 'audio-0' : safeQuality}${
        includeSubtitles && !isAudio ? ', subs' : ', no-subs'
      }) extraction: ${url}`
    );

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

        console.error(`[Job ${jobId}] Failed (code ${code}): ${detail}`);
        cleanupJobFiles(jobId);
        job.state = 'error';
        job.phase = 'Failed';
        job.error = detail.slice(0, 400);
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

      job.filePath = foundFile;
      job.fileSize = fileSize;
      job.title = extractedTitle;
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
        `[Job ${jobId}] Ready (${(fileSize / (1024 * 1024)).toFixed(1)} MB${
          mediaProbe.resolution ? `, ${mediaProbe.resolution}` : ''
        }, ${extractedSubtitles.length} caption track${
          extractedSubtitles.length === 1 ? '' : 's'
        }) -> ${path.basename(foundFile)}`
      );
    });
  };

  launchAttempt(!isAudio);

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
    if (isTerminal && now - refTime > JOB_TTL_MS) {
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
  res.json({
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

// Step 1: Start an async yt-dlp extraction job (returns HTTP 202 + { jobId } immediately)
app.post('/extract/start', requireApiKey, (req, res) => {
  const ip = getClientIp(req);
  if (!checkExtractRateLimit(ip)) {
    return res.status(429).json({ error: 'Extraction rate limit exceeded. Wait a few minutes.' });
  }

  if (activeJobs >= MAX_CONCURRENT_JOBS) {
    return res
      .status(503)
      .json({ error: 'Sidecar is busy with another extraction. Retry shortly.' });
  }

  const { url, format = 'mp4', quality = 'max' } = req.body || {};
  if (!isValidYouTubeUrl(url)) {
    return res.status(400).json({ error: 'Invalid YouTube URL' });
  }

  const cleanFormat = format === 'mp3' ? 'mp3' : 'mp4';
  const cleanQuality = normalizeQuality(quality);
  const job = startExtractionJob({ url, format: cleanFormat, quality: cleanQuality });

  return res.status(202).json({
    jobId: job.id,
    state: job.state,
    percent: job.percent,
    phase: job.phase,
    quality: job.quality,
  });
});

// Step 2: Poll real-time yt-dlp extraction progress
app.get('/extract/status/:jobId', requireApiKey, (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Extraction job not found or expired' });
  }

  return res.json({
    jobId: job.id,
    state: job.state,
    percent: job.percent,
    phase: job.phase,
    speed: job.speed,
    eta: job.eta,
    error: job.error,
    fileSize: job.fileSize,
    format: job.format,
    quality: job.quality,
    resolution: job.resolution || null,
    title: job.title || null,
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

// Step 3: Stream finished file with Content-Type + Content-Length, then clean up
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

  job.downloading = true;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    job.downloading = false;
    cleanupJobFiles(jobId);
    jobs.delete(jobId);
  };

  res.setHeader('Content-Type', job.isAudio ? 'audio/mpeg' : 'video/mp4');
  if (job.fileSize > 0) {
    res.setHeader('Content-Length', String(job.fileSize));
  }
  if (job.resolution) {
    res.setHeader('X-Media-Resolution', job.resolution);
  }
  if (job.title) {
    res.setHeader('X-Media-Title', encodeURIComponent(job.title));
  }
  const safeDownloadName = (job.title || `lecture-${jobId}`)
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || `lecture-${jobId}`;
  res.setHeader(
    'Content-Disposition',
    `inline; filename="${safeDownloadName.replace(/"/g, '')}.${job.format}"`
  );

  const stream = fs.createReadStream(job.filePath);
  stream.on('error', (err) => {
    console.error(`[Job ${jobId}] Stream error:`, err.message);
    cleanup();
    if (!res.headersSent) res.status(500).json({ error: 'Failed to stream extracted file' });
  });
  res.on('finish', cleanup);
  res.on('close', cleanup);
  stream.pipe(res);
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
  const ip = getClientIp(req);
  if (!checkExtractRateLimit(ip)) {
    return res.status(429).json({ error: 'Extraction rate limit exceeded. Wait a few minutes.' });
  }
  if (activeJobs >= MAX_CONCURRENT_JOBS) {
    return res
      .status(503)
      .json({ error: 'Sidecar is busy with another extraction. Retry shortly.' });
  }
  const { url, format = 'mp4' } = req.body || {};
  if (!isValidYouTubeUrl(url)) {
    return res.status(400).json({ error: 'Invalid YouTube URL' });
  }

  const job = startExtractionJob({ url, format: format === 'mp3' ? 'mp3' : 'mp4' });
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
      res.setHeader('Content-Type', job.isAudio ? 'audio/mpeg' : 'video/mp4');
      if (job.fileSize > 0) res.setHeader('Content-Length', String(job.fileSize));
      res.setHeader('Content-Disposition', `inline; filename="lecture-${job.id}.${job.format}"`);
      const stream = fs.createReadStream(job.filePath);
      stream.on('error', () => {
        cleanup();
        if (!res.headersSent) res.status(500).end();
      });
      res.on('finish', cleanup);
      res.on('close', cleanup);
      stream.pipe(res);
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
app.post('/dub/start', requireApiKey, (req, res) => {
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

  const { vtt, sourceLang = 'en', targetLang = 'es', voice = '', totalDurationSec = 0 } =
    req.body || {};

  if (!vtt || typeof vtt !== 'string' || !vtt.trim()) {
    return res.status(400).json({ error: 'Missing WebVTT captions (vtt) for AI dubbing.' });
  }

  const job = startDubbingJob({
    vtt,
    sourceLang,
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

// Reject all unknown routes cleanly
app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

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
