import { openDB } from 'idb';

const FOLDER_DB_NAME = 'StudyMediaFolderDB';
const FOLDER_DB_VERSION = 1;
const HANDLE_STORE = 'handles';
const PRIMARY_HANDLE_KEY = 'studyFolder';

let folderDbPromise = null;
let activeFolderHandle = null;

function getFolderDB() {
  if (!folderDbPromise) {
    folderDbPromise = openDB(FOLDER_DB_NAME, FOLDER_DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains(HANDLE_STORE)) {
          db.createObjectStore(HANDLE_STORE);
        }
      },
    });
  }
  return folderDbPromise;
}

const KNOWN_LANG_LABELS = {
  en: 'English',
  'en-US': 'English (US)',
  'en-GB': 'English (UK)',
  'en-orig': 'English (Original)',
  es: 'Spanish',
  'es-419': 'Spanish (Latin America)',
  'es-ES': 'Spanish (Spain)',
  'es-orig': 'Spanish (Original)',
  fr: 'French',
  pt: 'Portuguese',
};

function formatLangLabel(rawLang) {
  const code = String(rawLang || 'en').trim();
  if (KNOWN_LANG_LABELS[code]) return KNOWN_LANG_LABELS[code];
  const base = code.toLowerCase().split('-')[0];
  if (KNOWN_LANG_LABELS[base]) return KNOWN_LANG_LABELS[base];
  return code.toUpperCase();
}

/**
 * Whether this browser supports the File System Access API (Chrome/Edge Desktop & Android).
 */
export function isFolderStorageSupported() {
  return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
}

/**
 * Request persistent browser storage so IndexedDB / PWA caches are protected from OS eviction
 * (especially important on Safari/iOS & Firefox where showDirectoryPicker is unavailable).
 */
export async function requestPersistentStorage() {
  if (typeof navigator === 'undefined' || !navigator.storage) {
    return { supported: false, persisted: false };
  }
  try {
    if (typeof navigator.storage.persisted === 'function') {
      const already = await navigator.storage.persisted();
      if (already) return { supported: true, persisted: true };
    }
    if (typeof navigator.storage.persist === 'function') {
      const granted = await navigator.storage.persist();
      return { supported: true, persisted: Boolean(granted) };
    }
  } catch {
    // ignore permission errors
  }
  return { supported: false, persisted: false };
}

/**
 * Convert a queue item ID / YouTube videoId into a deterministic, filesystem-safe filename stem.
 * 11-char YouTube IDs (e.g. "PP1-i0ti_tQ") remain untouched; prefixed IDs ("vimeo:123") sanitize ":" to "_".
 */
export function toSafeFileStem(rawId) {
  const stripped = String(rawId || '')
    .trim()
    .replace(/^folder:/i, '')
    .replace(/^local-upgrade:/i, '');
  const base = stripped.includes(':') && /^\d{10,}$/.test(stripped.split(':').pop())
    ? stripped.split(':')[0]
    : stripped;
  return (
    base
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
      .replace(/\s+/g, '_')
      .slice(0, 120) || 'lecture'
  );
}

export function getActiveFolderHandle() {
  return activeFolderHandle;
}

export function setActiveFolderHandle(handle) {
  activeFolderHandle = handle || null;
}

/**
 * Check IndexedDB for a previously linked Device Study Folder and query its current permission state.
 * Never triggers a browser permission prompt on its own (safe to call on mount).
 */
export async function getStoredFolderStatus() {
  if (!isFolderStorageSupported()) {
    return {
      supported: false,
      linked: false,
      folderName: null,
      permission: 'unsupported',
      handle: null,
    };
  }

  try {
    const db = await getFolderDB();
    const handle = await db.get(HANDLE_STORE, PRIMARY_HANDLE_KEY);
    if (!handle) {
      activeFolderHandle = null;
      return {
        supported: true,
        linked: false,
        folderName: null,
        permission: 'none',
        handle: null,
      };
    }

    let permission = 'prompt';
    if (typeof handle.queryPermission === 'function') {
      permission = await handle.queryPermission({ mode: 'readwrite' });
    }

    if (permission === 'granted') {
      activeFolderHandle = handle;
    } else {
      activeFolderHandle = null;
    }

    return {
      supported: true,
      linked: true,
      folderName: handle.name || 'StudyMedia',
      permission, // 'granted' | 'prompt' | 'denied'
      handle,
    };
  } catch {
    activeFolderHandle = null;
    return {
      supported: true,
      linked: false,
      folderName: null,
      permission: 'none',
      handle: null,
    };
  }
}

