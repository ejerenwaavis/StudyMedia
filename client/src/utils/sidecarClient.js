/**
 * Client for the optional self-hosted StudyMedia Sidecar Server (yt-dlp + ffmpeg)
 * and configurable Tier 2 external downloader fallback.
 */

export const DEFAULT_FALLBACK_CONVERTER_URL = 'https://ytmp3.cc/';
export const SIDECAR_STORAGE_KEY = 'studymedia_sidecar_v1';
export const QUALITY_STORAGE_KEY = 'studymedia_video_quality_v1';
export const VIDEO_QUALITY_OPTIONS = [
  { id: 'max', label: 'Max HD' },
  { id: '1080p', label: '1080p' },
  { id: '720p', label: '720p' },
];

export const DUB_LANGUAGES = [
  { code: 'es', label: 'Spanish' },
  { code: 'en', label: 'English' },
  { code: 'fr', label: 'French' },
  { code: 'pt', label: 'Portuguese' },
];

export const DUB_VOICES_BY_LANG = {
  es: [
    { id: 'ef_dora', label: 'Dora (Female)' },
    { id: 'em_alex', label: 'Alex (Male)' },
  ],
  en: [
    { id: 'af_heart', label: 'Heart (US Female)' },
    { id: 'am_michael', label: 'Michael (US Male)' },
    { id: 'bf_emma', label: 'Emma (UK Female)' },
    { id: 'bm_george', label: 'George (UK Male)' },
  ],
  fr: [{ id: 'ff_siwis', label: 'Siwis (Female)' }],
  pt: [
    { id: 'pf_dora', label: 'Dora (Female)' },
    { id: 'pm_alex', label: 'Alex (Male)' },
  ],
};

export function normalizeVideoQuality(q) {
  const val = String(q || '').toLowerCase().trim();
  return val === '1080p' || val === '720p' || val === 'max' ? val : 'max';
}

export function loadPreferredQuality() {
  try {
    return normalizeVideoQuality(localStorage.getItem(QUALITY_STORAGE_KEY) || 'max');
  } catch {
    return 'max';
  }
}

export function savePreferredQuality(quality) {
  try {
    localStorage.setItem(QUALITY_STORAGE_KEY, normalizeVideoQuality(quality));
  } catch {
    // ignore storage quota errors
  }
}

function normalizeBaseUrl(url) {
  if (!url || typeof url !== 'string') return '';
  return url.trim().replace(/\/+$/, '');
}

/**
 * Load persisted sidecar & fallback converter config from localStorage.
 */
export function loadSidecarConfig() {
  try {
    const raw = localStorage.getItem(SIDECAR_STORAGE_KEY);
    if (!raw) {
      return {
        sidecarUrl: '',
        sidecarApiKey: '',
        sidecarAdminKey: '',
        fallbackConverterUrl: DEFAULT_FALLBACK_CONVERTER_URL,
      };
    }
    const parsed = JSON.parse(raw);
    return {
      sidecarUrl: parsed?.sidecarUrl ?? parsed?.url ?? '',
      sidecarApiKey: parsed?.sidecarApiKey ?? parsed?.apiKey ?? '',
      sidecarAdminKey: parsed?.sidecarAdminKey ?? parsed?.adminKey ?? '',
      fallbackConverterUrl:
        parsed?.fallbackConverterUrl?.trim() || DEFAULT_FALLBACK_CONVERTER_URL,
    };
  } catch {
    return {
      sidecarUrl: '',
      sidecarApiKey: '',
      sidecarAdminKey: '',
      fallbackConverterUrl: DEFAULT_FALLBACK_CONVERTER_URL,
    };
  }
}

/**
 * Persist sidecar & fallback converter config to localStorage.
 */
export function saveSidecarConfig({
  sidecarUrl,
  sidecarApiKey,
  sidecarAdminKey,
  fallbackConverterUrl,
}) {
  try {
    localStorage.setItem(
      SIDECAR_STORAGE_KEY,
      JSON.stringify({
        sidecarUrl: (sidecarUrl || '').trim(),
        sidecarApiKey: (sidecarApiKey || '').trim(),
        sidecarAdminKey: (sidecarAdminKey || '').trim(),
        fallbackConverterUrl:
          (fallbackConverterUrl || '').trim() || DEFAULT_FALLBACK_CONVERTER_URL,
      })
    );
  } catch {
    // ignore storage quota errors
  }
}

/**
 * Resolve fallback converter URL, substituting optional {url} or {id} template tokens.
 */
export function buildConverterUrl(templateUrl, videoUrl = '', videoId = '') {
  const base = (templateUrl || '').trim() || DEFAULT_FALLBACK_CONVERTER_URL;
  let resolved = base;
  if (resolved.includes('{url}')) {
    resolved = resolved.replace(/\{url\}/g, encodeURIComponent(videoUrl || ''));
  }
  if (resolved.includes('{id}')) {
    resolved = resolved.replace(/\{id\}/g, encodeURIComponent(videoId || ''));
  }
  return resolved;
}

function buildAuthHeaders(apiKey, extra = {}) {
  const saved = !apiKey ? loadSidecarConfig().sidecarApiKey : apiKey;
  const trimmedKey = (saved || '').trim();
  const headers = { ...extra };
  if (trimmedKey) {
    headers['x-api-key'] = trimmedKey;
  }
  return headers;
}

