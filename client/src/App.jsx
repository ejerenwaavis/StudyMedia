import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { arrayMove } from '@dnd-kit/sortable';
import {
  Play,
  Pause,
  RotateCcw,
  RotateCw,
  Plus,
  Sun,
  Moon,
  Lock,
  Unlock,
  Headphones,
  Settings,
  Download,
  Car,
  BookOpen,
  Monitor,
  SkipBack,
  SkipForward,
  Radio,
  Link2,
  Upload,
  WifiOff,
  Loader2,
  CheckCircle2,
  AlertCircle,
  HardDrive,
  RefreshCw,
  ListPlus,
  FolderOpen,
  FolderCheck,
  Cloud,
  Server,
} from 'lucide-react';
import VideoPlayer from './components/VideoPlayer';
import QueuePanel from './components/QueuePanel';
import CarControlDeck from './components/CarControlDeck';
import SettingsModal from './components/SettingsModal';
import SpeedPopover from './components/SpeedPopover';
import CaptionPopover from './components/CaptionPopover';
import AudioTrackPopover from './components/AudioTrackPopover';
import AuthGate from './components/AuthGate';
import { useMediaSession } from './hooks/useMediaSession';
import { useWakeLock } from './hooks/useWakeLock';
import { useOnlineStatus } from './hooks/useOnlineStatus';
import { formatTime } from './utils/youtube';
import {
  getSavedAuth,
  clearAuth,
  authFetch,
  fetchCurrentUser,
} from './utils/authClient';
import {
  uploadLocalItemToR2,
  downloadR2ItemOffline,
  deleteR2CloudObject,
  uploadDubBlobToR2,
  checkR2Status,
} from './utils/r2Client';
import {
  detectSourceFromUrl,
  createLocalQueueItem,
  normalizeQueueItem,
  fetchSourceMetadata,
  fetchYouTubePlaylist,
  getExternalUrl,
} from './utils/sourceDetector';
import {
  saveMediaFile,
  getMediaFile,
  saveMediaDub,
  deleteMediaFile,
  clearAllMediaFiles,
  extractMediaInfo,
  getTotalStoredBytes,
  listMediaFilesMetadata,
} from './storage/mediaDB';
import {
  isFolderStorageSupported,
  requestPersistentStorage,
  getStoredFolderStatus,
  pickAndLinkDeviceFolder,
  reconnectDeviceFolder,
  unlinkDeviceFolder,
  getActiveFolderHandle,
  hasConfiguredDeviceFolder,
  needsDeviceFolderReconnect,
  getPlaylistFolderDisplayInfo,
  getPlaylistSubfolderHandle,
  pickPlaylistCustomFolder,
  resetPlaylistCustomFolder,
  sanitizeFilename,
  sanitizePlaylistFolderName,
  registerBoundItemLocation,
  saveMediaToFolder,
  readMediaFromFolder,
  saveDubToFolder,
  deleteMediaFromFolder,
  scanFolderDirectoryDetailed,
  cleanupOrphanPartFiles,
  toSafeFileStem,
  migrateIndexedDbItemToFolder,
} from './storage/folderStorage';
import { matchPlaylistExternalFiles } from './utils/titleMatcher';
import {
  checkSidecarHealth,
  extractViaSidecar,
  generateDubViaSidecar,
  enqueueDubViaSidecar,
  fetchDubQueueStatus,
  downloadQueuedDubViaSidecar,
  loadSidecarConfig,
  saveSidecarConfig,
  loadPreferredQuality,
  savePreferredQuality,
  normalizeVideoQuality,
  DEFAULT_FALLBACK_CONVERTER_URL,
} from './utils/sidecarClient';
import {
  UnifiedSidecarQueue,
  loadDownloadPacing,
  saveDownloadPacing,
} from './utils/playlistDownloader';

const STORAGE_KEY = 'studymedia_state_v1';
const DEFAULT_PLAYLIST_ID = 'default';
const INTERVAL_PRESETS = [5, 10, 15, 30, 60];
const AUTO_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const VALID_SORT_MODES = ['custom', 'newly_added', 'date_released', 'oldest_first', 'title_az'];

function getSortedPlaylistItems(items, sortBy = 'custom') {
  if (!Array.isArray(items) || items.length <= 1 || !sortBy || sortBy === 'custom') {
    return Array.isArray(items) ? items : [];
  }
  const list = [...items];
  const getReleaseTs = (item) => {
    const pub = item?.publishedAt ? Date.parse(item.publishedAt) : NaN;
    if (Number.isFinite(pub)) return pub;
    return Number(item?.addedAt) || Date.parse(item?.lastWatchedAt || '') || 0;
  };
  const getAddedTs = (item) =>
    Number(item?.addedAt) || Date.parse(item?.lastWatchedAt || '') || 0;

  if (sortBy === 'newly_added') {
    list.sort((a, b) => getAddedTs(b) - getAddedTs(a));
  } else if (sortBy === 'date_released') {
    list.sort((a, b) => getReleaseTs(b) - getReleaseTs(a));
  } else if (sortBy === 'oldest_first') {
    list.sort((a, b) => getReleaseTs(a) - getReleaseTs(b));
  } else if (sortBy === 'title_az') {
    list.sort((a, b) =>
      String(a?.title || '').localeCompare(String(b?.title || ''), undefined, {
        numeric: true,
        sensitivity: 'base',
      })
    );
  }
  return list;
}

function createDefaultPlaylist(items = []) {
  const now = Date.now();
  return {
    id: DEFAULT_PLAYLIST_ID,
    name: 'Study Queue',
    isSharedWithFriends: false,
    isOwner: true,
    sourcePlaylistUrl: null,
    sourcePlaylistId: null,
    lastSyncedAt: null,
    autoSync: false,
    autoDownloadNew: false,
    autoDownloadFormat: 'mp4',
    sortBy: 'custom',
    createdAt: now,
    updatedAt: now,
    items,
  };
}

function normalizePlaylists(rawPlaylists) {
  if (!Array.isArray(rawPlaylists) || rawPlaylists.length === 0) return null;
  const cleaned = rawPlaylists
    .filter((pl) => pl && typeof pl === 'object')
    .map((pl, idx) => {
      const id = String(pl.id || pl.playlistId || `pl_${Date.now()}_${idx}`);
      const items = Array.isArray(pl.items)
        ? pl.items.map(normalizeQueueItem).filter(Boolean)
        : [];

      // Backfill sourcePlaylistId / sourcePlaylistUrl for existing YouTube-created playlists
      let sourcePlaylistId = pl.sourcePlaylistId || null;
      let sourcePlaylistUrl = pl.sourcePlaylistUrl || null;
      if (!sourcePlaylistId && !sourcePlaylistUrl && id !== DEFAULT_PLAYLIST_ID && items.length > 0) {
        const ytPlIds = items.map((i) => i.playlistId).filter(Boolean);
        if (ytPlIds.length > 0) {
          const firstPlId = ytPlIds[0];
          const matchCount = ytPlIds.filter((pid) => pid === firstPlId).length;
          if (matchCount >= Math.ceil(items.length * 0.6)) {
            sourcePlaylistId = firstPlId;
            sourcePlaylistUrl = `https://www.youtube.com/playlist?list=${firstPlId}`;
          }
        }
      }
      if (sourcePlaylistId && !sourcePlaylistUrl) {
        sourcePlaylistUrl = `https://www.youtube.com/playlist?list=${sourcePlaylistId}`;
      }

      const hasSource = Boolean(sourcePlaylistUrl);
      const sortBy = VALID_SORT_MODES.includes(pl.sortBy) ? pl.sortBy : 'custom';

      return {
        id,
        name:
          String(pl.name || (idx === 0 ? 'Study Queue' : `Playlist ${idx + 1}`)).trim() ||
          'Study Queue',
        isSharedWithFriends: Boolean(pl.isSharedWithFriends),
        isOwner: pl.isOwner !== undefined ? Boolean(pl.isOwner) : true,
        ownerName: pl.ownerName || null,
        sourcePlaylistUrl,
        sourcePlaylistId,
        lastSyncedAt: pl.lastSyncedAt ? Number(pl.lastSyncedAt) : null,
        autoSync: pl.autoSync !== undefined ? Boolean(pl.autoSync) : hasSource,
        autoDownloadNew: Boolean(pl.autoDownloadNew),
        autoDownloadFormat: pl.autoDownloadFormat === 'mp3' ? 'mp3' : 'mp4',
        sortBy,
        createdAt: Number(pl.createdAt) || Date.now(),
        updatedAt: Number(pl.updatedAt) || Number(pl.createdAt) || Date.now(),
        items,
      };
    });
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * Offline-first merge of localStorage playlists with MongoDB server playlists.
 * - Newest `updatedAt` wins at both playlist and item level.
 * - NEVER overwrites non-empty local playlists with an empty server array.
 * - Respects explicit `deletedPlaylistIds` tombstones so deleted playlists don't resurrect.
 * - Preserves device-local offline flags (`isOfflineReady`, `localBlobId`, `storageBackend`),
 *   cloud `r2Key` refs, `dubs`, and highest playback timestamps without clobbering cloud order.
 */
function mergeServerPlaylists(localPlaylists, serverPlaylists, deletedIdsInput = []) {
  const deletedSet = new Set(
    (Array.isArray(deletedIdsInput) ? deletedIdsInput : []).map((id) => String(id || '').trim()).filter(Boolean)
  );
  const localList = (Array.isArray(localPlaylists) ? localPlaylists : []).filter(
    (pl) => !deletedSet.has(pl.id)
  );
  const serverList = (normalizePlaylists(serverPlaylists) || []).filter(
    (pl) => !deletedSet.has(pl.id)
  );

  // Never wipe non-empty local playlists when server returns empty
  if (serverList.length === 0) {
    const hasLocalContent = localList.some(
      (pl) => (pl.isOwner !== false && pl.items.length > 0) || pl.id !== DEFAULT_PLAYLIST_ID
    );
    return {
      merged: localList.length > 0 ? localList : [createDefaultPlaylist([])],
      shouldPushLocal: hasLocalContent || deletedSet.size > 0,
    };
  }

  // Collect all device-local offline IndexedDB/Folder blobs so cloud sync never drops offline readiness
  const localItemById = new Map();
  for (const pl of localList) {
    for (const item of pl.items || []) {
      const prev = localItemById.get(item.id);
      if (
        !prev ||
        item.isOfflineReady ||
        (item.updatedAt || 0) > (prev.updatedAt || 0) ||
        (item.lastPosition || 0) > (prev.lastPosition || 0)
      ) {
        localItemById.set(item.id, item);
      }
    }
  }

  const mergeDubLists = (listA, listB) => {
    const byId = new Map();
    for (const src of [listA, listB]) {
      if (!Array.isArray(src)) continue;
      for (const d of src) {
        if (!d || (!d.id && !d.lang)) continue;
        const id = String(d.id || `dub:${d.lang}`);
        const prev = byId.get(id);
        byId.set(id, {
          ...(prev || {}),
          ...d,
          id,
          r2Key: d.r2Key || prev?.r2Key || null,
          sizeBytes: d.sizeBytes || prev?.sizeBytes || 0,
        });
      }
    }
    return Array.from(byId.values());
  };

  const mergeItemPair = (primaryItem, secondaryItem) => {
    if (!secondaryItem) return primaryItem;
    const localCopy = localItemById.get(primaryItem.id) || secondaryItem;
    const isFolderLocal =
      localCopy?.storageSource === 'folder' ||
      localCopy?.storageBackend === 'folder' ||
      localCopy?.savedToFolder === true ||
      String(localCopy?.localBlobId || '').startsWith('folder:');
    const hasLocalOffline = Boolean(
      localCopy?.isOfflineReady && (localCopy?.localBlobId || isFolderLocal)
    );
    const resolvedR2Key = primaryItem.r2Key || secondaryItem.r2Key || null;
    const primaryNewer = (primaryItem.updatedAt || 0) >= (secondaryItem.updatedAt || 0);
    const base = primaryNewer ? primaryItem : secondaryItem;
    const other = primaryNewer ? secondaryItem : primaryItem;
    const resolvedStorageBackend = hasLocalOffline
      ? isFolderLocal
        ? 'folder'
        : localCopy.storageBackend || 'idb'
      : null;

    return {
      ...other,
      ...base,
      r2Key: resolvedR2Key,
      localBlobId: hasLocalOffline
        ? localCopy.localBlobId || (isFolderLocal ? `folder:${toSafeFileStem(primaryItem.id)}` : null)
        : null,
      storageBackend: resolvedStorageBackend,
      storageSource: resolvedStorageBackend,
      savedToFolder: Boolean(hasLocalOffline && isFolderLocal),
      fileName: hasLocalOffline ? localCopy.fileName || localCopy.folderFileName || null : null,
      folderFileName: hasLocalOffline ? localCopy.folderFileName || localCopy.fileName || null : null,
      subFolder: hasLocalOffline ? localCopy.subFolder || null : null,
      exportedToFiles: Boolean(
        localCopy?.exportedToFiles || base.exportedToFiles || other.exportedToFiles
      ),
      isOfflineReady: hasLocalOffline,
      sourceType: hasLocalOffline
        ? 'local'
        : resolvedR2Key
        ? 'r2'
        : base.sourceType === 'local'
        ? other.sourceType || 'youtube'
        : base.sourceType,
      sizeBytes: localCopy?.sizeBytes || base.sizeBytes || other.sizeBytes || null,
      resolution: localCopy?.resolution || base.resolution || other.resolution || null,
      lastPosition: Math.max(primaryItem.lastPosition || 0, secondaryItem.lastPosition || 0),
      pinnedOffline: Boolean(base.pinnedOffline ?? other.pinnedOffline),
      publishedAt: base.publishedAt || other.publishedAt || null,
      addedAt: Math.min(
        Number(primaryItem.addedAt) || Infinity,
        Number(secondaryItem.addedAt) || Infinity
      ) === Infinity
        ? Date.now()
        : Math.min(
            Number(primaryItem.addedAt) || Date.now(),
            Number(secondaryItem.addedAt) || Date.now()
          ),
      updatedAt: Math.max(Number(primaryItem.updatedAt) || 0, Number(secondaryItem.updatedAt) || 0) || Date.now(),
      completedAt: base.completedAt || other.completedAt || null,
      dubs: mergeDubLists(secondaryItem.dubs, primaryItem.dubs),
    };
  };

  const hydrateRemoteItem = (remoteItem) => {
    const localCopy = localItemById.get(remoteItem.id);
    return localCopy ? mergeItemPair(remoteItem, localCopy) : remoteItem;
  };

  const localOwnedById = new Map(
    localList.filter((pl) => pl.isOwner !== false).map((pl) => [pl.id, pl])
  );
  const serverOwnedById = new Map(
    serverList.filter((pl) => pl.isOwner !== false).map((pl) => [pl.id, pl])
  );
  const serverShared = serverList.filter((pl) => pl.isOwner === false);

  const mergedOwned = [];
  const seenIds = new Set();
  let shouldPushLocal = deletedSet.size > 0;

  // 1. Merge playlists present on server (newest updatedAt wins, preserving local offline blobs & r2Keys)
  for (const [id, remotePl] of serverOwnedById.entries()) {
    seenIds.add(id);
    const localPl = localOwnedById.get(id);
    if (!localPl) {
      mergedOwned.push({
        ...remotePl,
        items: remotePl.items.map(hydrateRemoteItem),
      });
    } else if ((localPl.updatedAt || 0) > (remotePl.updatedAt || 0)) {
      // Local playlist is strictly newer -> keep local metadata & item order, absorb any remote r2Keys/dubs
      const remoteItemMap = new Map(remotePl.items.map((i) => [i.id, i]));
      mergedOwned.push({
        ...localPl,
        items: localPl.items.map((item) => mergeItemPair(item, remoteItemMap.get(item.id))),
      });
      shouldPushLocal = true;
    } else {
      // Server playlist is newer or equal -> adopt server metadata & item order, keep local offline flags + purely local files
      const localItemMap = new Map(localPl.items.map((i) => [i.id, i]));
      const remoteIds = new Set(remotePl.items.map((i) => i.id));
      const localOnlyOffline = localPl.items.filter(
        (i) => !remoteIds.has(i.id) && i.isOfflineReady && !i.sourceUrl && !i.r2Key
      );
      mergedOwned.push({
        ...remotePl,
        sourcePlaylistUrl: remotePl.sourcePlaylistUrl || localPl.sourcePlaylistUrl || null,
        sourcePlaylistId: remotePl.sourcePlaylistId || localPl.sourcePlaylistId || null,
        lastSyncedAt: Math.max(remotePl.lastSyncedAt || 0, localPl.lastSyncedAt || 0) || null,
        sortBy: remotePl.sortBy || localPl.sortBy || 'custom',
        items: [
          ...remotePl.items.map((rItem) =>
            mergeItemPair(rItem, localItemMap.get(rItem.id) || localItemById.get(rItem.id))
          ),
          ...localOnlyOffline,
        ],
      });
    }
  }

  // 2. Preserve any locally created owned playlists not yet on server
  for (const [id, localPl] of localOwnedById.entries()) {
    if (!seenIds.has(id)) {
      if (localPl.items.length > 0 || id !== DEFAULT_PLAYLIST_ID) {
        mergedOwned.push(localPl);
        shouldPushLocal = true;
      }
    }
  }

  // Ensure at least one owned playlist always exists
  if (mergedOwned.length === 0) {
    mergedOwned.push(createDefaultPlaylist([]));
  }

  // 3. Append friend-shared playlists (hydrating any local offline copies)
  const mergedShared = serverShared.map((pl) => ({
    ...pl,
    isOwner: false,
    items: pl.items.map(hydrateRemoteItem),
  }));

  return {
    merged: [...mergedOwned, ...mergedShared],
    shouldPushLocal,
  };
}

/**
 * Load state from localStorage and cleanly migrate any legacy flat `items` queue
 * into the new named `playlists` array without losing any items or timestamps.
 */
function loadLocalState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return {
        playlists: [createDefaultPlaylist([])],
        activePlaylistId: DEFAULT_PLAYLIST_ID,
        history: [],
      };
    }

    const parsed = JSON.parse(raw);

    // Case 1: Already migrated to named playlists
    const existingPlaylists = normalizePlaylists(parsed?.playlists);
    if (existingPlaylists) {
      const normalizedHistory = Array.isArray(parsed.history)
        ? parsed.history.map(normalizeQueueItem).filter(Boolean)
        : [];
      const activePlaylistId = existingPlaylists.some((p) => p.id === parsed.activePlaylistId)
        ? parsed.activePlaylistId
        : existingPlaylists[0].id;

      return {
        ...parsed,
        playlists: existingPlaylists,
        activePlaylistId,
        history: normalizedHistory,
      };
    }

    // Case 2: Legacy flat `items` schema -> migrate cleanly into "Study Queue" playlist + history
    const legacyItems = Array.isArray(parsed?.items)
      ? parsed.items.map(normalizeQueueItem).filter(Boolean)
      : [];

    const queuedItems = legacyItems
      .filter((i) => i.inQueue)
      .sort((a, b) => (a.queueOrder ?? 0) - (b.queueOrder ?? 0));

    return {
      ...parsed,
      playlists: [createDefaultPlaylist(queuedItems)],
      activePlaylistId: DEFAULT_PLAYLIST_ID,
      history: legacyItems,
    };
  } catch {
    return {
      playlists: [createDefaultPlaylist([])],
      activePlaylistId: DEFAULT_PLAYLIST_ID,
      history: [],
    };
  }
}

