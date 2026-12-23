import { openDB } from 'idb';

const DB_NAME = 'StudyMediaDB';
const DB_VERSION = 1;
const STORE_NAME = 'mediaFiles';

let dbPromise = null;

function getDB() {
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
          store.createIndex('createdAt', 'createdAt', { unique: false });
        }
      },
    });
  }
  return dbPromise;
}

/**
 * Save a media Blob/File record into StudyMediaDB -> mediaFiles.
 * Record shape: { id, fileName, mimeType, sizeBytes, blob, thumbnailDataUrl, duration, createdAt }
 */
export async function saveMediaFile({
  id,
  fileName,
  mimeType,
  sizeBytes,
  blob,
  thumbnailDataUrl = null,
  duration = 0,
  subtitles = [],
  dubs = null,
  expectedBytes = 0,
  createdAt = new Date().toISOString(),
}) {
  // Integrity guard: never commit a truncated download (when Content-Length is known)
  const expected = Number(expectedBytes) > 0 ? Number(expectedBytes) : 0;
  if (expected > 0 && (!blob || blob.size !== expected)) {
    const err = new Error(
      `Incomplete download (${blob?.size || 0} of ${expected} bytes). File was not saved.`
    );
    err.isIntegrityError = true;
    throw err;
  }
  const db = await getDB();
  const existing = await db.get(STORE_NAME, id).catch(() => null);
  const cleanSubtitles = Array.isArray(subtitles)
    ? subtitles
        .filter((s) => s && typeof s.vtt === 'string' && s.vtt.trim().length > 0)
        .map((s) => ({
          lang: String(s.lang || 'en').trim(),
          label: String(s.label || s.lang || 'English').trim(),
          vtt: s.vtt,
        }))
    : existing?.subtitles || [];

  const resolvedDubs = Array.isArray(dubs)
    ? dubs
    : Array.isArray(existing?.dubs)
    ? existing.dubs
    : [];

  const record = {
    id,
    fileName: fileName || existing?.fileName || 'local-media',
    mimeType: mimeType || blob?.type || existing?.mimeType || 'video/mp4',
    sizeBytes: typeof sizeBytes === 'number' ? sizeBytes : blob?.size || 0,
    blob,
    thumbnailDataUrl: thumbnailDataUrl ?? existing?.thumbnailDataUrl ?? null,
    duration: Number.isFinite(duration) ? duration : existing?.duration || 0,
    subtitles: cleanSubtitles,
    dubs: resolvedDubs,
    createdAt,
  };
  await db.put(STORE_NAME, record);
  return record;
}

/**
 * Save or update an AI-dubbed MP3 track inside StudyMediaDB alongside a media record.
 */
export async function saveMediaDub(
  mediaId,
  { id, lang, label, voice = '', r2Key = null, blob, sizeBytes, createdAt }
) {
  if (!mediaId || !blob) throw new Error('mediaId and blob are required to save a dub.');
  const db = await getDB();
  const existing = (await db.get(STORE_NAME, mediaId)) || {
    id: mediaId,
    fileName: 'remote-media',
    mimeType: 'video/mp4',
    sizeBytes: 0,
    blob: null,
    thumbnailDataUrl: null,
    duration: 0,
    subtitles: [],
    dubs: [],
    createdAt: new Date().toISOString(),
  };

  const dubId = String(id || `dub:${lang}:${voice || 'default'}`).trim();
  const entry = {
    id: dubId,
    lang: String(lang || 'es').trim(),
    label: String(label || lang || 'Dub').trim(),
    voice: String(voice || '').trim(),
    r2Key: r2Key || null,
    blob,
    sizeBytes: typeof sizeBytes === 'number' ? sizeBytes : blob.size || 0,
    createdAt: createdAt || new Date().toISOString(),
  };

  const prevDubs = Array.isArray(existing.dubs) ? existing.dubs : [];
  const nextDubs = [...prevDubs.filter((d) => d.id !== dubId), entry];

  await db.put(STORE_NAME, { ...existing, dubs: nextDubs });
  return entry;
}

/**
 * Retrieve a locally stored dub entry (including its Blob) for a media record by dubId or lang.
 */
export async function getMediaDub(mediaId, dubIdOrLang) {
  if (!mediaId || !dubIdOrLang) return null;
  const db = await getDB();
  const record = await db.get(STORE_NAME, mediaId);
  if (!record || !Array.isArray(record.dubs)) return null;
  return (
    record.dubs.find((d) => d.id === dubIdOrLang) ||
    record.dubs.find((d) => d.lang === dubIdOrLang) ||
    null
  );
}