/**
 * Tier 1 Health Check with 3500ms AbortController timeout (accommodates Tailscale DERP/WireGuard
 * first-packet wakeup over mobile networks without hanging the UI when asleep/offline).
 */
export async function checkSidecarHealth(sidecarUrl, apiKey, timeoutMs = 3500) {
  const stored = loadSidecarConfig();
  const cleanUrl = normalizeBaseUrl(sidecarUrl !== undefined ? sidecarUrl : stored.sidecarUrl);
  const resolvedKey = (apiKey !== undefined ? apiKey : stored.sidecarApiKey || '').trim();

  if (!cleanUrl) {
    return { ok: false, status: 'unconfigured', error: 'Sidecar URL is not configured' };
  }
  if (!resolvedKey) {
    return { ok: false, status: 'unauthorized', error: 'API key is required' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${cleanUrl}/health`, {
      method: 'GET',
      headers: buildAuthHeaders(resolvedKey),
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (res.status === 401 || res.status === 403) {
      return { ok: false, status: 'unauthorized', error: 'Invalid API key (401 Unauthorized)' };
    }
    if (!res.ok) {
      return { ok: false, status: 'offline', error: `Sidecar responded with HTTP ${res.status}` };
    }
    const data = await res.json().catch(() => ({}));
    if (data?.status === 'ok' && data?.draining) {
      return {
        ok: false,
        status: 'draining',
        draining: true,
        error: 'Home Sidecar is restarting for maintenance',
        data,
      };
    }
    if (data?.status === 'ok') {
      return { ok: true, status: 'online', data };
    }
    return { ok: false, status: 'offline', error: 'Unexpected health response' };
  } catch (err) {
    clearTimeout(timer);
    if (err.name === 'AbortError') {
      return {
        ok: false,
        status: 'offline',
        error: `Home Sidecar offline (timed out after ${timeoutMs}ms)`,
      };
    }
    return {
      ok: false,
      status: 'offline',
      error: err.message || 'Home Sidecar unreachable',
    };
  }
}

function sleepWithAbort(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('Extraction cancelled');
      err.name = 'AbortError';
      return reject(err);
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error('Extraction cancelled');
      err.name = 'AbortError';
      reject(err);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function readErrorMessage(res, fallback) {
  try {
    const errData = await res.json();
    if (errData?.error) return errData.error;
  } catch {
    // ignore non-JSON error
  }
  return fallback;
}

/**
 * Request async media extraction (MP4 or MP3) from the sidecar server:
 * 1) POST /extract/start -> { jobId } (HTTP 202)
 * 2) Poll GET /extract/status/:jobId every 1000ms for live yt-dlp progress
 * 3) Stream GET /extract/download/:jobId into a Blob with live transfer progress
 */
/**
 * Lane 1 (Producer): Start an async extraction job on the Home Sidecar and poll live yt-dlp progress
 * until state === 'ready'. The finished file stays staged on the PC (sidecar/staged/) until the client
 * transfers it (Lane 2) and acknowledges via DELETE /extract/ack/:jobId.
 */
export async function waitForSidecarJob({
  baseUrl,
  apiKey,
  adminKey = '',
  url,
  title = '',
  format = 'mp4',
  quality = 'max',
  includeDubs = false,
  dubLanguage = '',
  force = false,
  signal,
  onProgress,
}) {
  const stored = loadSidecarConfig();
  const cleanUrl = normalizeBaseUrl(baseUrl !== undefined ? baseUrl : stored.sidecarUrl);
  const resolvedKey = (apiKey !== undefined ? apiKey : stored.sidecarApiKey || '').trim();
  const resolvedAdminKey = (adminKey || stored.sidecarAdminKey || resolvedKey || '').trim();
  const resolvedQuality = normalizeVideoQuality(quality);

  if (!cleanUrl || !resolvedKey) {
    throw new Error('Home Sidecar URL and API key must be configured in Settings.');
  }

  onProgress?.({
    phase: force ? 'Force re-downloading (fresh merge)...' : 'Checking Sidecar library...',
    state: 'queued',
    percent: 0,
    pct: null,
    speed: null,
    eta: null,
    receivedBytes: 0,
    totalBytes: 0,
  });

  // Step 1: Start async extraction job (single-language default; checks PC SSD cache first unless force=true)
  let startRes;
  const startHeaders = buildAuthHeaders(resolvedKey, { 'Content-Type': 'application/json' });
  if (force && resolvedAdminKey) {
    startHeaders['x-sidecar-admin-key'] = resolvedAdminKey;
  }
  try {
    const startUrl = force ? `${cleanUrl}/extract/start?force=true` : `${cleanUrl}/extract/start`;
    startRes = await fetch(startUrl, {
      method: 'POST',
      headers: startHeaders,
      body: JSON.stringify({
        url,
        title: String(title || ''),
        format,
        quality: resolvedQuality,
        includeDubs: Boolean(includeDubs),
        dubLanguage: String(dubLanguage || ''),
        force: Boolean(force),
      }),
      signal,
    });
  } catch (netErr) {
    if (signal?.aborted || netErr?.name === 'AbortError') throw netErr;
    const err = new Error(netErr?.message || 'Unable to reach Home Sidecar.');
    err.isSidecarDisconnect = true;
    throw err;
  }

  if (startRes.status === 401 || startRes.status === 403) {
    const body = await startRes.json().catch(() => ({}));
    const err = new Error(body?.error || `Sidecar rejected request (HTTP ${startRes.status}). Check Settings.`);
    err.httpStatus = startRes.status;
    err.isSidecarHttpError = true;
    throw err;
  }

  if (!startRes.ok) {
    let errBody = null;
    try {
      errBody = await startRes.json();
    } catch {
      // ignore non-JSON error
    }
    const errMsg = errBody?.error || `Failed to start extraction (HTTP ${startRes.status})`;
    const err = new Error(errMsg);
    if (errBody?.code) err.code = errBody.code;
    if (startRes.status === 429 || errBody?.code === 'YOUTUBE_RATE_LIMIT') {
      const headerRetry = Number(startRes.headers.get('retry-after'));
      const retryAfterSec =
        Number(errBody?.retryAfterSec) > 0
          ? Number(errBody.retryAfterSec)
          : headerRetry > 0
          ? headerRetry
          : 600;
      err.isRateLimit429 = true;
      err.code = 'YOUTUBE_RATE_LIMIT';
      err.retryAfterSec = retryAfterSec;
    }
    if (errBody?.code === 'SIDE_CAR_DRAINING') {
      err.isDraining = true;
      err.isSidecarDisconnect = true;
    }
    if (errBody?.code === 'STAGING_FULL') {
      err.isStagingFull = true;
    }
    err.httpStatus = startRes.status;
    if (!err.isDraining) {
      err.isSidecarHttpError = true;
    }
    throw err;
  }

  const startData = await startRes.json().catch(() => ({}));
  const jobId = startData?.jobId;
  if (!jobId) {
    throw new Error('Sidecar did not return a jobId. Restart your local sidecar.');
  }

  const cancelJobBestEffort = () => {
    fetch(`${cleanUrl}/extract/cancel/${encodeURIComponent(jobId)}`, {
      method: 'POST',
      headers: buildAuthHeaders(resolvedKey),
      keepalive: true,
    }).catch(() => {});
  };

  // Step 2: Poll job status every 1000ms until 'ready' or 'error' (fast-path 50ms on SSD cache hit!)
  let transientFailures = 0;
  let readyFileSize = 0;
  let readyResolution = null;
  let readyTitle = startData?.title || null;
  let readySanitizedTitle = startData?.sanitizedTitle || null;
  let cacheHit = Boolean(startData?.cacheHit);
  let hasReadySubtitles = false;
  let readySubtitleMeta = [];
  let firstPoll = true;

  while (true) {
    try {
      await sleepWithAbort(firstPoll && cacheHit ? 50 : 1000, signal);
      firstPoll = false;
    } catch (err) {
      cancelJobBestEffort();
      throw err;
    }

    let statusRes;
    try {
      const pollController = new AbortController();
      const pollTimeout = setTimeout(() => pollController.abort(), 10_000);
      const onParentAbort = () => pollController.abort();
      signal?.addEventListener('abort', onParentAbort, { once: true });

      try {
        statusRes = await fetch(`${cleanUrl}/extract/status/${encodeURIComponent(jobId)}`, {
          method: 'GET',
          headers: buildAuthHeaders(resolvedKey),
          signal: pollController.signal,
        });
      } finally {
        clearTimeout(pollTimeout);
        signal?.removeEventListener('abort', onParentAbort);
      }
    } catch (err) {
      if (signal?.aborted) {
        cancelJobBestEffort();
        const abortErr = new Error('Extraction cancelled');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      transientFailures += 1;
      if (transientFailures >= 4) {
        const err = new Error('Lost connection to Home Sidecar while polling extraction status.');
        err.isSidecarDisconnect = true;
        throw err;
      }
      continue;
    }

    if (statusRes.status === 401 || statusRes.status === 403) {
      const err = new Error(`Sidecar rejected request (HTTP ${statusRes.status}). Check Settings.`);
      err.httpStatus = statusRes.status;
      err.isSidecarHttpError = true;
      throw err;
    }

    if (statusRes.status === 429) {
      const errBody = await statusRes.json().catch(() => ({}));
      const headerRetry = Number(statusRes.headers.get('retry-after'));
      const retryAfterSec =
        Number(errBody?.retryAfterSec) > 0
          ? Number(errBody.retryAfterSec)
          : headerRetry > 0
          ? headerRetry
          : 600;
      const err = new Error(errBody?.error || 'YouTube rate limit hit');
      err.isRateLimit429 = true;
      err.code = 'YOUTUBE_RATE_LIMIT';
      err.retryAfterSec = retryAfterSec;
      throw err;
    }

    if (statusRes.status === 404) {
      const err = new Error(
        'Extraction job expired or Home Sidecar restarted mid-download. Ready to resume.'
      );
      err.isSidecarDisconnect = true;
      throw err;
    }

    if (!statusRes.ok) {
      transientFailures += 1;
      if (transientFailures >= 4) {
        const err = new Error(
          await readErrorMessage(statusRes, `Sidecar status error (HTTP ${statusRes.status})`)
        );
        err.httpStatus = statusRes.status;
        err.isSidecarHttpError = true;
        throw err;
      }
      continue;
    }

    transientFailures = 0;
    const status = await statusRes.json().catch(() => ({}));

    if (status.state === 'error') {
      const rawErr = String(status.error || 'Sidecar extraction failed.');
      const is429 =
        Boolean(status.rateLimited) ||
        status.code === 'YOUTUBE_RATE_LIMIT' ||
        /\[RATE_LIMIT_429\]|HTTP Error 429|429:\s*Too Many Requests|too many requests|rate.?limit|not a bot/i.test(
          rawErr
        );
      const cleanErrMsg = rawErr.replace(/^\[RATE_LIMIT_429\]\s*/i, '').trim();
      const err = new Error(cleanErrMsg || 'Sidecar extraction failed.');
      if (is429) {
        err.isRateLimit429 = true;
        err.code = 'YOUTUBE_RATE_LIMIT';
        err.retryAfterSec = Number(status.retryAfterSec) > 0 ? Number(status.retryAfterSec) : 600;
      }
      throw err;
    }

    if (status.state === 'cancelled') {
      const abortErr = new Error('Extraction cancelled');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    const numericPct =
      typeof status.percent === 'number' && Number.isFinite(status.percent)
        ? Math.min(100, Math.max(0, status.percent))
        : null;

    onProgress?.({
      phase: status.phase || 'Extracting on Home Sidecar...',
      state: status.state || 'downloading',
      percent: numericPct,
      pct: numericPct != null ? Math.round(numericPct) : null,
      speed: status.speed || null,
      eta: status.eta || null,
      receivedBytes: 0,
      totalBytes: status.fileSize || 0,
    });

    if (status.state === 'ready') {
      readyFileSize = status.fileSize || 0;
      readyResolution = status.resolution || null;
      readyTitle = status.title || readyTitle || null;
      readySanitizedTitle = status.sanitizedTitle || readySanitizedTitle || null;
      cacheHit = Boolean(status.cacheHit || cacheHit);
      hasReadySubtitles = Array.isArray(status.subtitles) && status.subtitles.length > 0;
      readySubtitleMeta = Array.isArray(status.subtitles) ? status.subtitles : [];
      break;
    }
  }

  return {
    cleanUrl,
    resolvedKey,
    jobId,
    readyFileSize,
    readyResolution,
    readyTitle,
    readySanitizedTitle,
    cacheHit,
    hasReadySubtitles,
    readySubtitleMeta,
  };
}

/**
 * Lane 2 helper: fetch the staged WebVTT caption tracks for a ready job.
 */
export async function fetchStagedSubtitles({ baseUrl, apiKey, jobId, signal }) {
  const stored = loadSidecarConfig();
  const cleanUrl = normalizeBaseUrl(baseUrl !== undefined ? baseUrl : stored.sidecarUrl);
  const resolvedKey = (apiKey !== undefined ? apiKey : stored.sidecarApiKey || '').trim();
  try {
    const subRes = await fetch(`${cleanUrl}/extract/subtitles/${encodeURIComponent(jobId)}`, {
      method: 'GET',
      headers: buildAuthHeaders(resolvedKey),
      signal,
    });
    if (subRes.ok) {
      const subData = await subRes.json().catch(() => ({}));
      if (Array.isArray(subData?.subtitles)) return subData.subtitles;
    }
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') throw err;
    // Never block video download if subtitle fetch fails
  }
  return [];
}

/**
 * Lane 2 helper: open the staged file stream (keep=1 -> file stays staged until acknowledged).
 * Returns { res, mimeType, totalBytes, title, resolution }.
 */
export async function openStagedDownload({ baseUrl, apiKey, jobId, format = 'mp4', signal }) {
  const stored = loadSidecarConfig();
  const cleanUrl = normalizeBaseUrl(baseUrl !== undefined ? baseUrl : stored.sidecarUrl);
  const resolvedKey = (apiKey !== undefined ? apiKey : stored.sidecarApiKey || '').trim();

  let dlRes;
  try {
    dlRes = await fetch(`${cleanUrl}/extract/download/${encodeURIComponent(jobId)}?keep=1`, {
      method: 'GET',
      headers: buildAuthHeaders(resolvedKey),
      signal,
    });
  } catch (netErr) {
    if (signal?.aborted || netErr?.name === 'AbortError') throw netErr;
    const err = new Error('Connection dropped while saving file from Home Sidecar.');
    err.isSidecarDisconnect = true;
    throw err;
  }

  if (dlRes.status === 401 || dlRes.status === 403) {
    const err = new Error('Sidecar rejected API key (401 Unauthorized). Check Settings.');
    err.isSidecarDisconnect = true;
    throw err;
  }
  if (!dlRes.ok) {
    const err = new Error(
      await readErrorMessage(dlRes, `Failed to download staged file (HTTP ${dlRes.status})`)
    );
    err.httpStatus = dlRes.status;
    err.isSidecarHttpError = true;
    if (dlRes.status === 404 || dlRes.status === 409) err.isStagedGone = true;
    throw err;
  }

  let title = null;
  const rawHeaderTitle = dlRes.headers.get('x-media-title');
  if (rawHeaderTitle) {
    try {
      title = decodeURIComponent(rawHeaderTitle).trim() || null;
    } catch {
      title = rawHeaderTitle.trim() || null;
    }
  }
  if (!title) {
    const cd = dlRes.headers.get('content-disposition') || '';
    const utf8Match = cd.match(/filename\*=UTF-8''([^;\s]+)/i);
    if (utf8Match?.[1]) {
      try {
        title = decodeURIComponent(utf8Match[1]).replace(/\.(mp4|mp3|m4a|webm)$/i, '').trim() || null;
      } catch {
        // ignore
      }
    }
    if (!title) {
      const asciiMatch = cd.match(/filename="([^"]+)"/i);
      if (asciiMatch?.[1]) {
        title = asciiMatch[1].replace(/\.(mp4|mp3|m4a|webm)$/i, '').trim() || null;
      }
    }
  }

  return {
    res: dlRes,
    mimeType: dlRes.headers.get('content-type') || (format === 'mp3' ? 'audio/mpeg' : 'video/mp4'),
    totalBytes: Number(dlRes.headers.get('content-length')) || 0,
    title,
    resolution: dlRes.headers.get('x-media-resolution') || null,
    cacheStatus: dlRes.headers.get('x-sidecar-cache') || null,
  };
}

/**
 * Lane 2 helper: tell the sidecar the file is safely on the device so it can free PC disk space.
 */
export async function ackStagedJob({ baseUrl, apiKey, jobId }) {
  const stored = loadSidecarConfig();
  const cleanUrl = normalizeBaseUrl(baseUrl !== undefined ? baseUrl : stored.sidecarUrl);
  const resolvedKey = (apiKey !== undefined ? apiKey : stored.sidecarApiKey || '').trim();
  try {
    const res = await fetch(`${cleanUrl}/extract/ack/${encodeURIComponent(jobId)}`, {
      method: 'DELETE',
      headers: buildAuthHeaders(resolvedKey),
      keepalive: true,
    });
    return res.ok;
  } catch {
    return false; // sidecar's 60-minute TTL will clean up
  }
}

/**
 * Best-effort cancel/discard of a staged or running sidecar job.
 */
export function cancelSidecarJob({ baseUrl, apiKey, jobId }) {
  const stored = loadSidecarConfig();
  const cleanUrl = normalizeBaseUrl(baseUrl !== undefined ? baseUrl : stored.sidecarUrl);
  const resolvedKey = (apiKey !== undefined ? apiKey : stored.sidecarApiKey || '').trim();
  return fetch(`${cleanUrl}/extract/cancel/${encodeURIComponent(jobId)}`, {
    method: 'POST',
    headers: buildAuthHeaders(resolvedKey),
    keepalive: true,
  }).catch(() => {});
}

/**
 * Legacy single-shot extraction (fetch + save in one blocking call, file removed from the PC after stream).
 * The 2-lane UnifiedSidecarQueue uses waitForSidecarJob + openStagedDownload instead.
 */
export async function extractViaSidecar(opts) {
  const { format = 'mp4', signal, onProgress } = opts;
  const {
    cleanUrl,
    resolvedKey,
    jobId,
    readyFileSize,
    readyResolution,
    readyTitle,
    hasReadySubtitles,
  } = await waitForSidecarJob(opts);
  // Step 2b: Fetch extracted WebVTT caption tracks before /extract/download cleans up the job
  let subtitles = [];
  if (hasReadySubtitles && format !== 'mp3') {
    try {
      const subRes = await fetch(`${cleanUrl}/extract/subtitles/${encodeURIComponent(jobId)}`, {
        method: 'GET',
        headers: buildAuthHeaders(resolvedKey),
        signal,
      });
      if (subRes.ok) {
        const subData = await subRes.json().catch(() => ({}));
        if (Array.isArray(subData?.subtitles)) {
          subtitles = subData.subtitles;
        }
      }
    } catch {
      // Never block video download if subtitle fetch fails
    }
  }

  // Step 3: Stream finished file into Blob with live device-save progress
  onProgress?.({
    phase: 'Saving to device...',
    state: 'saving',
    percent: 0,
    pct: 0,
    speed: null,
    eta: null,
    receivedBytes: 0,
    totalBytes: readyFileSize,
  });

  let dlRes;
  try {
    dlRes = await fetch(`${cleanUrl}/extract/download/${encodeURIComponent(jobId)}?keep=0`, {
      method: 'GET',
      headers: buildAuthHeaders(resolvedKey),
      signal,
    });
  } catch (dlNetErr) {
    if (signal?.aborted || dlNetErr?.name === 'AbortError') throw dlNetErr;
    const err = new Error('Connection dropped while saving file from Home Sidecar.');
    err.isSidecarDisconnect = true;
    throw err;
  }

  if (dlRes.status === 401 || dlRes.status === 403) {
    const err = new Error('Sidecar rejected API key (401 Unauthorized). Check Settings.');
    err.isSidecarDisconnect = true;
    throw err;
  }

  if (!dlRes.ok) {
    const err = new Error(
      await readErrorMessage(dlRes, `Failed to download extracted file (HTTP ${dlRes.status})`)
    );
    if (dlRes.status >= 500 || dlRes.status === 404) err.isSidecarDisconnect = true;
    throw err;
  }

  const mimeType =
    dlRes.headers.get('content-type') || (format === 'mp3' ? 'audio/mpeg' : 'video/mp4');
  const totalBytes = Number(dlRes.headers.get('content-length')) || readyFileSize || 0;
  const ext = format === 'mp3' ? 'mp3' : 'mp4';

  let blob;
  if (dlRes.body && typeof dlRes.body.getReader === 'function') {
    const reader = dlRes.body.getReader();
    const chunks = [];
    let receivedBytes = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        receivedBytes += value.byteLength;
        const pct = totalBytes > 0 ? Math.min(100, Math.round((receivedBytes / totalBytes) * 100)) : null;
        onProgress?.({
          phase: 'Saving to device...',
          state: 'saving',
          percent: pct,
          pct,
          speed: null,
          eta: null,
          receivedBytes,
          totalBytes,
        });
      }
    }
    blob = new Blob(chunks, { type: mimeType });
  } else {
    blob = await dlRes.blob();
  }

  let headerTitle = null;
  const rawHeaderTitle = dlRes.headers.get('x-media-title');
  if (rawHeaderTitle) {
    try {
      headerTitle = decodeURIComponent(rawHeaderTitle).trim() || null;
    } catch {
      headerTitle = rawHeaderTitle.trim() || null;
    }
  }
  const resolvedTitle = headerTitle || readyTitle || null;
  const safeBaseName = resolvedTitle
    ? resolvedTitle
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120)
    : `studymedia-${Date.now()}`;

  return {
    blob,
    mimeType,
    sizeBytes: blob.size,
    title: resolvedTitle,
    fileName: `${safeBaseName || `studymedia-${Date.now()}`}.${ext}`,
    resolution: dlRes.headers.get('x-media-resolution') || readyResolution || null,
    subtitles,
  };
}

/**
 * Generate a timeline-aligned 128kbps MP3 AI dub via Kokoro-82M on the Home Sidecar:
 * 1) POST /dub/start -> { jobId } (HTTP 202)
 * 2) Poll GET /dub/status/:jobId every 1000ms for live synthesis progress
 * 3) Stream GET /dub/download/:jobId into an audio/mpeg Blob
 */
export async function generateDubViaSidecar({
  baseUrl,
  apiKey,
  vtt = '',
  url = '',
  sourceLang = 'en',
  targetLang = 'es',
  voice = '',
  totalDurationSec = 0,
  signal,
  onProgress,
}) {
  const stored = loadSidecarConfig();
  const cleanUrl = normalizeBaseUrl(baseUrl !== undefined ? baseUrl : stored.sidecarUrl);
  const resolvedKey = (apiKey !== undefined ? apiKey : stored.sidecarApiKey || '').trim();

  if (!cleanUrl || !resolvedKey) {
    throw new Error('Home Sidecar URL and API key must be configured in Settings.');
  }
  if ((!vtt || !vtt.trim()) && (!url || !url.trim())) {
    throw new Error('Captions (WebVTT) or a valid YouTube URL are required to generate an AI dub.');
  }

  onProgress?.({ state: 'queued', phase: 'Starting AI dubbing...', percent: 0 });

  const startRes = await fetch(`${cleanUrl}/dub/start`, {
    method: 'POST',
    headers: buildAuthHeaders(resolvedKey, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      vtt: vtt || '',
      url: url || '',
      sourceLang,
      targetLang,
      voice,
      totalDurationSec: Number(totalDurationSec) || 0,
    }),
    signal,
  });

  if (startRes.status === 401 || startRes.status === 403) {
    throw new Error('Sidecar rejected API key (401 Unauthorized). Check Settings.');
  }
  if (!startRes.ok) {
    throw new Error(
      await readErrorMessage(startRes, `Failed to start AI dubbing (HTTP ${startRes.status})`)
    );
  }

  const startData = await startRes.json().catch(() => ({}));
  const jobId = startData?.jobId;
  if (!jobId) {
    throw new Error('Sidecar did not return a dub jobId. Restart your local sidecar.');
  }

  const cancelDubBestEffort = () => {
    fetch(`${cleanUrl}/dub/cancel/${encodeURIComponent(jobId)}`, {
      method: 'POST',
      headers: buildAuthHeaders(resolvedKey),
      keepalive: true,
    }).catch(() => {});
  };

  let transientFailures = 0;

  while (true) {
    try {
      await sleepWithAbort(1000, signal);
    } catch (err) {
      cancelDubBestEffort();
      throw err;
    }

    let statusRes;
    try {
      const pollController = new AbortController();
      const pollTimeout = setTimeout(() => pollController.abort(), 10_000);
      const onParentAbort = () => pollController.abort();
      signal?.addEventListener('abort', onParentAbort, { once: true });
      try {
        statusRes = await fetch(`${cleanUrl}/dub/status/${encodeURIComponent(jobId)}`, {
          method: 'GET',
          headers: buildAuthHeaders(resolvedKey),
          signal: pollController.signal,
        });
      } finally {
        clearTimeout(pollTimeout);
        signal?.removeEventListener('abort', onParentAbort);
      }
    } catch {
      if (signal?.aborted) {
        cancelDubBestEffort();
        const abortErr = new Error('AI dubbing cancelled');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      transientFailures += 1;
      if (transientFailures >= 4) {
        throw new Error('Lost connection to Home Sidecar while generating AI dub.');
      }
      continue;
    }

    if (statusRes.status === 401 || statusRes.status === 403) {
      throw new Error('Sidecar rejected API key (401 Unauthorized).');
    }
    if (statusRes.status === 429) {
      const errBody = await statusRes.json().catch(() => ({}));
      const headerRetry = Number(statusRes.headers.get('retry-after'));
      const retryAfterSec =
        Number(errBody?.retryAfterSec) > 0
          ? Number(errBody.retryAfterSec)
          : headerRetry > 0
          ? headerRetry
          : 600;
      const err = new Error(errBody?.error || 'YouTube rate limit hit');
      err.isRateLimit429 = true;
      err.code = 'YOUTUBE_RATE_LIMIT';
      err.retryAfterSec = retryAfterSec;
      throw err;
    }

    if (statusRes.status === 404) {
      throw new Error('Dubbing job expired on Home Sidecar. Please retry.');
    }
    if (!statusRes.ok) {
      transientFailures += 1;
      if (transientFailures >= 4) {
        throw new Error(
          await readErrorMessage(statusRes, `Sidecar dub status error (HTTP ${statusRes.status})`)
        );
      }
      continue;
    }

    transientFailures = 0;
    const status = await statusRes.json().catch(() => ({}));

    if (status.state === 'error') {
      throw new Error(status.error || 'AI dubbing failed on Home Sidecar.');
    }
    if (status.state === 'cancelled') {
      const abortErr = new Error('AI dubbing cancelled');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    onProgress?.({
      state: status.state || 'running',
      phase: status.phase || 'Synthesizing...',
      percent: typeof status.percent === 'number' ? Math.round(status.percent) : 0,
    });

    if (status.state === 'ready') break;
  }

  onProgress?.({ state: 'downloading', phase: 'Downloading dubbed MP3...', percent: 96 });

  const dlRes = await fetch(`${cleanUrl}/dub/download/${encodeURIComponent(jobId)}`, {
    method: 'GET',
    headers: buildAuthHeaders(resolvedKey),
    signal,
  });

  if (!dlRes.ok) {
    throw new Error(
      await readErrorMessage(dlRes, `Failed to download dubbed MP3 (HTTP ${dlRes.status})`)
    );
  }

  const blob = await dlRes.blob();
  return {
    blob: new Blob([blob], { type: 'audio/mpeg' }),
    mimeType: 'audio/mpeg',
    sizeBytes: blob.size,
  };
}

/**
 * Enqueue a background AI dubbing job into the Home Sidecar's sequential cron worker (sidecar/dubQueue.json).
 */
export async function enqueueDubViaSidecar({
  baseUrl,
  apiKey,
  videoId,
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
}) {
  const stored = loadSidecarConfig();
  const cleanUrl = normalizeBaseUrl(baseUrl !== undefined ? baseUrl : stored.sidecarUrl);
  const resolvedKey = (apiKey !== undefined ? apiKey : stored.sidecarApiKey || '').trim();

  if (!cleanUrl || !resolvedKey) {
    throw new Error('Home Sidecar URL and API key must be configured in Settings.');
  }

  const res = await fetch(`${cleanUrl}/dub/queue`, {
    method: 'POST',
    headers: buildAuthHeaders(resolvedKey, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      videoId,
      title,
      url,
      playlistId,
      sourceLang,
      targetLang,
      targetLabel,
      voice,
      totalDurationSec: Number(totalDurationSec) || 0,
      vtt,
      r2UploadUrl,
      r2Key,
      apiBaseUrl,
      authToken,
    }),
  });

  if (res.status === 401 || res.status === 403) {
    throw new Error('Sidecar rejected API key (401 Unauthorized). Check Settings.');
  }
  if (!res.ok) {
    throw new Error(
      await readErrorMessage(res, `Failed to enqueue background dub (HTTP ${res.status})`)
    );
  }

  return res.json();
}

/**
 * Fetch status of background queued AI dubs from the Home Sidecar.
 */
export async function fetchDubQueueStatus({ baseUrl, apiKey, videoId = '' } = {}) {
  const stored = loadSidecarConfig();
  const cleanUrl = normalizeBaseUrl(baseUrl !== undefined ? baseUrl : stored.sidecarUrl);
  const resolvedKey = (apiKey !== undefined ? apiKey : stored.sidecarApiKey || '').trim();
  if (!cleanUrl || !resolvedKey) {
    return { cronRunning: false, pendingCount: 0, items: [] };
  }

  const qs = videoId ? `?videoId=${encodeURIComponent(videoId)}` : '';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(`${cleanUrl}/dub/queue/status${qs}`, {
      method: 'GET',
      headers: buildAuthHeaders(resolvedKey),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return { cronRunning: false, pendingCount: 0, items: [] };
    const data = await res.json().catch(() => ({}));
    return {
      cronRunning: Boolean(data?.cronRunning),
      pendingCount: Number(data?.pendingCount) || 0,
      items: Array.isArray(data?.items) ? data.items : [],
    };
  } catch {
    clearTimeout(timer);
    return { cronRunning: false, pendingCount: 0, items: [] };
  }
}

/**
 * Download a completed background-queued 128kbps MP3 dub from the Home Sidecar.
 */
export async function downloadQueuedDubViaSidecar({ baseUrl, apiKey, queueId }) {
  const stored = loadSidecarConfig();
  const cleanUrl = normalizeBaseUrl(baseUrl !== undefined ? baseUrl : stored.sidecarUrl);
  const resolvedKey = (apiKey !== undefined ? apiKey : stored.sidecarApiKey || '').trim();
  if (!cleanUrl || !resolvedKey) {
    throw new Error('Home Sidecar URL and API key must be configured in Settings.');
  }

  const res = await fetch(`${cleanUrl}/dub/queue/download/${encodeURIComponent(queueId)}`, {
    method: 'GET',
    headers: buildAuthHeaders(resolvedKey),
  });
  if (!res.ok) {
    throw new Error(
      await readErrorMessage(res, `Failed to download queued dub MP3 (HTTP ${res.status})`)
    );
  }
  const blob = await res.blob();
  return {
    blob: new Blob([blob], { type: 'audio/mpeg' }),
    sizeBytes: blob.size,
  };
}


// =========================================================================
// Admin-Only Sidecar SSD Library Client (x-sidecar-admin-key)
// =========================================================================

function resolveAdminHeaders(adminKey, apiKey, extra = {}) {
  const stored = loadSidecarConfig();
  const resolvedApi = (apiKey !== undefined ? apiKey : stored.sidecarApiKey || '').trim();
  const resolvedAdmin = (adminKey || stored.sidecarAdminKey || resolvedApi || '').trim();
  return buildAuthHeaders(resolvedApi, {
    'x-sidecar-admin-key': resolvedAdmin,
    ...extra,
  });
}

export async function fetchSidecarCacheLibrary({ baseUrl, apiKey, adminKey } = {}) {
  const stored = loadSidecarConfig();
  const cleanUrl = normalizeBaseUrl(baseUrl !== undefined ? baseUrl : stored.sidecarUrl);
  if (!cleanUrl) throw new Error('Sidecar URL is not configured.');
  const res = await fetch(`${cleanUrl}/api/cache`, {
    method: 'GET',
    headers: resolveAdminHeaders(adminKey, apiKey),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || `Failed to load Sidecar Library (HTTP ${res.status})`);
  }
  return data;
}

export async function deleteSidecarCacheItem({ baseUrl, apiKey, adminKey, key } = {}) {
  const stored = loadSidecarConfig();
  const cleanUrl = normalizeBaseUrl(baseUrl !== undefined ? baseUrl : stored.sidecarUrl);
  if (!cleanUrl || !key) throw new Error('Sidecar URL and cache key are required.');
  const res = await fetch(`${cleanUrl}/api/cache/${encodeURIComponent(key)}`, {
    method: 'DELETE',
    headers: resolveAdminHeaders(adminKey, apiKey),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || `Failed to delete cached item (HTTP ${res.status})`);
  }
  return data;
}

export async function renameSidecarCacheItem({ baseUrl, apiKey, adminKey, key, title } = {}) {
  const stored = loadSidecarConfig();
  const cleanUrl = normalizeBaseUrl(baseUrl !== undefined ? baseUrl : stored.sidecarUrl);
  if (!cleanUrl || !key || !title) {
    throw new Error('Sidecar URL, cache key, and title are required.');
  }
  const res = await fetch(`${cleanUrl}/api/cache/${encodeURIComponent(key)}`, {
    method: 'PATCH',
    headers: resolveAdminHeaders(adminKey, apiKey, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ title }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || `Failed to rename cached item (HTTP ${res.status})`);
  }
  return data;
}


// =========================================================================
// Operation Logs Client (`operationlog.txt` reporting & admin viewer)
// =========================================================================

/**
 * Fire-and-forget client lifecycle log reporter -> Sidecar operationlog.txt.
 * Never throws or blocks downloads if logging fails.
 */
export function reportClientOpLog({ baseUrl, apiKey, videoId, stage, details = '' } = {}) {
  try {
    const stored = loadSidecarConfig();
    const cleanUrl = normalizeBaseUrl(baseUrl !== undefined ? baseUrl : stored.sidecarUrl);
    const resolvedKey = (apiKey !== undefined ? apiKey : stored.sidecarApiKey || '').trim();
    if (!cleanUrl || !resolvedKey) return;
    fetch(`${cleanUrl}/api/logs/client`, {
      method: 'POST',
      headers: buildAuthHeaders(resolvedKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        videoId: String(videoId || 'SYSTEM'),
        stage: String(stage || 'CLIENT_EVENT'),
        details: String(details || '').slice(0, 260),
      }),
    }).catch(() => {});
  } catch {
    // never interrupt downloads
  }
}

export async function fetchSidecarOpLogs({ baseUrl, apiKey, adminKey, lines = 200, videoId = '' } = {}) {
  const stored = loadSidecarConfig();
  const cleanUrl = normalizeBaseUrl(baseUrl !== undefined ? baseUrl : stored.sidecarUrl);
  if (!cleanUrl) throw new Error('Sidecar URL is not configured.');
  const qs = new URLSearchParams({ lines: String(lines) });
  if (videoId) qs.set('videoId', videoId);
  const res = await fetch(`${cleanUrl}/api/logs?${qs.toString()}`, {
    method: 'GET',
    headers: resolveAdminHeaders(adminKey, apiKey),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || `Failed to load operation logs (HTTP ${res.status})`);
  }
  return data;
}

export async function clearSidecarOpLogs({ baseUrl, apiKey, adminKey } = {}) {
  const stored = loadSidecarConfig();
  const cleanUrl = normalizeBaseUrl(baseUrl !== undefined ? baseUrl : stored.sidecarUrl);
  if (!cleanUrl) throw new Error('Sidecar URL is not configured.');
  const res = await fetch(`${cleanUrl}/api/logs`, {
    method: 'DELETE',
    headers: resolveAdminHeaders(adminKey, apiKey),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || `Failed to clear operation logs (HTTP ${res.status})`);
  }
  return data;
}