export default function App() {
  const initialLocal = useMemo(() => loadLocalState(), []);
  const initialSidecar = useMemo(() => loadSidecarConfig(), []);

  // Invite-only JWT authentication state (hydrated immediately for Airplane Mode support)
  const [auth, setAuth] = useState(() => getSavedAuth());
  const [authRequired, setAuthRequired] = useState(false);
  const [r2Configured, setR2Configured] = useState(false);
  const [r2MissingEnvVars, setR2MissingEnvVars] = useState([]);
  const [r2Transfer, setR2Transfer] = useState(null); // null | { itemId, type: 'upload'|'download', pct }
  const [syncStatus, setSyncStatus] = useState('idle'); // 'idle' | 'syncing' | 'synced' | 'error'
  const [lastCloudSyncAt, setLastCloudSyncAt] = useState(null);
  const [deletedPlaylistIds, setDeletedPlaylistIds] = useState(() =>
    Array.isArray(initialLocal?.deletedPlaylistIds) ? initialLocal.deletedPlaylistIds : []
  );
  const deletedPlaylistIdsRef = useRef(deletedPlaylistIds);
  deletedPlaylistIdsRef.current = deletedPlaylistIds;
  const initialServerSyncDoneRef = useRef(false);
  const pullInFlightRef = useRef(false);
  const lastFocusPullAtRef = useRef(0);

  const [workspaceId, setWorkspaceId] = useState(initialLocal?.workspaceId || 'default');
  const [playlists, setPlaylists] = useState(
    () => initialLocal?.playlists || [createDefaultPlaylist([])]
  );
  const [activePlaylistId, setActivePlaylistId] = useState(
    () => initialLocal?.activePlaylistId || DEFAULT_PLAYLIST_ID
  );
  const [historyItems, setHistoryItems] = useState(() => initialLocal?.history || []);
  const [activeItemId, setActiveItemId] = useState(
    initialLocal?.activeItemId || initialLocal?.activeVideoId || null
  );

  const [mode, setMode] = useState(initialLocal?.mode || 'study'); // 'study' | 'car' | 'theater'
  const [seekInterval, setSeekInterval] = useState(initialLocal?.seekInterval || 15);
  const [playbackSpeed, setPlaybackSpeed] = useState(initialLocal?.playbackSpeed || 1.25);
  const [doubleTapToSkip, setDoubleTapToSkip] = useState(
    initialLocal?.doubleTapToSkip !== undefined ? Boolean(initialLocal.doubleTapToSkip) : false
  );
  const [doubleTapWindow, setDoubleTapWindow] = useState(initialLocal?.doubleTapWindow || 450);
  const [autoPlayNext, setAutoPlayNext] = useState(
    initialLocal?.autoPlayNext !== undefined ? Boolean(initialLocal.autoPlayNext) : true
  );
  const [offlineStorageCapMB, setOfflineStorageCapMB] = useState(
    Number(initialLocal?.offlineStorageCapMB) || 2048
  );
  const [autoCleanupWatched, setAutoCleanupWatched] = useState(
    initialLocal?.autoCleanupWatched !== undefined ? Boolean(initialLocal.autoCleanupWatched) : false
  );
  const [audioOnlyMode, setAudioOnlyMode] = useState(initialLocal?.audioOnlyMode || false);
  const [syncingPlaylistIds, setSyncingPlaylistIds] = useState({});

  const [sidecarUrl, setSidecarUrl] = useState(initialSidecar.sidecarUrl);
  const [sidecarApiKey, setSidecarApiKey] = useState(initialSidecar.sidecarApiKey);
  const [sidecarAdminKey, setSidecarAdminKey] = useState(initialSidecar.sidecarAdminKey || '');
  const [videoQuality, setVideoQuality] = useState(() => loadPreferredQuality());
  const [pacingMode, setPacingMode] = useState(() => loadDownloadPacing());
  const pacingModeRef = useRef(pacingMode);
  pacingModeRef.current = pacingMode;
  const isAdmin = Boolean(auth?.user?.role === 'admin' || sidecarAdminKey?.trim());
  const isAdminRef = useRef(isAdmin);
  isAdminRef.current = isAdmin;
  const [captionsEnabled, setCaptionsEnabled] = useState(
    initialLocal?.captionsEnabled !== undefined ? Boolean(initialLocal.captionsEnabled) : false
  );
  const [preferredCaptionLang, setPreferredCaptionLang] = useState(
    initialLocal?.preferredCaptionLang || 'en'
  );
  const [activeSubtitleTracks, setActiveSubtitleTracks] = useState([]);
  const [activeCaptionLang, setActiveCaptionLang] = useState(null);
  const [activeAudioTracks, setActiveAudioTracks] = useState([
    { id: 'original', lang: 'original', label: 'Original Audio', isOriginal: true },
  ]);
  const [activeAudioTrackId, setActiveAudioTrackId] = useState('original');
  const [switchingAudioTrackId, setSwitchingAudioTrackId] = useState(null);
  const [dubProgress, setDubProgress] = useState(null); // null | { itemId, phase, percent }
  const [dubError, setDubError] = useState(null); // null | { itemId, message }
  const [queuedDubs, setQueuedDubs] = useState([]);
  const [isQueueingDub, setIsQueueingDub] = useState(false);
  const [folderStatus, setFolderStatus] = useState(() => ({
    supported: isFolderStorageSupported(),
    linked: false,
    folderName: null,
    permission: isFolderStorageSupported() ? 'none' : 'unsupported',
  }));
  const [playlistFolderOverrides, setPlaylistFolderOverrides] = useState({});
  const [isSyncingExternal, setIsSyncingExternal] = useState(false);
  const [nearMatchesByPlaylist, setNearMatchesByPlaylist] = useState({});
  const [storagePersisted, setStoragePersisted] = useState(false);
  const [fallbackConverterUrl, setFallbackConverterUrl] = useState(
    initialSidecar.fallbackConverterUrl || DEFAULT_FALLBACK_CONVERTER_URL
  );

  const [urlInput, setUrlInput] = useState('');
  const [urlError, setUrlError] = useState('');
  const [playlistImportMode, setPlaylistImportMode] = useState('new'); // 'new' | 'append'
  const [isAddingUrl, setIsAddingUrl] = useState(false);

  // Multi-file sequential local import progress
  const [localImportProgress, setLocalImportProgress] = useState(null); // null | { current, total, fileName }
  const isImportingLocal = Boolean(localImportProgress);

  // Unified sequential Sidecar download queue state (single-item & bulk downloads share 1 queue!)
  const [sidecarQueue, setSidecarQueue] = useState([]);
  const [batchDownload, setBatchDownload] = useState(null);
  const [batchErrors, setBatchErrors] = useState({});
  const [extractError, setExtractError] = useState(null); // null | { itemId, message }
  const [bulkProgress, setBulkProgress] = useState(null); // null | { type, current, total, label }
  const playlistDownloaderRef = useRef(null);
  if (!playlistDownloaderRef.current) {
    playlistDownloaderRef.current = new UnifiedSidecarQueue();
  }
  const [resumeQueuePromptCount, setResumeQueuePromptCount] = useState(0);
  const [pcStreamOverride, setPcStreamOverride] = useState(null); // null | { itemId, streamUrl }
  const sidecarWasOfflineRef = useRef(playlistDownloaderRef.current.isAwaitingReconnect());
  const resumePromptDismissedRef = useRef(false);
  const initialQueuePulledRef = useRef(false);
  const queueSyncTimerRef = useRef(null);
  const externalScanDebounceRef = useRef(null);
  const externalScanInFlightRef = useRef(false);

  const [isRefreshingApp, setIsRefreshingApp] = useState(false);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [dbConnected, setDbConnected] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [showSignalToast, setShowSignalToast] = useState(false);
  const [statusToast, setStatusToast] = useState(null);
  const [installPrompt, setInstallPrompt] = useState(null);

  const playerRef = useRef(null);
  const localFileInputRef = useRef(null);
  const toastTimerRef = useRef(null);
  const statusToastTimerRef = useRef(null);
  const dragCounterRef = useRef(0);
  const playlistsRef = useRef(playlists);
  playlistsRef.current = playlists;
  const cleanedUpCompletedIdsRef = useRef(new Set());
  const pendingCleanupItemIdRef = useRef(null);
  const autoSyncTriggeredRef = useRef(false);
  const importedQueuedDubIdsRef = useRef(new Set());

  const wakeLock = useWakeLock(true);
  const isOnline = useOnlineStatus();
  const sidecarConfigured = Boolean(sidecarUrl.trim() && sidecarApiKey.trim());

  const showNotice = useCallback((text, type = 'success') => {
    setStatusToast({ id: Date.now(), type, text });
    clearTimeout(statusToastTimerRef.current);
    const ttl = type === 'error' ? 3800 : 1800;
    statusToastTimerRef.current = setTimeout(() => setStatusToast(null), ttl);
  }, []);

  // Derived active playlist, sorted queue, history, and active playing item
  const activePlaylist = useMemo(
    () => playlists.find((p) => p.id === activePlaylistId) || playlists[0] || createDefaultPlaylist([]),
    [playlists, activePlaylistId]
  );

  const queue = useMemo(
    () => getSortedPlaylistItems(activePlaylist.items, activePlaylist.sortBy),
    [activePlaylist.items, activePlaylist.sortBy]
  );

  const history = useMemo(
    () =>
      [...historyItems].sort(
        (a, b) => new Date(b.lastWatchedAt || 0).getTime() - new Date(a.lastWatchedAt || 0).getTime()
      ),
    [historyItems]
  );

  // Resolve activeItem across active playlist -> all playlists -> history
  // so browsing/reordering/switching playlists NEVER interrupts active playback
  const activeItem = useMemo(() => {
    if (!activeItemId) return null;
    const inActive = queue.find((i) => (i.id || i.videoId) === activeItemId);
    if (inActive) {
      return {
        ...inActive,
        playlistId: inActive.playlistId || activePlaylist?.id || null,
        playlistTitle: inActive.playlistTitle || activePlaylist?.name || null,
      };
    }
    for (const pl of playlists) {
      const found = pl.items.find((i) => (i.id || i.videoId) === activeItemId);
      if (found) {
        return {
          ...found,
          playlistId: found.playlistId || pl.id || null,
          playlistTitle: found.playlistTitle || pl.name || null,
        };
      }
    }
    return historyItems.find((i) => (i.id || i.videoId) === activeItemId) || null;
  }, [activeItemId, queue, activePlaylist, playlists, historyItems]);

  // Playlist currently playing from (used by Next/Prev hardware & deck controls)
  const playingPlaylistItems = useMemo(() => {
    if (activeItemId) {
      if (queue.some((i) => i.id === activeItemId)) return queue;
      const owner = playlists.find((pl) => pl.items.some((i) => i.id === activeItemId));
      if (owner) return getSortedPlaylistItems(owner.items, owner.sortBy);
    }
    return queue;
  }, [activeItemId, queue, playlists]);

  const urlLooksLikePlaylist = useMemo(() => {
    const trimmed = urlInput.trim();
    if (!trimmed) return false;
    return /[?&]list=[a-zA-Z0-9_-]{8,}/i.test(trimmed);
  }, [urlInput]);

  // Helper: update a single item consistently across ALL playlists and history (bumping updatedAt on item & owned playlists)
  const updateItemAcrossAll = useCallback((itemId, updater) => {
    const now = Date.now();
    setPlaylists((prev) =>
      prev.map((pl) => {
        let changed = false;
        const nextItems = pl.items.map((item) => {
          if (item.id === itemId) {
            changed = true;
            const updated = updater(item);
            return { ...updated, updatedAt: updated.updatedAt || now };
          }
          return item;
        });
        return changed
          ? { ...pl, items: nextItems, updatedAt: pl.isOwner !== false ? now : pl.updatedAt }
          : pl;
      })
    );
    setHistoryItems((prev) =>
      prev.map((item) =>
        item.id === itemId ? { ...updater(item), updatedAt: now } : item
      )
    );
  }, []);

  // Helper: upsert items into watch history cleanly
  const upsertHistoryItems = useCallback((incomingList) => {
    if (!Array.isArray(incomingList) || incomingList.length === 0) return;
    setHistoryItems((prev) => {
      const map = new Map(prev.map((i) => [i.id, i]));
      for (const item of incomingList) {
        const existing = map.get(item.id);
        map.set(item.id, existing ? { ...existing, ...item } : item);
      }
      return Array.from(map.values());
    });
  }, []);

  // Persist named playlists & core state to localStorage immediately
  useEffect(() => {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          workspaceId,
          playlists,
          deletedPlaylistIds,
          activePlaylistId,
          history: historyItems,
          activeItemId,
          activeVideoId: activeItemId,
          mode,
          seekInterval,
          playbackSpeed,
          doubleTapToSkip,
          doubleTapWindow,
          autoPlayNext,
          offlineStorageCapMB,
          autoCleanupWatched,
          captionsEnabled,
          preferredCaptionLang,
          audioOnlyMode,
        })
      );
    } catch {
      // Ignore quota errors
    }
  }, [
    workspaceId,
    playlists,
    deletedPlaylistIds,
    activePlaylistId,
    historyItems,
    activeItemId,
    mode,
    seekInterval,
    playbackSpeed,
    doubleTapToSkip,
    doubleTapWindow,
    autoPlayNext,
    offlineStorageCapMB,
    autoCleanupWatched,
    captionsEnabled,
    preferredCaptionLang,
    audioOnlyMode,
  ]);

  // Persist Sidecar & Tier 2 Fallback Converter config + preferred HD quality in localStorage
  useEffect(() => {
    saveSidecarConfig({ sidecarUrl, sidecarApiKey, fallbackConverterUrl });
  }, [sidecarUrl, sidecarApiKey, fallbackConverterUrl]);

  useEffect(() => {
    savePreferredQuality(videoQuality);
  }, [videoQuality]);

  // Auto-bind per-playlist subfolder files + legacy root {videoId}.{mp4|mp3} + scoped >=92% external downloads
  const bindFolderFilesToPlaylists = useCallback(
    async (handleOverride = null, { manual = false, showAutoToast = true } = {}) => {
      if (externalScanInFlightRef.current && !manual) return 0;
      const rootDir = handleOverride || getActiveFolderHandle();
      const hasAnyCustomOverride = Object.values(playlistFolderOverrides || {}).some(
        (ov) => ov?.permission === 'granted'
      );
      if (!rootDir && !hasAnyCustomOverride) return 0;

      externalScanInFlightRef.current = true;
      if (manual) setIsSyncingExternal(true);

      try {
        if (rootDir) {
          await cleanupOrphanPartFiles(rootDir).catch(() => 0);
        }

        // Scan legacy root folder for deterministic {videoId}.{mp4|mp3} files
        const rootScan = rootDir
          ? await scanFolderDirectoryDetailed(rootDir)
          : { inventory: new Map(), mediaFiles: [] };
        const rootInventory = rootScan.inventory;

        const currentPlaylists = playlistsRef.current || [];
        const itemPatchById = new Map();
        const fuzzySyncedByPlaylist = new Map(); // playlistName -> count
        const nextNearMatches = {};
        let totalNewBindings = 0;

        const mergeDubsFromEntry = (item, entryDubs) => {
          let nextDubs = Array.isArray(item.dubs) ? item.dubs : [];
          if (Array.isArray(entryDubs) && entryDubs.length > 0) {
            const existingLangs = new Set(
              nextDubs.map((d) => String(d?.lang || '').toLowerCase().split('-')[0])
            );
            const addedDubs = entryDubs
              .filter((lang) => !existingLangs.has(lang))
              .map((lang) => ({
                id: `dub:${lang}:folder`,
                lang,
                label: lang.toUpperCase(),
                voice: '',
                r2Key: null,
                sizeBytes: 0,
                createdAt: new Date().toISOString(),
              }));
            if (addedDubs.length > 0) {
              nextDubs = [...nextDubs, ...addedDubs];
            }
          }
          return nextDubs;
        };

        for (const pl of currentPlaylists) {
          if (!pl || !Array.isArray(pl.items)) continue;
          const subDir = await getPlaylistSubfolderHandle(rootDir, pl, { create: false });

          let subInventory = new Map();
          let subMediaFiles = [];
          if (subDir && subDir !== rootDir) {
            await cleanupOrphanPartFiles(subDir).catch(() => 0);
            const subScan = await scanFolderDirectoryDetailed(subDir);
            subInventory = subScan.inventory;
            subMediaFiles = subScan.mediaFiles;
          }

          const claimedFileNames = new Set();
          const boundInThisPlaylistIds = new Set();
          const plFolderLabel = getPlaylistFolderDisplayInfo(pl, rootDir?.name || '').pathLabel;

          // Pass 1: Deterministic {videoId}.{ext} OR exact <Sanitized YouTube Title>.{ext} match
          // (playlist subfolder preferred over legacy root) + re-hydration of previously bound filenames
          for (const item of pl.items) {
            if (!item || String(item.id).startsWith('playlist:')) continue;
            const stem = toSafeFileStem(item.id || item.videoId);
            const titleStem = item.title ? sanitizeFilename(item.title, '') : '';
            const subIdEntry = subInventory.get(stem);
            const subTitleEntry =
              titleStem && titleStem !== stem ? subInventory.get(titleStem) : null;
            const subEntry = subIdEntry?.hasMedia
              ? subIdEntry
              : subTitleEntry?.hasMedia
              ? subTitleEntry
              : subIdEntry || subTitleEntry || null;
            const rootIdEntry = rootInventory.get(stem);
            const rootTitleEntry =
              titleStem && titleStem !== stem ? rootInventory.get(titleStem) : null;
            const rootEntry = rootIdEntry?.hasMedia
              ? rootIdEntry
              : rootTitleEntry?.hasMedia
              ? rootTitleEntry
              : rootIdEntry || rootTitleEntry || null;
            const chosenEntry = subEntry?.hasMedia
              ? subEntry
              : rootEntry?.hasMedia
              ? rootEntry
              : subEntry || rootEntry || null;
            const chosenDir = subEntry?.hasMedia ? subDir : rootDir;

            if (chosenEntry) {
              const nextDubs = mergeDubsFromEntry(item, chosenEntry.dubs);
              if (chosenEntry.hasMedia && chosenDir) {
                if (subEntry?.hasMedia && subEntry.fileName) {
                  claimedFileNames.add(subEntry.fileName);
                }
                registerBoundItemLocation(item.id, {
                  dirHandle: chosenDir,
                  fileHandle: chosenEntry.fileHandle,
                  fileName: chosenEntry.fileName,
                  ext: chosenEntry.ext,
                  mimeType: chosenEntry.mimeType,
                  sizeBytes: chosenEntry.sizeBytes,
                  playlistId: pl.id,
                  isExternalFile: false,
                });
                boundInThisPlaylistIds.add(item.id);
                const targetBlobId = `folder:${stem}`;
                if (
                  !item.isOfflineReady ||
                  item.localBlobId !== targetBlobId ||
                  !item.savedToFolder ||
                  item.fileName !== chosenEntry.fileName ||
                  nextDubs !== item.dubs
                ) {
                  if (!item.isOfflineReady || item.localBlobId !== targetBlobId) {
                    totalNewBindings += 1;
                  }
                  itemPatchById.set(item.id, {
                    sourceType: 'local',
                    localBlobId: targetBlobId,
                    storageBackend: 'folder',
                    storageSource: 'folder',
                    savedToFolder: true,
                    fileName: chosenEntry.fileName,
                    folderFileName: chosenEntry.fileName,
                    subFolder: plFolderLabel,
                    isOfflineReady: true,
                    mimeType: chosenEntry.mimeType || item.mimeType || 'video/mp4',
                    sizeBytes: chosenEntry.sizeBytes || item.sizeBytes || null,
                    hasSubtitles: chosenEntry.subtitles.length > 0 || Boolean(item.hasSubtitles),
                    dubs: nextDubs,
                    downloadError: null,
                  });
                  playlistDownloaderRef.current?.removeItem?.(item.id);
                }
                continue;
              } else if (nextDubs !== item.dubs) {
                itemPatchById.set(item.id, { dubs: nextDubs });
              }
            }

            // Re-verify any previously bound filename (`fileName` or `folderFileName`) in this playlist's subfolder
            const rememberedFileName = item.fileName || item.folderFileName;
            if (subDir && rememberedFileName) {
              const existingExtFile = subMediaFiles.find((f) => f.name === rememberedFileName);
              if (existingExtFile) {
                claimedFileNames.add(existingExtFile.name);
                boundInThisPlaylistIds.add(item.id);
                registerBoundItemLocation(item.id, {
                  dirHandle: subDir,
                  fileHandle: existingExtFile.fileHandle,
                  fileName: existingExtFile.name,
                  ext: existingExtFile.ext,
                  mimeType: existingExtFile.mimeType,
                  sizeBytes: existingExtFile.sizeBytes,
                  playlistId: pl.id,
                  isExternalFile: true,
                });
                const targetBlobId = `folder:${stem}`;
                if (
                  !item.isOfflineReady ||
                  item.localBlobId !== targetBlobId ||
                  !item.savedToFolder
                ) {
                  totalNewBindings += 1;
                  itemPatchById.set(item.id, {
                    sourceType: 'local',
                    localBlobId: targetBlobId,
                    storageBackend: 'folder',
                    storageSource: 'folder',
                    savedToFolder: true,
                    fileName: existingExtFile.name,
                    folderFileName: existingExtFile.name,
                    subFolder: plFolderLabel,
                    isOfflineReady: true,
                    mimeType: existingExtFile.mimeType || item.mimeType || 'video/mp4',
                    sizeBytes: existingExtFile.sizeBytes || item.sizeBytes || null,
                    downloadError: null,
                  });
                }
              }
            }
          }

          // Pass 2: Playlist-Scoped Fuzzy Filename-to-Title Matching (>= 92% auto-bind, 75–91% near-match guard)
          if (subDir && subMediaFiles.length > 0) {
            const unclaimedFiles = subMediaFiles.filter((f) => !claimedFileNames.has(f.name));
            const unlinkedItems = pl.items.filter(
              (it) =>
                it &&
                !String(it.id).startsWith('playlist:') &&
                !it.isOfflineReady &&
                !boundInThisPlaylistIds.has(it.id) &&
                !itemPatchById.get(it.id)?.isOfflineReady
            );

            if (unclaimedFiles.length > 0 && unlinkedItems.length > 0) {
              const { autoMatches, nearMatches } = matchPlaylistExternalFiles(
                unclaimedFiles,
                unlinkedItems
              );

              for (const match of autoMatches) {
                const { file, item } = match;
                const stem = toSafeFileStem(item.id || item.videoId);
                const targetBlobId = `folder:${stem}`;
                registerBoundItemLocation(item.id, {
                  dirHandle: subDir,
                  fileHandle: file.fileHandle,
                  fileName: file.name,
                  ext: file.ext,
                  mimeType: file.mimeType,
                  sizeBytes: file.sizeBytes,
                  playlistId: pl.id,
                  isExternalFile: true,
                });
                itemPatchById.set(item.id, {
                  sourceType: 'local',
                  localBlobId: targetBlobId,
                  storageBackend: 'folder',
                  storageSource: 'folder',
                  savedToFolder: true,
                  fileName: file.name,
                  folderFileName: file.name,
                  subFolder: plFolderLabel,
                  isOfflineReady: true,
                  mimeType: file.mimeType || item.mimeType || 'video/mp4',
                  sizeBytes: file.sizeBytes || item.sizeBytes || null,
                  downloadError: null,
                  updatedAt: Date.now(),
                });
                // Remove from pending/paused/failed download queue immediately
                playlistDownloaderRef.current?.removeItem?.(item.id);
                totalNewBindings += 1;
                fuzzySyncedByPlaylist.set(
                  pl.name,
                  (fuzzySyncedByPlaylist.get(pl.name) || 0) + 1
                );
              }

              if (nearMatches.length > 0) {
                for (const nm of nearMatches) {
                  console.info(
                    `[External Auto-Sync Near-Match] "${nm.file.name}" ~ "${nm.item.title}" (${Math.round(
                      nm.score * 100
                    )}% in "${pl.name}") — held for manual review`
                  );
                }
                nextNearMatches[pl.id] = nearMatches.map((nm) => ({
                  fileName: nm.file.name,
                  ext: nm.file.ext,
                  mimeType: nm.file.mimeType,
                  sizeBytes: nm.file.sizeBytes,
                  fileHandle: nm.file.fileHandle,
                  dirHandle: subDir,
                  itemId: nm.item.id,
                  itemTitle: nm.item.title,
                  score: nm.score,
                }));
              }
            }
          }
        }

        setNearMatchesByPlaylist(nextNearMatches);

        // Pass 3 (v4.5.1): Seamless IndexedDB -> Device Folder Auto-Migration
        // Whenever a writable Device Folder is connected, automatically migrate any legacy/browser-stored
        // IndexedDB blobs into their target playlist subfolder (<SanitizedTitle>.<ext>) and clear
        // the duplicate IndexedDB entry ONLY after the disk write succeeds.
        let migratedCount = 0;
        if (rootDir) {
          const idbMetaList = await listMediaFilesMetadata().catch(() => []);
          const idbKeySet = new Set(
            (idbMetaList || [])
              .filter((m) => m && m.id && Number(m.sizeBytes) > 0)
              .map((m) => m.id)
          );

          if (idbKeySet.size > 0) {
            const migratedIds = new Set();
            for (const pl of currentPlaylists) {
              if (!pl || !Array.isArray(pl.items)) continue;
              const plFolderLabel = getPlaylistFolderDisplayInfo(
                pl,
                rootDir?.name || ''
              ).pathLabel;

              for (const item of pl.items) {
                if (!item || String(item.id).startsWith('playlist:')) continue;
                if (migratedIds.has(item.id)) continue;

                // Skip items already verified/bound on disk in Pass 1 or Pass 2
                const pendingPatch = itemPatchById.get(item.id);
                const alreadyInFolder =
                  pendingPatch?.storageSource === 'folder' ||
                  pendingPatch?.savedToFolder === true ||
                  (item.storageSource === 'folder' && item.savedToFolder === true && item.isOfflineReady);
                if (alreadyInFolder) continue;

                // Check if this item's blob actually exists in IndexedDB
                const candidateKeys = [item.localBlobId, item.id, item.videoId].filter(
                  (k) => k && !String(k).startsWith('folder:')
                );
                const hasIdbBlob = candidateKeys.some((k) => idbKeySet.has(k));
                if (!hasIdbBlob) continue;

                try {
                  const targetSubDir = await getPlaylistSubfolderHandle(rootDir, pl, {
                    create: true,
                  });
                  if (!targetSubDir) continue;
                  const patch = await migrateIndexedDbItemToFolder(
                    item,
                    { getMediaFile, deleteMediaFile, subFolder: plFolderLabel },
                    targetSubDir
                  );
                  itemPatchById.set(item.id, {
                    ...patch,
                    storageBackend: 'folder',
                    storageSource: 'folder',
                    savedToFolder: true,
                    subFolder: plFolderLabel,
                  });
                  migratedIds.add(item.id);
                  migratedCount += 1;
                } catch (migErr) {
                  console.warn(
                    `[IDB -> Folder Auto-Migration] Skipped "${item.title || item.id}":`,
                    migErr?.message || migErr
                  );
                }
              }
            }
          }
        }

        if (itemPatchById.size > 0) {
          setPlaylists((prev) =>
            prev.map((pl) => {
              let changed = false;
              const nextItems = (pl.items || []).map((item) => {
                const patch = itemPatchById.get(item.id);
                if (!patch) return item;
                changed = true;
                return { ...item, ...patch };
              });
              return changed ? { ...pl, items: nextItems } : pl;
            })
          );

          setHistoryItems((prev) =>
            prev.map((item) => {
              const patch = itemPatchById.get(item.id);
              return patch ? { ...item, ...patch } : item;
            })
          );
        }

        if (migratedCount > 0 && (showAutoToast || manual)) {
          showNotice(
            `Migrated ${migratedCount} video${
              migratedCount === 1 ? '' : 's'
            } from browser storage to Device Folder`,
            'success'
          );
        } else if (fuzzySyncedByPlaylist.size > 0 && (showAutoToast || manual)) {
          const entries = Array.from(fuzzySyncedByPlaylist.entries());
          if (entries.length === 1) {
            const [plName, count] = entries[0];
            showNotice(
              `Auto-synced ${count} file${count === 1 ? '' : 's'} in ${plName}`,
              'success'
            );
          } else {
            const totalFuzzy = entries.reduce((sum, [, c]) => sum + c, 0);
            showNotice(
              `Auto-synced ${totalFuzzy} files across ${entries.length} playlists`,
              'success'
            );
          }
        } else if (manual) {
          const nearCount = Object.values(nextNearMatches).reduce(
            (sum, arr) => sum + (arr?.length || 0),
            0
          );
          if (totalNewBindings > 0) {
            showNotice(
              `Synced ${totalNewBindings} offline file${totalNewBindings === 1 ? '' : 's'} from Device Folder!`,
              'success'
            );
          } else if (nearCount > 0) {
            showNotice(
              `Found ${nearCount} near-match file${
                nearCount === 1 ? '' : 's'
              } (75–91%) — review in playlist header to bind.`,
              'info'
            );
          } else {
            showNotice('Scanned playlist subfolders — all matching files are already synced.', 'info');
          }
        }

        return totalNewBindings + migratedCount;
      } finally {
        externalScanInFlightRef.current = false;
        if (manual) setIsSyncingExternal(false);
      }
    },
    [playlistFolderOverrides, showNotice]
  );

  // Startup: request persistent IndexedDB storage + auto-connect Device Folder & per-playlist overrides
  useEffect(() => {
    let cancelled = false;
    requestPersistentStorage().then((res) => {
      if (!cancelled) setStoragePersisted(Boolean(res?.persisted));
    });

    getStoredFolderStatus().then(async (status) => {
      if (cancelled) return;
      setFolderStatus({
        supported: status.supported,
        linked: status.linked,
        folderName: status.folderName,
        permission: status.permission,
      });
      if (status.overrides) {
        setPlaylistFolderOverrides(status.overrides);
      }
      const hasOverrideGranted = Object.values(status.overrides || {}).some(
        (ov) => ov?.permission === 'granted'
      );
      if ((status.permission === 'granted' && status.handle) || hasOverrideGranted) {
        await bindFolderFilesToPlaylists(status.handle || null, {
          manual: false,
          showAutoToast: true,
        });
      }
    });

    return () => {
      cancelled = true;
    };
  }, [bindFolderFilesToPlaylists]);

  // Auto-scan playlist subfolders when tab regains focus / visibility (debounced 1.2s)
  useEffect(() => {
    const triggerDebouncedScan = () => {
      if (document.visibilityState && document.visibilityState !== 'visible') return;
      const hasOverride = Object.values(playlistFolderOverrides || {}).some(
        (ov) => ov?.permission === 'granted'
      );
      if (!getActiveFolderHandle() && !hasOverride) return;
      if (externalScanDebounceRef.current) {
        clearTimeout(externalScanDebounceRef.current);
      }
      externalScanDebounceRef.current = setTimeout(() => {
        bindFolderFilesToPlaylists(null, { manual: false, showAutoToast: true }).catch(() => {});
      }, 1200);
    };

    window.addEventListener('focus', triggerDebouncedScan);
    document.addEventListener('visibilitychange', triggerDebouncedScan);
    return () => {
      if (externalScanDebounceRef.current) clearTimeout(externalScanDebounceRef.current);
      window.removeEventListener('focus', triggerDebouncedScan);
      document.removeEventListener('visibilitychange', triggerDebouncedScan);
    };
  }, [playlistFolderOverrides, bindFolderFilesToPlaylists]);

  const handlePickPlaylistFolder = useCallback(
    async (playlistId) => {
      if (!playlistId) return;
      try {
        const res = await pickPlaylistCustomFolder(playlistId);
        if (res?.overrides) {
          setPlaylistFolderOverrides(res.overrides);
        }
        const targetPl = playlistsRef.current.find((p) => p.id === playlistId);
        await bindFolderFilesToPlaylists(null, { manual: false, showAutoToast: true });
        showNotice(
          `Set "${targetPl?.name || 'Playlist'}" folder to "${res.folderName}"!`,
          'success'
        );
      } catch (err) {
        if (err?.name !== 'AbortError') {
          showNotice(err?.message || 'Could not pick playlist folder.', 'error');
        }
      }
    },
    [bindFolderFilesToPlaylists, showNotice]
  );

  const handleResetPlaylistFolder = useCallback(
    async (playlistId) => {
      if (!playlistId) return;
      const nextOverrides = await resetPlaylistCustomFolder(playlistId);
      setPlaylistFolderOverrides(nextOverrides);
      const targetPl = playlistsRef.current.find((p) => p.id === playlistId);
      const subName = sanitizePlaylistFolderName(targetPl?.name || 'Study Queue');
      await bindFolderFilesToPlaylists(null, { manual: false, showAutoToast: false });
      showNotice(
        `Reset to default subfolder "${
          folderStatus?.folderName ? `${folderStatus.folderName} / ${subName}` : subName
        }".`,
        'info'
      );
    },
    [folderStatus?.folderName, bindFolderFilesToPlaylists, showNotice]
  );

  const handleSyncExternalFiles = useCallback(
    async (manual = true) => {
      await bindFolderFilesToPlaylists(null, { manual, showAutoToast: true });
    },
    [bindFolderFilesToPlaylists]
  );

  const handleBindNearMatch = useCallback(
    (playlistId, nearMatch) => {
      if (!nearMatch?.itemId || !nearMatch?.fileHandle || !nearMatch?.dirHandle) return;
      const stem = toSafeFileStem(nearMatch.itemId);
      const targetBlobId = `folder:${stem}`;
      const ownerPl = playlistsRef.current.find((p) => p.id === playlistId);
      const plFolderLabel = getPlaylistFolderDisplayInfo(
        ownerPl,
        folderStatus?.folderName || ''
      ).pathLabel;
      registerBoundItemLocation(nearMatch.itemId, {
        dirHandle: nearMatch.dirHandle,
        fileHandle: nearMatch.fileHandle,
        fileName: nearMatch.fileName,
        ext: nearMatch.ext,
        mimeType: nearMatch.mimeType,
        sizeBytes: nearMatch.sizeBytes,
        playlistId,
        isExternalFile: true,
      });
      updateItemAcrossAll(nearMatch.itemId, (existing) => ({
        ...existing,
        sourceType: 'local',
        localBlobId: targetBlobId,
        storageBackend: 'folder',
        storageSource: 'folder',
        savedToFolder: true,
        fileName: nearMatch.fileName,
        folderFileName: nearMatch.fileName,
        subFolder: plFolderLabel,
        isOfflineReady: true,
        mimeType: nearMatch.mimeType || existing.mimeType || 'video/mp4',
        sizeBytes: nearMatch.sizeBytes || existing.sizeBytes || null,
        downloadError: null,
        updatedAt: Date.now(),
      }));
      playlistDownloaderRef.current?.removeItem?.(nearMatch.itemId);
      setNearMatchesByPlaylist((prev) => {
        const next = { ...prev };
        const filtered = (next[playlistId] || []).filter(
          (nm) => nm.fileName !== nearMatch.fileName && nm.itemId !== nearMatch.itemId
        );
        if (filtered.length > 0) next[playlistId] = filtered;
        else delete next[playlistId];
        return next;
      });
      showNotice(`Bound "${nearMatch.fileName}" for offline playback!`, 'success');
    },
    [folderStatus?.folderName, updateItemAcrossAll, showNotice]
  );

  const handleDismissNearMatches = useCallback((playlistId) => {
    setNearMatchesByPlaylist((prev) => {
      const next = { ...prev };
      delete next[playlistId];
      return next;
    });
  }, []);

  const handleLinkDeviceFolder = useCallback(async () => {
    try {
      const status = await pickAndLinkDeviceFolder();
      setFolderStatus({
        supported: status.supported,
        linked: status.linked,
        folderName: status.folderName,
        permission: status.permission,
      });
      if (status.permission === 'granted' && status.handle) {
        const bound = await bindFolderFilesToPlaylists(status.handle);
        showNotice(
          bound > 0
            ? `Linked "${status.folderName}" — auto-bound ${bound} offline lecture${
                bound === 1 ? '' : 's'
              }!`
            : `Linked Study Folder "${status.folderName}" — downloads now save directly to disk!`,
          'success'
        );
      }
    } catch (err) {
      if (err?.name !== 'AbortError') {
        showNotice(err?.message || 'Could not link Device Folder.', 'error');
      }
    }
  }, [bindFolderFilesToPlaylists, showNotice]);

  const handleReconnectDeviceFolder = useCallback(async () => {
    try {
      const status = await reconnectDeviceFolder();
      setFolderStatus({
        supported: status.supported,
        linked: status.linked,
        folderName: status.folderName,
        permission: status.permission,
      });
      if (status.permission === 'granted' && status.handle) {
        const bound = await bindFolderFilesToPlaylists(status.handle);
        if (playlistDownloaderRef.current?.hasPausedOrPendingItems?.()) {
          playlistDownloaderRef.current.resumeQueue();
        }
        showNotice(
          bound > 0
            ? `Reconnected "${status.folderName}" (${bound} offline lecture${
                bound === 1 ? '' : 's'
              } ready)!`
            : `Reconnected Study Folder "${status.folderName}"!`,
          'success'
        );
      } else {
        showNotice('Folder write permission was not granted.', 'info');
      }
    } catch (err) {
      if (err?.name !== 'AbortError') {
        showNotice(err?.message || 'Could not reconnect Device Folder.', 'error');
      }
    }
  }, [bindFolderFilesToPlaylists, showNotice]);

  const handleUnlinkDeviceFolder = useCallback(async () => {
    await unlinkDeviceFolder();
    setFolderStatus({
      supported: isFolderStorageSupported(),
      linked: false,
      folderName: null,
      permission: 'none',
    });

    const detachFolderItems = (list) =>
      (list || []).map((i) => {
        if (!String(i?.localBlobId || '').startsWith('folder:')) return i;
        const fallbackType = i.r2Key
          ? 'r2'
          : i.sourceUrl
          ? detectSourceFromUrl(i.sourceUrl)?.sourceType || 'youtube'
          : 'youtube';
        return {
          ...i,
          sourceType: fallbackType,
          localBlobId: null,
          storageBackend: null,
          isOfflineReady: false,
        };
      });

    setPlaylists((prev) => prev.map((pl) => ({ ...pl, items: detachFolderItems(pl.items) })));
    setHistoryItems((prev) => detachFolderItems(prev));
    showNotice('Unlinked Device Folder (your files on disk were kept untouched).', 'info');
  }, [showNotice]);

  // Listen for PWA install prompt
  useEffect(() => {
    const handler = (e) => {
      e.preventDefault();
      setInstallPrompt(e);
    };
    window.addEventListener('beforeinstallprompt', handler);
    return () => window.removeEventListener('beforeinstallprompt', handler);
  }, []);

  // Check server health flags (dbConnected, r2Configured, authConfigured) when online
  useEffect(() => {
    if (!isOnline) return;
    let cancelled = false;
    fetch('/api/health')
      .then((r) => r.json())
      .then((health) => {
        if (cancelled) return;
        setDbConnected(Boolean(health?.dbConnected));
        setR2Configured(Boolean(health?.r2Configured));
        if (Array.isArray(health?.r2MissingEnvVars)) {
          setR2MissingEnvVars(health.r2MissingEnvVars);
        }
        setAuthRequired(Boolean(health?.authConfigured));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isOnline]);

  // Background JWT verification when online (NEVER blocks offline Airplane Mode entry)
  useEffect(() => {
    if (!isOnline || !auth?.token) return;
    let cancelled = false;
    fetchCurrentUser()
      .then((res) => {
        if (cancelled) return;
        if (res.unauthorized) {
          clearAuth();
          setAuth(null);
        } else if (res.user) {
          setAuth((prev) => (prev ? { ...prev, user: res.user } : prev));
        }
      })
      .catch(() => {
        // Stay signed in on transient network error
      });
    return () => {
      cancelled = true;
    };
  }, [isOnline, auth?.token]);

  // Push owned playlists + explicit deletedPlaylistIds tombstones to MongoDB PUT /api/playlists/sync
  const pushPlaylistsToServer = useCallback(
    async (playlistArray, deletedIdsOverride = null) => {
      if (!isOnline || !auth?.token) return false;
      if (!initialServerSyncDoneRef.current) return false; // NEVER push before initial server GET /api/playlists succeeds!

      const owned = (playlistArray || playlistsRef.current || []).filter(
        (pl) => pl && pl.isOwner !== false
      );
      const tombstones = Array.isArray(deletedIdsOverride)
        ? deletedIdsOverride
        : deletedPlaylistIdsRef.current;

      setSyncStatus('syncing');
      try {
        const res = await authFetch('/api/playlists/sync', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            playlists: owned,
            deletedPlaylistIds: tombstones,
          }),
        });
        if (!res.ok) {
          setSyncStatus('error');
          return false;
        }
        const data = await res.json().catch(() => ({}));
        if (data?.synced) {
          setDbConnected(true);
          setSyncStatus('synced');
          setLastCloudSyncAt(Date.now());
          if (tombstones.length > 0) {
            setDeletedPlaylistIds((prev) => prev.filter((id) => !tombstones.includes(id)));
          }
          return true;
        }
        setSyncStatus('idle');
        return false;
      } catch {
        setSyncStatus('error');
        return false;
      }
    },
    [isOnline, auth?.token]
  );

  // Pull & merge remote playlists from MongoDB (used on startup, login, focus/visibilitychange, and "Sync Now")
  const pullPlaylistsFromServer = useCallback(
    async ({ includeState = false, notifyOnComplete = false } = {}) => {
      if (!isOnline || !auth?.token) {
        if (notifyOnComplete) {
          showNotice('Offline Mode — connect to the internet to sync with MongoDB.', 'info');
        }
        return false;
      }
      if (pullInFlightRef.current) return false;
      pullInFlightRef.current = true;
      setSyncStatus('syncing');

      try {
        const healthPromise = fetch('/api/health')
          .then((r) => r.json())
          .catch(() => null);
        const playlistsPromise = authFetch('/api/playlists');
        const statePromise = includeState
          ? authFetch(`/api/state?workspaceId=${encodeURIComponent(workspaceId)}`)
          : Promise.resolve(null);

        const [health, playlistsRes, stateRes] = await Promise.all([
          healthPromise,
          playlistsPromise,
          statePromise,
        ]);

        if (health) {
          setDbConnected(Boolean(health?.dbConnected));
          setR2Configured(Boolean(health?.r2Configured));
          if (Array.isArray(health?.r2MissingEnvVars)) {
            setR2MissingEnvVars(health.r2MissingEnvVars);
          }
        }

        if (playlistsRes.status === 401 || stateRes?.status === 401) {
          clearAuth();
          setAuth(null);
          setSyncStatus('idle');
          return false;
        }

        const [plData, data] = await Promise.all([
          playlistsRes.json().catch(() => ({})),
          stateRes ? stateRes.json().catch(() => ({})) : Promise.resolve(null),
        ]);

        if (data?.synced && data.settings) {
          if (data.settings.seekInterval) setSeekInterval(data.settings.seekInterval);
          if (data.settings.playbackSpeed) setPlaybackSpeed(data.settings.playbackSpeed);
          if (data.settings.doubleTapToSkip !== undefined)
            setDoubleTapToSkip(Boolean(data.settings.doubleTapToSkip));
          if (data.settings.doubleTapWindow) setDoubleTapWindow(data.settings.doubleTapWindow);
          if (data.settings.autoPlayNext !== undefined)
            setAutoPlayNext(Boolean(data.settings.autoPlayNext));
          if (data.settings.offlineStorageCapMB)
            setOfflineStorageCapMB(Number(data.settings.offlineStorageCapMB) || 2048);
          if (data.settings.autoCleanupWatched !== undefined)
            setAutoCleanupWatched(Boolean(data.settings.autoCleanupWatched));
          if (data.settings.activeMode) setMode(data.settings.activeMode);
          if (data.settings.activeVideoId && !activeItemId)
            setActiveItemId(data.settings.activeVideoId);
          if (data.settings.sidecarUrl && !sidecarUrl)
            setSidecarUrl(data.settings.sidecarUrl);
          if (data.settings.sidecarApiKey && !sidecarApiKey)
            setSidecarApiKey(data.settings.sidecarApiKey);
          if (data.settings.fallbackConverterUrl)
            setFallbackConverterUrl(data.settings.fallbackConverterUrl);
        }

        if (Array.isArray(data?.items) && data.items.length > 0) {
          const remoteNormalized = data.items.map(normalizeQueueItem).filter(Boolean);
          upsertHistoryItems(remoteNormalized);
        }

        if (playlistsRes.ok && plData?.synced && Array.isArray(plData.playlists)) {
          setDbConnected(true);
          // Mark initial pull as completed BEFORE optional push so client-side push is now authorized!
          initialServerSyncDoneRef.current = true;
          lastFocusPullAtRef.current = Date.now();

          const currentLocal = playlistsRef.current;
          const currentTombstones = deletedPlaylistIdsRef.current;
          const { merged, shouldPushLocal } = mergeServerPlaylists(
            currentLocal,
            plData.playlists,
            currentTombstones
          );

          playlistsRef.current = merged;
          setPlaylists(merged);
          setActivePlaylistId((prevId) =>
            merged.some((p) => p.id === prevId) ? prevId : merged[0]?.id || DEFAULT_PLAYLIST_ID
          );

          if (shouldPushLocal) {
            await pushPlaylistsToServer(merged, currentTombstones);
          } else {
            setSyncStatus('synced');
            setLastCloudSyncAt(Date.now());
          }

          if (getActiveFolderHandle()) {
            setTimeout(() => {
              bindFolderFilesToPlaylists().catch(() => {});
            }, 80);
          }

          if (notifyOnComplete) {
            showNotice(
              `Synced ${merged.length} playlist${merged.length === 1 ? '' : 's'} with MongoDB Cloud!`,
              'success'
            );
          }
          return true;
        }

        setSyncStatus('error');
        if (notifyOnComplete) {
          showNotice('Could not reach MongoDB playlist sync — retry shortly.', 'error');
        }
        return false;
      } catch {
        setSyncStatus('error');
        if (notifyOnComplete) {
          showNotice('Cloud sync failed — check your internet connection.', 'error');
        }
        return false;
      } finally {
        pullInFlightRef.current = false;
      }
    },
    [
      isOnline,
      auth?.token,
      workspaceId,
      activeItemId,
      sidecarUrl,
      sidecarApiKey,
      upsertHistoryItems,
      pushPlaylistsToServer,
      bindFolderFilesToPlaylists,
      showNotice,
    ]
  );

  const scheduleRemoteQueuePush = useCallback(
    (serializedQueueItems) => {
      if (!isOnline || !auth?.token || !initialQueuePulledRef.current) return;
      if (queueSyncTimerRef.current) {
        clearTimeout(queueSyncTimerRef.current);
      }
      queueSyncTimerRef.current = setTimeout(() => {
        authFetch('/api/queue', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items: Array.isArray(serializedQueueItems)
              ? serializedQueueItems
              : playlistDownloaderRef.current.getSerializableQueueForSync(),
          }),
        }).catch(() => {});
      }, 800);
    },
    [isOnline, auth?.token]
  );

  const pullDownloadQueueFromServer = useCallback(async () => {
    if (!isOnline || !auth?.token) return;
    try {
      const res = await authFetch('/api/queue');
      if (!res.ok) return;
      const qData = await res.json().catch(() => ({}));
      const offlineIds = new Set();
      for (const pl of playlistsRef.current || []) {
        for (const it of pl?.items || []) {
          if (it?.isOfflineReady && it?.id) offlineIds.add(it.id);
        }
      }
      initialQueuePulledRef.current = true;
      const mergedRes = playlistDownloaderRef.current.mergeRemoteQueue(qData?.items || [], {
        offlineItemIds: offlineIds,
      });
      if (mergedRes?.addedFromRemote > 0 && !playlistDownloaderRef.current.isRunning()) {
        sidecarWasOfflineRef.current = true;
      }
    } catch {
      // Allow subsequent queue mutations to sync even if initial GET timed out transiently
      initialQueuePulledRef.current = true;
    }
  }, [isOnline, auth?.token]);

  // 1) Initial authenticated app load & login: ALWAYS pull GET /api/playlists & GET /api/queue BEFORE allowing PUT
  useEffect(() => {
    if (!isOnline || !auth?.token) return;
    initialServerSyncDoneRef.current = false;
    initialQueuePulledRef.current = false;
    pullPlaylistsFromServer({ includeState: true, notifyOnComplete: false }).finally(() => {
      pullDownloadQueueFromServer();
    });
    return () => {
      if (queueSyncTimerRef.current) clearTimeout(queueSyncTimerRef.current);
    };
  }, [workspaceId, isOnline, auth?.token, pullDownloadQueueFromServer]);

  // 2) Cross-device auto-refresh on window focus & tab visibilitychange (throttled to 15s)
  useEffect(() => {
    if (!isOnline || !auth?.token) return;
    const maybePullOnFocus = () => {
      if (document.visibilityState && document.visibilityState !== 'visible') return;
      if (Date.now() - lastFocusPullAtRef.current < 15_000) return;
      lastFocusPullAtRef.current = Date.now();
      pullPlaylistsFromServer({ includeState: false, notifyOnComplete: false });
    };

    window.addEventListener('focus', maybePullOnFocus);
    document.addEventListener('visibilitychange', maybePullOnFocus);
    return () => {
      window.removeEventListener('focus', maybePullOnFocus);
      document.removeEventListener('visibilitychange', maybePullOnFocus);
    };
  }, [isOnline, auth?.token, pullPlaylistsFromServer]);

  const handleManualSyncNow = useCallback(async () => {
    await pullPlaylistsFromServer({ includeState: false, notifyOnComplete: true });
  }, [pullPlaylistsFromServer]);

  const syncSettingsToServer = useCallback(
    (patch) => {
      if (!isOnline || !auth?.token) return;
      authFetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId, ...patch }),
      }).catch(() => {});
    },
    [workspaceId, isOnline, auth?.token]
  );

  // Debounced (1.5s) automatic PUT /api/playlists/sync whenever owned playlists or deleted tombstones change
  // STRICTLY gated behind initialServerSyncDoneRef.current === true!
  useEffect(() => {
    if (!isOnline || !auth?.token || !initialServerSyncDoneRef.current) return;
    const timer = setTimeout(() => {
      pushPlaylistsToServer(playlists, deletedPlaylistIds);
    }, 1500);
    return () => clearTimeout(timer);
  }, [playlists, deletedPlaylistIds, isOnline, auth?.token, pushPlaylistsToServer]);

  const syncItemToServer = useCallback(
    (item) => {
      if (
        !isOnline ||
        !auth?.token ||
        !item ||
        item.sourceType === 'local' ||
        item.id.startsWith('local:')
      ) {
        return;
      }
      authFetch('/api/items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workspaceId,
          videoId: item.id,
          sourceType: item.sourceType,
          sourceUrl: item.sourceUrl,
          playlistId: item.playlistId,
          playlistTitle: item.playlistTitle,
          title: item.title,
          author: item.author || '',
          thumbnail: item.thumbnail || '',
          duration: item.duration || 0,
          lastPosition: item.lastPosition || 0,
          inQueue: true,
          queueOrder: item.queueOrder || 0,
        }),
      }).catch(() => {});
    },
    [workspaceId, isOnline, auth?.token]
  );

  // Playable track list & Prev/Next boundary flags (skips online-only items when offline)
  const playableTrackList = useMemo(() => {
    if (playingPlaylistItems.length === 0) return [];
    if (isOnline) return playingPlaylistItems;
    return playingPlaylistItems.filter((i) => i.isOfflineReady);
  }, [playingPlaylistItems, isOnline]);

  const currentTrackIndex = useMemo(
    () => playableTrackList.findIndex((i) => i.id === activeItemId),
    [playableTrackList, activeItemId]
  );

  const hasPrevTrack = currentTrackIndex > 0;
  const hasNextTrack =
    currentTrackIndex >= 0 && currentTrackIndex < playableTrackList.length - 1;

  // Navigation between lectures in the active playing playlist (respects offline mode & bounds)
  const handleNextTrack = useCallback(() => {
    if (playableTrackList.length === 0) return;
    if (currentTrackIndex < 0) {
      const first = playableTrackList[0];
      if (first) {
        setActiveItemId(first.id);
        if (first.sourceType !== 'local') syncSettingsToServer({ activeVideoId: first.id });
      }
      return;
    }
    if (currentTrackIndex >= playableTrackList.length - 1) return;
    const next = playableTrackList[currentTrackIndex + 1];
    if (next) {
      setActiveItemId(next.id);
      if (next.sourceType !== 'local') {
        syncSettingsToServer({ activeVideoId: next.id });
      }
    }
  }, [playableTrackList, currentTrackIndex, syncSettingsToServer]);

  const handlePrevTrack = useCallback(() => {
    if (playableTrackList.length === 0 || currentTrackIndex <= 0) return;
    const prev = playableTrackList[currentTrackIndex - 1];
    if (prev) {
      setActiveItemId(prev.id);
      if (prev.sourceType !== 'local') {
        syncSettingsToServer({ activeVideoId: prev.id });
      }
    }
  }, [playableTrackList, currentTrackIndex, syncSettingsToServer]);

  // --- Non-Destructive Storage Cap Check (HARD RULE: Zero Automatic File Deletion) ---
  // Local files and IndexedDB blobs are NEVER auto-deleted on watch completion or storage thresholds;
  // files are only removed when the user explicitly clicks "Free Local" or "Delete".
  const ensureStorageUnderCap = useCallback(async () => {
    if (hasConfiguredDeviceFolder()) {
      return { ok: true, usedBytes: 0, capBytes: Infinity };
    }
    const capBytes = Math.max(256, Number(offlineStorageCapMB) || 2048) * 1024 * 1024;
    const usedBytes = await getTotalStoredBytes();
    if (usedBytes < capBytes) return { ok: true, usedBytes, capBytes };

    return {
      ok: false,
      usedBytes,
      capBytes,
      message:
        'Browser storage cap reached — link a Device Folder or click Free Local to clear space.',
    };
  }, [offlineStorageCapMB]);

  // Auto-advance strictly to the next playable item when a video ends (never auto-deletes watched files)
  const handleAutoAdvance = useCallback(() => {
    if (activeItemId) {
      updateItemAcrossAll(activeItemId, (i) => ({
        ...i,
        completedAt: i.completedAt || Date.now(),
      }));
    }

    if (!autoPlayNext) return;
    if (playingPlaylistItems.length === 0) return;

    const rawIdx = playingPlaylistItems.findIndex((i) => i.id === activeItemId);
    if (rawIdx < 0) return;

    // Scan forward from the finished lecture; skip online-only items when offline
    for (let i = rawIdx + 1; i < playingPlaylistItems.length; i++) {
      const candidate = playingPlaylistItems[i];
      if (isOnline || candidate.isOfflineReady) {
        setActiveItemId(candidate.id);
        if (candidate.sourceType !== 'local') {
          syncSettingsToServer({ activeVideoId: candidate.id });
        }
        return;
      }
    }
  }, [
    autoPlayNext,
    playingPlaylistItems,
    activeItemId,
    isOnline,
    syncSettingsToServer,
    updateItemAcrossAll,
  ]);

  const seekIntervalRef = useRef(seekInterval);
  seekIntervalRef.current = seekInterval;

  const handleSeekRelative = useCallback((delta) => {
    playerRef.current?.seekRelative(delta);
  }, []);

  const handleSeekTo = useCallback((seconds) => {
    playerRef.current?.seekTo(seconds);
  }, []);

  const handleTogglePlay = useCallback(() => {
    playerRef.current?.togglePlay();
  }, []);

  const handlePlay = useCallback(() => {
    playerRef.current?.play();
  }, []);

  const handlePause = useCallback(() => {
    playerRef.current?.pause();
  }, []);

  // Unified Hardware MediaSession & Conditional Silent Audio Lock
  const { sessionLockActive, sessionLockMode, lastSignal, triggerTestSignal } = useMediaSession({
    sourceType: activeItem?.sourceType || 'youtube',
    isPlaying,
    title: activeItem?.title || (activeItemId ? `Lecture (${activeItemId})` : 'StudyMedia'),
    thumbnail: activeItem?.thumbnail || '',
    seekInterval,
    playbackSpeed,
    duration,
    currentTime,
    doubleTapToSkip,
    doubleTapWindow,
    onSeekRelative: handleSeekRelative,
    onSeekTo: handleSeekTo,
    onNextTrack: handleNextTrack,
    onPrevTrack: handlePrevTrack,
    onTogglePlay: handleTogglePlay,
    onPlay: handlePlay,
    onPause: handlePause,
  });

  // Show floating toast briefly whenever hardware signal arrives
  useEffect(() => {
    if (!lastSignal) return;
    setShowSignalToast(true);
    clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setShowSignalToast(false), 2600);
    return () => clearTimeout(toastTimerRef.current);
  }, [lastSignal]);

  // Keyboard shortcuts for desktop usability (reads live seekIntervalRef)
  useEffect(() => {
    const onKeyDown = (e) => {
      const tag = e.target?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;

      if (e.code === 'Space' || e.key === 'k' || e.key === 'K') {
        e.preventDefault();
        playerRef.current?.togglePlay();
      } else if (e.code === 'ArrowLeft' || e.key === 'j' || e.key === 'J') {
        e.preventDefault();
        handleSeekRelative(-seekIntervalRef.current);
      } else if (e.code === 'ArrowRight' || e.key === 'l' || e.key === 'L') {
        e.preventDefault();
        handleSeekRelative(seekIntervalRef.current);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleSeekRelative]);

  // --- Named Playlist Curation ---
  const handleSelectPlaylist = useCallback((playlistId) => {
    setActivePlaylistId(playlistId);
  }, []);

  const handleCreatePlaylist = useCallback(
    (name) => {
      const now = Date.now();
      const id = `pl_${now}_${Math.random().toString(36).slice(2, 6)}`;
      const newPlaylist = {
        id,
        name: name.trim() || 'Untitled Playlist',
        isSharedWithFriends: false,
        isOwner: true,
        sourcePlaylistUrl: null,
        sourcePlaylistId: null,
        lastSyncedAt: null,
        autoSync: false,
        autoDownloadNew: false,
        autoDownloadFormat: 'mp4',
        sortBy: 'custom',
        createdAt: now,
        updatedAt: now,
        items: [],
      };
      setDeletedPlaylistIds((prev) => prev.filter((delId) => delId !== id));
      setPlaylists((prev) => [...prev, newPlaylist]);
      setActivePlaylistId(id);
      showNotice(`Created playlist "${newPlaylist.name}"`, 'success');
    },
    [showNotice]
  );

  const handleUpdatePlaylistMeta = useCallback((playlistId, patch) => {
    if (!playlistId || !patch || typeof patch !== 'object') return;
    const now = Date.now();
    setPlaylists((prev) =>
      prev.map((pl) => {
        if (pl.id !== playlistId) return pl;
        // Allow changing sortBy locally even on shared playlists; only owner edits sync/autoDownload
        if (pl.isOwner === false) {
          return patch.sortBy ? { ...pl, sortBy: patch.sortBy } : pl;
        }
        return {
          ...pl,
          ...patch,
          updatedAt: now,
        };
      })
    );
  }, []);

  const handleTogglePinOffline = useCallback(
    (item) => {
      if (!item?.id) return;
      const nextPinned = !item.pinnedOffline;
      updateItemAcrossAll(item.id, (i) => ({
        ...i,
        pinnedOffline: nextPinned,
      }));
      showNotice(
        nextPinned
          ? `Pinned "${item.title}" offline (kept during auto-cleanup)`
          : `Unpinned "${item.title}"`,
        'info'
      );
    },
    [updateItemAcrossAll, showNotice]
  );

  const handleRenamePlaylist = useCallback(
    (playlistId, nextName) => {
      const clean = nextName.trim();
      if (!clean) return;
      const now = Date.now();
      setPlaylists((prev) =>
        prev.map((pl) => (pl.id === playlistId ? { ...pl, name: clean, updatedAt: now } : pl))
      );
      showNotice(`Renamed playlist to "${clean}"`, 'info');
    },
    [showNotice]
  );

  const handleToggleSharePlaylist = useCallback(
    (playlistId) => {
      const now = Date.now();
      setPlaylists((prev) =>
        prev.map((pl) => {
          if (pl.id !== playlistId || pl.isOwner === false) return pl;
          const nextShared = !pl.isSharedWithFriends;
          showNotice(
            nextShared
              ? `Shared "${pl.name}" with friends`
              : `"${pl.name}" is now private`,
            'info'
          );
          return { ...pl, isSharedWithFriends: nextShared, updatedAt: now };
        })
      );
    },
    [showNotice]
  );

  const handleDeletePlaylist = useCallback(
    (playlistId) => {
      let actuallyDeleted = false;
      setPlaylists((prev) => {
        const ownedCount = prev.filter((pl) => pl.isOwner !== false).length;
        if (ownedCount <= 1) return prev;
        const remaining = prev.filter((pl) => pl.id !== playlistId);
        if (remaining.length !== prev.length) {
          actuallyDeleted = true;
          if (activePlaylistId === playlistId && remaining[0]) {
            setActivePlaylistId(remaining[0].id);
          }
        }
        return remaining;
      });
      if (actuallyDeleted) {
        setDeletedPlaylistIds((prev) =>
          prev.includes(playlistId) ? prev : [...prev, playlistId]
        );
        showNotice('Deleted playlist', 'info');
      }
    },
    [activePlaylistId, showNotice]
  );

  // Touch & Pointer Drag-and-Drop / Move Up-Down reordering (never disturbs active playback!)
  // If playlist is currently sorted, bakes the visual order and automatically switches to 'custom'
  const handleMoveQueueItem = useCallback(
    (fromIdx, toIdx) => {
      const now = Date.now();
      setPlaylists((prev) =>
        prev.map((pl) => {
          if (pl.id !== activePlaylist.id || pl.isOwner === false) return pl;
          const baseItems = getSortedPlaylistItems(pl.items, pl.sortBy);
          if (
            fromIdx < 0 ||
            toIdx < 0 ||
            fromIdx >= baseItems.length ||
            toIdx >= baseItems.length
          ) {
            return pl;
          }
          const reordered = arrayMove(baseItems, fromIdx, toIdx).map((item, idx) => ({
            ...item,
            queueOrder: idx,
          }));
          return { ...pl, sortBy: 'custom', items: reordered, updatedAt: now };
        })
      );
    },
    [activePlaylist.id]
  );

  // --- Sequential Multi-File Local Media Import (Mobile RAM safe) ---
  const handleImportLocalFiles = useCallback(
    async (fileList, playFirst = true) => {
      const files = Array.from(fileList || []).filter(
        (f) =>
          f.type.startsWith('video/') ||
          f.type.startsWith('audio/') ||
          /\.(mp4|m4v|webm|mov|mp3|m4a|wav|ogg|aac|flac|opus)$/i.test(f.name)
      );

      if (files.length === 0) {
        showNotice('Please choose valid video or audio files (MP4, MP3, M4A, WebM).', 'error');
        return;
      }

      const targetPlaylistId = activePlaylist.id;
      let firstImportedId = null;
      let importedCount = 0;

      try {
        const folderConfigured = hasConfiguredDeviceFolder(targetPlaylistId);
        let targetSubDir = null;
        const plFolderLabel = getPlaylistFolderDisplayInfo(
          activePlaylist,
          folderStatus?.folderName || ''
        ).pathLabel;

        if (folderConfigured) {
          let rootDir = getActiveFolderHandle();
          if (!rootDir && needsDeviceFolderReconnect(targetPlaylistId)) {
            const reconnected = await reconnectDeviceFolder().catch(() => null);
            if (reconnected) {
              setFolderStatus({
                supported: reconnected.supported,
                linked: reconnected.linked,
                folderName: reconnected.folderName,
                permission: reconnected.permission,
              });
              rootDir = reconnected.handle || getActiveFolderHandle();
            }
          }
          targetSubDir = await getPlaylistSubfolderHandle(rootDir, activePlaylist, {
            create: true,
          });
          if (!targetSubDir) {
            showNotice(
              'Reconnect your Device Study Folder (1-Tap Allow) to save imported files directly to disk.',
              'error'
            );
            return;
          }
        }

        for (let idx = 0; idx < files.length; idx++) {
          const file = files[idx];
          setLocalImportProgress({
            current: idx + 1,
            total: files.length,
            fileName: file.name,
          });

          const info = await extractMediaInfo(file, 5);
          const id = `local:${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`;
          const resolvedMime = file.type || (info.isAudio ? 'audio/mpeg' : 'video/mp4');
          const baseItem = createLocalQueueItem({
            id,
            fileName: file.name,
            mimeType: resolvedMime,
            sizeBytes: file.size,
            thumbnailDataUrl: info.thumbnailDataUrl,
            duration: info.duration,
            resolution: info.resolution || null,
            queueOrder: idx,
          });

          let newItem = baseItem;
          if (targetSubDir) {
            const savedFolder = await saveMediaToFolder(
              id,
              {
                blob: file,
                mimeType: resolvedMime,
                ext: info.isAudio ? 'mp3' : 'mp4',
                title: baseItem.title,
                subFolder: plFolderLabel,
              },
              targetSubDir
            );
            newItem = {
              ...baseItem,
              localBlobId: savedFolder.localBlobId,
              storageBackend: 'folder',
              storageSource: 'folder',
              savedToFolder: true,
              fileName: savedFolder.fileName,
              folderFileName: savedFolder.fileName,
              subFolder: plFolderLabel,
            };
          } else {
            await saveMediaFile({
              id,
              fileName: file.name,
              mimeType: resolvedMime,
              sizeBytes: file.size,
              blob: file,
              thumbnailDataUrl: info.thumbnailDataUrl,
              duration: info.duration,
            });
            newItem = {
              ...baseItem,
              storageBackend: 'idb',
              storageSource: 'idb',
              savedToFolder: false,
            };
          }

          if (!firstImportedId) firstImportedId = newItem.id;
          importedCount += 1;

          // Append each completed file immediately into the active playlist & history
          const now = Date.now();
          setPlaylists((prev) =>
            prev.map((pl) =>
              pl.id === targetPlaylistId
                ? {
                    ...pl,
                    updatedAt: now,
                    items: [...pl.items, { ...newItem, queueOrder: pl.items.length }],
                  }
                : pl
            )
          );
          upsertHistoryItems([newItem]);
        }

        if (playFirst && firstImportedId) {
          setActiveItemId(firstImportedId);
        }

        showNotice(
          importedCount === 1
            ? `Saved 1 local lecture to "${activePlaylist.name}" (Offline Ready)`
            : `Imported ${importedCount} offline lectures into "${activePlaylist.name}"`,
          'success'
        );
      } catch (err) {
        showNotice(err?.message || 'Failed to save local media.', 'error');
      } finally {
        setLocalImportProgress(null);
      }
    },
    [activePlaylist, folderStatus?.folderName, showNotice, upsertHistoryItems]
  );

  // Desktop multi-file drag-and-drop listeners
  useEffect(() => {
    const onDragEnter = (e) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      dragCounterRef.current += 1;
      setIsDraggingFiles(true);
    };
    const onDragOver = (e) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
    };
    const onDragLeave = (e) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
      if (dragCounterRef.current === 0) setIsDraggingFiles(false);
    };
    const onDrop = (e) => {
      e.preventDefault();
      dragCounterRef.current = 0;
      setIsDraggingFiles(false);
      if (e.dataTransfer?.files?.length) {
        handleImportLocalFiles(e.dataTransfer.files, !activeItemId);
      }
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [handleImportLocalFiles, activeItemId]);

  // Upgrade an existing item to a local Device Folder file (if linked) or IndexedDB copy
  const handleReplaceWithLocalFile = useCallback(
    async (targetItem, file, subtitles = [], resolutionHint = null, titleHint = null) => {
      if (!targetItem || !file) return;
      setLocalImportProgress({ current: 1, total: 1, fileName: file.name });
      try {
        const info = await extractMediaInfo(file, 5);
        const cleanSubs = Array.isArray(subtitles) ? subtitles : [];
        const resolvedRes = resolutionHint || info.resolution || null;
        const resolvedMime = file.type || (info.isAudio ? 'audio/mpeg' : 'video/mp4');
        const hasPlaceholderTitle =
          !targetItem.title || /^Lecture \(|^Loading /i.test(String(targetItem.title).trim());
        const resolvedTitle =
          titleHint && hasPlaceholderTitle ? titleHint : targetItem.title;

        let blobId = `local-upgrade:${targetItem.id}:${Date.now()}`;
        let storageBackend = 'idb';
        let savedFileName = null;
        let savedSubFolder = null;

        // Write directly to the playlist's subfolder inside the linked Device Study Folder (<Sanitized Title>.mp4/.mp3 + .vtt)
        // HARD RULE: Never silently fall back to IndexedDB when a Device Folder is configured!
        const ownerPl =
          playlistsRef.current.find((pl) => pl.items?.some((it) => it.id === targetItem.id)) ||
          activePlaylist;
        const folderConfigured = hasConfiguredDeviceFolder(ownerPl?.id);
        if (folderConfigured) {
          let rootDir = getActiveFolderHandle();
          if (!rootDir && needsDeviceFolderReconnect(ownerPl?.id)) {
            const reconnected = await reconnectDeviceFolder().catch(() => null);
            if (reconnected) {
              setFolderStatus({
                supported: reconnected.supported,
                linked: reconnected.linked,
                folderName: reconnected.folderName,
                permission: reconnected.permission,
              });
              rootDir = reconnected.handle || getActiveFolderHandle();
            }
          }
          const targetSubDir = await getPlaylistSubfolderHandle(rootDir, ownerPl, {
            create: true,
          });
          if (!targetSubDir) {
            throw new Error(
              'Reconnect your Device Study Folder (1-Tap Allow) to save directly to disk.'
            );
          }
          const plFolderLabel = getPlaylistFolderDisplayInfo(
            ownerPl,
            folderStatus?.folderName || ''
          ).pathLabel;
          const savedFolder = await saveMediaToFolder(
            targetItem.id,
            {
              blob: file,
              mimeType: resolvedMime,
              ext: info.isAudio ? 'mp3' : 'mp4',
              subtitles: cleanSubs,
              title: resolvedTitle || targetItem.title,
              subFolder: plFolderLabel,
            },
            targetSubDir
          );
          blobId = savedFolder.localBlobId;
          storageBackend = 'folder';
          savedFileName = savedFolder.fileName;
          savedSubFolder = plFolderLabel;
        }

        if (targetItem.localBlobId && !String(targetItem.localBlobId).startsWith('folder:')) {
          await deleteMediaFile(targetItem.localBlobId).catch(() => {});
        }

        if (storageBackend === 'idb') {
          await saveMediaFile({
            id: blobId,
            fileName: file.name,
            mimeType: resolvedMime,
            sizeBytes: file.size,
            blob: file,
            thumbnailDataUrl: targetItem.thumbnail || info.thumbnailDataUrl || null,
            duration: info.duration > 0 ? info.duration : targetItem.duration || 0,
            subtitles: cleanSubs,
          });
        }

        updateItemAcrossAll(targetItem.id, (i) => ({
          ...i,
          ...(resolvedTitle ? { title: resolvedTitle } : {}),
          sourceType: 'local',
          localBlobId: blobId,
          storageBackend,
          storageSource: storageBackend,
          savedToFolder: storageBackend === 'folder',
          ...(savedFileName ? { fileName: savedFileName, folderFileName: savedFileName } : {}),
          ...(savedSubFolder ? { subFolder: savedSubFolder } : {}),
          isOfflineReady: true,
          mimeType: resolvedMime,
          sizeBytes: file.size,
          resolution: resolvedRes,
          thumbnail: i.thumbnail || info.thumbnailDataUrl || null,
          duration: info.duration > 0 ? info.duration : i.duration,
          hasSubtitles: cleanSubs.length > 0,
          downloadError: null,
          lastWatchedAt: new Date().toISOString(),
        }));

        setBatchErrors((prev) => {
          if (!prev[targetItem.id]) return prev;
          const next = { ...prev };
          delete next[targetItem.id];
          return next;
        });

        setActiveItemId(targetItem.id);
        showNotice(
          storageBackend === 'folder'
            ? `Saved "${resolvedTitle || targetItem.title}" directly to your Study Folder${
                cleanSubs.length > 0 ? ` (+ ${cleanSubs.length} CC)` : ''
              }!`
            : cleanSubs.length > 0
            ? `Upgraded "${resolvedTitle || targetItem.title}" offline with ${
                cleanSubs.length
              } caption track${cleanSubs.length === 1 ? '' : 's'}!`
            : `Upgraded "${resolvedTitle || targetItem.title}" to Offline Ready local playback!`,
          'success'
        );
      } catch (err) {
        showNotice(err?.message || 'Could not import local replacement file.', 'error');
      } finally {
        setLocalImportProgress(null);
      }
    },
    [showNotice, updateItemAcrossAll]
  );

  // --- Unified Automatic Sequential Sidecar Queue (Single-Click & Bulk Share One Engine!) ---
  const activeItemIdRef = useRef(activeItemId);
  activeItemIdRef.current = activeItemId;

  playlistDownloaderRef.current.configure({
    getSidecarConfig: () => ({ sidecarUrl, sidecarApiKey, sidecarAdminKey }),
    getPrimarySubLang: () => preferredCaptionLang || 'en',
    getPacingMode: () => pacingModeRef.current || 'normal',
    isAdmin: () => isAdminRef.current,
    resolvePlaylistObj: (plId) =>
      (playlistsRef.current || []).find((p) => p.id === plId) || null,
    onQueuePersist: (serializedItems) => {
      scheduleRemoteQueuePush(serializedItems);
    },
    checkStorageCap: ensureStorageUnderCap,
    onStorageCapReached: (msg) => {
      showNotice(msg || 'Storage cap reached — paused remaining downloads', 'info');
    },
    onFolderReconnectRequired: ({ message }) => {
      showNotice(
        message ||
          'Reconnect your Device Study Folder (1-Tap Allow) to save downloads directly to disk.',
        'info'
      );
    },
    onPreflightFailed: (message) => {
      showNotice(message, 'error');
    },
    onSidecarDisconnected: ({ message }) => {
      sidecarWasOfflineRef.current = true;
      resumePromptDismissedRef.current = false;
      setResumeQueuePromptCount(0);
      if (message) {
        showNotice(message, 'info');
      }
    },
    onSidecarConnected: () => {
      sidecarWasOfflineRef.current = false;
      resumePromptDismissedRef.current = false;
      setResumeQueuePromptCount(0);
    },
    onToast: (message, type = 'info') => {
      showNotice(message, type);
    },
    onQueueChange: (snapshot, summary) => {
      setSidecarQueue(snapshot);
      setBatchDownload(summary);
    },
    onItemComplete: (entry, upgradePatch, meta) => {
      updateItemAcrossAll(entry.itemId, (existing) => ({
        ...existing,
        ...upgradePatch,
      }));
      setBatchErrors((prev) => {
        if (!prev[entry.itemId]) return prev;
        const next = { ...prev };
        delete next[entry.itemId];
        return next;
      });
      setExtractError((prev) => (prev?.itemId === entry.itemId ? null : prev));

      if (meta?.autoPlay || activeItemIdRef.current === entry.itemId) {
        setActiveItemId(entry.itemId);
        setTimeout(() => {
          playerRef.current?.play?.();
        }, 250);
      }
    },
    onItemError: (entry, errorMessage) => {
      setExtractError({ itemId: entry.itemId, message: errorMessage });
      setBatchErrors((prev) => ({ ...prev, [entry.itemId]: errorMessage }));
      showNotice(errorMessage, 'error');
    },
    onBatchFinished: ({ completed, failed, cancelled }) => {
      if (cancelled) {
        showNotice(
          completed > 0
            ? `Download queue stopped — ${completed} completed lecture${
                completed === 1 ? '' : 's'
              } saved offline.`
            : 'Download queue cancelled.',
          'info'
        );
      } else if (completed > 0 && failed > 0) {
        showNotice(
          `Saved ${completed} lecture${completed === 1 ? '' : 's'} offline (${failed} failed).`,
          'info'
        );
      } else if (completed > 1) {
        showNotice(`Downloaded ${completed} lectures for offline study!`, 'success');
      } else if (completed === 1) {
        showNotice('Lecture saved offline & ready to play!', 'success');
      }
    },
  });

  // Hydrate persisted download queue from localStorage (`studymedia_download_queue`) immediately on startup
  useEffect(() => {
    playlistDownloaderRef.current.syncInitialState();
  }, []);

  // Derive active single-player extraction indicators directly from the unified queue
  const activeQueueEntryForPlayer = useMemo(() => {
    if (!activeItemId) return null;
    return sidecarQueue.find((e) => e.itemId === activeItemId) || null;
  }, [sidecarQueue, activeItemId]);

  const extractingItemId = activeQueueEntryForPlayer ? activeQueueEntryForPlayer.itemId : null;
  const extractProgress = useMemo(() => {
    if (!activeQueueEntryForPlayer) return null;
    if (activeQueueEntryForPlayer.status === 'queued') {
      return {
        phase: `Queued in Sidecar (#${activeQueueEntryForPlayer.position || 2})...`,
        state: 'queued',
        percent: 0,
        pct: null,
        speed: null,
        eta: null,
        receivedBytes: 0,
        totalBytes: 0,
      };
    }
    return {
      phase: activeQueueEntryForPlayer.progress?.phase || 'Downloading...',
      state: activeQueueEntryForPlayer.status,
      percent: activeQueueEntryForPlayer.progress?.pct ?? 0,
      pct: activeQueueEntryForPlayer.progress?.pct ?? null,
      speed: activeQueueEntryForPlayer.progress?.speed || null,
      eta: activeQueueEntryForPlayer.progress?.eta || null,
      receivedBytes: activeQueueEntryForPlayer.progress?.receivedBytes || 0,
      totalBytes: activeQueueEntryForPlayer.progress?.totalBytes || 0,
    };
  }, [activeQueueEntryForPlayer]);

  // Queue First, Check Sidecar Second: ALWAYS save items to persistent downloadQueue BEFORE checking Sidecar!
  const handlePrioritizeStagedItem = useCallback((videoId) => {
    if (!videoId) return;
    playlistDownloaderRef.current?.prioritizeStagedItem?.(videoId);
  }, []);

  const handleStreamFromPcNow = useCallback(
    (item, entry) => {
      const itemId = item?.id || item?.videoId || entry?.itemId;
      const jobId = entry?.jobId;
      const base = (sidecarUrl || '').trim().replace(/\/+$/, '');
      const key = (sidecarApiKey || '').trim();
      if (!itemId || !jobId || !base || !key) {
        showNotice('Sidecar stream URL is not ready yet.', 'error');
        return;
      }
      const streamUrl = `${base}/extract/download/${encodeURIComponent(
        jobId
      )}?apiKey=${encodeURIComponent(key)}&keep=1`;
      setPcStreamOverride({ itemId, streamUrl });
      showNotice('Streaming directly from Home Sidecar (saving offline in background)...', 'info');
    },
    [sidecarUrl, sidecarApiKey, showNotice]
  );

  const activeStagedEntry = useMemo(() => {
    const id = activeItem?.id || activeItem?.videoId;
    if (!id || !Array.isArray(sidecarQueue)) return null;
    return (
      sidecarQueue.find(
        (e) =>
          (e.itemId === id || e.videoId === id) &&
          (e.status === 'staged' || e.status === 'saving')
      ) || null
    );
  }, [activeItem?.id, activeItem?.videoId, sidecarQueue]);

  const effectivePlayerSource = useMemo(() => {
    if (!activeItem) return null;
    if (
      pcStreamOverride &&
      pcStreamOverride.itemId === (activeItem.id || activeItem.videoId) &&
      !activeItem.isOfflineReady
    ) {
      return {
        ...activeItem,
        sourceType: 'direct',
        sourceUrl: pcStreamOverride.streamUrl,
      };
    }
    return activeItem;
  }, [activeItem, pcStreamOverride]);

  const handleFetchViaSidecar = useCallback(
    async (targetItem, format = 'mp4', qualityOverride = null) => {
      const url = getExternalUrl(targetItem);
      if (!url) {
        showNotice('No valid lecture URL found to download.', 'error');
        return { persisted: false };
      }

      const effectiveQuality = normalizeVideoQuality(qualityOverride || videoQuality);
      setExtractError((prev) => (prev?.itemId === targetItem.id ? null : prev));
      setBatchErrors((prev) => {
        if (!prev[targetItem.id]) return prev;
        const next = { ...prev };
        delete next[targetItem.id];
        return next;
      });

      return await playlistDownloaderRef.current.enqueue(targetItem, {
        playlistId: activePlaylist.id,
        playlistName: activePlaylist.name,
        format,
        quality: effectiveQuality,
        autoPlayOnComplete: activeItemIdRef.current === targetItem.id,
      });
    },
    [videoQuality, activePlaylist.id, activePlaylist.name, showNotice]
  );

  const handleCancelQueuedDownload = useCallback((itemId) => {
    playlistDownloaderRef.current.removeItem(itemId);
    const remaining = playlistDownloaderRef.current.getPendingCount();
    if (remaining === 0) {
      setResumeQueuePromptCount(0);
    } else if (resumeQueuePromptCount > 0) {
      setResumeQueuePromptCount(remaining);
    }
  }, [resumeQueuePromptCount]);

  const handleStartPlaylistDownload = useCallback(
    async (playlist, format = 'mp4', qualityOverride = null) => {
      if (!playlist) return { persisted: false };
      const effectiveQuality = normalizeVideoQuality(qualityOverride || videoQuality);
      const res = await playlistDownloaderRef.current.enqueue(playlist.items || [], {
        playlistId: playlist.id,
        playlistName: playlist.name,
        format,
        quality: effectiveQuality,
      });
      if (res?.reason === 'nothing_to_download' && res?.added === 0) {
        showNotice('All eligible lectures in this playlist are already Offline Ready or queued!', 'info');
      }
      return res;
    },
    [videoQuality, showNotice]
  );

  const handleBulkDownloadSelected = useCallback(
    async (selectedList, format = 'mp4', qualityOverride = null) => {
      if (!Array.isArray(selectedList) || selectedList.length === 0) {
        return { persisted: false };
      }
      const effectiveQuality = normalizeVideoQuality(qualityOverride || videoQuality);
      const res = await playlistDownloaderRef.current.enqueue(selectedList, {
        playlistId: activePlaylist.id,
        playlistName: activePlaylist.name,
        format,
        quality: effectiveQuality,
      });
      if (res?.reason === 'nothing_to_download' && res?.added === 0) {
        showNotice('Selected lectures are already Offline Ready or in your download queue.', 'info');
      }
      return res;
    },
    [videoQuality, activePlaylist.id, activePlaylist.name, showNotice]
  );

  const handleTogglePausePlaylistDownload = useCallback(() => {
    const downloader = playlistDownloaderRef.current;
    if (!downloader.isRunning()) {
      if (downloader.hasPausedOrPendingItems()) {
        setResumeQueuePromptCount(0);
        resumePromptDismissedRef.current = false;
        downloader.resumeQueue();
      }
      return;
    }
    if (downloader.isPaused()) {
      downloader.resume();
    } else {
      downloader.pause();
    }
  }, []);

  const handleResumeDownloadQueue = useCallback(() => {
    setResumeQueuePromptCount(0);
    resumePromptDismissedRef.current = false;
    playlistDownloaderRef.current.resumeQueue();
  }, []);

  const handleClearDownloadQueue = useCallback(() => {
    setResumeQueuePromptCount(0);
    resumePromptDismissedRef.current = false;
    sidecarWasOfflineRef.current = false;
    playlistDownloaderRef.current.clearQueue();
    showNotice('Cleared saved download queue.', 'info');
  }, [showNotice]);

  const handleCancelPlaylistDownload = useCallback(() => {
    setResumeQueuePromptCount(0);
    resumePromptDismissedRef.current = false;
    sidecarWasOfflineRef.current = false;
    playlistDownloaderRef.current.cancelAll();
  }, []);

  // Reconnect Detection: When paused/pending items exist in downloadQueue, poll checkSidecarHealth()
  // every 12s (and immediately on focus/online/visibilitychange) to prompt "Resume Queue?" on Offline -> Online
  const pausedPendingCount =
    batchDownload && !batchDownload.isRunning ? batchDownload.pendingCount || 0 : 0;

  useEffect(() => {
    if (pausedPendingCount <= 0) {
      setResumeQueuePromptCount(0);
      return undefined;
    }
    if (!sidecarConfigured) {
      sidecarWasOfflineRef.current = true;
      setResumeQueuePromptCount(0);
      return undefined;
    }

    let cancelled = false;
    let probeInFlight = false;

    const probeSidecarReconnect = async () => {
      if (cancelled || probeInFlight) return;
      if (playlistDownloaderRef.current.isRunning()) return;
      const currentPending = playlistDownloaderRef.current.getPendingCount();
      if (currentPending <= 0) {
        setResumeQueuePromptCount(0);
        return;
      }

      probeInFlight = true;
      try {
        const res = await checkSidecarHealth(sidecarUrl, sidecarApiKey, 3500);
        if (cancelled || playlistDownloaderRef.current.isRunning()) return;

        if (!res.ok) {
          sidecarWasOfflineRef.current = true;
          resumePromptDismissedRef.current = false;
          setResumeQueuePromptCount(0);
          return;
        }

        // Sidecar transitioned Offline -> Online while paused/pending items exist!
        if (sidecarWasOfflineRef.current && !resumePromptDismissedRef.current) {
          sidecarWasOfflineRef.current = false;
          const latestPending = playlistDownloaderRef.current.getPendingCount();
          if (latestPending > 0) {
            setResumeQueuePromptCount(latestPending);
          }
        }
      } finally {
        probeInFlight = false;
      }
    };

    probeSidecarReconnect();
    const intervalId = setInterval(probeSidecarReconnect, 12000);
    const onFocusOrOnline = () => probeSidecarReconnect();
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        probeSidecarReconnect();
      }
    };

    window.addEventListener('focus', onFocusOrOnline);
    window.addEventListener('online', onFocusOrOnline);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      cancelled = true;
      clearInterval(intervalId);
      window.removeEventListener('focus', onFocusOrOnline);
      window.removeEventListener('online', onFocusOrOnline);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [pausedPendingCount, sidecarConfigured, sidecarUrl, sidecarApiKey]);

  // --- Live YouTube Playlist Sync (Safe Merge + Orientation Matching + Storage-Safe Auto-Download) ---
  const handleSyncYouTubePlaylist = useCallback(
    async (playlistId, manual = false) => {
      if (!isOnline) {
        if (manual) showNotice('Connect to the internet to sync YouTube playlists.', 'info');
        return;
      }
      const targetPl = playlistsRef.current.find((p) => p.id === playlistId);
      if (!targetPl || (!targetPl.sourcePlaylistUrl && !targetPl.sourcePlaylistId)) return;

      setSyncingPlaylistIds((prev) => ({ ...prev, [playlistId]: true }));
      try {
        const queryTarget = targetPl.sourcePlaylistUrl || targetPl.sourcePlaylistId;
        const fetched = await fetchYouTubePlaylist(queryTarget);
        if (!fetched || !Array.isArray(fetched.items) || fetched.items.length === 0) {
          if (manual) {
            showNotice(`Could not sync "${targetPl.name}" — playlist unavailable.`, 'error');
          }
          return;
        }

        const now = Date.now();
        const nowIso = new Date(now).toISOString();
        const currentPl = playlistsRef.current.find((p) => p.id === playlistId) || targetPl;

        const existingIdSet = new Set();
        const existingUrlSet = new Set();
        for (const item of currentPl.items || []) {
          if (item.id) existingIdSet.add(item.id);
          if (item.videoId) existingIdSet.add(item.videoId);
          if (item.sourceUrl) existingUrlSet.add(item.sourceUrl.split('&list=')[0]);
        }

        const fetchedByVid = new Map();
        const isExistingEntry = (entry) => {
          const cleanUrl = entry.sourceUrl ? entry.sourceUrl.split('&list=')[0] : '';
          return existingIdSet.has(entry.videoId) || (cleanUrl && existingUrlSet.has(cleanUrl));
        };

        // Determine orientation: where do existing items sit in YouTube's fetched list?
        let firstExistingIdx = -1;
        fetched.items.forEach((entry, idx) => {
          fetchedByVid.set(entry.videoId, entry);
          if (firstExistingIdx === -1 && isExistingEntry(entry)) {
            firstExistingIdx = idx;
          }
        });

        const toPrepend = [];
        const toAppend = [];

        fetched.items.forEach((entry, idx) => {
          if (isExistingEntry(entry)) return;
          const normalized = normalizeQueueItem({
            id: entry.videoId,
            videoId: entry.videoId,
            sourceType: 'youtube',
            sourceUrl: entry.sourceUrl,
            localBlobId: null,
            playlistId: fetched.playlistId || currentPl.sourcePlaylistId,
            playlistTitle: fetched.playlistTitle || currentPl.name,
            title: entry.title,
            author: entry.author || '',
            thumbnail: entry.thumbnail,
            duration: entry.duration || 0,
            publishedAt: entry.publishedAt || null,
            addedAt: now + (fetched.items.length - idx),
            lastPosition: 0,
            isOfflineReady: false,
            inQueue: true,
            queueOrder: 0,
            lastWatchedAt: nowIso,
          });
          if (!normalized) return;

          // If brand-new items appear BEFORE the first existing item -> newest-first playlist -> prepend!
          // Otherwise -> oldest-first playlist -> append!
          if (firstExistingIdx > 0 && idx < firstExistingIdx) {
            toPrepend.push(normalized);
          } else {
            toAppend.push(normalized);
          }
        });

        const newlyAdded = [...toPrepend, ...toAppend];

        setPlaylists((prev) =>
          prev.map((pl) => {
            if (pl.id !== playlistId) return pl;
            // Never overwrite, reorder, or delete existing items; only backfill missing publishedAt/duration
            const preservedExisting = pl.items.map((item) => {
              const remote = fetchedByVid.get(item.id) || fetchedByVid.get(item.videoId);
              if (!remote) return item;
              return {
                ...item,
                publishedAt: item.publishedAt || remote.publishedAt || null,
                duration: item.duration > 0 ? item.duration : remote.duration || 0,
              };
            });

            const mergedItems = [...toPrepend, ...preservedExisting, ...toAppend].map(
              (item, idx) => ({ ...item, queueOrder: idx })
            );

            return {
              ...pl,
              sourcePlaylistUrl:
                pl.sourcePlaylistUrl ||
                fetched.sourcePlaylistUrl ||
                `https://www.youtube.com/playlist?list=${fetched.playlistId}`,
              sourcePlaylistId: pl.sourcePlaylistId || fetched.playlistId || null,
              lastSyncedAt: now,
              updatedAt: newlyAdded.length > 0 ? now : pl.updatedAt,
              items: mergedItems,
            };
          })
        );

        if (newlyAdded.length > 0) {
          upsertHistoryItems(newlyAdded);
          if (getActiveFolderHandle()) {
            setTimeout(() => {
              bindFolderFilesToPlaylists().catch(() => {});
            }, 50);
          }
          showNotice(
            `Added ${newlyAdded.length} new episode${newlyAdded.length === 1 ? '' : 's'} to "${currentPl.name}"`,
            'success'
          );

          // Optional Storage-Safe Auto-Download for brand-new episodes via Unified Sidecar Queue
          if (currentPl.autoDownloadNew && sidecarConfigured) {
            const dlFormat = currentPl.autoDownloadFormat === 'mp3' ? 'mp3' : 'mp4';
            playlistDownloaderRef.current.enqueue(newlyAdded, {
              playlistId: currentPl.id,
              format: dlFormat,
              quality: videoQuality,
              silentPreflight: true,
              silentToast: true,
            });
          }
        } else if (manual) {
          showNotice(`"${currentPl.name}" is already up to date.`, 'info');
        }
      } catch {
        if (manual) {
          showNotice(`Failed to sync "${targetPl.name}".`, 'error');
        }
      } finally {
        setSyncingPlaylistIds((prev) => {
          const next = { ...prev };
          delete next[playlistId];
          return next;
        });
      }
    },
    [
      isOnline,
      sidecarConfigured,
      sidecarUrl,
      sidecarApiKey,
      videoQuality,
      ensureStorageUnderCap,
      upsertHistoryItems,
      updateItemAcrossAll,
      showNotice,
    ]
  );

  // Smart Auto-Refresh on app load (checks YouTube playlists with autoSync: true if stale > 6 hours)
  useEffect(() => {
    if (!isOnline || autoSyncTriggeredRef.current) return;
    if (authRequired && !auth?.token) return;

    const timer = setTimeout(async () => {
      if (autoSyncTriggeredRef.current) return;
      autoSyncTriggeredRef.current = true;
      const now = Date.now();
      const duePlaylists = playlistsRef.current.filter(
        (pl) =>
          pl.isOwner !== false &&
          Boolean(pl.sourcePlaylistUrl || pl.sourcePlaylistId) &&
          pl.autoSync !== false &&
          (!pl.lastSyncedAt || now - pl.lastSyncedAt > AUTO_SYNC_INTERVAL_MS)
      );
      for (const pl of duePlaylists) {
        await handleSyncYouTubePlaylist(pl.id, false);
      }
    }, 3500);

    return () => clearTimeout(timer);
  }, [isOnline, authRequired, auth?.token, handleSyncYouTubePlaylist]);

  // Add or Play any URL (YouTube video, YouTube playlist, Vimeo, or Direct MP4/MP3)
  const handleAddUrl = async (playImmediately = true, overridePlaylistMode = null) => {
    setUrlError('');
    const detected = detectSourceFromUrl(urlInput);

    if (!detected) {
      setUrlError(
        'Please paste a valid YouTube, YouTube Playlist, Vimeo, or direct MP4/MP3/WebM media URL.'
      );
      return;
    }

    const effectivePlaylistMode = overridePlaylistMode || playlistImportMode;
    const rawUrl = urlInput.trim();
    setUrlInput('');

    // Handle YouTube Playlist expansion -> create named playlist OR append to current playlist
    if (detected.sourceType === 'youtube' && detected.isPlaylist && detected.playlistId) {
      setIsAddingUrl(true);
      try {
        const playlistData = await fetchYouTubePlaylist(detected.playlistId);
        if (playlistData && Array.isArray(playlistData.items) && playlistData.items.length > 0) {
          const now = Date.now();
          const nowIso = new Date(now).toISOString();
          const ytPlaylistName = playlistData.playlistTitle || 'YouTube Playlist';
          const canonicalSourceUrl =
            playlistData.sourcePlaylistUrl ||
            `https://www.youtube.com/playlist?list=${detected.playlistId}`;

          const playlistItems = playlistData.items.map((entry, idx) =>
            normalizeQueueItem({
              id: entry.videoId,
              videoId: entry.videoId,
              sourceType: 'youtube',
              sourceUrl: entry.sourceUrl,
              localBlobId: null,
              playlistId: detected.playlistId,
              playlistTitle: ytPlaylistName,
              title: entry.title,
              author: entry.author || '',
              thumbnail: entry.thumbnail,
              duration: entry.duration || 0,
              publishedAt: entry.publishedAt || null,
              addedAt: now - idx,
              lastPosition: 0,
              isOfflineReady: false,
              inQueue: true,
              queueOrder: idx,
              lastWatchedAt: nowIso,
            })
          );

          if (effectivePlaylistMode === 'new') {
            const newPlId = `pl_${now}_${Math.random().toString(36).slice(2, 6)}`;
            const newNamedPlaylist = {
              id: newPlId,
              name: ytPlaylistName,
              isSharedWithFriends: false,
              isOwner: true,
              sourcePlaylistUrl: canonicalSourceUrl,
              sourcePlaylistId: detected.playlistId,
              lastSyncedAt: now,
              autoSync: true,
              autoDownloadNew: false,
              autoDownloadFormat: 'mp4',
              sortBy: 'custom',
              createdAt: now,
              updatedAt: now,
              items: playlistItems,
            };
            setPlaylists((prev) => [...prev, newNamedPlaylist]);
            setActivePlaylistId(newPlId);
          } else {
            // Append into currently active playlist (deduplicating by id)
            const targetId = activePlaylist.id;
            setPlaylists((prev) =>
              prev.map((pl) => {
                if (pl.id !== targetId) return pl;
                const existingIds = new Set(pl.items.map((i) => i.id));
                const additions = playlistItems.filter((i) => !existingIds.has(i.id));
                const merged = [...pl.items, ...additions].map((item, i) => ({
                  ...item,
                  queueOrder: i,
                }));
                return { ...pl, items: merged, updatedAt: now };
              })
            );
          }

          upsertHistoryItems(playlistItems);
          if (getActiveFolderHandle()) {
            setTimeout(() => {
              bindFolderFilesToPlaylists().catch(() => {});
            }, 50);
          }

          const startVideoId =
            detected.youtubeVideoId &&
            playlistItems.some((item) => item.id === detected.youtubeVideoId)
              ? detected.youtubeVideoId
              : playlistItems[0].id;

          if (playImmediately && startVideoId) {
            setActiveItemId(startVideoId);
            syncSettingsToServer({ activeVideoId: startVideoId });
          }

          playlistItems.slice(0, 30).forEach((item) => syncItemToServer(item));

          showNotice(
            effectivePlaylistMode === 'new'
              ? `Created playlist "${ytPlaylistName}" (${playlistItems.length} lectures)`
              : `Appended ${playlistItems.length} lectures to "${activePlaylist.name}"`,
            'success'
          );
          return;
        }
        showNotice(
          'Could not expand playlist tracks (it may be private or unlisted) — loaded playlist directly.',
          'info'
        );
      } finally {
        setIsAddingUrl(false);
      }
    }

    // Standard single source (YouTube video, Vimeo, Direct MP4/MP3, or playlist fallback)
    const newItem = normalizeQueueItem({
      ...detected,
      inQueue: true,
      queueOrder: queue.length,
      lastWatchedAt: new Date().toISOString(),
    });

    const targetPlaylistId = activePlaylist.id;
    const nowTs = Date.now();
    setPlaylists((prev) =>
      prev.map((pl) => {
        if (pl.id !== targetPlaylistId) return pl;
        const exists = pl.items.some((i) => i.id === newItem.id);
        if (exists) {
          return {
            ...pl,
            updatedAt: nowTs,
            items: pl.items.map((i) =>
              i.id === newItem.id
                ? { ...i, playlistId: newItem.playlistId || i.playlistId }
                : i
            ),
          };
        }
        return {
          ...pl,
          updatedAt: nowTs,
          items: [...pl.items, { ...newItem, queueOrder: pl.items.length }],
        };
      })
    );
    upsertHistoryItems([newItem]);

    if (playImmediately) {
      setActiveItemId(newItem.id);
      syncSettingsToServer({ activeVideoId: newItem.id });
    }

    // Fetch real title, author & thumbnail for YouTube & Vimeo in background
    if (newItem.sourceType === 'youtube' || newItem.sourceType === 'vimeo') {
      const meta = await fetchSourceMetadata({
        ...detected,
        sourceUrl: newItem.sourceUrl || rawUrl,
      });
      const resolvedTitle =
        meta?.title ||
        (newItem.sourceType === 'vimeo'
          ? `Vimeo Lecture (${detected.vimeoId || newItem.id})`
          : detected.youtubeVideoId
          ? `Lecture (${detected.youtubeVideoId})`
          : 'YouTube Playlist');
      const resolvedThumb = meta?.thumbnail || newItem.thumbnail;
      const resolvedDuration = meta?.duration || newItem.duration || 0;

      const updatedItem = {
        ...newItem,
        title: resolvedTitle,
        author: meta?.author || '',
        thumbnail: resolvedThumb,
        duration: resolvedDuration,
      };

      updateItemAcrossAll(newItem.id, (i) => ({
        ...i,
        title: resolvedTitle,
        author: meta?.author || i.author || '',
        thumbnail: resolvedThumb || i.thumbnail,
        duration: resolvedDuration > 0 ? resolvedDuration : i.duration,
      }));

      syncItemToServer(updatedItem);
    } else {
      syncItemToServer(newItem);
    }
  };

  const handleProgressSave = useCallback(
    (time, dur) => {
      if (!activeItemId) return;
      const nowIso = new Date().toISOString();
      const effectiveDur = dur > 0 ? dur : activeItem?.duration || 0;
      const reachedEnd = effectiveDur > 0 && time / effectiveDur >= 0.98;

      updateItemAcrossAll(activeItemId, (i) => ({
        ...i,
        lastPosition: time,
        duration: dur > 0 ? dur : i.duration,
        lastWatchedAt: nowIso,
        ...(reachedEnd && !i.completedAt ? { completedAt: Date.now() } : {}),
      }));

      // NOTE: Never delete an offline blob during active playback (progress save)!
      // Auto-cleanup only triggers after genuine 'ended' AND moving away to another video.

      if (
        isOnline &&
        auth?.token &&
        activeItem &&
        activeItem.sourceType !== 'local' &&
        !activeItemId.startsWith('local:')
      ) {
        authFetch('/api/progress', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            workspaceId,
            videoId: activeItemId,
            sourceType: activeItem.sourceType,
            sourceUrl: activeItem.sourceUrl,
            lastPosition: time,
            duration: dur,
          }),
        }).catch(() => {});
      }
    },
    [
      activeItemId,
      activeItem,
      workspaceId,
      isOnline,
      auth?.token,
      updateItemAcrossAll,
    ]
  );

  const handleSelectVideo = (item) => {
    const id = item.id || item.videoId;
    const isFolderItem =
      item.storageSource === 'folder' ||
      item.storageBackend === 'folder' ||
      item.savedToFolder === true ||
      String(item.localBlobId || '').startsWith('folder:');
    if (isFolderItem && needsDeviceFolderReconnect(activePlaylist?.id)) {
      showNotice(
        'Reconnect your Study Folder (1-Tap Allow) to play this saved disk lecture.',
        'info'
      );
    }
    setActiveItemId(id);
    if (item.sourceType !== 'local') {
      syncSettingsToServer({ activeVideoId: id });
    }
  };

  const handleRemoveFromQueue = (itemId) => {
    const now = Date.now();
    setPlaylists((prev) =>
      prev.map((pl) =>
        pl.id === activePlaylist.id
          ? {
              ...pl,
              updatedAt: now,
              items: pl.items
                .filter((i) => i.id !== itemId)
                .map((item, idx) => ({ ...item, queueOrder: idx })),
            }
          : pl
      )
    );
    if (isOnline && auth?.token && !itemId.startsWith('local:')) {
      authFetch(
        `/api/items/${encodeURIComponent(itemId)}?workspaceId=${encodeURIComponent(workspaceId)}`,
        { method: 'DELETE' }
      ).catch(() => {});
    }
  };

  const handleDeleteHistoryItem = async (itemId) => {
    const target = historyItems.find((i) => i.id === itemId);
    if (target?.localBlobId) {
      await deleteMediaFile(target.localBlobId).catch(() => {});
    }
    const now = Date.now();
    setHistoryItems((prev) => prev.filter((i) => i.id !== itemId));
    setPlaylists((prev) =>
      prev.map((pl) =>
        pl.isOwner === false
          ? pl
          : {
              ...pl,
              updatedAt: now,
              items: pl.items.filter((i) => i.id !== itemId),
            }
      )
    );
    if (activeItemId === itemId) setActiveItemId(null);

    if (isOnline && auth?.token && !itemId.startsWith('local:')) {
      authFetch(
        `/api/items/${encodeURIComponent(itemId)}?workspaceId=${encodeURIComponent(workspaceId)}&hard=true`,
        { method: 'DELETE' }
      ).catch(() => {});
    }
  };

  // Save to Device Folder (or export duplicate copy to Downloads when forceExportCopy === true)
  const handleExportLocalToDownloads = useCallback(
    async (item, { forceExportCopy = false } = {}) => {
      const blobId = item?.localBlobId || (item?.sourceType === 'local' ? item.id : null);
      if (!blobId) return;

      const isAlreadyInFolder =
        item?.storageSource === 'folder' ||
        item?.storageBackend === 'folder' ||
        item?.savedToFolder === true ||
        String(blobId).startsWith('folder:');

      try {
        // Primary "Save to Files" action on supported browsers: migrate/write directly into Device Folder
        // and mark savedToFolder: true / storageSource: 'folder' so the button confirms "Saved to Folder ✓"
        if (!forceExportCopy && !isAlreadyInFolder && isFolderStorageSupported()) {
          let dir = getActiveFolderHandle();
          let rootName = folderStatus?.folderName || 'StudyMedia';
          if (!dir) {
            const status = folderStatus?.linked
              ? await reconnectDeviceFolder()
              : await pickAndLinkDeviceFolder();
            setFolderStatus({
              supported: status.supported,
              linked: status.linked,
              folderName: status.folderName,
              permission: status.permission,
            });
            if (status.permission !== 'granted' || !status.handle) {
              showNotice('Folder write permission is required to save directly to disk.', 'error');
              return;
            }
            dir = status.handle;
            rootName = status.folderName || rootName;
          }

          const ownerPl =
            playlistsRef.current.find((pl) => pl.items?.some((it) => it.id === item.id)) ||
            activePlaylist;
          const targetSubDir =
            (await getPlaylistSubfolderHandle(dir, ownerPl, { create: true })) || dir;
          const plFolderLabel = getPlaylistFolderDisplayInfo(ownerPl, rootName).pathLabel;

          const patch = await migrateIndexedDbItemToFolder(
            item,
            { getMediaFile, deleteMediaFile, subFolder: plFolderLabel },
            targetSubDir
          );
          updateItemAcrossAll(item.id, (existing) => ({
            ...existing,
            ...patch,
            storageBackend: 'folder',
            storageSource: 'folder',
            savedToFolder: true,
            subFolder: plFolderLabel,
          }));
          showNotice(`Saved "${item.title}" directly to "${plFolderLabel}"!`, 'success');
          return;
        }

        // Explicit "Export Copy" (or Safari/Firefox fallback where File System Access API is unsupported)
        let record = null;
        if (getActiveFolderHandle() || isAlreadyInFolder) {
          record = await readMediaFromFolder(item.id || blobId, null, {
            fileName: item.fileName || item.folderFileName,
            title: item.title,
          }).catch(() => null);
        }
        if (!record || !record.blob) {
          record = await getMediaFile(blobId);
        }
        if (!record || !record.blob) {
          if (isAlreadyInFolder && needsDeviceFolderReconnect(activePlaylist?.id)) {
            showNotice(
              'Reconnect your Study Folder (1-Tap Allow) to export a copy of this file.',
              'info'
            );
            return;
          }
          showNotice('Offline media file not found in Device Folder or browser storage.', 'error');
          return;
        }
        const isAudio = (record.mimeType || item.mimeType || '').toLowerCase().startsWith('audio/');
        const ext = isAudio ? 'mp3' : 'mp4';
        const cleanTitle = sanitizeFilename(item.title || record.fileName, 'StudyMedia Lecture');
        const downloadName = `${cleanTitle}.${ext}`;

        const url = URL.createObjectURL(record.blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = downloadName;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 5000);

        updateItemAcrossAll(item.id, (existing) => ({
          ...existing,
          exportedToFiles: true,
        }));
        showNotice(`Exported "${downloadName}" to your Downloads folder!`, 'success');
      } catch (err) {
        if (err?.name !== 'AbortError') {
          showNotice(err?.message || 'Could not export file to Downloads.', 'error');
        }
      }
    },
    [activePlaylist, folderStatus, updateItemAcrossAll, showNotice]
  );

  // Delete ONLY the local offline copy (Device Folder or IndexedDB blob) when user explicitly clicks Free Local
  const handleDeleteLocalFile = async (item) => {
    const blobId = item.localBlobId || (item.sourceType === 'local' ? item.id : null);
    const isFolderItem =
      item.storageSource === 'folder' ||
      item.storageBackend === 'folder' ||
      String(blobId || '').startsWith('folder:');
    if (isFolderItem) {
      await deleteMediaFromFolder(item.id, null, {
        fileName: item.fileName || item.folderFileName,
        title: item.title,
      }).catch(() => {});
    } else if (blobId) {
      await deleteMediaFile(blobId).catch(() => {});
    }

    const clearedFolderFields = {
      localBlobId: null,
      storageBackend: null,
      storageSource: null,
      savedToFolder: false,
      fileName: null,
      folderFileName: null,
      subFolder: null,
      exportedToFiles: false,
      isOfflineReady: false,
    };

    if (item.r2Key) {
      updateItemAcrossAll(item.id, (i) => ({
        ...i,
        ...clearedFolderFields,
        sourceType: 'r2',
      }));
      showNotice(`Deleted local copy of "${item.title}" — still available in Cloud Vault.`, 'info');
    } else if (item.sourceUrl) {
      const detected = detectSourceFromUrl(item.sourceUrl);
      updateItemAcrossAll(item.id, (i) => ({
        ...i,
        ...clearedFolderFields,
        sourceType: detected?.sourceType || 'youtube',
        sizeBytes: null,
      }));
      showNotice(`Deleted offline copy of "${item.title}" to free storage.`, 'info');
    } else {
      const now = Date.now();
      setPlaylists((prev) =>
        prev.map((pl) =>
          pl.isOwner === false
            ? pl
            : { ...pl, updatedAt: now, items: pl.items.filter((i) => i.id !== item.id) }
        )
      );
      setHistoryItems((prev) => prev.filter((i) => i.id !== item.id));
      if (activeItemId === item.id) setActiveItemId(null);
      showNotice(`Deleted local file "${item.title}" from device storage.`, 'info');
    }
  };

  // --- Cloudflare R2 Cloud Vault & Selective Bulk Storage Handlers ---
  const verifyR2ReadyOrNotify = useCallback(async () => {
    if (!isOnline) {
      showNotice('Connect to the internet to upload to Cloudflare R2 Cloud Vault.', 'error');
      return false;
    }
    if (!auth?.token) {
      showNotice('Sign in first to upload to Cloudflare R2 Cloud Vault.', 'error');
      return false;
    }
    if (r2Configured) return true;

    // Live diagnostic check against GET /api/r2/status
    const status = await checkR2Status();
    if (status.configured) {
      setR2Configured(true);
      setR2MissingEnvVars([]);
      return true;
    }

    const missing =
      status.missingEnvVars?.length > 0
        ? status.missingEnvVars
        : r2MissingEnvVars.length > 0
        ? r2MissingEnvVars
        : ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME'];
    setR2Configured(false);
    setR2MissingEnvVars(missing);
    showNotice(
      `Cloudflare R2 is not configured on the server yet (missing ${missing.join(', ')} in server .env).`,
      'error'
    );
    return false;
  }, [isOnline, auth?.token, r2Configured, r2MissingEnvVars, showNotice]);

  const handleUploadToR2 = useCallback(
    async (item) => {
      if (!item) return;
      const ready = await verifyR2ReadyOrNotify();
      if (!ready) return;

      setR2Transfer({ itemId: item.id, type: 'upload', pct: 0 });
      showNotice(`Uploading "${item.title}" to Cloud Vault...`, 'info');
      try {
        const { r2Key, mimeType, sizeBytes } = await uploadLocalItemToR2({
          item,
          onProgress: ({ pct }) => setR2Transfer({ itemId: item.id, type: 'upload', pct }),
        });

        const now = Date.now();
        let nextPlaylistsSnapshot = null;
        setPlaylists((prev) => {
          const updated = prev.map((pl) => {
            let changed = false;
            const nextItems = pl.items.map((i) => {
              if (i.id !== item.id) return i;
              changed = true;
              return {
                ...i,
                r2Key,
                mimeType: mimeType || i.mimeType,
                sizeBytes: sizeBytes || i.sizeBytes,
                updatedAt: now,
              };
            });
            return changed
              ? { ...pl, items: nextItems, updatedAt: pl.isOwner !== false ? now : pl.updatedAt }
              : pl;
          });
          nextPlaylistsSnapshot = updated;
          return updated;
        });

        setHistoryItems((prev) =>
          prev.map((i) =>
            i.id === item.id
              ? {
                  ...i,
                  r2Key,
                  mimeType: mimeType || i.mimeType,
                  sizeBytes: sizeBytes || i.sizeBytes,
                  updatedAt: now,
                }
              : i
          )
        );

        // Immediately sync to MongoDB so other devices/friends see "Cloud Ready" right away!
        if (nextPlaylistsSnapshot) {
          playlistsRef.current = nextPlaylistsSnapshot;
          await pushPlaylistsToServer(nextPlaylistsSnapshot);
        }

        showNotice(`Saved "${item.title}" to Cloudflare R2 Cloud Vault & synced!`, 'success');
      } catch (err) {
        showNotice(err?.message || 'Cloud Vault upload failed.', 'error');
      } finally {
        setR2Transfer(null);
      }
    },
    [verifyR2ReadyOrNotify, showNotice, pushPlaylistsToServer]
  );

  // Bulk Save to Device Folder: writes checked IndexedDB items (+ captions & dubs) directly to disk
  const handleBulkSaveToFolder = useCallback(
    async (selectedItems) => {
      if (!Array.isArray(selectedItems) || selectedItems.length === 0) return;

      if (!isFolderStorageSupported()) {
        showNotice(
          'Direct Device Folder linking requires Chrome or Edge (Desktop/Android). Use "Save to Files" on Safari/Firefox.',
          'info'
        );
        return;
      }

      let dir = getActiveFolderHandle();
      let folderName = folderStatus?.folderName || 'StudyMedia';

      if (!dir) {
        try {
          const status = folderStatus?.linked
            ? await reconnectDeviceFolder()
            : await pickAndLinkDeviceFolder();
          setFolderStatus({
            supported: status.supported,
            linked: status.linked,
            folderName: status.folderName,
            permission: status.permission,
          });
          if (status.permission !== 'granted' || !status.handle) {
            showNotice('Folder write permission is required to save lectures to disk.', 'error');
            return;
          }
          dir = status.handle;
          folderName = status.folderName || folderName;
        } catch (err) {
          if (err?.name !== 'AbortError') {
            showNotice(err?.message || 'Could not link Device Study Folder.', 'error');
          }
          return;
        }
      }

      const targetSubDir =
        (await getPlaylistSubfolderHandle(dir, activePlaylist, { create: true })) || dir;
      const targetSubName = playlistFolderOverrides?.[activePlaylist?.id]?.folderName
        ? playlistFolderOverrides[activePlaylist.id].folderName
        : `${folderName} / ${sanitizePlaylistFolderName(activePlaylist?.name || 'Study Queue')}`;

      let savedCount = 0;
      let failedCount = 0;

      try {
        for (let idx = 0; idx < selectedItems.length; idx++) {
          const item = selectedItems[idx];
          setBulkProgress({
            type: 'folder',
            current: idx + 1,
            total: selectedItems.length,
            label: `Saving "${item.title || item.id}" to ${targetSubName}...`,
          });

          try {
            const patch = await migrateIndexedDbItemToFolder(
              item,
              { getMediaFile, deleteMediaFile, subFolder: targetSubName },
              targetSubDir
            );
            updateItemAcrossAll(item.id, (existing) => ({
              ...existing,
              ...patch,
              storageBackend: 'folder',
              storageSource: 'folder',
              savedToFolder: true,
              subFolder: targetSubName,
            }));
            savedCount += 1;
          } catch (err) {
            failedCount += 1;
            showNotice(err?.message || `Failed to save "${item.title}" to folder.`, 'error');
          }
        }

        if (savedCount > 0) {
          showNotice(
            `Saved ${savedCount} lecture${
              savedCount === 1 ? '' : 's'
            } directly to "${targetSubName}"${
              failedCount > 0 ? ` (${failedCount} failed)` : '!'
            }`,
            'success'
          );
        }
      } finally {
        setBulkProgress(null);
      }
    },
    [folderStatus, activePlaylist, playlistFolderOverrides, updateItemAcrossAll, showNotice]
  );

  // Bulk Save to Cloud: sequentially uploads checked offline items (Folder or IndexedDB) to Cloudflare R2
  const handleBulkSaveToCloud = useCallback(
    async (selectedItems) => {
      if (!Array.isArray(selectedItems) || selectedItems.length === 0) return;
      const ready = await verifyR2ReadyOrNotify();
      if (!ready) return;

      let uploadedCount = 0;
      let failedCount = 0;
      let latestSnapshot = null;

      try {
        for (let idx = 0; idx < selectedItems.length; idx++) {
          const item = selectedItems[idx];
          setBulkProgress({
            type: 'cloud',
            current: idx + 1,
            total: selectedItems.length,
            label: `Uploading "${item.title || item.id}" (0%)...`,
          });
          setR2Transfer({ itemId: item.id, type: 'upload', pct: 0 });

          try {
            const { r2Key, mimeType, sizeBytes } = await uploadLocalItemToR2({
              item,
              onProgress: ({ pct }) => {
                setR2Transfer({ itemId: item.id, type: 'upload', pct });
                setBulkProgress({
                  type: 'cloud',
                  current: idx + 1,
                  total: selectedItems.length,
                  label: `Uploading "${item.title || item.id}" (${pct ?? 0}%)...`,
                });
              },
            });

            const now = Date.now();
            setPlaylists((prev) => {
              const updated = prev.map((pl) => {
                let changed = false;
                const nextItems = pl.items.map((i) => {
                  if (i.id !== item.id) return i;
                  changed = true;
                  return {
                    ...i,
                    r2Key,
                    mimeType: mimeType || i.mimeType,
                    sizeBytes: sizeBytes || i.sizeBytes,
                    updatedAt: now,
                  };
                });
                return changed
                  ? {
                      ...pl,
                      items: nextItems,
                      updatedAt: pl.isOwner !== false ? now : pl.updatedAt,
                    }
                  : pl;
              });
              latestSnapshot = updated;
              return updated;
            });

            uploadedCount += 1;
          } catch (err) {
            failedCount += 1;
            showNotice(err?.message || `Failed to upload "${item.title}".`, 'error');
          }
        }

        if (latestSnapshot) {
          playlistsRef.current = latestSnapshot;
          await pushPlaylistsToServer(latestSnapshot);
        }

        if (uploadedCount > 0) {
          showNotice(
            `Uploaded ${uploadedCount} lecture${
              uploadedCount === 1 ? '' : 's'
            } to Cloudflare R2 Cloud Vault${failedCount > 0 ? ` (${failedCount} failed)` : '!'}`,
            'success'
          );
        }
      } finally {
        setR2Transfer(null);
        setBulkProgress(null);
      }
    },
    [verifyR2ReadyOrNotify, pushPlaylistsToServer, showNotice]
  );

  const handleSaveR2Offline = useCallback(
    async (item) => {
      if (!item?.r2Key || !isOnline || !auth?.token) return;
      setR2Transfer({ itemId: item.id, type: 'download', pct: 0 });
      showNotice(`Downloading "${item.title}" for Offline Mode...`, 'info');
      try {
        const ownerPl =
          playlistsRef.current.find((pl) => pl.items?.some((it) => it.id === item.id)) ||
          activePlaylist;
        const offlinePatch = await downloadR2ItemOffline({
          item,
          playlist: ownerPl,
          onProgress: ({ pct }) => setR2Transfer({ itemId: item.id, type: 'download', pct }),
        });
        updateItemAcrossAll(item.id, (i) => ({
          ...i,
          ...offlinePatch,
          sourceType: 'local',
        }));
        showNotice(`"${item.title}" is now Offline Ready (0 Cloud requests on future plays)!`, 'success');
      } catch (err) {
        showNotice(err?.message || 'Failed to download from Cloud Vault.', 'error');
      } finally {
        setR2Transfer(null);
      }
    },
    [isOnline, auth?.token, showNotice, updateItemAcrossAll]
  );

  const handleDeleteFromR2 = useCallback(
    async (item) => {
      if (!item?.r2Key || !isOnline || !auth?.token) return;
      setR2Transfer({ itemId: item.id, type: 'delete', pct: null });
      try {
        await deleteR2CloudObject(item.r2Key);
        if (item.isOfflineReady || item.sourceUrl) {
          const detected = item.sourceUrl ? detectSourceFromUrl(item.sourceUrl) : null;
          updateItemAcrossAll(item.id, (i) => ({
            ...i,
            r2Key: null,
            sourceType: i.isOfflineReady ? 'local' : detected?.sourceType || 'youtube',
          }));
        } else {
          const now = Date.now();
          setPlaylists((prev) =>
            prev.map((pl) =>
              pl.isOwner === false
                ? pl
                : { ...pl, updatedAt: now, items: pl.items.filter((i) => i.id !== item.id) }
            )
          );
          setHistoryItems((prev) => prev.filter((i) => i.id !== item.id));
          if (activeItemId === item.id) setActiveItemId(null);
        }
        showNotice(`Removed "${item.title}" from Cloud Vault.`, 'info');
      } catch (err) {
        showNotice(err?.message || 'Failed to delete from Cloud Vault.', 'error');
      } finally {
        setR2Transfer(null);
      }
    },
    [isOnline, auth?.token, activeItemId, showNotice, updateItemAcrossAll]
  );

  const handleAuthenticated = useCallback(
    (data) => {
      setAuth({ token: data.token, user: data.user });
      showNotice(`Welcome back, ${data.user?.displayName || 'Student'}!`, 'success');
    },
    [showNotice]
  );

  const handleSignOut = useCallback(() => {
    clearAuth();
    setAuth(null);
    setActiveItemId(null);
    initialServerSyncDoneRef.current = false;
  }, []);

  // Wipe all IndexedDB blobs from Settings Modal
  const handleClearOfflineMedia = async () => {
    await clearAllMediaFiles();
    const stripOffline = (list) =>
      list
        .map((i) => {
          if (!i.isOfflineReady && i.sourceType !== 'local') return i;
          if (i.r2Key) {
            return {
              ...i,
              sourceType: 'r2',
              localBlobId: null,
              isOfflineReady: false,
            };
          }
          if (i.sourceUrl) {
            const detected = detectSourceFromUrl(i.sourceUrl);
            return {
              ...i,
              sourceType: detected?.sourceType || 'youtube',
              localBlobId: null,
              isOfflineReady: false,
              sizeBytes: null,
            };
          }
          return null;
        })
        .filter(Boolean);

    setPlaylists((prev) => prev.map((pl) => ({ ...pl, items: stripOffline(pl.items) })));
    setHistoryItems((prev) => stripOffline(prev));
    showNotice('Cleared all offline media blobs from IndexedDB.', 'info');
  };

  const handlePlayerStateChange = useCallback((playing) => {
    setIsPlaying(playing);
  }, []);

  const handleChangeVideoQuality = useCallback((nextQuality) => {
    setVideoQuality(normalizeVideoQuality(nextQuality));
  }, []);

  const handleChangeCaptionPref = useCallback((enabled, lang) => {
    setCaptionsEnabled(Boolean(enabled));
    if (lang) setPreferredCaptionLang(lang);
    setActiveCaptionLang(enabled ? lang || null : null);
  }, []);

  const handleSubtitlesChange = useCallback((tracks, resolvedLang) => {
    setActiveSubtitleTracks(Array.isArray(tracks) ? tracks : []);
    setActiveCaptionLang(resolvedLang || null);
  }, []);

  const handleAudioTracksChange = useCallback((tracks, activeId) => {
    setActiveAudioTracks(
      Array.isArray(tracks) && tracks.length > 0
        ? tracks
        : [{ id: 'original', lang: 'original', label: 'Original Audio', isOriginal: true }]
    );
    setActiveAudioTrackId(activeId || 'original');
  }, []);

  const handleMediaMeta = useCallback(
    (meta) => {
      if (!activeItemId || !meta?.resolution) return;
      updateItemAcrossAll(activeItemId, (item) =>
        item.resolution === meta.resolution ? item : { ...item, resolution: meta.resolution }
      );
    },
    [activeItemId, updateItemAcrossAll]
  );

  const handleSelectAudioTrack = useCallback(
    async (trackId) => {
      if (!playerRef.current?.setAudioTrack) return;
      setSwitchingAudioTrackId(trackId);
      setDubError((prev) => (prev?.itemId === activeItem?.id ? null : prev));
      try {
        await playerRef.current.setAudioTrack(trackId);
        if (trackId === 'original') {
          showNotice('Switched to Original Audio', 'info');
        } else {
          const picked = activeAudioTracks.find((t) => t.id === trackId);
          showNotice(`Switched audio to ${picked?.label || trackId} (AI Dub)`, 'success');
        }
      } catch (err) {
        const msg = err?.message || 'Could not switch audio track.';
        if (activeItem?.id) setDubError({ itemId: activeItem.id, message: msg });
        showNotice(msg, 'error');
      } finally {
        setSwitchingAudioTrackId(null);
      }
    },
    [activeAudioTracks, activeItem?.id, showNotice]
  );

  const handleGenerateDub = useCallback(
    async ({ targetLang, targetLabel, voice }) => {
      if (!activeItem) return;
      const itemId = activeItem.id;
      const mediaId = activeItem.localBlobId || activeItem.id;

      if (!sidecarConfigured) {
        showNotice('Configure your Home Sidecar in Settings to generate AI dubs.', 'error');
        return;
      }

      setDubError((prev) => (prev?.itemId === itemId ? null : prev));
      setDubProgress({ itemId, phase: 'Loading captions...', percent: 2 });

      try {
        let record = null;
        if (getActiveFolderHandle()) {
          record = await readMediaFromFolder(itemId, null, {
            fileName: activeItem.fileName || activeItem.folderFileName,
            title: activeItem.title,
          }).catch(() => null);
        }
        if (!record || !Array.isArray(record.subtitles) || record.subtitles.length === 0) {
          record = await getMediaFile(mediaId).catch(() => null);
        }
        const storedSubs = Array.isArray(record?.subtitles) ? record.subtitles : [];
        const externalUrl = getExternalUrl(activeItem) || '';
        if (storedSubs.length === 0 && !externalUrl) {
          throw new Error(
            'No offline WebVTT captions or YouTube URL found to generate an AI dub for this lecture.'
          );
        }

        const tgtBase = String(targetLang || 'es').toLowerCase().split('-')[0];
        const matchingTargetSub = storedSubs.find((s) => {
          const b = String(s.lang || '').toLowerCase().split('-')[0];
          return b === tgtBase;
        });
        const englishSub = storedSubs.find((s) =>
          String(s.lang || '').toLowerCase().startsWith('en')
        );
        const chosenSub = matchingTargetSub || englishSub || storedSubs[0] || null;
        const sourceLang = matchingTargetSub ? tgtBase : chosenSub?.lang || 'en';

        const totalDurationSec =
          Number(duration) || Number(activeItem.duration) || Number(record?.duration) || 0;

        const { blob, sizeBytes } = await generateDubViaSidecar({
          baseUrl: sidecarUrl,
          apiKey: sidecarApiKey,
          vtt: chosenSub?.vtt || '',
          url: chosenSub?.vtt ? '' : externalUrl,
          sourceLang,
          targetLang: tgtBase,
          voice,
          totalDurationSec,
          onProgress: (prog) => {
            setDubProgress({
              itemId,
              phase: prog?.phase || 'Synthesizing...',
              percent: prog?.percent ?? 0,
            });
          },
        });

        const dubId = `dub:${tgtBase}:${voice || 'default'}`;
        const createdAt = new Date().toISOString();
        const label = targetLabel || tgtBase.toUpperCase();

        // 1. Save immediately to linked Device Folder ({videoId}.dub.{lang}.mp3) or IndexedDB
        let savedToFolder = false;
        if (getActiveFolderHandle()) {
          const folderDub = await saveDubToFolder(itemId, { lang: tgtBase, blob }).catch(
            () => null
          );
          savedToFolder = Boolean(folderDub);
        }
        if (!savedToFolder) {
          await saveMediaDub(mediaId, {
            id: dubId,
            lang: tgtBase,
            label,
            voice,
            r2Key: null,
            blob,
            sizeBytes,
            createdAt,
          });
        }

        // 2. Automatic Cloudflare R2 Cloud Backup (when online, authenticated & R2 configured)
        let r2Key = null;
        if (isOnline && auth?.token && r2Configured) {
          setDubProgress({ itemId, phase: 'Uploading to Cloud Vault...', percent: 97 });
          try {
            const uploaded = await uploadDubBlobToR2({
              blob,
              lang: tgtBase,
              fileName: `${itemId}-${tgtBase}.mp3`,
              onProgress: ({ pct }) => {
                setDubProgress({
                  itemId,
                  phase: `Uploading to Cloud Vault (${pct}%)...`,
                  percent: Math.min(99, 95 + Math.round((pct || 0) * 0.04)),
                });
              },
            });
            r2Key = uploaded.r2Key;
            if (!savedToFolder) {
              await saveMediaDub(mediaId, {
                id: dubId,
                lang: tgtBase,
                label,
                voice,
                r2Key,
                blob,
                sizeBytes,
                createdAt,
              });
            }
          } catch (uploadErr) {
            // Keep local offline dub working even if cloud backup fails
            showNotice(
              `Saved ${label} dub offline (Cloud Vault backup skipped: ${uploadErr.message})`,
              'info'
            );
          }
        }

        // 3. Register dub metadata on the item (automatically synced to MongoDB playlists)
        const dubMeta = {
          id: dubId,
          lang: tgtBase,
          label,
          voice,
          r2Key,
          sizeBytes,
          createdAt,
        };
        const prevDubs = Array.isArray(activeItem.dubs) ? activeItem.dubs : [];
        const nextDubs = [...prevDubs.filter((d) => d.id !== dubId), dubMeta];

        updateItemAcrossAll(itemId, (item) => ({
          ...item,
          dubs: [
            ...(Array.isArray(item.dubs) ? item.dubs.filter((d) => d.id !== dubId) : []),
            dubMeta,
          ],
        }));

        // 4. Refresh adapter audio tracks & auto-switch immediately to the new dub
        await playerRef.current?.refreshAudioTracks?.(nextDubs);
        await playerRef.current?.setAudioTrack?.(dubId);

        showNotice(
          r2Key
            ? `${label} AI Dub ready (Offline + Cloud Vault synced)!`
            : `${label} AI Dub ready for offline playback!`,
          'success'
        );
      } catch (err) {
        const msg = err?.message || 'AI dubbing failed.';
        setDubError({ itemId, message: msg });
        showNotice(msg, 'error');
      } finally {
        setDubProgress(null);
      }
    },
    [
      activeItem,
      duration,
      sidecarConfigured,
      sidecarUrl,
      sidecarApiKey,
      isOnline,
      auth?.token,
      r2Configured,
      updateItemAcrossAll,
      showNotice,
    ]
  );

  // Enqueue extra language(s) into Home Sidecar's sequential background dubbing cron worker
  const handleQueueBackgroundDub = useCallback(
    async ({ targetLang, targetLabel, voice }) => {
      if (!activeItem) return;
      if (!sidecarConfigured) {
        showNotice('Configure your Home Sidecar in Settings first.', 'error');
        return;
      }

      const itemId = activeItem.id;
      const mediaId = activeItem.localBlobId || activeItem.id;
      const tgtBase = String(targetLang || 'es').toLowerCase().split('-')[0];
      const label = targetLabel || tgtBase.toUpperCase();

      setIsQueueingDub(true);
      setDubError((prev) => (prev?.itemId === itemId ? null : prev));

      try {
        let record = null;
        if (getActiveFolderHandle()) {
          record = await readMediaFromFolder(itemId, null, {
            fileName: activeItem.fileName || activeItem.folderFileName,
            title: activeItem.title,
          }).catch(() => null);
        }
        if (!record || !Array.isArray(record.subtitles) || record.subtitles.length === 0) {
          record = await getMediaFile(mediaId).catch(() => null);
        }

        const storedSubs = Array.isArray(record?.subtitles) ? record.subtitles : [];
        let chosenVtt = '';
        let sourceLang = 'en';
        if (storedSubs.length > 0) {
          const matchingTarget = storedSubs.find(
            (s) => String(s.lang || '').toLowerCase().split('-')[0] === tgtBase
          );
          const englishSub = storedSubs.find((s) =>
            String(s.lang || '').toLowerCase().startsWith('en')
          );
          const chosen = matchingTarget || englishSub || storedSubs[0];
          chosenVtt = chosen?.vtt || '';
          sourceLang = matchingTarget ? tgtBase : chosen?.lang || 'en';
        }

        const externalUrl = getExternalUrl(activeItem) || '';
        if (!chosenVtt && !externalUrl) {
          throw new Error(
            'No offline captions or YouTube URL available to queue background AI dubbing.'
          );
        }

        const totalDurationSec =
          Number(duration) || Number(activeItem.duration) || Number(record?.duration) || 0;

        const resp = await enqueueDubViaSidecar({
          baseUrl: sidecarUrl,
          apiKey: sidecarApiKey,
          videoId: itemId,
          title: activeItem.title || '',
          url: externalUrl,
          playlistId: activePlaylist.id,
          sourceLang,
          targetLang: tgtBase,
          targetLabel: label,
          voice,
          totalDurationSec,
          vtt: chosenVtt,
          apiBaseUrl: typeof window !== 'undefined' ? window.location.origin : '',
          authToken: isOnline && r2Configured && auth?.token ? auth.token : '',
        });

        if (resp?.item) {
          setQueuedDubs((prev) => {
            const others = prev.filter((q) => q.queueId !== resp.item.queueId);
            return [...others, resp.item];
          });
        }

        showNotice(
          resp?.deduplicated
            ? `${label} dub is already queued on Home Sidecar (#${resp.position || 1}).`
            : `Queued ${label} AI Dub (#${resp?.position || 1}) — Home Sidecar will generate it in the background!`,
          'info'
        );
      } catch (err) {
        const msg = err?.message || 'Failed to queue background AI dub.';
        setDubError({ itemId, message: msg });
        showNotice(msg, 'error');
      } finally {
        setIsQueueingDub(false);
      }
    },
    [
      activeItem,
      activePlaylist.id,
      duration,
      sidecarConfigured,
      sidecarUrl,
      sidecarApiKey,
      isOnline,
      r2Configured,
      auth?.token,
      showNotice,
    ]
  );

  // Poll Home Sidecar background dub queue ONLY when the user explicitly queued an active dub job
  // (Part 5: Zero automatic multi-language / dub probing during normal video selection or downloads)
  const hasActiveQueuedDubs = useMemo(
    () => queuedDubs.some((q) => q && (q.state === 'queued' || q.state === 'running')),
    [queuedDubs]
  );

  useEffect(() => {
    const itemId = activeItem?.id;
    if (!itemId || !sidecarConfigured || !hasActiveQueuedDubs) {
      return;
    }

    let cancelled = false;
    let pollTimer = null;

    const checkBackgroundDubs = async () => {
      const status = await fetchDubQueueStatus({
        baseUrl: sidecarUrl,
        apiKey: sidecarApiKey,
        videoId: itemId,
      });
      if (cancelled) return;

      const items = Array.isArray(status?.items) ? status.items : [];
      setQueuedDubs(items);

      // Auto-import any newly finished background dub onto this device (Device Folder or IndexedDB)
      for (const entry of items) {
        if (
          !entry ||
          entry.state !== 'ready' ||
          !entry.hasLocalMp3 ||
          importedQueuedDubIdsRef.current.has(entry.queueId)
        ) {
          continue;
        }
        const dubId = entry.dubId || `dub:${entry.targetLang}:${entry.voice || 'default'}`;
        const alreadyOnTrackList = activeAudioTracks.some(
          (t) => (t.id === dubId || t.lang === entry.targetLang) && t.isLocalCached
        );
        if (alreadyOnTrackList) {
          importedQueuedDubIdsRef.current.add(entry.queueId);
          continue;
        }

        importedQueuedDubIdsRef.current.add(entry.queueId);
        try {
          const { blob, sizeBytes } = await downloadQueuedDubViaSidecar({
            baseUrl: sidecarUrl,
            apiKey: sidecarApiKey,
            queueId: entry.queueId,
          });
          if (cancelled) return;

          const mediaId = activeItem?.localBlobId || itemId;
          const createdAt = entry.completedAt
            ? new Date(entry.completedAt).toISOString()
            : new Date().toISOString();

          let savedToFolder = false;
          if (getActiveFolderHandle()) {
            const fRes = await saveDubToFolder(itemId, {
              lang: entry.targetLang,
              blob,
            }).catch(() => null);
            savedToFolder = Boolean(fRes);
          }
          if (!savedToFolder) {
            await saveMediaDub(mediaId, {
              id: dubId,
              lang: entry.targetLang,
              label: entry.targetLabel || entry.targetLang.toUpperCase(),
              voice: entry.voice || '',
              r2Key: entry.r2Key || null,
              blob,
              sizeBytes,
              createdAt,
            });
          }

          const dubMeta = {
            id: dubId,
            lang: entry.targetLang,
            label: entry.targetLabel || entry.targetLang.toUpperCase(),
            voice: entry.voice || '',
            r2Key: entry.r2Key || null,
            sizeBytes,
            createdAt,
          };

          updateItemAcrossAll(itemId, (item) => ({
            ...item,
            dubs: [
              ...(Array.isArray(item.dubs) ? item.dubs.filter((d) => d.id !== dubId) : []),
              dubMeta,
            ],
          }));

          await playerRef.current?.refreshAudioTracks?.([
            ...(Array.isArray(activeItem?.dubs)
              ? activeItem.dubs.filter((d) => d.id !== dubId)
              : []),
            dubMeta,
          ]);
          showNotice(
            `Background ${dubMeta.label} AI Dub is ready for offline playback!`,
            'success'
          );
        } catch {
          importedQueuedDubIdsRef.current.delete(entry.queueId);
        }
      }

      const hasPending = items.some((q) => q.state === 'queued' || q.state === 'running');
      if (hasPending && !cancelled) {
        pollTimer = setTimeout(checkBackgroundDubs, 8000);
      }
    };

    checkBackgroundDubs();
    return () => {
      cancelled = true;
      if (pollTimer) clearTimeout(pollTimer);
    };
  }, [
    activeItem?.id,
    activeItem?.localBlobId,
    activeItem?.dubs,
    activeAudioTracks,
    hasActiveQueuedDubs,
    sidecarConfigured,
    sidecarUrl,
    sidecarApiKey,
    updateItemAcrossAll,
    showNotice,
  ]);

  const handleCycleInterval = () => {
    const idx = INTERVAL_PRESETS.indexOf(seekInterval);
    const next = INTERVAL_PRESETS[(idx + 1) % INTERVAL_PRESETS.length];
    setSeekInterval(next);
    syncSettingsToServer({ seekInterval: next });
  };

  const handleSelectSpeed = useCallback(
    (rate) => {
      setPlaybackSpeed(rate);
      syncSettingsToServer({ playbackSpeed: rate });
    },
    [syncSettingsToServer]
  );

  const handleModeChange = (nextMode) => {
    setMode(nextMode);
    syncSettingsToServer({ activeMode: nextMode });
  };

  const handleInstallPwa = async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    const { outcome } = await installPrompt.userChoice;
    if (outcome === 'accepted') {
      setInstallPrompt(null);
    }
  };

  // Standalone PWA manual refresh: spin, check SW registration for newer build, then reload
  const handleAppRefresh = async () => {
    if (isRefreshingApp) return;
    setIsRefreshingApp(true);
    try {
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg) {
          await Promise.race([
            reg.update().catch(() => {}),
            new Promise((resolve) => setTimeout(resolve, 1500)),
          ]);
        }
      }
    } catch {
      // ignore SW update errors when offline
    }
    setTimeout(() => {
      window.location.reload();
    }, 250);
  };

  const progressPct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;

  const activePlaylistFolderLabel = playlistFolderOverrides?.[activePlaylist?.id]?.folderName
    ? playlistFolderOverrides[activePlaylist.id].folderName
    : folderStatus?.folderName
    ? `${folderStatus.folderName} / ${sanitizePlaylistFolderName(
        activePlaylist?.name || 'Study Queue'
      )}`
    : sanitizePlaylistFolderName(activePlaylist?.name || 'Study Queue');

  const sharedQueueProps = {
    playlists,
    activePlaylistId: activePlaylist.id,
    queue,
    history,
    activeItemId,
    currentUser: auth?.user || null,
    isOnline,
    sidecarConfigured,
    videoQuality,
    onChangeVideoQuality: handleChangeVideoQuality,
    r2Configured,
    r2Transfer,
    fallbackConverterUrl,
    localImportProgress,
    sidecarQueue,
    batchDownload,
    batchErrors,
    bulkProgress,
    syncingPlaylistIds,
    folderStatus,
    playlistFolderOverrides,
    onLinkDeviceFolder: handleLinkDeviceFolder,
    onReconnectDeviceFolder: handleReconnectDeviceFolder,
    onPickPlaylistFolder: handlePickPlaylistFolder,
    onResetPlaylistFolder: handleResetPlaylistFolder,
    onSyncExternalFiles: handleSyncExternalFiles,
    isSyncingExternal,
    nearMatchesByPlaylist,
    onBindNearMatch: handleBindNearMatch,
    onDismissNearMatches: handleDismissNearMatches,
    onSelectPlaylist: handleSelectPlaylist,
    onCreatePlaylist: handleCreatePlaylist,
    onRenamePlaylist: handleRenamePlaylist,
    onDeletePlaylist: handleDeletePlaylist,
    onToggleSharePlaylist: handleToggleSharePlaylist,
    onSyncPlaylist: handleSyncYouTubePlaylist,
    onUpdatePlaylistMeta: handleUpdatePlaylistMeta,
    onTogglePinOffline: handleTogglePinOffline,
    onSelectVideo: handleSelectVideo,
    onRemoveFromQueue: handleRemoveFromQueue,
    onDeleteHistoryItem: handleDeleteHistoryItem,
    onDeleteLocalFile: handleDeleteLocalFile,
    onExportLocalFile: handleExportLocalToDownloads,
    onUploadToR2: handleUploadToR2,
    onSaveR2Offline: handleSaveR2Offline,
    onDeleteFromR2: handleDeleteFromR2,
    onMoveQueueItem: handleMoveQueueItem,
    onReplaceWithLocalFile: handleReplaceWithLocalFile,
    onFetchViaSidecar: handleFetchViaSidecar,
    onCancelQueuedDownload: handleCancelQueuedDownload,
    onStartPlaylistDownload: handleStartPlaylistDownload,
    isAdmin,
    pacingMode: isAdmin ? pacingMode : 'overnight',
    onForceRedownload: async (item) => {
      if (!isAdminRef.current) return;
      if (!item?.sourceUrl) return;
      const ownerPl =
        playlistsRef.current.find((pl) => pl.items?.some((it) => it.id === item.id)) ||
        activePlaylist;
      showNotice(`Force re-downloading "${item.title}" (fresh merge)...`, 'info');
      await playlistDownloaderRef.current.enqueue(item, {
        playlistId: ownerPl?.id || 'default',
        playlistName: ownerPl?.name || null,
        format: item.mimeType?.startsWith('audio/') ? 'mp3' : 'mp4',
        quality: videoQuality,
        force: true,
        autoPlayOnComplete: false,
      });
    },
    onChangePacingMode: (mode) => {
      if (!isAdminRef.current) return;
      const saved = saveDownloadPacing(mode);
      setPacingMode(saved);
      showNotice(
        saved === 'overnight'
          ? 'Overnight pacing enabled (random 2m / 3m / 5m cooldown; 0s on cache hits).'
          : 'Normal pacing enabled (40s cooldown; 0s on cache hits).',
        'info'
      );
    },
    onSkipDownloadCooldown: () => {
      const skipped = playlistDownloaderRef.current?.skipCooldown?.();
      if (skipped) showNotice('Skipped cooldown — starting next download now.', 'info');
    },
    onTogglePausePlaylistDownload: handleTogglePausePlaylistDownload,
    onCancelPlaylistDownload: handleCancelPlaylistDownload,
    onResumeDownloadQueue: handleResumeDownloadQueue,
    onClearDownloadQueue: handleClearDownloadQueue,
    onBulkDownloadSelected: handleBulkDownloadSelected,
    onBulkSaveToFolder: handleBulkSaveToFolder,
    onBulkSaveToCloud: handleBulkSaveToCloud,
    onNotify: showNotice,
  };

  // Invite-Only Login Gate: enforced whenever server has INVITE_CODE + JWT_SECRET configured
  // (if offline with saved token, auth.token is truthy -> instant offline Airplane Mode entry!)
  if (authRequired && !auth?.token) {
    return <AuthGate isOnline={isOnline} onAuthenticated={handleAuthenticated} />;
  }

  return (
    <div className="min-h-screen bg-obsidian-950 text-zinc-100 lg:flex lg:h-[100dvh] lg:flex-col lg:overflow-hidden">
      {/* Hidden multi-file local media picker */}
      <input
        ref={localFileInputRef}
        type="file"
        accept="video/*,audio/*"
        multiple
        onChange={(e) => {
          if (e.target.files?.length) {
            handleImportLocalFiles(e.target.files, !activeItemId);
          }
          e.target.value = '';
        }}
        className="hidden"
      />

      {/* Full-window Desktop Multi-File Drag & Drop Overlay */}
      {isDraggingFiles && (
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-obsidian-950/85 p-6 backdrop-blur-md">
          <div className="flex max-w-md flex-col items-center rounded-3xl border-2 border-dashed border-amber-400 bg-obsidian-900/90 p-10 text-center shadow-2xl">
            <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-amber-500/20 text-amber-400">
              <Upload className="h-8 w-8" />
            </div>
            <h2 className="text-lg font-bold text-white">
              Drop Local Lectures into &ldquo;{activePlaylist.name}&rdquo;
            </h2>
            <p className="mt-1.5 text-xs text-zinc-400">
              Drop one or multiple MP4, WebM, MP3, or M4A files — processed sequentially into IndexedDB with auto-generated thumbnails.
            </p>
          </div>
        </div>
      )}

      {/* Top Header */}
      <header className="sticky top-0 z-30 shrink-0 border-b border-zinc-800/80 bg-obsidian-950/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2.5 px-4 py-2.5">
          {/* Brand */}
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-amber-500/15 ring-1 ring-amber-500/40">
              <Play className="h-4 w-4 fill-amber-400 text-amber-400" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-base font-extrabold tracking-tight text-white">StudyMedia</h1>
                <span className="hidden rounded-md border border-zinc-800 bg-obsidian-900 px-2 py-0.5 font-mono text-[10px] text-zinc-400 sm:inline-block">
                  studymedia.aceddivision.com
                </span>
                {!isOnline && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-sky-500/40 bg-sky-500/15 px-2.5 py-0.5 text-[10px] font-bold text-sky-300">
                    <WifiOff className="h-3 w-3" />
                    Offline Mode
                  </span>
                )}
              </div>
              <p className="text-[11px] text-zinc-500">Unified Hands-Free &amp; Offline Lecture Player</p>
            </div>
          </div>

          {/* Mode Toggle Pill (Study | Car | Theater) */}
          <div className="flex items-center rounded-xl border border-zinc-800 bg-obsidian-900 p-1">
            <button
              type="button"
              onClick={() => handleModeChange('study')}
              className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                mode === 'study'
                  ? 'bg-zinc-100 text-black shadow-sm'
                  : 'text-zinc-400 hover:text-white'
              }`}
            >
              <BookOpen className="h-3.5 w-3.5" />
              Study
            </button>
            <button
              type="button"
              onClick={() => handleModeChange('car')}
              className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                mode === 'car'
                  ? 'bg-amber-500 text-black shadow-sm'
                  : 'text-zinc-400 hover:text-white'
              }`}
            >
              <Car className="h-3.5 w-3.5" />
              Car
            </button>
            <button
              type="button"
              onClick={() => handleModeChange('theater')}
              className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                mode === 'theater'
                  ? 'bg-zinc-100 text-black shadow-sm'
                  : 'text-zinc-400 hover:text-white'
              }`}
            >
              <Monitor className="h-3.5 w-3.5" />
              Theater
            </button>
          </div>

          {/* Status & Action Pills */}
          <div className="flex items-center gap-2">
            {/* 1-Tap Reconnect Study Folder Pill (when folder is linked & permission is 'prompt') */}
            {folderStatus?.linked && folderStatus?.permission !== 'granted' && (
              <button
                type="button"
                onClick={handleReconnectDeviceFolder}
                title={`1-tap reconnect to your linked Study Folder (${folderStatus.folderName})`}
                className="flex items-center gap-1.5 rounded-lg border border-amber-500/45 bg-amber-500/15 px-2.5 py-1.5 text-xs font-bold text-amber-300 transition hover:bg-amber-500/25"
              >
                <FolderOpen className="h-3.5 w-3.5 text-amber-400" />
                <span>Reconnect Study Folder</span>
              </button>
            )}
            {folderStatus?.linked && folderStatus?.permission === 'granted' && (
              <button
                type="button"
                onClick={() => setSettingsOpen(true)}
                title={`Direct Disk Storage active: ${folderStatus.folderName}`}
                className="hidden items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-xs font-medium text-emerald-400 sm:flex"
              >
                <FolderCheck className="h-3.5 w-3.5" />
                <span className="max-w-[110px] truncate">{folderStatus.folderName}</span>
              </button>
            )}

            {/* Cross-Device MongoDB Cloud Sync Status + Manual "Sync Now" Button */}
            {auth?.token && (
              <button
                type="button"
                disabled={!isOnline || syncStatus === 'syncing'}
                onClick={handleManualSyncNow}
                title={
                  !isOnline
                    ? 'Offline Mode — changes saved locally and will sync when online'
                    : syncStatus === 'syncing'
                    ? 'Syncing playlists across devices...'
                    : lastCloudSyncAt
                    ? `Cloud Synced at ${new Date(lastCloudSyncAt).toLocaleTimeString()} — click to Sync Now`
                    : 'Click to Sync Now with MongoDB Cloud'
                }
                className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition disabled:opacity-60 ${
                  syncStatus === 'error'
                    ? 'border-red-500/40 bg-red-500/10 text-red-300 hover:bg-red-500/20'
                    : syncStatus === 'syncing'
                    ? 'border-amber-500/40 bg-amber-500/10 text-amber-300'
                    : syncStatus === 'synced' || dbConnected
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400 hover:border-emerald-500/50'
                    : 'border-zinc-800 bg-obsidian-900 text-zinc-400 hover:text-white'
                }`}
              >
                {syncStatus === 'syncing' ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Cloud className="h-3.5 w-3.5" />
                )}
                <span className="hidden sm:inline">
                  {syncStatus === 'syncing'
                    ? 'Syncing'
                    : syncStatus === 'error'
                    ? 'Retry Sync'
                    : 'Synced'}
                </span>
              </button>
            )}

            {/* Conditional Session Lock Indicator */}
            <div
              title={
                sessionLockMode === 'native'
                  ? 'Native HTML5 media owns OS Bluetooth & lock-screen controls directly'
                  : 'Silent audio lock keeps OS Bluetooth/steering-wheel controls bound to StudyMedia'
              }
              className={`hidden items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium md:flex ${
                sessionLockActive
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
                  : 'border-zinc-800 bg-obsidian-900 text-zinc-400'
              }`}
            >
              {sessionLockMode === 'native' ? (
                <HardDrive className="h-3.5 w-3.5" />
              ) : sessionLockActive ? (
                <Lock className="h-3.5 w-3.5" />
              ) : (
                <Unlock className="h-3.5 w-3.5" />
              )}
              <span>
                {sessionLockMode === 'native'
                  ? 'Native MediaSession'
                  : sessionLockActive
                  ? 'Session Lock Active'
                  : 'Lock Standby'}
              </span>
            </div>

            {/* Wake Lock Toggle */}
            <button
              type="button"
              onClick={wakeLock.toggle}
              title={wakeLock.supported ? 'Keep Screen Awake' : 'Wake Lock unsupported in this browser'}
              className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                wakeLock.enabled && wakeLock.active
                  ? 'border-amber-500/40 bg-amber-500/10 text-amber-400'
                  : 'border-zinc-800 bg-obsidian-900 text-zinc-400 hover:text-white'
              }`}
            >
              {wakeLock.enabled ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
              <span className="hidden sm:inline">Awake</span>
            </button>

            {/* Install PWA button */}
            {installPrompt && (
              <button
                type="button"
                onClick={handleInstallPwa}
                className="flex items-center gap-1.5 rounded-lg bg-amber-500 px-2.5 py-1.5 text-xs font-bold text-black transition hover:bg-amber-400"
              >
                <Download className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Install App</span>
              </button>
            )}

            {/* Standalone PWA Refresh / Update Check */}
            <button
              type="button"
              onClick={handleAppRefresh}
              disabled={isRefreshingApp}
              title="Refresh & Check for App Updates"
              aria-label="Refresh App"
              className="rounded-lg border border-zinc-800 bg-obsidian-900 p-2 text-zinc-300 transition hover:border-amber-500/50 hover:text-amber-400 disabled:opacity-60"
            >
              <RefreshCw
                className={`h-4 w-4 ${isRefreshingApp ? 'animate-spin text-amber-400' : ''}`}
              />
            </button>

            {/* Settings */}
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              title="Hardware, Offline Storage & Sync Settings"
              className="rounded-lg border border-zinc-800 bg-obsidian-900 p-2 text-zinc-300 transition hover:border-zinc-700 hover:text-white"
            >
              <Settings className="h-4 w-4" />
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="mx-auto w-full max-w-7xl px-4 py-3 lg:flex lg:min-h-0 lg:flex-1 lg:flex-col lg:overflow-hidden">
        {/* Universal Source URL Bar + Multi-File Import Local Media */}
        <div className="mb-3 shrink-0">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              handleAddUrl(true);
            }}
            className="flex flex-col gap-2 sm:flex-row"
          >
            <div className="relative flex-1">
              <Link2 className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" />
              <input
                type="text"
                value={urlInput}
                onChange={(e) => {
                  setUrlInput(e.target.value);
                  if (urlError) setUrlError('');
                }}
                placeholder="Paste YouTube, playlist, Vimeo, or direct MP4/MP3 URL..."
                className="w-full rounded-xl border border-zinc-800 bg-obsidian-900 py-2.5 pl-10 pr-4 text-sm text-white placeholder-zinc-500 transition focus:border-amber-500/70 focus:outline-none"
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="submit"
                disabled={isAddingUrl}
                className="flex flex-1 items-center justify-center gap-2 rounded-xl bg-amber-500 px-5 py-2.5 text-sm font-bold text-black transition hover:bg-amber-400 disabled:opacity-60 sm:flex-initial"
              >
                {isAddingUrl ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Play className="h-4 w-4 fill-current" />
                )}
                Play Now
              </button>
              <button
                type="button"
                disabled={isAddingUrl}
                onClick={() => handleAddUrl(false)}
                className="flex items-center justify-center gap-1.5 rounded-xl border border-zinc-800 bg-obsidian-900 px-4 py-2.5 text-sm font-semibold text-zinc-200 transition hover:border-zinc-700 hover:bg-obsidian-800 disabled:opacity-60"
              >
                <Plus className="h-4 w-4" />
                Queue
              </button>
              <button
                type="button"
                disabled={isImportingLocal}
                onClick={() => localFileInputRef.current?.click()}
                title="Import one or multiple local MP4, WebM, MP3, or M4A files for offline study"
                className="flex items-center justify-center gap-1.5 rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-4 py-2.5 text-sm font-semibold text-emerald-300 transition hover:border-emerald-500/60 hover:bg-emerald-500/20 disabled:opacity-60"
              >
                {isImportingLocal ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Upload className="h-4 w-4" />
                )}
                <span>
                  {localImportProgress
                    ? `Importing ${localImportProgress.current}/${localImportProgress.total}...`
                    : 'Import Local Media'}
                </span>
              </button>
            </div>
          </form>

          {/* Playlist Quick-Action Bar (clicking either button immediately imports the playlist!) */}
          {urlLooksLikePlaylist && (
            <div className="mt-2 flex flex-wrap items-center gap-2 rounded-xl border border-amber-500/25 bg-amber-500/5 px-3 py-2 text-xs">
              <span className="flex items-center gap-1.5 font-semibold text-amber-300">
                <ListPlus className="h-3.5 w-3.5" />
                Playlist link detected:
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  disabled={isAddingUrl}
                  onClick={() => {
                    setPlaylistImportMode('new');
                    handleAddUrl(true, 'new');
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3 py-1.5 text-[11px] font-bold text-black transition hover:bg-amber-400 disabled:opacity-60"
                >
                  {isAddingUrl && playlistImportMode === 'new' && (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  )}
                  Create New Named Playlist
                </button>
                <button
                  type="button"
                  disabled={isAddingUrl}
                  onClick={() => {
                    setPlaylistImportMode('append');
                    handleAddUrl(false, 'append');
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-obsidian-950 px-3 py-1.5 text-[11px] font-semibold text-zinc-200 transition hover:border-amber-500/50 hover:text-white disabled:opacity-60"
                >
                  {isAddingUrl && playlistImportMode === 'append' && (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  )}
                  Append to &ldquo;{activePlaylist.name}&rdquo;
                </button>
              </div>
            </div>
          )}

          {urlError && <p className="mt-1.5 text-xs text-red-400">{urlError}</p>}
        </div>

        {/* Theater Mode Layout */}
        {mode === 'theater' && (
          <div className="flex flex-col gap-2 lg:min-h-0 lg:flex-1">
            <div className="w-full lg:min-h-0 lg:flex-1">
              {activeItem ? (
                <VideoPlayer
                  ref={playerRef}
                  source={effectivePlayerSource}
                  initialTime={activeItem.lastPosition || 0}
                  playbackSpeed={playbackSpeed}
                  seekInterval={seekInterval}
                  audioOnlyMode={audioOnlyMode}
                  theaterMode={true}
                  isOnline={isOnline}
                  sidecarUrl={sidecarUrl}
                  sidecarApiKey={sidecarApiKey}
                  videoQuality={videoQuality}
                  captionsEnabled={captionsEnabled}
                  preferredCaptionLang={preferredCaptionLang}
                  fallbackConverterUrl={fallbackConverterUrl}
                  playlistFolderLabel={activePlaylistFolderLabel}
                  extractingItemId={extractingItemId}
                  extractProgress={extractProgress}
                  extractError={extractError?.itemId === activeItem?.id ? extractError.message : null}
                  dubProgress={dubProgress?.itemId === activeItem?.id ? dubProgress : null}
                  dubError={dubError?.itemId === activeItem?.id ? dubError.message : null}
                  queuedDubs={queuedDubs}
                  isQueueingDub={isQueueingDub}
                  switchingAudioTrackId={switchingAudioTrackId}
                  hasPrevTrack={hasPrevTrack}
                  hasNextTrack={hasNextTrack}
                  onStateChange={handlePlayerStateChange}
                  onEnded={handleAutoAdvance}
                  onPrevTrack={handlePrevTrack}
                  onNextTrack={handleNextTrack}
                  onChangeSpeed={handleSelectSpeed}
                  onChangeVideoQuality={handleChangeVideoQuality}
                  onChangeCaptionPref={handleChangeCaptionPref}
                  onSubtitlesChange={handleSubtitlesChange}
                  onAudioTracksChange={handleAudioTracksChange}
                  onMediaMeta={handleMediaMeta}
                  onSelectAudioTrack={handleSelectAudioTrack}
                  onGenerateDub={handleGenerateDub}
                  onQueueBackgroundDub={handleQueueBackgroundDub}
                  onTimeUpdate={(cur, dur) => {
                    setCurrentTime(cur);
                    if (dur > 0) setDuration(dur);
                  }}
                  onProgressSave={handleProgressSave}
                  onExitTheater={() => handleModeChange('study')}
                  onReplaceWithLocalFile={handleReplaceWithLocalFile}
                  onFetchViaSidecar={handleFetchViaSidecar}
                  onPrioritizeStagedItem={handlePrioritizeStagedItem}
                  onStreamFromPcNow={handleStreamFromPcNow}
                  stagedEntry={activeStagedEntry}
                  onNotify={showNotice}
                />
              ) : (
                <EmptyPlayerCard onImportClick={() => localFileInputRef.current?.click()} />
              )}
            </div>
            <p className="shrink-0 text-center text-xs text-zinc-500">
              Theater mode: controls fade out after 3 seconds • Move mouse or tap to reveal
            </p>
          </div>
        )}

        {/* Study Mode Layout */}
        {mode === 'study' && (
          <div className="grid grid-cols-1 gap-4 lg:min-h-0 lg:flex-1 lg:grid-cols-12 lg:overflow-hidden">
            {/* Left / Main Stage */}
            <div className="flex flex-col gap-3 lg:col-span-8 lg:h-full lg:min-h-0 xl:col-span-8">
              <div className="w-full lg:min-h-0 lg:flex-1">
                {activeItem ? (
                  <VideoPlayer
                    ref={playerRef}
                    source={effectivePlayerSource}
                    initialTime={activeItem.lastPosition || 0}
                    playbackSpeed={playbackSpeed}
                    seekInterval={seekInterval}
                    audioOnlyMode={audioOnlyMode}
                    theaterMode={false}
                    isOnline={isOnline}
                    sidecarUrl={sidecarUrl}
                    sidecarApiKey={sidecarApiKey}
                    videoQuality={videoQuality}
                    captionsEnabled={captionsEnabled}
                    preferredCaptionLang={preferredCaptionLang}
                    fallbackConverterUrl={fallbackConverterUrl}
                    playlistFolderLabel={activePlaylistFolderLabel}
                    extractingItemId={extractingItemId}
                    extractProgress={extractProgress}
                    extractError={extractError?.itemId === activeItem?.id ? extractError.message : null}
                    dubProgress={dubProgress?.itemId === activeItem?.id ? dubProgress : null}
                    dubError={dubError?.itemId === activeItem?.id ? dubError.message : null}
                    queuedDubs={queuedDubs}
                    isQueueingDub={isQueueingDub}
                    switchingAudioTrackId={switchingAudioTrackId}
                    hasPrevTrack={hasPrevTrack}
                    hasNextTrack={hasNextTrack}
                    onStateChange={handlePlayerStateChange}
                    onEnded={handleAutoAdvance}
                    onPrevTrack={handlePrevTrack}
                    onNextTrack={handleNextTrack}
                    onChangeSpeed={handleSelectSpeed}
                    onChangeVideoQuality={handleChangeVideoQuality}
                    onChangeCaptionPref={handleChangeCaptionPref}
                    onSubtitlesChange={handleSubtitlesChange}
                    onAudioTracksChange={handleAudioTracksChange}
                    onMediaMeta={handleMediaMeta}
                    onSelectAudioTrack={handleSelectAudioTrack}
                    onGenerateDub={handleGenerateDub}
                    onQueueBackgroundDub={handleQueueBackgroundDub}
                    onTimeUpdate={(cur, dur) => {
                      setCurrentTime(cur);
                      if (dur > 0) setDuration(dur);
                    }}
                    onProgressSave={handleProgressSave}
                    onReplaceWithLocalFile={handleReplaceWithLocalFile}
                    onFetchViaSidecar={handleFetchViaSidecar}
                    onPrioritizeStagedItem={handlePrioritizeStagedItem}
                    onStreamFromPcNow={handleStreamFromPcNow}
                    stagedEntry={activeStagedEntry}
                    onNotify={showNotice}
                  />
                ) : (
                  <EmptyPlayerCard onImportClick={() => localFileInputRef.current?.click()} />
                )}
              </div>

              {/* Progress Scrubber & Timestamps */}
              <div className="shrink-0 rounded-2xl border border-zinc-800/80 bg-obsidian-900 p-3.5">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <p className="truncate text-sm font-semibold text-zinc-100">
                      {activeItem?.title || 'Ready to study'}
                    </p>
                    {activeItem?.isOfflineReady && (
                      <span className="shrink-0 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-400">
                        Offline Ready
                      </span>
                    )}
                    {activeItem?.isOfflineReady && activeItem?.resolution && (
                      <span className="shrink-0 rounded-full bg-amber-500/15 px-2 py-0.5 font-mono text-[10px] font-bold text-amber-300 ring-1 ring-amber-500/30">
                        {activeItem.resolution}
                      </span>
                    )}
                  </div>
                  <span className="shrink-0 font-mono text-xs text-zinc-400">
                    {formatTime(currentTime)} <span className="text-zinc-600">/</span>{' '}
                    {formatTime(duration)}
                  </span>
                </div>

                {/* Amber Progress Bar */}
                <div className="relative mb-4 flex h-4 items-center">
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-obsidian-800">
                    <div
                      className="h-full rounded-full bg-amber-400 transition-all duration-200"
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={duration || 100}
                    value={currentTime}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      playerRef.current?.seekTo(val);
                      setCurrentTime(val);
                    }}
                    className="study-scrubber absolute inset-0 h-full w-full"
                  />
                </div>

                {/* Study Mode Controls Bar */}
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <button
                      type="button"
                      onClick={handlePrevTrack}
                      disabled={!hasPrevTrack}
                      title="Previous Lecture"
                      className="rounded-full p-2 text-zinc-400 transition hover:bg-obsidian-800 hover:text-white disabled:opacity-30"
                    >
                      <SkipBack className="h-4 w-4" />
                    </button>

                    <button
                      type="button"
                      onClick={() => handleSeekRelative(-seekInterval)}
                      title={`Rewind ${seekInterval}s`}
                      className="flex h-11 items-center gap-1.5 rounded-full border border-zinc-700/80 bg-obsidian-800 px-3.5 text-xs font-bold text-zinc-100 transition active:scale-95 hover:border-amber-500/60"
                    >
                      <RotateCcw className="h-4 w-4" />
                      {seekInterval}
                    </button>

                    <button
                      type="button"
                      onClick={handleTogglePlay}
                      className="flex h-12 w-12 items-center justify-center rounded-full bg-white text-black shadow-lg transition active:scale-95 hover:bg-zinc-200"
                    >
                      {isPlaying ? (
                        <Pause className="h-5 w-5 fill-current" />
                      ) : (
                        <Play className="ml-0.5 h-5 w-5 fill-current" />
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => handleSeekRelative(seekInterval)}
                      title={`Forward ${seekInterval}s`}
                      className="flex h-11 items-center gap-1.5 rounded-full border border-zinc-700/80 bg-obsidian-800 px-3.5 text-xs font-bold text-zinc-100 transition active:scale-95 hover:border-amber-500/60"
                    >
                      {seekInterval}
                      <RotateCw className="h-4 w-4" />
                    </button>

                    <button
                      type="button"
                      onClick={handleNextTrack}
                      disabled={!hasNextTrack}
                      title="Next Lecture"
                      className="rounded-full p-2 text-zinc-400 transition hover:bg-obsidian-800 hover:text-white disabled:opacity-30"
                    >
                      <SkipForward className="h-4 w-4" />
                    </button>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={handleCycleInterval}
                      title="Click to cycle seek interval"
                      className="rounded-full bg-amber-500 px-3.5 py-1.5 font-mono text-xs font-bold text-black transition hover:bg-amber-400"
                    >
                      {seekInterval}s
                    </button>

                    <CaptionPopover
                      tracks={activeSubtitleTracks}
                      activeLang={activeCaptionLang}
                      variant="study"
                      align="right"
                      onSelectLang={(lang) => {
                        handleChangeCaptionPref(Boolean(lang), lang || preferredCaptionLang || 'en');
                        playerRef.current?.setSubtitleTrack?.(lang || null);
                      }}
                    />

                    <AudioTrackPopover
                      tracks={activeAudioTracks}
                      activeTrackId={activeAudioTrackId}
                      hasCaptions={activeSubtitleTracks.length > 0}
                      hasYouTubeUrl={Boolean(getExternalUrl(activeItem))}
                      supportsDualAudio={Boolean(
                        activeItem &&
                          ((activeItem.isOfflineReady && activeItem.localBlobId) ||
                            activeItem.sourceType === 'local' ||
                            activeItem.sourceType === 'direct' ||
                            activeItem.sourceType === 'r2' ||
                            activeItem.r2Key)
                      )}
                      sidecarConfigured={sidecarConfigured}
                      sidecarUrl={sidecarUrl}
                      sidecarApiKey={sidecarApiKey}
                      dubProgress={dubProgress?.itemId === activeItem?.id ? dubProgress : null}
                      dubError={dubError?.itemId === activeItem?.id ? dubError.message : null}
                      queuedDubs={queuedDubs}
                      isQueueingDub={isQueueingDub}
                      switchingTrackId={switchingAudioTrackId}
                      variant="study"
                      align="right"
                      onSelectTrack={handleSelectAudioTrack}
                      onGenerateDub={handleGenerateDub}
                      onQueueBackgroundDub={handleQueueBackgroundDub}
                    />

                    <SpeedPopover
                      speed={playbackSpeed}
                      variant="study"
                      align="right"
                      onSelectSpeed={handleSelectSpeed}
                    />

                    <button
                      type="button"
                      onClick={() => setAudioOnlyMode((prev) => !prev)}
                      title="Toggle Audio-Only / Minimal Distraction Mode"
                      className={`flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold transition ${
                        audioOnlyMode
                          ? 'border-amber-500/50 bg-amber-500/15 text-amber-400'
                          : 'border-zinc-700 bg-obsidian-800 text-zinc-300 hover:text-white'
                      }`}
                    >
                      <Headphones className="h-3.5 w-3.5" />
                      <span className="hidden sm:inline">Audio Only</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {/* Right Sidebar: Named Playlists & History */}
            <div className="lg:col-span-4 lg:h-full lg:min-h-0 xl:col-span-4">
              <QueuePanel {...sharedQueueProps} />
            </div>
          </div>
        )}

        {/* Car Mode Layout */}
        {mode === 'car' && (
          <div className="grid grid-cols-1 gap-4 lg:min-h-0 lg:flex-1 lg:grid-cols-12 lg:overflow-hidden">
            <div className="space-y-3 lg:col-span-8 lg:h-full lg:min-h-0 lg:overflow-y-auto lg:pr-1">
              <CarControlDeck
                title={activeItem?.title}
                isPlaying={isPlaying}
                currentTime={currentTime}
                duration={duration}
                seekInterval={seekInterval}
                playbackSpeed={playbackSpeed}
                hasPrev={hasPrevTrack}
                hasNext={hasNextTrack}
                lastSignal={lastSignal}
                onTogglePlay={handleTogglePlay}
                onSeekRelative={handleSeekRelative}
                onPrevVideo={handlePrevTrack}
                onNextVideo={handleNextTrack}
                onChangeInterval={(sec) => {
                  setSeekInterval(sec);
                  syncSettingsToServer({ seekInterval: sec });
                }}
                onChangeSpeed={handleSelectSpeed}
                onTestSignal={triggerTestSignal}
              />

              {/* Keep Unified Player mounted in Car Mode (Audio-Only friendly) */}
              {activeItem && (
                <div className="h-44 overflow-hidden rounded-2xl">
                  <VideoPlayer
                    ref={playerRef}
                    source={effectivePlayerSource}
                    initialTime={activeItem.lastPosition || 0}
                    playbackSpeed={playbackSpeed}
                    seekInterval={seekInterval}
                    audioOnlyMode={true}
                    theaterMode={false}
                    isOnline={isOnline}
                    sidecarUrl={sidecarUrl}
                    sidecarApiKey={sidecarApiKey}
                    videoQuality={videoQuality}
                    captionsEnabled={captionsEnabled}
                    preferredCaptionLang={preferredCaptionLang}
                    fallbackConverterUrl={fallbackConverterUrl}
                    playlistFolderLabel={activePlaylistFolderLabel}
                    extractingItemId={extractingItemId}
                    extractProgress={extractProgress}
                    extractError={extractError?.itemId === activeItem?.id ? extractError.message : null}
                    dubProgress={dubProgress?.itemId === activeItem?.id ? dubProgress : null}
                    dubError={dubError?.itemId === activeItem?.id ? dubError.message : null}
                    queuedDubs={queuedDubs}
                    isQueueingDub={isQueueingDub}
                    switchingAudioTrackId={switchingAudioTrackId}
                    hasPrevTrack={hasPrevTrack}
                    hasNextTrack={hasNextTrack}
                    onStateChange={handlePlayerStateChange}
                    onEnded={handleAutoAdvance}
                    onPrevTrack={handlePrevTrack}
                    onNextTrack={handleNextTrack}
                    onChangeSpeed={handleSelectSpeed}
                    onChangeVideoQuality={handleChangeVideoQuality}
                    onChangeCaptionPref={handleChangeCaptionPref}
                    onSubtitlesChange={handleSubtitlesChange}
                    onAudioTracksChange={handleAudioTracksChange}
                    onMediaMeta={handleMediaMeta}
                    onSelectAudioTrack={handleSelectAudioTrack}
                    onGenerateDub={handleGenerateDub}
                    onQueueBackgroundDub={handleQueueBackgroundDub}
                    onTimeUpdate={(cur, dur) => {
                      setCurrentTime(cur);
                      if (dur > 0) setDuration(dur);
                    }}
                    onProgressSave={handleProgressSave}
                    onReplaceWithLocalFile={handleReplaceWithLocalFile}
                    onFetchViaSidecar={handleFetchViaSidecar}
                    onPrioritizeStagedItem={handlePrioritizeStagedItem}
                    onStreamFromPcNow={handleStreamFromPcNow}
                    stagedEntry={activeStagedEntry}
                    onNotify={showNotice}
                  />
                </div>
              )}
            </div>

            <div className="lg:col-span-4 lg:h-full lg:min-h-0">
              <QueuePanel {...sharedQueueProps} />
            </div>
          </div>
        )}
      </main>

      {/* Live Hardware Signal Intercept Toast */}
      {showSignalToast && lastSignal && (
        <div className="pointer-events-none fixed left-1/2 top-14 z-40 flex -translate-x-1/2 items-center gap-2.5 rounded-full border border-amber-500/40 bg-obsidian-900/95 px-4 py-2 text-xs font-semibold text-white shadow-2xl backdrop-blur-md">
          <Radio className="h-4 w-4 text-amber-400" />
          <span className="font-mono text-amber-400">{lastSignal.type}</span>
          <span className="text-zinc-300">{lastSignal.detail}</span>
        </div>
      )}

      {/* Sidecar Back Online — Resume Queue? Prompt Modal/Banner */}
      {resumeQueuePromptCount > 0 && (
        <div className="fixed inset-x-4 bottom-24 z-50 mx-auto max-w-md sm:inset-x-auto sm:right-6 sm:bottom-6 sm:w-[26rem]">
          <div className="rounded-2xl border border-emerald-500/45 bg-obsidian-900/95 p-4 shadow-2xl ring-1 ring-emerald-500/20 backdrop-blur-md">
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400 ring-1 ring-emerald-500/35">
                <Server className="h-5 w-5" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="inline-block h-2 w-2 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.85)]" />
                  <p className="text-xs font-bold uppercase tracking-wider text-emerald-300">
                    Sidecar Connected
                  </p>
                </div>
                <p className="mt-1 text-sm font-semibold leading-snug text-white">
                  Home Sidecar is back online. Resume your download queue ({resumeQueuePromptCount}{' '}
                  {resumeQueuePromptCount === 1 ? 'item' : 'items'})?
                </p>
              </div>
            </div>

            <div className="mt-3.5 flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={handleClearDownloadQueue}
                className="rounded-xl border border-red-500/35 bg-red-500/10 px-3 py-1.5 text-xs font-semibold text-red-300 transition hover:bg-red-500/20"
              >
                Clear Queue
              </button>
              <button
                type="button"
                onClick={() => {
                  resumePromptDismissedRef.current = true;
                  setResumeQueuePromptCount(0);
                }}
                className="rounded-xl border border-zinc-700 bg-zinc-800/80 px-3 py-1.5 text-xs font-semibold text-zinc-200 transition hover:bg-zinc-700"
              >
                Later
              </button>
              <button
                type="button"
                onClick={handleResumeDownloadQueue}
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-500 px-3.5 py-1.5 text-xs font-bold text-black shadow-sm transition hover:bg-emerald-400"
              >
                <Play className="h-3.5 w-3.5 fill-black" />
                Resume Queue
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Status Toast */}
      {statusToast && (
        <div
          className={`pointer-events-none fixed left-1/2 top-3 z-50 flex -translate-x-1/2 items-center gap-2 rounded-full border px-4 py-2 text-xs font-semibold shadow-2xl backdrop-blur-md ${
            statusToast.type === 'error'
              ? 'border-red-500/40 bg-obsidian-900/95 text-red-300'
              : statusToast.type === 'info'
              ? 'border-sky-500/40 bg-obsidian-900/95 text-sky-300'
              : 'border-emerald-500/40 bg-obsidian-900/95 text-emerald-300'
          }`}
        >
          {statusToast.type === 'error' ? (
            <AlertCircle className="h-4 w-4 shrink-0" />
          ) : (
            <CheckCircle2 className="h-4 w-4 shrink-0" />
          )}
          <span>{statusToast.text}</span>
        </div>
      )}

      {/* Settings Modal */}
      <SettingsModal
        isOpen={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        seekInterval={seekInterval}
        doubleTapToSkip={doubleTapToSkip}
        doubleTapWindow={doubleTapWindow}
        autoPlayNext={autoPlayNext}
        offlineStorageCapMB={offlineStorageCapMB}
        autoCleanupWatched={autoCleanupWatched}
        workspaceId={workspaceId}
        dbConnected={dbConnected}
        r2Configured={r2Configured}
        currentUser={auth?.user || null}
        sidecarUrl={sidecarUrl}
        sidecarApiKey={sidecarApiKey}
        sidecarAdminKey={sidecarAdminKey}
        isAdmin={isAdmin}
        videoQuality={videoQuality}
        fallbackConverterUrl={fallbackConverterUrl}
        folderStatus={folderStatus}
        storagePersisted={storagePersisted}
        syncStatus={syncStatus}
        lastCloudSyncAt={lastCloudSyncAt}
        onSyncNow={handleManualSyncNow}
        onLinkDeviceFolder={handleLinkDeviceFolder}
        onReconnectDeviceFolder={handleReconnectDeviceFolder}
        onUnlinkDeviceFolder={handleUnlinkDeviceFolder}
        onClearOfflineMedia={handleClearOfflineMedia}
        onSignOut={handleSignOut}
        onSave={(next) => {
          setSeekInterval(next.seekInterval);
          setDoubleTapToSkip(next.doubleTapToSkip);
          setDoubleTapWindow(next.doubleTapWindow);
          setAutoPlayNext(next.autoPlayNext);
          setOfflineStorageCapMB(next.offlineStorageCapMB || 2048);
          setAutoCleanupWatched(Boolean(next.autoCleanupWatched));
          setWorkspaceId(next.workspaceId);
          setSidecarUrl(next.sidecarUrl || '');
          setSidecarApiKey(next.sidecarApiKey || '');
          setSidecarAdminKey(next.sidecarAdminKey || '');
          saveSidecarConfig({
            sidecarUrl: next.sidecarUrl || '',
            sidecarApiKey: next.sidecarApiKey || '',
            sidecarAdminKey: next.sidecarAdminKey || '',
            fallbackConverterUrl: next.fallbackConverterUrl || DEFAULT_FALLBACK_CONVERTER_URL,
          });
          if (playlistDownloaderRef.current.hasPausedOrPendingItems()) {
            sidecarWasOfflineRef.current = true;
            resumePromptDismissedRef.current = false;
          }
          if (next.videoQuality) setVideoQuality(normalizeVideoQuality(next.videoQuality));
          setFallbackConverterUrl(next.fallbackConverterUrl || DEFAULT_FALLBACK_CONVERTER_URL);
          syncSettingsToServer({
            seekInterval: next.seekInterval,
            doubleTapToSkip: next.doubleTapToSkip,
            doubleTapWindow: next.doubleTapWindow,
            autoPlayNext: next.autoPlayNext,
            offlineStorageCapMB: next.offlineStorageCapMB || 2048,
            autoCleanupWatched: Boolean(next.autoCleanupWatched),
            workspaceId: next.workspaceId,
            sidecarUrl: next.sidecarUrl || '',
            sidecarApiKey: next.sidecarApiKey || '',
            fallbackConverterUrl: next.fallbackConverterUrl || DEFAULT_FALLBACK_CONVERTER_URL,
          });
        }}
      />
    </div>
  );
}

function EmptyPlayerCard({ onImportClick }) {
  return (
    <div className="flex aspect-video w-full flex-col items-center justify-center rounded-2xl border border-dashed border-zinc-800 bg-obsidian-900/60 p-8 text-center lg:aspect-auto lg:h-full">
      <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-amber-500/10 ring-1 ring-amber-500/30">
        <Play className="ml-1 h-7 w-7 text-amber-400" />
      </div>
      <h2 className="text-lg font-bold text-white">Paste a Lecture URL or Import Local Media</h2>
      <p className="mt-1.5 max-w-md text-xs leading-relaxed text-zinc-400">
        Supports YouTube videos &amp; playlists, Vimeo, direct MP4/MP3 links, and multi-file offline local imports — with identical Car, Study, Theater &amp; Bluetooth AVRCP controls.
      </p>
      {onImportClick && (
        <button
          type="button"
          onClick={onImportClick}
          className="mt-4 inline-flex items-center gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-4 py-2 text-xs font-semibold text-emerald-300 transition hover:bg-emerald-500/20"
        >
          <Upload className="h-3.5 w-3.5" />
          Import Local MP4 / MP3 Files (or Drag &amp; Drop)
        </button>
      )}
    </div>
  );
}