/**
 * Open the native OS directory picker, request readwrite access, and save the handle in IndexedDB.
 */
export async function pickAndLinkDeviceFolder() {
  if (!isFolderStorageSupported()) {
    throw new Error('Direct Device Folder storage is not supported in this browser.');
  }

  const handle = await window.showDirectoryPicker({
    id: 'studymedia-vault',
    mode: 'readwrite',
  });

  let permission = 'granted';
  if (typeof handle.queryPermission === 'function') {
    permission = await handle.queryPermission({ mode: 'readwrite' });
    if (permission !== 'granted' && typeof handle.requestPermission === 'function') {
      permission = await handle.requestPermission({ mode: 'readwrite' });
    }
  }

  const db = await getFolderDB();
  await db.put(HANDLE_STORE, handle, PRIMARY_HANDLE_KEY);

  if (permission === 'granted') {
    activeFolderHandle = handle;
  }

  return {
    supported: true,
    linked: true,
    folderName: handle.name || 'StudyMedia',
    permission,
    handle,
  };
}

/**
 * Re-request readwrite permission on a previously linked folder (1-tap reconnect gesture).
 */
export async function reconnectDeviceFolder() {
  const db = await getFolderDB();
  const handle = await db.get(HANDLE_STORE, PRIMARY_HANDLE_KEY);
  if (!handle) {
    return pickAndLinkDeviceFolder();
  }

  let permission = 'denied';
  if (typeof handle.requestPermission === 'function') {
    permission = await handle.requestPermission({ mode: 'readwrite' });
  }

  if (permission === 'granted') {
    activeFolderHandle = handle;
  } else {
    activeFolderHandle = null;
  }

  return {
    supported: true,
    linked: true,
    folderName: handle.name || 'StudyMedia',
    permission,
    handle,
  };
}

/**
 * Unlink the Device Study Folder (does NOT delete any user files on disk).
 */
export async function unlinkDeviceFolder() {
  activeFolderHandle = null;
  try {
    const db = await getFolderDB();
    await db.delete(HANDLE_STORE, PRIMARY_HANDLE_KEY);
  } catch {
    // ignore
  }
}

async function ensureWritableHandle(handleOverride = null) {
  const dir = handleOverride || activeFolderHandle;
  if (!dir) return null;
  try {
    if (typeof dir.queryPermission === 'function') {
      const perm = await dir.queryPermission({ mode: 'readwrite' });
      if (perm !== 'granted') return null;
    }
    return dir;
  } catch {
    return null;
  }
}

/**
 * Write extracted media ({videoId}.mp4 or {videoId}.mp3) and WebVTT captions ({videoId}.{lang}.vtt)
 * directly into the linked Device Folder on disk.
 */