/**
 * List metadata of locally cached dubs for a media record (without retaining Blob references).
 */
export async function listMediaDubs(mediaId) {
  if (!mediaId) return [];
  const db = await getDB();
  const record = await db.get(STORE_NAME, mediaId);
  if (!record || !Array.isArray(record.dubs)) return [];
  return record.dubs
    .filter((d) => d && d.blob)
    .map(({ id, lang, label, voice, r2Key, sizeBytes, createdAt }) => ({
      id,
      lang,
      label,
      voice,
      r2Key: r2Key || null,
      sizeBytes: sizeBytes || 0,
      createdAt,
      isLocalCached: true,
    }));
}

/**
 * Delete a locally stored dub track from a media record in IndexedDB.
 */
export async function deleteMediaDub(mediaId, dubId) {
  if (!mediaId || !dubId) return;
  const db = await getDB();
  const record = await db.get(STORE_NAME, mediaId);
  if (!record || !Array.isArray(record.dubs)) return;
  const nextDubs = record.dubs.filter((d) => d.id !== dubId);
  await db.put(STORE_NAME, { ...record, dubs: nextDubs });
}

/**
 * Retrieve a stored media record (including its Blob) by id.
 */
export async function getMediaFile(id) {
  if (!id) return null;
  const db = await getDB();
  return (await db.get(STORE_NAME, id)) || null;
}

/**
 * Check if a blob record exists in IndexedDB without loading all records.
 */
export async function hasMediaFile(id) {
  if (!id) return false;
  const db = await getDB();
  const key = await db.getKey(STORE_NAME, id);
  return Boolean(key);
}

/**
 * Delete a single local media blob from IndexedDB.
 */
export async function deleteMediaFile(id) {
  if (!id) return;
  const db = await getDB();
  await db.delete(STORE_NAME, id);
}

/**
 * Clear all locally stored media blobs from IndexedDB.
 */
export async function clearAllMediaFiles() {
  const db = await getDB();
  await db.clear(STORE_NAME);
}

/**
 * List metadata of all stored media files without retaining full Blob references in the returned array.
 */
export async function listMediaFilesMetadata() {
  const db = await getDB();
  const tx = db.transaction(STORE_NAME, 'readonly');
  const results = [];
  let cursor = await tx.store.openCursor();
  while (cursor) {
    const { id, fileName, mimeType, sizeBytes, thumbnailDataUrl, duration, createdAt, dubs } =
      cursor.value;
    const dubsBytes = Array.isArray(dubs)
      ? dubs.reduce((sum, d) => sum + (Number(d?.sizeBytes) || 0), 0)
      : 0;
    results.push({
      id,
      fileName,
      mimeType,
      sizeBytes: (Number(sizeBytes) || 0) + dubsBytes,
      thumbnailDataUrl,
      duration,
      createdAt,
    });
    cursor = await cursor.continue();
  }
  await tx.done;
  return results;
}

/**
 * Return exact total bytes stored in StudyMediaDB -> mediaFiles.
 */
export async function getTotalStoredBytes() {
  try {
    const files = await listMediaFilesMetadata();
    return files.reduce((sum, f) => sum + (Number(f.sizeBytes) || 0), 0);
  } catch {
    return 0;
  }
}

/**
 * Format video pixel dimensions into a clean resolution badge (4K, 1440p, 1080p, 720p, etc.).
 */
export function formatResolutionLabel(width, height) {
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

/**
 * Format bytes into human-readable string (e.g. "1.2 GB", "420 MB").
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, exponent);
  return `${value >= 100 || exponent === 0 ? Math.round(value) : value.toFixed(1)} ${units[exponent]}`;
}

/**
 * Query browser storage quota and calculate StudyMedia offline media usage.
 */
export async function getStorageEstimate() {
  let usage = 0;
  let quota = 0;
  let supported = false;

  if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.estimate === 'function') {
    try {
      const estimate = await navigator.storage.estimate();
      usage = estimate.usage || 0;
      quota = estimate.quota || 0;
      supported = true;
    } catch {
      supported = false;
    }
  }

  let localFilesCount = 0;
  let localFilesBytes = 0;
  try {
    const files = await listMediaFilesMetadata();
    localFilesCount = files.length;
    localFilesBytes = files.reduce((sum, f) => sum + (f.sizeBytes || 0), 0);
  } catch {
    // Ignore IDB read issues
  }

  const effectiveUsage = Math.max(usage, localFilesBytes);
  const pct = quota > 0 ? Math.min(100, (effectiveUsage / quota) * 100) : 0;

  return {
    supported,
    usage: effectiveUsage,
    quota,
    pct,
    localFilesCount,
    localFilesBytes,
    formattedUsage: formatBytes(effectiveUsage),
    formattedQuota: quota > 0 ? formatBytes(quota) : 'Unknown',
    formattedLocalBytes: formatBytes(localFilesBytes),
    summaryText:
      quota > 0
        ? `${formatBytes(effectiveUsage)} used of ${formatBytes(quota)} available`
        : `${formatBytes(localFilesBytes)} stored locally`,
  };
}

