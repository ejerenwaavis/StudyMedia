import { openDB } from 'idb';
import { computeTitleSimilarity } from '../utils/titleMatcher';

const FOLDER_DB_NAME = 'StudyMediaFolderDB';
const FOLDER_DB_VERSION = 1;
const HANDLE_STORE = 'handles';
const PRIMARY_HANDLE_KEY = 'studyFolder';
const PLAYLIST_OVERRIDE_PREFIX = 'playlistFolder:';

let folderDbPromise = null;
let activeFolderHandle = null;
let rootFolderConfigured = false;
let configuredRootFolderName = null;

// Per-playlist custom directory overrides: playlistId -> { handle, folderName, permission }
const playlistFolderOverrides = new Map();
// Active resolved playlist directory handles: playlistId -> FileSystemDirectoryHandle
const knownPlaylistSubfolders = new Map();
// Bound media file registry (supports per-playlist subfolders + fuzzy-matched external filenames):
// safeStem -> { dirHandle, fileHandle, fileName, ext, mimeType, sizeBytes, playlistId, isExternalFile }
const boundItemLocations = new Map();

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

/**
 * Sanitize a YouTube video title into a clean, readable cross-platform filename stem:
 * - Strips illegal filesystem characters (/ \ : * ? " < > |) and control characters
 * - Trims leading/trailing dots & spaces and collapses whitespace
 * - Caps length safely at 140 chars while preserving readable title characters (&, -, (), dates)
 * e.g. "Trade Explanation AM Session & Hangman PD Array 07-16-2026"
 */