export async function saveMediaToFolder(
  videoId,
  { blob, mimeType = 'video/mp4', ext = null, subtitles = [] },
  handleOverride = null
) {
  const dir = await ensureWritableHandle(handleOverride);
  if (!dir) {
    throw new Error('Device Study Folder is not connected or writable.');
  }
  if (!blob) {
    throw new Error('Missing media blob to write to Device Folder.');
  }

  const stem = toSafeFileStem(videoId);
  const isAudio =
    ext === 'mp3' || String(mimeType || '').toLowerCase().startsWith('audio/');
  const cleanExt = isAudio ? 'mp3' : 'mp4';
  const mediaFileName = `${stem}.${cleanExt}`;

  const fileHandle = await dir.getFileHandle(mediaFileName, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(blob);
  await writable.close();

  // Save extracted WebVTT tracks alongside the video as {videoId}.{lang}.vtt
  let savedSubsCount = 0;
  if (Array.isArray(subtitles) && subtitles.length > 0) {
    for (const sub of subtitles) {
      if (!sub || typeof sub.vtt !== 'string' || !sub.vtt.trim()) continue;
      const safeLang =
        String(sub.lang || 'en')
          .trim()
          .replace(/[^a-zA-Z0-9_-]/g, '_') || 'en';
      const vttFileName = `${stem}.${safeLang}.vtt`;
      try {
        const subHandle = await dir.getFileHandle(vttFileName, { create: true });
        const subWritable = await subHandle.createWritable();
        await subWritable.write(sub.vtt);
        await subWritable.close();
        savedSubsCount += 1;
      } catch {
        // Never fail the video save if a caption file couldn't be written
      }
    }
  }

  return {
    localBlobId: `folder:${stem}`,
    storageBackend: 'folder',
    fileName: mediaFileName,
    sizeBytes: blob.size,
    mimeType: isAudio ? 'audio/mpeg' : mimeType || 'video/mp4',
    savedSubsCount,
  };
}

/**
 * Write an AI-dubbed 128kbps MP3 track directly to the linked Device Folder as {videoId}.dub.{lang}.mp3.
 */
export async function saveDubToFolder(
  videoId,
  { lang = 'es', blob },
  handleOverride = null
) {
  const dir = await ensureWritableHandle(handleOverride);
  if (!dir || !blob) return null;

  const stem = toSafeFileStem(videoId);
  const safeLang =
    String(lang || 'es')
      .toLowerCase()
      .trim()
      .split('-')[0]
      .replace(/[^a-z0-9_-]/g, '') || 'es';
  const dubFileName = `${stem}.dub.${safeLang}.mp3`;

  const fileHandle = await dir.getFileHandle(dubFileName, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(blob);
  await writable.close();

  return {
    fileName: dubFileName,
    sizeBytes: blob.size,
    lang: safeLang,
  };
}

/**
 * Read a media file ({videoId}.mp4 or {videoId}.mp3) plus any matching {videoId}.{lang}.vtt captions
 * directly from the linked Device Folder as a zero-copy disk-backed File/Blob.
 */
export async function readMediaFromFolder(videoId, handleOverride = null) {
  const dir = handleOverride || activeFolderHandle;
  if (!dir || !videoId) return null;

  const stem = toSafeFileStem(videoId);
  let mediaFile = null;
  let ext = null;

  for (const candidateExt of ['mp4', 'mp3', 'webm', 'm4a']) {
    try {
      const fh = await dir.getFileHandle(`${stem}.${candidateExt}`);
      mediaFile = await fh.getFile();
      ext = candidateExt;
      break;
    } catch {
      // try next extension
    }
  }

  if (!mediaFile) return null;

  const subtitles = [];
  const vttPrefix = `${stem}.`;
  try {
    for await (const [name, entry] of dir.entries()) {
      if (entry.kind !== 'file') continue;
      if (!name.startsWith(vttPrefix) || !name.toLowerCase().endsWith('.vtt')) continue;
      const middle = name.slice(vttPrefix.length, -4);
      if (!middle || middle.startsWith('dub.')) continue;
      try {
        const subFile = await entry.getFile();
        const vttText = await subFile.text();
        if (vttText && vttText.trim()) {
          subtitles.push({
            lang: middle,
            label: formatLangLabel(middle),
            vtt: vttText,
          });
        }
      } catch {
        // ignore unreadable subtitle
      }
    }
  } catch {
    // ignore directory iteration error
  }

  subtitles.sort((a, b) => a.lang.length - b.lang.length || a.lang.localeCompare(b.lang));

  const fallbackMime =
    ext === 'mp3'
      ? 'audio/mpeg'
      : ext === 'm4a'
      ? 'audio/mp4'
      : ext === 'webm'
      ? 'video/webm'
      : 'video/mp4';

  return {
    id: `folder:${stem}`,
    fileName: mediaFile.name,
    mimeType: mediaFile.type || fallbackMime,
    sizeBytes: mediaFile.size,
    blob: mediaFile,
    subtitles,
    storageBackend: 'folder',
  };
}

/**
 * Read a specific AI-dubbed MP3 ({videoId}.dub.{lang}.mp3) from the linked Device Folder.
 */
export async function readDubFromFolder(videoId, dubIdOrLang, handleOverride = null) {
  const dir = handleOverride || activeFolderHandle;
  if (!dir || !videoId || !dubIdOrLang) return null;

  const stem = toSafeFileStem(videoId);
  const raw = String(dubIdOrLang).trim();
  const langPart = raw.startsWith('dub:') ? raw.split(':')[1] : raw;
  const safeLang =
    String(langPart || '')
      .toLowerCase()
      .split('-')[0]
      .replace(/[^a-z0-9_-]/g, '');
  if (!safeLang) return null;

  try {
    const fh = await dir.getFileHandle(`${stem}.dub.${safeLang}.mp3`);
    const file = await fh.getFile();
    return {
      id: raw.startsWith('dub:') ? raw : `dub:${safeLang}:folder`,
      lang: safeLang,
      label: formatLangLabel(safeLang),
      blob: file,
      sizeBytes: file.size,
      storageBackend: 'folder',
    };
  } catch {
    return null;
  }
}

/**
 * List all AI-dubbed MP3 tracks ({videoId}.dub.{lang}.mp3) present in the linked Device Folder for a video.
 */
export async function listFolderDubs(videoId, handleOverride = null) {
  const dir = handleOverride || activeFolderHandle;
  if (!dir || !videoId) return [];

  const stem = toSafeFileStem(videoId);
  const prefix = `${stem}.dub.`;
  const dubs = [];

  try {
    for await (const [name, entry] of dir.entries()) {
      if (entry.kind !== 'file') continue;
      if (!name.startsWith(prefix) || !name.toLowerCase().endsWith('.mp3')) continue;
      const lang = name.slice(prefix.length, -4).split('.')[0].toLowerCase();
      if (!lang) continue;
      let sizeBytes = 0;
      try {
        const f = await entry.getFile();
        sizeBytes = f.size;
      } catch {
        // ignore
      }
      dubs.push({
        id: `dub:${lang}:folder`,
        lang,
        label: formatLangLabel(lang),
        voice: '',
        r2Key: null,
        sizeBytes,
        isLocalCached: true,
        storageBackend: 'folder',
      });
    }
  } catch {
    // ignore
  }
  return dubs;
}

/**
 * Delete {videoId}.mp4 / .mp3 and associated {videoId}.{lang}.vtt files from the linked Device Folder.
 */
export async function deleteMediaFromFolder(
  videoId,
  { includeDubs = false } = {},
  handleOverride = null
) {
  const dir = await ensureWritableHandle(handleOverride);
  if (!dir || !videoId) return false;

  const stem = toSafeFileStem(videoId);
  let removedAny = false;

  for (const ext of ['mp4', 'mp3', 'webm', 'm4a']) {
    try {
      await dir.removeEntry(`${stem}.${ext}`);
      removedAny = true;
    } catch {
      // file didn't exist
    }
  }

  const prefix = `${stem}.`;
  try {
    const toRemove = [];
    for await (const [name, entry] of dir.entries()) {
      if (entry.kind !== 'file' || !name.startsWith(prefix)) continue;
      const lower = name.toLowerCase();
      if (lower.endsWith('.vtt')) {
        toRemove.push(name);
      } else if (includeDubs && name.startsWith(`${stem}.dub.`) && lower.endsWith('.mp3')) {
        toRemove.push(name);
      }
    }
    for (const fname of toRemove) {
      await dir.removeEntry(fname).catch(() => {});
    }
  } catch {
    // ignore
  }

  return removedAny;
}

/**
 * Single-pass scan of the linked Device Folder for auto-binding playlist items by {videoId}.{mp4|mp3}.
 * Returns a Map keyed by filename stem -> { stem, fileName, ext, mimeType, sizeBytes, subtitles: string[], dubs: string[] }.
 */
export async function scanFolderInventory(handleOverride = null) {
  const dir = handleOverride || activeFolderHandle;
  const inventory = new Map();
  if (!dir) return inventory;

  const ensureEntry = (stem) => {
    if (!inventory.has(stem)) {
      inventory.set(stem, {
        stem,
        hasMedia: false,
        fileName: null,
        ext: null,
        mimeType: null,
        sizeBytes: 0,
        fileHandle: null,
        subtitles: [],
        dubs: [],
      });
    }
    return inventory.get(stem);
  };

  try {
    for await (const [name, entry] of dir.entries()) {
      if (entry.kind !== 'file') continue;

      // 1) AI Dub: {stem}.dub.{lang}.mp3
      const dubMatch = name.match(/^(.+)\.dub\.([a-zA-Z0-9_-]+)\.mp3$/i);
      if (dubMatch) {
        const rec = ensureEntry(dubMatch[1]);
        rec.dubs.push(dubMatch[2].toLowerCase());
        continue;
      }

      // 2) Caption: {stem}.{lang}.vtt
      const vttMatch = name.match(/^(.+)\.([a-zA-Z0-9_-]+)\.vtt$/i);
      if (vttMatch) {
        const rec = ensureEntry(vttMatch[1]);
        rec.subtitles.push(vttMatch[2]);
        continue;
      }

      // 3) Primary Media: {stem}.{mp4|mp3|webm|m4a}
      const mediaMatch = name.match(/^(.+)\.(mp4|mp3|webm|m4a)$/i);
      if (mediaMatch) {
        const stem = mediaMatch[1];
        const ext = mediaMatch[2].toLowerCase();
        const rec = ensureEntry(stem);
        // Prefer mp4 over mp3 if both exist in folder
        if (!rec.hasMedia || (rec.ext === 'mp3' && ext === 'mp4')) {
          rec.hasMedia = true;
          rec.fileName = name;
          rec.ext = ext;
          rec.fileHandle = entry;
          rec.mimeType =
            ext === 'mp3'
              ? 'audio/mpeg'
              : ext === 'm4a'
              ? 'audio/mp4'
              : ext === 'webm'
              ? 'video/webm'
              : 'video/mp4';
        }
      }
    }

    // Populate file sizes for matched media files
    for (const rec of inventory.values()) {
      if (rec.hasMedia && rec.fileHandle) {
        try {
          const f = await rec.fileHandle.getFile();
          rec.sizeBytes = f.size;
        } catch {
          rec.sizeBytes = 0;
        }
      }
    }
  } catch {
    // Permission lost or directory unreadable
  }

  return inventory;
}

/**
 * Migrate a single offline lecture (plus any WebVTT captions and AI dub MP3s)
 * from IndexedDB directly into the linked Device Study Folder using deterministic
 * {videoId}.{mp4|mp3} naming, then free the old IndexedDB blob.
 */
export async function migrateIndexedDbItemToFolder(
  item,
  { getMediaFile, deleteMediaFile },
  handleOverride = null
) {
  const dir = await ensureWritableHandle(handleOverride);
  if (!dir) {
    throw new Error('Device Study Folder is not connected or writable.');
  }

  const oldBlobId = item?.localBlobId || item?.id;
  if (!oldBlobId) {
    throw new Error('Item has no local IndexedDB blob reference.');
  }

  // Already stored in the Device Folder -> verify & return clean metadata
  if (String(oldBlobId).startsWith('folder:')) {
    const existing = await readMediaFromFolder(item.id, dir);
    if (existing?.blob) {
      return {
        localBlobId: existing.id,
        storageBackend: 'folder',
        isOfflineReady: true,
        mimeType: existing.mimeType,
        sizeBytes: existing.sizeBytes,
        hasSubtitles: (existing.subtitles?.length || 0) > 0 || Boolean(item.hasSubtitles),
        updatedAt: Date.now(),
      };
    }
  }

  const record =
    (await getMediaFile(oldBlobId).catch(() => null)) ||
    (item.id !== oldBlobId ? await getMediaFile(item.id).catch(() => null) : null);

  if (!record || !record.blob) {
    throw new Error(`Offline file for "${item.title || item.id}" was not found in IndexedDB.`);
  }

  const isAudio = String(record.mimeType || item.mimeType || '')
    .toLowerCase()
    .startsWith('audio/');

  const saved = await saveMediaToFolder(
    item.id,
    {
      blob: record.blob,
      mimeType: record.mimeType || item.mimeType || (isAudio ? 'audio/mpeg' : 'video/mp4'),
      ext: isAudio ? 'mp3' : 'mp4',
      subtitles: Array.isArray(record.subtitles) ? record.subtitles : [],
    },
    dir
  );

  // Also migrate any locally cached IndexedDB AI dub tracks to {videoId}.dub.{lang}.mp3
  if (Array.isArray(record.dubs) && record.dubs.length > 0) {
    for (const dub of record.dubs) {
      if (dub?.blob && dub?.lang) {
        await saveDubToFolder(item.id, { lang: dub.lang, blob: dub.blob }, dir).catch(() => {});
      }
    }
  }

  // Free browser IndexedDB storage quota now that the file is safely written to disk
  if (oldBlobId && !String(oldBlobId).startsWith('folder:')) {
    await deleteMediaFile(oldBlobId).catch(() => {});
  }

  return {
    sourceType: 'local',
    localBlobId: saved.localBlobId,
    storageBackend: 'folder',
    isOfflineReady: true,
    mimeType: saved.mimeType,
    sizeBytes: saved.sizeBytes,
    hasSubtitles: saved.savedSubsCount > 0 || Boolean(item.hasSubtitles),
    updatedAt: Date.now(),
  };
}