/**
 * Extract duration and a thumbnail data URL (~5s mark) from a local video/audio File or Blob
 * using an offscreen <video>/<audio> + <canvas> element.
 */
export function extractMediaInfo(fileOrBlob, seekSeconds = 5) {
  return new Promise((resolve) => {
    const mime = (fileOrBlob?.type || '').toLowerCase();
    const name = (fileOrBlob?.name || '').toLowerCase();
    const isAudio =
      mime.startsWith('audio/') || /\.(mp3|m4a|wav|ogg|aac|flac|opus)$/i.test(name);

    const objectUrl = URL.createObjectURL(fileOrBlob);
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      try {
        mediaEl.pause();
        mediaEl.removeAttribute('src');
        mediaEl.load();
      } catch {
        // ignore cleanup errors
      }
      URL.revokeObjectURL(objectUrl);
      resolve(result);
    };

    const mediaEl = document.createElement(isAudio ? 'audio' : 'video');
    mediaEl.preload = 'metadata';
    mediaEl.muted = true;
    mediaEl.playsInline = true;
    mediaEl.crossOrigin = 'anonymous';

    const timeoutId = setTimeout(() => {
      const vw = mediaEl.videoWidth || 0;
      const vh = mediaEl.videoHeight || 0;
      finish({
        thumbnailDataUrl: null,
        duration: Number.isFinite(mediaEl.duration) ? mediaEl.duration : 0,
        isAudio,
        videoWidth: vw,
        videoHeight: vh,
        resolution: isAudio ? null : formatResolutionLabel(vw, vh),
      });
    }, 8000);

    mediaEl.onerror = () => {
      finish({
        thumbnailDataUrl: null,
        duration: 0,
        isAudio,
        videoWidth: 0,
        videoHeight: 0,
        resolution: null,
      });
    };

    mediaEl.onloadedmetadata = () => {
      const duration = Number.isFinite(mediaEl.duration) ? mediaEl.duration : 0;

      if (isAudio) {
        finish({
          thumbnailDataUrl: null,
          duration,
          isAudio: true,
          videoWidth: 0,
          videoHeight: 0,
          resolution: null,
        });
        return;
      }

      // Seek to ~5s (or earlier for short clips)
      const targetTime =
        duration > 0 ? Math.min(seekSeconds, Math.max(0.5, duration * 0.25)) : 0;

      if (targetTime <= 0.05) {
        captureFrame(duration);
      } else {
        try {
          mediaEl.currentTime = targetTime;
        } catch {
          captureFrame(duration);
        }
      }
    };

    const captureFrame = (duration) => {
      const rawW = mediaEl.videoWidth || 0;
      const rawH = mediaEl.videoHeight || 0;
      const resolution = formatResolutionLabel(rawW, rawH);
      try {
        const vw = rawW || 480;
        const vh = rawH || 270;
        const targetWidth = Math.min(480, vw);
        const targetHeight = Math.round((vh / vw) * targetWidth) || 270;

        const canvas = document.createElement('canvas');
        canvas.width = targetWidth;
        canvas.height = targetHeight;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(mediaEl, 0, 0, targetWidth, targetHeight);
          const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
          finish({
            thumbnailDataUrl: dataUrl,
            duration,
            isAudio: false,
            videoWidth: rawW,
            videoHeight: rawH,
            resolution,
          });
          return;
        }
      } catch {
        // Canvas draw failed (unsupported codec / tainted)
      }
      finish({
        thumbnailDataUrl: null,
        duration,
        isAudio: false,
        videoWidth: rawW,
        videoHeight: rawH,
        resolution,
      });
    };

    mediaEl.onseeked = () => {
      const duration = Number.isFinite(mediaEl.duration) ? mediaEl.duration : 0;
      captureFrame(duration);
    };

    mediaEl.src = objectUrl;
  });
}