export function sanitizeFilename(rawTitle, fallback = 'StudyMedia Lecture') {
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

/**
 * Sanitize a playlist name into a safe cross-platform directory name:
 * strips / \ : * ? " < > | and control chars, trims whitespace & trailing dots.
 */
export function sanitizePlaylistFolderName(rawName) {
  const cleaned = String(rawName || '')
    .replace(/[/\\:*?"<>|\x00-\x1F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
    .slice(0, 80);
  return cleaned || 'Study Queue';
}

export function getActiveFolderHandle() {
  return activeFolderHandle;
}

export function setActiveFolderHandle(handle) {
  activeFolderHandle = handle || null;
  if (handle) {
    rootFolderConfigured = true;
    configuredRootFolderName = handle.name || configuredRootFolderName || 'StudyMedia';
  }
}

/**
 * Returns true if the user has configured a global Device Study Folder OR a custom folder override
 * for `playlistId` (even when browser permission currently needs 1-Tap Reconnect).
 */
export function hasConfiguredDeviceFolder(playlistId = null) {
  if (!isFolderStorageSupported()) return false;
  if (playlistId && playlistFolderOverrides.has(playlistId)) return true;
  return Boolean(rootFolderConfigured || activeFolderHandle);
}

/**
 * Returns true when a Device Folder is configured for this playlist/app, but write permission
 * is not currently granted (so StudyMedia should prompt 1-Tap Reconnect instead of dumping to IndexedDB).
 */
export function needsDeviceFolderReconnect(playlistId = null) {
  if (!hasConfiguredDeviceFolder(playlistId)) return false;
  if (playlistId && playlistFolderOverrides.has(playlistId)) {
    const ov = playlistFolderOverrides.get(playlistId);
    return ov?.permission !== 'granted';
  }
  return !activeFolderHandle;
}

export function getConfiguredRootFolderName() {
  return activeFolderHandle?.name || configuredRootFolderName || null;
}

/**
 * Register a bound on-disk file handle & subfolder for a playlist item (works for both
 * deterministic `{videoId}.mp4` files and fuzzy-matched external downloads like `"Lecture 4.mp4"`).
 */
export function registerBoundItemLocation(videoId, info = {}) {
  if (!videoId || !info?.dirHandle) return;
  const stem = toSafeFileStem(videoId);
  boundItemLocations.set(stem, {
    dirHandle: info.dirHandle,
    fileHandle: info.fileHandle || null,
    fileName: info.fileName || null,
    ext: info.ext || null,
    mimeType: info.mimeType || null,
    sizeBytes: info.sizeBytes || 0,
    playlistId: info.playlistId || null,
    isExternalFile: Boolean(info.isExternalFile),
  });
}

export function getBoundItemLocation(videoId) {
  if (!videoId) return null;
  return boundItemLocations.get(toSafeFileStem(videoId)) || null;
}

export function unregisterBoundItemLocation(videoId) {
  if (!videoId) return;
  boundItemLocations.delete(toSafeFileStem(videoId));
}

async function hydratePlaylistFolderOverrides(db) {
  playlistFolderOverrides.clear();
  try {
    const keys = await db.getAllKeys(HANDLE_STORE);
    for (const key of keys) {
      const strKey = String(key || '');
      if (!strKey.startsWith(PLAYLIST_OVERRIDE_PREFIX)) continue;
      const playlistId = strKey.slice(PLAYLIST_OVERRIDE_PREFIX.length);
      if (!playlistId) continue;
      const handle = await db.get(HANDLE_STORE, key).catch(() => null);
      if (!handle) continue;
      let permission = 'prompt';
      if (typeof handle.queryPermission === 'function') {
        permission = await handle.queryPermission({ mode: 'readwrite' }).catch(() => 'prompt');
      }
      playlistFolderOverrides.set(playlistId, {
        handle,
        folderName: handle.name || 'Custom Folder',
        permission,
      });
      if (permission === 'granted') {
        knownPlaylistSubfolders.set(playlistId, handle);
      }
    }
  } catch {
    // ignore IndexedDB key enumeration errors
  }
}

export function listPlaylistFolderOverrides() {
  const out = {};
  for (const [playlistId, rec] of playlistFolderOverrides.entries()) {
    out[playlistId] = {
      folderName: rec.folderName,
      permission: rec.permission,
    };
  }
  return out;
}

/**
 * Compute human-readable folder display path for tooltips & External Download toasts
 * (e.g., "Downloads / 2026" or custom override folder name).
 */
export function getPlaylistFolderDisplayInfo(playlist, rootFolderName = '') {
  const playlistId = playlist?.id || '';
  const override = playlistId ? playlistFolderOverrides.get(playlistId) : null;
  if (override?.folderName) {
    return {
      folderName: override.folderName,
      pathLabel: override.folderName,
      isCustomOverride: true,
      permission: override.permission,
    };
  }
  const subName = sanitizePlaylistFolderName(playlist?.name || 'Study Queue');
  const rootName = (rootFolderName || activeFolderHandle?.name || '').trim();
  return {
    folderName: subName,
    pathLabel: rootName ? `${rootName} / ${subName}` : subName,
    isCustomOverride: false,
    permission: activeFolderHandle ? 'granted' : 'none',
  };
}

/**
 * Resolve (and optionally create) the target directory handle for a playlist:
 * 1. Uses the playlist's saved custom folder override in IndexedDB if present & granted.
 * 2. Otherwise resolves/creates `<rootDirHandle>/<sanitizedPlaylistName>`.
 * 3. Falls back to `rootDirHandle` if `playlist` is omitted/standalone.
 */
export async function getPlaylistSubfolderHandle(
  rootDirHandle,
  playlist,
  { create = true } = {}
) {
  const playlistId = playlist?.id || '';
  if (playlistId && playlistFolderOverrides.has(playlistId)) {
    const override = playlistFolderOverrides.get(playlistId);
    if (override?.handle) {
      let perm = override.permission;
      if (typeof override.handle.queryPermission === 'function') {
        perm = await override.handle
          .queryPermission({ mode: create ? 'readwrite' : 'read' })
          .catch(() => 'denied');
        override.permission = perm;
      } else {
        perm = 'granted';
      }
      if (perm === 'granted') {
        knownPlaylistSubfolders.set(playlistId, override.handle);
        return override.handle;
      }
    }
  }

  const root = rootDirHandle || activeFolderHandle;
  if (!root) return null;

  if (!playlist || (!playlist.name && !playlistId)) {
    return root;
  }

  const subName = sanitizePlaylistFolderName(playlist.name);
  try {
    const subHandle = await root.getDirectoryHandle(subName, { create: Boolean(create) });
    if (playlistId && subHandle) {
      knownPlaylistSubfolders.set(playlistId, subHandle);
    }
    return subHandle;
  } catch {
    return null;
  }
}

/**
 * Pick a custom directory override specifically for one playlist without changing the global Device Folder.
 */
export async function pickPlaylistCustomFolder(playlistId) {
  if (!isFolderStorageSupported()) {
    throw new Error('Direct Device Folder storage is not supported in this browser.');
  }
  if (!playlistId) {
    throw new Error('Missing playlist ID.');
  }

  const handle = await window.showDirectoryPicker({
    id: `studymedia-pl-${String(playlistId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'custom'}`,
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
  await db.put(HANDLE_STORE, handle, `${PLAYLIST_OVERRIDE_PREFIX}${playlistId}`);

  playlistFolderOverrides.set(playlistId, {
    handle,
    folderName: handle.name || 'Custom Folder',
    permission,
  });
  if (permission === 'granted') {
    knownPlaylistSubfolders.set(playlistId, handle);
  }

  return {
    playlistId,
    folderName: handle.name || 'Custom Folder',
    permission,
    handle,
    overrides: listPlaylistFolderOverrides(),
  };
}

/**
 * Reset a playlist's custom folder override back to the default `<RootFolder>/<PlaylistName>` subfolder.
 */
export async function resetPlaylistCustomFolder(playlistId) {
  if (!playlistId) return listPlaylistFolderOverrides();
  playlistFolderOverrides.delete(playlistId);
  knownPlaylistSubfolders.delete(playlistId);
  try {
    const db = await getFolderDB();
    await db.delete(HANDLE_STORE, `${PLAYLIST_OVERRIDE_PREFIX}${playlistId}`);
  } catch {
    // ignore
  }
  return listPlaylistFolderOverrides();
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
    await hydratePlaylistFolderOverrides(db);
    const handle = await db.get(HANDLE_STORE, PRIMARY_HANDLE_KEY);
    if (!handle) {
      activeFolderHandle = null;
      rootFolderConfigured = false;
      configuredRootFolderName = null;
      return {
        supported: true,
        linked: false,
        folderName: null,
        permission: 'none',
        handle: null,
        overrides: listPlaylistFolderOverrides(),
      };
    }

    rootFolderConfigured = true;
    configuredRootFolderName = handle.name || 'StudyMedia';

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
      overrides: listPlaylistFolderOverrides(),
    };
  } catch {
    activeFolderHandle = null;
    return {
      supported: true,
      linked: false,
      folderName: null,
      permission: 'none',
      handle: null,
      overrides: listPlaylistFolderOverrides(),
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

  rootFolderConfigured = true;
  configuredRootFolderName = handle.name || 'StudyMedia';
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
  rootFolderConfigured = false;
  configuredRootFolderName = null;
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
 * Write WebVTT caption tracks as {stem}.{lang}.vtt (best-effort, never fails the video save).
 */
async function writeSubtitlesToDir(dir, stem, subtitles) {
  let savedSubsCount = 0;
  if (!Array.isArray(subtitles)) return savedSubsCount;
  for (const sub of subtitles) {
    if (!sub || typeof sub.vtt !== 'string' || !sub.vtt.trim()) continue;
    const safeLang =
      String(sub.lang || 'en')
        .trim()
        .replace(/[^a-zA-Z0-9_-]/g, '_') || 'en';
    try {
      const subHandle = await dir.getFileHandle(`${stem}.${safeLang}.vtt`, { create: true });
      const subWritable = await subHandle.createWritable();
      await subWritable.write(sub.vtt);
      await subWritable.close();
      savedSubsCount += 1;
    } catch {
      // Never fail the video save if a caption file couldn't be written
    }
  }
  return savedSubsCount;
}

// Staging files currently being streamed (protected from orphan cleanup)
const activePartFiles = new Set();

async function removeEntryQuietly(dir, name) {
  try {
    await dir.removeEntry(name);
  } catch {
    // already gone / locked
  }
}

/**
 * Delete leftover `*.part` staging files (and Chrome `*.crswap` swap files) from interrupted writes
 * in the linked Device Folder so a corrupted partial download is never bound as "Offline Ready".
 */
export async function cleanupOrphanPartFiles(handleOverride = null) {
  const dir = handleOverride || activeFolderHandle;
  if (!dir) return 0;
  let removed = 0;
  try {
    const stale = [];
    for await (const [name, entry] of dir.entries()) {
      if (entry.kind !== 'file') continue;
      if (/\.part$/i.test(name) || /\.crswap$/i.test(name)) {
        if (!activePartFiles.has(name)) stale.push(name);
      }
    }
    for (const name of stale) {
      await removeEntryQuietly(dir, name);
      removed += 1;
    }
  } catch {
    // Permission lost or directory unreadable
  }
  return removed;
}

/**
 * Atomic zero-RAM direct-to-disk streaming save:
 * 1) streams response.body chunks into `{videoId}.{ext}.part` via FileSystemWritableFileStream
 * 2) verifies bytesWritten > 0 and (when expectedBytes is known) bytesWritten === expectedBytes
 * 3) atomically commits `.part` -> `{videoId}.{ext}` (FileSystemFileHandle.move(), copy+delete fallback)
 * 4) on abort / disconnect / byte mismatch: aborts the writable and deletes the `.part` file immediately.
 * Returns the committed disk-backed File plus folder metadata.
 */
export async function saveStreamToFolder(
  videoId,
  ext,
  response,
  expectedBytes = 0,
  onProgress = null,
  { signal = null, subtitles = [], mimeType = null, title = '', subFolder = '' } = {},
  handleOverride = null
) {
  const dir = await ensureWritableHandle(handleOverride);
  if (!dir) {
    const err = new Error('Device Study Folder is not connected or writable.');
    err.isFolderWriteError = true;
    err.needsReconnect = true;
    throw err;
  }
  if (!response?.body || typeof response.body.getReader !== 'function') {
    const err = new Error('Streaming is not supported for this response.');
    err.isFolderWriteError = true;
    throw err;
  }

  const stem = toSafeFileStem(videoId);
  const titleStem = title ? sanitizeFilename(title, stem) : stem;
  const cleanExt = ext === 'mp3' ? 'mp3' : 'mp4';
  const finalName = `${titleStem}.${cleanExt}`;
  const partName = `${finalName}.part`;
  const expected = Number(expectedBytes) > 0 ? Number(expectedBytes) : 0;

  let partHandle;
  let writable;
  try {
    partHandle = await dir.getFileHandle(partName, { create: true });
    writable = await partHandle.createWritable({ keepExistingData: false });
  } catch (openErr) {
    const err = new Error(openErr?.message || 'Could not create staging file in Device Folder.');
    err.isFolderWriteError = true;
    throw err;
  }
  activePartFiles.add(partName);

  let bytesWritten = 0;
  let closed = false;
  const abortListener = () => {
    // Triggers pipeTo cancellation cleanly when user aborts mid-stream
  };
  if (signal && typeof signal.addEventListener === 'function') {
    signal.addEventListener('abort', abortListener, { once: true });
  }

  const discardPart = async () => {
    if (!closed) {
      try {
        await writable.abort();
      } catch {
        // ignore
      }
      closed = true;
    }
    await removeEntryQuietly(dir, partName);
  };

  try {
    // Prefer zero-RAM TransformStream + pipeTo(writable) so Chrome streams straight to disk
    // without buffering the entire 190+ MB MP4 in JS RAM.
    const canPipeTransform =
      typeof TransformStream !== 'undefined' &&
      typeof response.body.pipeThrough === 'function' &&
      typeof response.body.pipeTo === 'function';

    if (canPipeTransform) {
      const progressTransform = new TransformStream({
        transform(chunk, controller) {
          if (signal?.aborted) {
            const abortErr = new Error('Save cancelled');
            abortErr.name = 'AbortError';
            controller.error(abortErr);
            return;
          }
          const len = chunk?.byteLength || chunk?.length || 0;
          if (len > 0) {
            bytesWritten += len;
            const pct =
              expected > 0 ? Math.min(100, Math.round((bytesWritten / expected) * 100)) : null;
            const finalizing = expected > 0 && bytesWritten >= expected;
            onProgress?.({ bytesWritten, totalBytes: expected, pct, finalizing });
          }
          controller.enqueue(chunk);
        },
        flush() {
          onProgress?.({
            bytesWritten,
            totalBytes: expected || bytesWritten,
            pct: 100,
            finalizing: true,
          });
        },
      });

      try {
        await response.body
          .pipeThrough(progressTransform)
          .pipeTo(writable, signal ? { signal } : undefined);
        closed = true;
      } catch (pipeErr) {
        if (signal?.aborted || pipeErr?.name === 'AbortError') {
          const abortErr = new Error('Save cancelled');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
        const netErr = new Error(
          pipeErr?.message || 'Connection dropped while streaming file to Device Folder.'
        );
        netErr.code = 'NETWORK_INTERRUPTED';
        netErr.isSidecarDisconnect = true;
        throw netErr;
      }
    } else {
      const reader = response.body.getReader();
      try {
        while (true) {
          if (signal?.aborted) {
            const abortErr = new Error('Save cancelled');
            abortErr.name = 'AbortError';
            throw abortErr;
          }
          let chunk;
          try {
            chunk = await reader.read();
          } catch (readErr) {
            if (signal?.aborted || readErr?.name === 'AbortError') {
              const abortErr = new Error('Save cancelled');
              abortErr.name = 'AbortError';
              throw abortErr;
            }
            const netErr = new Error('Connection dropped while saving file from Home Sidecar.');
            netErr.code = 'NETWORK_INTERRUPTED';
            netErr.isSidecarDisconnect = true;
            throw netErr;
          }
          if (chunk.done) break;
          if (chunk.value && chunk.value.byteLength > 0) {
            try {
              await writable.write(chunk.value);
            } catch (writeErr) {
              const err = new Error(writeErr?.message || 'Disk write failed in Device Folder.');
              err.isFolderWriteError = true;
              throw err;
            }
            bytesWritten += chunk.value.byteLength;
            const pct =
              expected > 0 ? Math.min(100, Math.round((bytesWritten / expected) * 100)) : null;
            const finalizing = expected > 0 && bytesWritten >= expected;
            onProgress?.({ bytesWritten, totalBytes: expected, pct, finalizing });
          }
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }

      onProgress?.({
        bytesWritten,
        totalBytes: expected || bytesWritten,
        pct: 100,
        finalizing: true,
      });

      try {
        // Verify stream integrity BEFORE calling writable.close() so truncated files never commit!
        if (bytesWritten <= 0 || (expected > 0 && bytesWritten < expected)) {
          const truncErr = new Error(
            `Incomplete download (${bytesWritten} of ${expected} bytes). Discarded corrupted file.`
          );
          truncErr.code = 'NETWORK_INTERRUPTED';
          truncErr.isIntegrityError = true;
          truncErr.isSidecarDisconnect = true;
          throw truncErr;
        }
        await writable.close();
        closed = true;
      } catch (closeErr) {
        if (closeErr?.code === 'NETWORK_INTERRUPTED') throw closeErr;
        closed = true;
        const err = new Error(closeErr?.message || 'Could not finalize file in Device Folder.');
        err.isFolderWriteError = true;
        throw err;
      }
    }

    if (bytesWritten <= 0) {
      const err = new Error('Downloaded file was empty (0 bytes).');
      err.code = 'NETWORK_INTERRUPTED';
      err.isIntegrityError = true;
      err.isSidecarDisconnect = true;
      throw err;
    }
    if (expected > 0 && bytesWritten !== expected) {
      await removeEntryQuietly(dir, partName);
      await removeEntryQuietly(dir, finalName);
      const err = new Error(
        `Incomplete download (${bytesWritten} of ${expected} bytes). Discarded corrupted file.`
      );
      err.code = 'NETWORK_INTERRUPTED';
      err.isIntegrityError = true;
      err.isSidecarDisconnect = true;
      throw err;
    }

    onProgress?.({
      bytesWritten,
      totalBytes: expected || bytesWritten,
      pct: 100,
      finalizing: true,
    });

    // Verify what actually landed on disk before committing
    const stagedFile = await partHandle.getFile();
    if (stagedFile.size !== bytesWritten) {
      const err = new Error('On-disk size mismatch after write. Discarded corrupted file.');
      err.isIntegrityError = true;
      throw err;
    }

    // Atomic commit: .part -> final name
    let committed = false;
    if (typeof partHandle.move === 'function') {
      try {
        await partHandle.move(finalName);
        committed = true;
      } catch {
        committed = false;
      }
    }
    if (!committed) {
      // Fallback: copy (disk-backed, no JS RAM) into the final file, then delete the .part
      const finalHandle = await dir.getFileHandle(finalName, { create: true });
      const finalWritable = await finalHandle.createWritable({ keepExistingData: false });
      try {
        await finalWritable.write(stagedFile);
        await finalWritable.close();
      } catch (copyErr) {
        try {
          await finalWritable.abort();
        } catch {
          // ignore
        }
        await removeEntryQuietly(dir, finalName);
        const err = new Error(copyErr?.message || 'Could not commit file to Device Folder.');
        err.isFolderWriteError = true;
        throw err;
      }
      await removeEntryQuietly(dir, partName);
    }

    const finalHandle = await dir.getFileHandle(finalName);
    const finalFile = await finalHandle.getFile();
    if (finalFile.size !== bytesWritten) {
      await removeEntryQuietly(dir, finalName);
      const err = new Error('Committed file size mismatch. Discarded corrupted file.');
      err.isIntegrityError = true;
      throw err;
    }

    const savedSubsCount = await writeSubtitlesToDir(dir, titleStem, subtitles);

    registerBoundItemLocation(videoId, {
      dirHandle: dir,
      fileHandle: finalHandle,
      fileName: finalName,
      ext: cleanExt,
      mimeType: cleanExt === 'mp3' ? 'audio/mpeg' : mimeType || 'video/mp4',
      sizeBytes: bytesWritten,
      isExternalFile: titleStem !== stem,
    });

    return {
      file: finalFile,
      localBlobId: `folder:${stem}`,
      storageBackend: 'folder',
      storageSource: 'folder',
      savedToFolder: true,
      fileName: finalName,
      folderFileName: finalName,
      subFolder: subFolder || dir.name || '',
      sizeBytes: bytesWritten,
      mimeType: cleanExt === 'mp3' ? 'audio/mpeg' : mimeType || 'video/mp4',
      savedSubsCount,
    };
  } catch (err) {
    await discardPart();
    if (err?.code === 'NETWORK_INTERRUPTED' || err?.isIntegrityError) {
      await removeEntryQuietly(dir, finalName);
    }
    throw err;
  } finally {
    if (signal && typeof signal.removeEventListener === 'function') {
      signal.removeEventListener('abort', abortListener);
    }
    activePartFiles.delete(partName);
  }
}

/**
 * Write extracted media (<SanitizedTitle>.mp4 or .mp3) and WebVTT captions
 * directly into the linked Device Folder on disk using chunked streaming (`blob.stream().pipeTo`).
 */
export async function saveMediaToFolder(
  videoId,
  { blob, mimeType = 'video/mp4', ext = null, subtitles = [], title = '', subFolder = '' },
  handleOverride = null
) {
  const dir = await ensureWritableHandle(handleOverride);
  if (!dir) {
    const err = new Error('Device Study Folder is not connected or writable.');
    err.isFolderWriteError = true;
    err.needsReconnect = true;
    throw err;
  }
  if (!blob) {
    throw new Error('Missing media blob to write to Device Folder.');
  }

  const stem = toSafeFileStem(videoId);
  const titleStem = title ? sanitizeFilename(title, stem) : stem;
  const isAudio =
    ext === 'mp3' || String(mimeType || '').toLowerCase().startsWith('audio/');
  const cleanExt = isAudio ? 'mp3' : 'mp4';
  const mediaFileName = `${titleStem}.${cleanExt}`;

  const fileHandle = await dir.getFileHandle(mediaFileName, { create: true });
  const writable = await fileHandle.createWritable({ keepExistingData: false });
  try {
    if (typeof blob.stream === 'function') {
      await blob.stream().pipeTo(writable);
    } else {
      await writable.write(blob);
      await writable.close();
    }
  } catch (writeErr) {
    try {
      await writable.abort();
    } catch {
      // ignore
    }
    throw writeErr;
  }

  // Save extracted WebVTT tracks alongside the video as <SanitizedTitle>.<lang>.vtt
  const savedSubsCount = await writeSubtitlesToDir(dir, titleStem, subtitles);

  registerBoundItemLocation(videoId, {
    dirHandle: dir,
    fileHandle,
    fileName: mediaFileName,
    ext: cleanExt,
    mimeType: isAudio ? 'audio/mpeg' : mimeType || 'video/mp4',
    sizeBytes: blob.size,
    isExternalFile: titleStem !== stem,
  });

  return {
    localBlobId: `folder:${stem}`,
    storageBackend: 'folder',
    storageSource: 'folder',
    savedToFolder: true,
    fileName: mediaFileName,
    folderFileName: mediaFileName,
    subFolder: subFolder || dir.name || '',
    sizeBytes: blob.size,
    mimeType: isAudio ? 'audio/mpeg' : mimeType || 'video/mp4',
    savedSubsCount,
  };
}

/**
 * Write an AI-dubbed 128kbps MP3 track directly to the linked Device Folder (or the item's playlist subfolder)
 * as {videoId}.dub.{lang}.mp3.
 */
export async function saveDubToFolder(
  videoId,
  { lang = 'es', blob },
  handleOverride = null
) {
  const bound = getBoundItemLocation(videoId);
  const dir = await ensureWritableHandle(handleOverride || bound?.dirHandle || activeFolderHandle);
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

async function collectSubtitlesFromDir(dir, stems = []) {
  const subtitles = [];
  const validStems = Array.from(new Set((Array.isArray(stems) ? stems : [stems]).filter(Boolean)));
  if (!dir || validStems.length === 0) return subtitles;
  const seenLangs = new Set();

  try {
    for await (const [name, entry] of dir.entries()) {
      if (entry.kind !== 'file' || !name.toLowerCase().endsWith('.vtt')) continue;
      for (const s of validStems) {
        const vttPrefix = `${s}.`;
        if (!name.startsWith(vttPrefix)) continue;
        const middle = name.slice(vttPrefix.length, -4);
        if (!middle || middle.startsWith('dub.') || seenLangs.has(middle)) continue;
        try {
          const subFile = await entry.getFile();
          const vttText = await subFile.text();
          if (vttText && vttText.trim()) {
            seenLangs.add(middle);
            subtitles.push({
              lang: middle,
              label: formatLangLabel(middle),
              vtt: vttText,
            });
          }
        } catch {
          // ignore unreadable subtitle
        }
        break;
      }
    }
  } catch {
    // ignore directory iteration error
  }
  subtitles.sort((a, b) => a.lang.length - b.lang.length || a.lang.localeCompare(b.lang));
  return subtitles;
}

/**
 * Resolve a saved `subFolder` label (e.g. "StudyMedia / 2026" or "2026") to a DirectoryHandle
 * relative to `rootDir` when available.
 */
async function resolveSubFolderFromLabel(rootDir, subFolderLabel) {
  if (!rootDir || !subFolderLabel) return null;
  const raw = String(subFolderLabel).trim();
  if (!raw) return null;
  const parts = raw
    .split('/')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;

  // Strip leading root folder name if pathLabel includes it (e.g. "StudyMedia / 2026" -> ["2026"])
  const startIdx = parts[0].toLowerCase() === String(rootDir.name || '').trim().toLowerCase() ? 1 : 0;
  const relParts = parts.slice(startIdx);
  if (relParts.length === 0) return rootDir;

  let cur = rootDir;
  for (const seg of relParts) {
    try {
      cur = await cur.getDirectoryHandle(seg, { create: false });
    } catch {
      return null;
    }
  }
  return cur;
}

/**
 * Helper to try resolving a media file inside a single DirectoryHandle using exact filename,
 * sanitized YouTube title stem, or videoId stem.
 */
async function probeDirForMedia(dir, { hintFileName, candidateStems, videoId }) {
  if (!dir) return null;

  if (hintFileName) {
    try {
      const fh = await dir.getFileHandle(hintFileName);
      const file = await fh.getFile();
      const ext = hintFileName.includes('.')
        ? hintFileName.split('.').pop().toLowerCase()
        : 'mp4';
      registerBoundItemLocation(videoId, {
        dirHandle: dir,
        fileHandle: fh,
        fileName: file.name,
        ext,
        sizeBytes: file.size,
      });
      return { file, ext, dir };
    } catch {
      // fall through to stem patterns
    }
  }

  for (const candidateStem of candidateStems) {
    for (const candidateExt of ['mp4', 'mp3', 'webm', 'm4a']) {
      try {
        const fh = await dir.getFileHandle(`${candidateStem}.${candidateExt}`);
        const file = await fh.getFile();
        registerBoundItemLocation(videoId, {
          dirHandle: dir,
          fileHandle: fh,
          fileName: file.name,
          ext: candidateExt,
          sizeBytes: file.size,
        });
        return { file, ext: candidateExt, dir };
      } catch {
        // try next extension
      }
    }
  }

  return null;
}

/**
 * Scan a directory for a >= 90% fuzzy title match against `title` (used for legacy root fallback).
 */
async function probeDirFuzzyMatch(dir, { title, stem, videoId, threshold = 0.9 }) {
  if (!dir || !title) return null;
  let best = null;
  try {
    for await (const [name, entry] of dir.entries()) {
      if (entry.kind !== 'file') continue;
      if (name.toLowerCase().endsWith('.part')) continue;
      if (!/\.(mp4|mp3|webm|m4a)$/i.test(name)) continue;
      const score = computeTitleSimilarity(name, title, stem);
      if (score >= threshold && (!best || score > best.score)) {
        best = { name, entry, score };
      }
    }
  } catch {
    return null;
  }
  if (!best) return null;
  try {
    const file = await best.entry.getFile();
    const ext = best.name.includes('.') ? best.name.split('.').pop().toLowerCase() : 'mp4';
    registerBoundItemLocation(videoId, {
      dirHandle: dir,
      fileHandle: best.entry,
      fileName: file.name,
      ext,
      sizeBytes: file.size,
    });
    return { file, ext, dir };
  } catch {
    return null;
  }
}

/**
 * Read a media file using strict priority fallback order:
 * 1. Device Folder (Exact): saved `subFolder` + saved `fileName` (or fast-path bound handle).
 * 2. Device Folder (Playlist Subfolder): `<SanitizedPlaylistName>/<SanitizedYouTubeTitle>.<ext>`.
 * 3. Device Folder (Root Legacy): root Study Folder matching saved `fileName`, `videoId`, or >= 90% fuzzy title match.
 * (Step 4 — IndexedDB fallback — is handled by the caller `HTML5Adapter`.)
 */
export async function readMediaFromFolder(videoId, handleOverride = null, hints = {}) {
  if (!videoId) return null;
  const stem = toSafeFileStem(videoId);
  const bound = boundItemLocations.get(stem);

  let mediaFile = null;
  let ext = null;
  let resolvedDir = null;

  const hintFileName = hints?.fileName || hints?.folderFileName || bound?.fileName || '';
  const hintTitleStem = hints?.title ? sanitizeFilename(hints.title, '') : '';
  const candidateStems = Array.from(new Set([hintTitleStem, stem].filter(Boolean)));

  // Fast path: previously bound file handle
  if (bound && (!handleOverride || handleOverride === bound.dirHandle)) {
    try {
      if (bound.fileHandle) {
        mediaFile = await bound.fileHandle.getFile();
      } else if (bound.dirHandle && bound.fileName) {
        const fh = await bound.dirHandle.getFileHandle(bound.fileName);
        mediaFile = await fh.getFile();
      }
      if (mediaFile) {
        ext =
          bound.ext ||
          (mediaFile.name.includes('.') ? mediaFile.name.split('.').pop().toLowerCase() : 'mp4');
        resolvedDir = bound.dirHandle;
      }
    } catch {
      mediaFile = null;
    }
  }

  // Step 1: Device Folder (Exact) — saved `subFolder` + saved `fileName`
  if (!mediaFile && !handleOverride && activeFolderHandle && hints?.subFolder) {
    const exactDir = await resolveSubFolderFromLabel(activeFolderHandle, hints.subFolder);
    if (exactDir) {
      const hit = await probeDirForMedia(exactDir, { hintFileName, candidateStems, videoId });
      if (hit) {
        mediaFile = hit.file;
        ext = hit.ext;
        resolvedDir = hit.dir;
      }
    }
  }

  // Step 2: Device Folder (Playlist Subfolder) — `<SanitizedPlaylistName>/<SanitizedYouTubeTitle>.<ext>`
  if (!mediaFile) {
    const playlistCandidateDirs = [];
    if (handleOverride) {
      playlistCandidateDirs.push(handleOverride);
    } else {
      if (bound?.dirHandle) playlistCandidateDirs.push(bound.dirHandle);
      if (hints?.playlistId && knownPlaylistSubfolders.has(hints.playlistId)) {
        const d = knownPlaylistSubfolders.get(hints.playlistId);
        if (d && !playlistCandidateDirs.includes(d)) playlistCandidateDirs.push(d);
      }
      if (activeFolderHandle && hints?.playlistName) {
        const plSubName = sanitizePlaylistFolderName(hints.playlistName);
        try {
          const d = await activeFolderHandle.getDirectoryHandle(plSubName, { create: false });
          if (d && !playlistCandidateDirs.includes(d)) playlistCandidateDirs.push(d);
        } catch {
          // subfolder does not exist yet
        }
      }
      for (const subDir of knownPlaylistSubfolders.values()) {
        if (subDir && !playlistCandidateDirs.includes(subDir)) playlistCandidateDirs.push(subDir);
      }
    }

    for (const dir of playlistCandidateDirs) {
      const hit = await probeDirForMedia(dir, { hintFileName, candidateStems, videoId });
      if (hit) {
        mediaFile = hit.file;
        ext = hit.ext;
        resolvedDir = hit.dir;
        break;
      }
    }
  }

  // Step 3: Device Folder (Root Legacy) — saved `fileName`, `videoId`, or >= 90% fuzzy title match
  if (!mediaFile && !handleOverride && activeFolderHandle) {
    const rootHit = await probeDirForMedia(activeFolderHandle, {
      hintFileName,
      candidateStems,
      videoId,
    });
    if (rootHit) {
      mediaFile = rootHit.file;
      ext = rootHit.ext;
      resolvedDir = rootHit.dir;
    } else if (hints?.title) {
      const fuzzyHit = await probeDirFuzzyMatch(activeFolderHandle, {
        title: hints.title,
        stem,
        videoId,
        threshold: 0.9,
      });
      if (fuzzyHit) {
        mediaFile = fuzzyHit.file;
        ext = fuzzyHit.ext;
        resolvedDir = fuzzyHit.dir;
      }
    }
  }

  if (!mediaFile) return null;

  const mediaBaseStem = mediaFile.name.replace(/\.(mp4|mp3|webm|m4a)$/i, '');
  const subtitles = await collectSubtitlesFromDir(
    resolvedDir || handleOverride || activeFolderHandle,
    [mediaBaseStem, stem]
  );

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
    storageSource: 'folder',
  };
}

/**
 * Read a specific AI-dubbed MP3 ({videoId}.dub.{lang}.mp3) from the item's playlist subfolder or root folder.
 */
export async function readDubFromFolder(videoId, dubIdOrLang, handleOverride = null) {
  if (!videoId || !dubIdOrLang) return null;
  const bound = getBoundItemLocation(videoId);
  const candidateDirs = handleOverride
    ? [handleOverride]
    : [bound?.dirHandle, activeFolderHandle].filter(Boolean);
  if (candidateDirs.length === 0) return null;

  const stem = toSafeFileStem(videoId);
  const raw = String(dubIdOrLang).trim();
  const langPart = raw.startsWith('dub:') ? raw.split(':')[1] : raw;
  const safeLang =
    String(langPart || '')
      .toLowerCase()
      .split('-')[0]
      .replace(/[^a-z0-9_-]/g, '');
  if (!safeLang) return null;

  for (const dir of candidateDirs) {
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
      // try next candidate dir
    }
  }
  return null;
}

/**
 * List all AI-dubbed MP3 tracks ({videoId}.dub.{lang}.mp3) present in the item's playlist subfolder or root folder.
 */
export async function listFolderDubs(videoId, handleOverride = null) {
  if (!videoId) return [];
  const bound = getBoundItemLocation(videoId);
  const candidateDirs = handleOverride
    ? [handleOverride]
    : [bound?.dirHandle, activeFolderHandle].filter(Boolean);
  if (candidateDirs.length === 0) return [];

  const stem = toSafeFileStem(videoId);
  const prefix = `${stem}.dub.`;
  const dubs = [];
  const seenLangs = new Set();

  for (const dir of candidateDirs) {
    try {
      for await (const [name, entry] of dir.entries()) {
        if (entry.kind !== 'file') continue;
        if (!name.startsWith(prefix) || !name.toLowerCase().endsWith('.mp3')) continue;
        const lang = name.slice(prefix.length, -4).split('.')[0].toLowerCase();
        if (!lang || seenLangs.has(lang)) continue;
        seenLangs.add(lang);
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
  }
  return dubs;
}

/**
 * Delete {videoId}.mp4 / .mp3 (or bound external file) and associated {videoId}.{lang}.vtt files from disk.
 */
export async function deleteMediaFromFolder(
  videoId,
  { includeDubs = false } = {},
  handleOverride = null
) {
  if (!videoId) return false;
  const stem = toSafeFileStem(videoId);
  const bound = boundItemLocations.get(stem);
  const targetDir = await ensureWritableHandle(
    handleOverride || bound?.dirHandle || activeFolderHandle
  );
  if (!targetDir) return false;

  let removedAny = false;

  if (bound?.fileName && (!handleOverride || handleOverride === bound.dirHandle)) {
    try {
      await targetDir.removeEntry(bound.fileName);
      removedAny = true;
    } catch {
      // file didn't exist
    }
  }

  for (const ext of ['mp4', 'mp3', 'webm', 'm4a']) {
    try {
      await targetDir.removeEntry(`${stem}.${ext}`);
      removedAny = true;
    } catch {
      // file didn't exist
    }
  }

  const prefix = `${stem}.`;
  try {
    const toRemove = [];
    for await (const [name, entry] of targetDir.entries()) {
      if (entry.kind !== 'file' || !name.startsWith(prefix)) continue;
      const lower = name.toLowerCase();
      if (lower.endsWith('.vtt')) {
        toRemove.push(name);
      } else if (includeDubs && name.startsWith(`${stem}.dub.`) && lower.endsWith('.mp3')) {
        toRemove.push(name);
      }
    }
    for (const fname of toRemove) {
      await targetDir.removeEntry(fname).catch(() => {});
    }
  } catch {
    // ignore
  }

  unregisterBoundItemLocation(videoId);
  return removedAny;
}

/**
 * Detailed single-pass scan of a directory handle:
 * Returns `{ inventory, mediaFiles }` where:
 * - `inventory`: Map keyed by stem -> `{ stem, hasMedia, fileName, ext, mimeType, sizeBytes, fileHandle, subtitles, dubs }`
 * - `mediaFiles`: Array of `{ name, stem, ext, mimeType, sizeBytes, fileHandle }` for scoped fuzzy title matching.
 */
export async function scanFolderDirectoryDetailed(handleOverride = null) {
  const dir = handleOverride || activeFolderHandle;
  const inventory = new Map();
  const mediaFiles = [];
  if (!dir) return { inventory, mediaFiles };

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

      // 0) Ignore in-flight / orphaned staging files — never bind a partial download
      if (/\.part$/i.test(name) || /\.crswap$/i.test(name)) continue;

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
        const mimeType =
          ext === 'mp3'
            ? 'audio/mpeg'
            : ext === 'm4a'
            ? 'audio/mp4'
            : ext === 'webm'
            ? 'video/webm'
            : 'video/mp4';

        let sizeBytes = 0;
        try {
          const f = await entry.getFile();
          sizeBytes = f.size;
        } catch {
          sizeBytes = 0;
        }
        if (sizeBytes <= 0) continue;

        mediaFiles.push({
          name,
          stem,
          ext,
          mimeType,
          sizeBytes,
          fileHandle: entry,
        });

        const rec = ensureEntry(stem);
        // Prefer mp4 over mp3 if both exist in folder
        if (!rec.hasMedia || (rec.ext === 'mp3' && ext === 'mp4')) {
          rec.hasMedia = true;
          rec.fileName = name;
          rec.ext = ext;
          rec.fileHandle = entry;
          rec.mimeType = mimeType;
          rec.sizeBytes = sizeBytes;
        }
      }
    }
  } catch {
    // Permission lost or directory unreadable
  }

  return { inventory, mediaFiles };
}

/**
 * Single-pass scan of the linked Device Folder for auto-binding playlist items by {videoId}.{mp4|mp3}.
 * Returns a Map keyed by filename stem -> { stem, fileName, ext, mimeType, sizeBytes, subtitles: string[], dubs: string[] }.
 */
export async function scanFolderInventory(handleOverride = null) {
  const { inventory } = await scanFolderDirectoryDetailed(handleOverride);
  return inventory;
}

/**
 * Migrate a single offline lecture (plus any WebVTT captions and AI dub MP3s)
 * from IndexedDB directly into the linked Device Study Folder using deterministic
 * {videoId}.{mp4|mp3} naming, then free the old IndexedDB blob.
 */
export async function migrateIndexedDbItemToFolder(
  item,
  { getMediaFile, deleteMediaFile, subFolder = '' },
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
    const existing = await readMediaFromFolder(item.id, dir, {
      fileName: item.fileName || item.folderFileName,
      title: item.title,
    });
    if (existing?.blob) {
      return {
        localBlobId: existing.id,
        storageBackend: 'folder',
        storageSource: 'folder',
        savedToFolder: true,
        fileName: existing.fileName,
        folderFileName: existing.fileName,
        subFolder: subFolder || item.subFolder || dir.name || '',
        isOfflineReady: true,
        mimeType: existing.mimeType,
        sizeBytes: existing.sizeBytes,
        hasSubtitles: (existing.subtitles?.length || 0) > 0 || Boolean(item.hasSubtitles),
        updatedAt: Date.now(),
      };
    }
  }

  const candidateIdbKeys = Array.from(
    new Set(
      [oldBlobId, item?.id, item?.videoId].filter(
        (k) => k && !String(k).startsWith('folder:')
      )
    )
  );
  let record = null;
  let foundIdbKey = null;
  for (const key of candidateIdbKeys) {
    const rec = await getMediaFile(key).catch(() => null);
    if (rec && rec.blob) {
      record = rec;
      foundIdbKey = key;
      break;
    }
  }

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
      title: item.title || record.fileName || '',
      subFolder: subFolder || dir.name || '',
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

  // Free browser IndexedDB storage quota ONLY after the Device Folder write succeeded
  if (foundIdbKey && typeof deleteMediaFile === 'function') {
    await deleteMediaFile(foundIdbKey).catch(() => {});
  }

  return {
    sourceType: 'local',
    localBlobId: saved.localBlobId,
    storageBackend: 'folder',
    storageSource: 'folder',
    savedToFolder: true,
    fileName: saved.fileName,
    folderFileName: saved.fileName,
    subFolder: saved.subFolder,
    isOfflineReady: true,
    mimeType: saved.mimeType,
    sizeBytes: saved.sizeBytes,
    hasSubtitles: saved.savedSubsCount > 0 || Boolean(item.hasSubtitles),
    updatedAt: Date.now(),
  };
}
