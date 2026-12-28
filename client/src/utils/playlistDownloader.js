import {
  checkSidecarHealth,
  waitForSidecarJob,
  fetchStagedSubtitles,
  openStagedDownload,
  ackStagedJob,
  cancelSidecarJob,
  reportClientOpLog,
} from './sidecarClient.js';
import { getExternalUrl } from './sourceDetector.js';
import {
  saveMediaFile,
  hasMediaFile,
  extractMediaInfo,
  deleteMediaFile,
} from '../storage/mediaDB.js';
import {
  getActiveFolderHandle,
  getPlaylistSubfolderHandle,
  getPlaylistFolderDisplayInfo,
  hasConfiguredDeviceFolder,
  needsDeviceFolderReconnect,
  sanitizeFilename,
  readMediaFromFolder,
  saveStreamToFolder,
} from '../storage/folderStorage.js';

export const DOWNLOAD_QUEUE_STORAGE_KEY = 'studymedia_download_queue';
export const PACING_STORAGE_KEY = 'studymedia_download_pacing';

const NORMAL_COOLDOWN_SEC = 40;
const OVERNIGHT_COOLDOWN_CHOICES = [120, 180, 300]; // 2m, 3m, or 5m randomized
const BACKOFF_429_SEC = 120;
const MAX_429_RETRIES_PER_ITEM = 2;
const MAX_STAGED_AHEAD = 3; // Lane 1 may run at most 3 finished files ahead of Lane 2
const MAX_SAVE_ATTEMPTS = 3;

export function loadDownloadPacing() {
  if (typeof localStorage === 'undefined') return 'normal';
  try {
    const val = localStorage.getItem(PACING_STORAGE_KEY);
    return val === 'overnight' ? 'overnight' : 'normal';
  } catch {
    return 'normal';
  }
}

export function saveDownloadPacing(mode) {
  const clean = mode === 'overnight' ? 'overnight' : 'normal';
  if (typeof localStorage === 'undefined') return clean;
  try {
    localStorage.setItem(PACING_STORAGE_KEY, clean);
  } catch {
    // ignore storage errors
  }
  return clean;
}

function formatCooldownSeconds(secLeft) {
  const s = Math.max(0, Math.round(secLeft));
  if (s >= 60) {
    const mins = Math.floor(s / 60);
    const rem = s % 60;
    return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
  }
  return `${s}s`;
}

function pickCooldownSeconds(pacingMode = 'normal') {
  if (pacingMode === 'overnight') {
    const idx = Math.floor(Math.random() * OVERNIGHT_COOLDOWN_CHOICES.length);
    return OVERNIGHT_COOLDOWN_CHOICES[idx];
  }
  return NORMAL_COOLDOWN_SEC;
}

function isUnfinishedStatus(status) {
  return (
    status === 'queued' ||
    status === 'downloading' ||
    status === 'cooldown' ||
    status === 'backoff' ||
    status === 'rate_limited' ||
    status === 'waiting_for_signal' ||
    status === 'staged' ||
    status === 'saving' ||
    status === 'paused' ||
    status === 'error'
  );
}

function loadSavedQueueFromStorage() {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(DOWNLOAD_QUEUE_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];

    const restored = [];
    const seen = new Set();
    for (const item of parsed) {
      const resolvedId = item?.itemId || item?.videoId;
      if (!item || !resolvedId || item.status === 'done') continue;
      if (seen.has(resolvedId)) continue;
      seen.add(resolvedId);

      const resolvedUrl =
        item.url || (/^[a-zA-Z0-9_-]{11}$/.test(String(resolvedId))
          ? `https://www.youtube.com/watch?v=${resolvedId}`
          : '');
      if (!resolvedUrl) continue;

      // Reset any interrupted 'downloading' / 'queued' / 'cooldown' / 'backoff' / 'staged' / 'saving' item to 'paused' on reload
      const normalizedStatus = item.status === 'error' ? 'error' : 'paused';
      restored.push({
        itemId: String(resolvedId),
        videoId: String(resolvedId),
        playlistId: String(item.playlistId || 'default'),
        playlistName: item.playlistName ? String(item.playlistName) : null,
        url: String(resolvedUrl),
        title: String(item.title || `Lecture (${resolvedId})`),
        thumbnail: item.thumbnail || null,
        duration: Number(item.duration) || 0,
        localBlobId: item.localBlobId || null,
        format: item.format === 'mp3' ? 'mp3' : 'mp4',
        quality: item.quality || 'max',
        addedAt: Number(item.addedAt) || Date.now(),
        order: Number.isFinite(Number(item.order)) ? Number(item.order) : restored.length,
        autoPlayOnComplete: false,
        status: normalizedStatus,
        retryable: true,
        error: item.error || null,
        // A previously staged file may still be waiting on the Home Sidecar -> reused on resume if still there
        jobId: item.jobId || null,
        stagedInfo: item.stagedInfo || null,
        progress: {
          phase:
            normalizedStatus === 'error'
              ? item.error || 'Error — ready to retry'
              : 'Paused — ready to resume',
          pct: 0,
          speed: null,
          eta: null,
          receivedBytes: 0,
          totalBytes: 0,
        },
      });
    }
    return restored;
  } catch {
    return [];
  }
}

/**
 * Persistent Resilient Sequential Sidecar Download Queue.
 * - Persists unfinished items to localStorage (`studymedia_download_queue`) on every state change.
 * - Always queues & persists items FIRST before probing the Home Sidecar so user selections are NEVER lost.
 * - On Sidecar offline, network drop, timeout, or 502/503, non-destructively pauses the queue and preserves
 *   every pending item so StudyMedia can prompt "Resume Queue?" the moment Sidecar reconnects.
 */
export class UnifiedSidecarQueue {
  constructor() {
    this.queue = loadSavedQueueFromStorage();
    // 2-lane producer/consumer: Lane 1 = Sidecar fetcher, Lane 2 = device saver
    this.lane1Active = false;
    this.lane2Active = false;
    this.stopLanes = false;
    this.disconnectedPause = false;
    this.sessionProcessed = 0;
    this._autoRestarts = 0;
    this.paused = this.queue.length > 0;
    this.awaitingReconnect = this.queue.length > 0;
    this.clearAllRequested = false;
    this.pauseRunnerRequested = false;
    this.currentEntryId = null;
    this._resumeWaiters = [];
    this.callbacks = {};
  }

  get running() {
    return this.lane1Active || this.lane2Active;
  }

  configure(callbacks = {}) {
    this.callbacks = { ...this.callbacks, ...callbacks };
  }

  /**
   * Push hydrated localStorage queue state into React state on initial mount.
   */
  syncInitialState() {
    this._emit();
  }

  /**
   * Sanitized serializable queue array for MongoDB PUT /api/queue (strips progress, abort controllers,
   * FileSystemFileHandle references, and resets active 'downloading'/'staged'/'saving' states to 'queued').
   */
  getSerializableQueueForSync() {
    const unfinished = this.queue.filter((e) => e && isUnfinishedStatus(e.status));
    return unfinished.map((e, idx) => ({
      videoId: e.itemId,
      url: e.url || '',
      title: e.title || `Lecture (${e.itemId})`,
      thumbnail: e.thumbnail || null,
      duration: Number(e.duration) || 0,
      playlistId: e.playlistId || 'default',
      format: e.format === 'mp3' ? 'mp3' : 'mp4',
      quality: e.quality || 'max',
      status: e.status === 'error' ? 'error' : e.status === 'paused' ? 'paused' : 'queued',
      error: e.status === 'error' && e.error ? String(e.error).slice(0, 240) : null,
      addedAt: Number(e.addedAt) || Date.now(),
      order: idx,
    }));
  }

  _persistQueue({ skipRemoteSync = false } = {}) {
    if (typeof localStorage !== 'undefined') {
      try {
        const unfinished = this.queue.filter((e) => e && isUnfinishedStatus(e.status));
        if (unfinished.length === 0) {
          localStorage.removeItem(DOWNLOAD_QUEUE_STORAGE_KEY);
        } else {
          const serializable = unfinished.map((e, idx) => ({
            itemId: e.itemId,
            videoId: e.itemId,
            playlistId: e.playlistId || 'default',
            playlistName: e.playlistName || null,
            url: e.url,
            title: e.title,
            thumbnail: e.thumbnail || null,
            duration: e.duration || 0,
            localBlobId: e.localBlobId || null,
            format: e.format === 'mp3' ? 'mp3' : 'mp4',
            quality: e.quality || 'max',
            addedAt: Number(e.addedAt) || Date.now(),
            order: idx,
            status:
              e.status === 'downloading' ||
              e.status === 'cooldown' ||
              e.status === 'backoff' ||
              e.status === 'staged' ||
              e.status === 'saving'
                ? 'paused'
                : e.status,
            error: e.error || null,
            jobId: e.jobId || null,
            stagedInfo: e.stagedInfo || null,
            retryable: true,
          }));
          localStorage.setItem(DOWNLOAD_QUEUE_STORAGE_KEY, JSON.stringify(serializable));
        }
      } catch {
        // Ignore storage quota issues
      }
    }

    if (!skipRemoteSync) {
      this.callbacks.onQueuePersist?.(this.getSerializableQueueForSync());
    }
  }

  /**
   * Merge remote MongoDB GET /api/queue items with local localStorage queue (deduplicating by videoId,
   * skipping items already offline on this device, and resetting stale 'downloading' statuses).
   */
  mergeRemoteQueue(remoteItems = [], { offlineItemIds = new Set() } = {}) {
    const incoming = Array.isArray(remoteItems) ? remoteItems : [];
    const localHadItems = this.getPendingCount() > 0;

    // First prune any local unfinished entry that is already offline on this device
    let changed = false;
    if (offlineItemIds && offlineItemIds.size > 0) {
      const beforeLen = this.queue.length;
      this.queue = this.queue.filter(
        (e) => !e || !isUnfinishedStatus(e.status) || !offlineItemIds.has(e.itemId)
      );
      if (this.queue.length !== beforeLen) changed = true;
    }

    const existingIds = new Set(
      this.queue.filter((e) => e && isUnfinishedStatus(e.status)).map((e) => e.itemId)
    );

    const sortedRemote = [...incoming].sort(
      (a, b) => (Number(a?.order) || 0) - (Number(b?.order) || 0)
    );

    let addedFromRemote = 0;
    for (const r of sortedRemote) {
      const vid = String(r?.videoId || r?.itemId || '').trim();
      if (!vid || vid.startsWith('playlist:') || r?.status === 'done') continue;
      if (existingIds.has(vid)) continue;
      if (offlineItemIds && offlineItemIds.has(vid)) continue;

      const resolvedUrl =
        (typeof r.url === 'string' && r.url.trim()) ||
        (/^[a-zA-Z0-9_-]{11}$/.test(vid) ? `https://www.youtube.com/watch?v=${vid}` : '');
      if (!resolvedUrl) continue;

      existingIds.add(vid);
      // Reset stale 'downloading' status -> 'queued' if runner is active, or 'paused' (ready to resume) if idle
      const cleanStatus =
        r.status === 'error' ? 'error' : this.running ? 'queued' : 'paused';

      this.queue.push({
        itemId: vid,
        videoId: vid,
        playlistId: String(r.playlistId || 'default'),
        playlistName: null,
        url: resolvedUrl,
        title: String(r.title || `Lecture (${vid})`),
        thumbnail: r.thumbnail || null,
        duration: Number(r.duration) || 0,
        localBlobId: null,
        format: r.format === 'mp3' ? 'mp3' : 'mp4',
        quality: r.quality || 'max',
        addedAt: Number(r.addedAt) || Date.now(),
        order: this.queue.length,
        autoPlayOnComplete: false,
        status: cleanStatus,
        retryable: true,
        error: r.status === 'error' ? r.error || null : null,
        jobId: null,
        stagedInfo: null,
        progress: {
          phase:
            cleanStatus === 'error'
              ? r.error || 'Error — ready to retry'
              : cleanStatus === 'queued'
              ? 'Queued'
              : 'Restored from Cloud — ready to resume',
          pct: 0,
          speed: null,
          eta: null,
          receivedBytes: 0,
          totalBytes: 0,
        },
      });
      addedFromRemote += 1;
      changed = true;
    }

    if (!this.running && this.getPendingCount() > 0) {
      this.paused = true;
      this.awaitingReconnect = true;
    } else if (!this.running && this.getPendingCount() === 0) {
      this.paused = false;
      this.awaitingReconnect = false;
    }

    if (changed) {
      // Only push back to MongoDB if local had items that weren't in remote or items were pruned
      this._persistQueue({ skipRemoteSync: !localHadItems && addedFromRemote === incoming.length });
      this._emit();
    } else if (localHadItems && incoming.length === 0) {
      // Local device had unsynced queue items while MongoDB was empty -> push local queue up
      this.callbacks.onQueuePersist?.(this.getSerializableQueueForSync());
    }

    return { addedFromRemote, totalPending: this.getPendingCount() };
  }

  getPendingCount() {
    return this.queue.filter((e) => e && isUnfinishedStatus(e.status)).length;
  }

  hasPausedOrPendingItems() {
    return !this.running && this.getPendingCount() > 0;
  }

  isAwaitingReconnect() {
    return Boolean(this.awaitingReconnect && !this.running && this.getPendingCount() > 0);
  }

  getSnapshot() {
    let pos = 0;
    const stagedIds = this.queue.filter((e) => e.status === 'staged').map((e) => e.itemId);
    return this.queue.map((entry) => {
      const unfinished = isUnfinishedStatus(entry.status);
      if (unfinished) pos += 1;
      const stagedIdx = entry.status === 'staged' ? stagedIds.indexOf(entry.itemId) : -1;
      return {
        ...entry,
        isPriorityNext: Boolean(entry.isPriorityNext || stagedIdx === 0),
        stagedRank: stagedIdx >= 0 ? stagedIdx + 1 : null,
        position: unfinished ? pos : null,
        progress: entry.progress ? { ...entry.progress } : null,
      };
    });
  }

  _emit() {
    const snapshot = this.getSnapshot();
    const total = this.queue.length;
    const completed = this.queue.filter((e) => e.status === 'done').length;
    const failed = this.queue.filter((e) => e.status === 'error').length;
    const unfinished = snapshot.filter((e) => isUnfinishedStatus(e.status));
    const fetching = snapshot.find(
      (e) =>
        e.status === 'downloading' ||
        e.status === 'cooldown' ||
        e.status === 'backoff' ||
        e.status === 'rate_limited'
    );
    const saving = snapshot.find((e) => e.status === 'saving');
    const stagedWaiting = snapshot.filter((e) => e.status === 'staged').length;
    const queuedCount = snapshot.filter((e) => e.status === 'queued').length;
    const numberOf = (e) =>
      e ? this.queue.findIndex((q) => q.itemId === e.itemId) + 1 : null;
    const current =
      fetching ||
      saving ||
      snapshot.find((e) => e.status === 'staged') ||
      unfinished[0] ||
      null;

    // e.g. "Fetching #5 (62%) • Saving #4 to device (84%) • 2 staged • 24 queued"
    const laneParts = [];
    if (fetching) {
      if (fetching.status === 'downloading') {
        const p = fetching.progress?.pct;
        laneParts.push(`Fetching #${numberOf(fetching)}${p != null ? ` (${p}%)` : ''}`);
      } else {
        laneParts.push(`#${numberOf(fetching)} ${fetching.progress?.phase || 'Pacing cooldown...'}`);
      }
    }
    if (saving) {
      const p = saving.progress?.pct;
      if (saving.progress?.finalizing) {
        laneParts.push(`Saving #${numberOf(saving)}: Finalizing on disk...`);
      } else {
        laneParts.push(`Saving #${numberOf(saving)} to device${p != null ? ` (${p}%)` : ''}`);
      }
    }
    if (stagedWaiting > 0) laneParts.push(`${stagedWaiting} staged`);
    if (queuedCount > 0) laneParts.push(`${queuedCount} queued`);

    let summary = null;
    if (this.running && current) {
      const laneEntry = fetching || saving || current;
      const activePacingMode = this.callbacks.getPacingMode?.() || loadDownloadPacing();
      summary = {
        isRunning: true,
        isPaused: this.paused,
        awaitingReconnect: false,
        waitingForSignal: Boolean(this.waitingForSignal),
        pacingMode: activePacingMode,
        isCooldown: fetching?.status === 'cooldown',
        isRateLimited: fetching?.status === 'rate_limited',
        isFinalizing: Boolean(saving?.progress?.finalizing),
        pendingCount: unfinished.length,
        playlistId: current.playlistId || null,
        status: this.paused ? 'paused' : fetching ? fetching.status : current.status,
        currentIndex: Math.min(total, completed + 1),
        total: Math.max(1, total),
        completed,
        failed,
        queuedCount,
        stagedCount: stagedWaiting + (saving ? 1 : 0),
        activeItemId: laneEntry.itemId,
        activeItemTitle: laneEntry.title,
        itemPct: laneEntry.progress?.pct ?? null,
        receivedBytes: laneEntry.progress?.receivedBytes || 0,
        totalBytes: laneEntry.progress?.totalBytes || 0,
        phase: laneEntry.progress?.phase || 'Downloading...',
        speed: fetching?.progress?.speed || null,
        eta: fetching?.progress?.eta || null,
        format: laneEntry.format,
        fetching: fetching
          ? {
              number: numberOf(fetching),
              pct: fetching.progress?.pct ?? null,
              title: fetching.title,
              status: fetching.status,
            }
          : null,
        saving: saving
          ? {
              number: numberOf(saving),
              pct: saving.progress?.pct ?? null,
              title: saving.title,
            }
          : null,
        laneText: laneParts.join(' • '),
      };
    } else if (!this.running && unfinished.length > 0) {
      summary = {
        isRunning: false,
        isPaused: true,
        awaitingReconnect: Boolean(this.awaitingReconnect),
        waitingForSignal: Boolean(this.waitingForSignal),
        pendingCount: unfinished.length,
        playlistId: current?.playlistId || null,
        status: this.waitingForSignal ? 'waiting_for_signal' : 'paused',
        currentIndex: completed + 1,
        total: Math.max(unfinished.length, total),
        completed,
        failed,
        queuedCount: unfinished.length,
        activeItemId: current?.itemId || null,
        activeItemTitle: current?.title || null,
        itemPct: 0,
        receivedBytes: 0,
        totalBytes: 0,
        phase: this.awaitingReconnect
          ? 'Waiting for Home Sidecar...'
          : 'Queue paused — ready to resume',
        speed: null,
        eta: null,
        format: current?.format || 'mp4',
      };
    }

    this.callbacks.onQueueChange?.(snapshot, summary);
  }

  isRunning() {
    return this.running;
  }

  isPaused() {
    return this.paused || (!this.running && this.getPendingCount() > 0);
  }

  pause() {
    this._clearSignalWatch();
    if (this.running) {
      this.paused = true;
      this._persistQueue();
      this._emit();
    }
  }

  resume() {
    if (!this.running && this.getPendingCount() > 0) {
      this.resumeQueue();
      return;
    }
    if (!this.paused) return;
    this.paused = false;
    this.awaitingReconnect = false;
    this._flushResumeWaiters();
    this._persistQueue();
    this._emit();
  }

  /**
   * Immediately skip an active Normal/Overnight pacing cooldown timer and start the next queued download.
   */
  skipCooldown() {
    // Only Admins may manually skip cooldown waits (non-admins have mandated Overnight pacing)
    if (typeof this.callbacks.isAdmin === 'function' && !this.callbacks.isAdmin()) {
      return false;
    }
    const waiting = this.queue.find((e) => e.status === 'cooldown');
    if (!waiting) return false;
    waiting._skipCooldown = true;
    try {
      waiting._abort?.abort?.();
    } catch {
      // ignore
    }
    this._emit();
    return true;
  }

  /**
   * Jump a staged (Ready on PC) item to index 0 of the Lane 2 (PC-to-Device) transfer queue.
   * NEVER pauses, cancels, or interrupts Lane 1 (yt-dlp downloads or Overnight cooldowns).
   */
  prioritizeStagedItem(videoId) {
    const targetId = String(videoId || '').trim();
    if (!targetId) return false;

    const existingIdx = this.queue.findIndex(
      (e) => e && (e.itemId === targetId || e.videoId === targetId)
    );
    if (existingIdx < 0) return false;

    const entry = this.queue[existingIdx];
    if (entry.status === 'saving') {
      this.callbacks.onToast?.('Already transferring to your device...', 'info');
      return true;
    }

    // Move directly to index 0 so `_saverLane` picks it immediately after the active transfer finishes
    this.queue.splice(existingIdx, 1);
    entry.isPriorityNext = true;
    entry.status = 'staged';
    entry.progress = {
      ...(entry.progress || {}),
      phase: 'Ready on PC • Priority #1',
      pct: null,
    };
    this.queue.unshift(entry);
    this._persistQueue();
    this._emit();

    const cfg = this.callbacks.getSidecarConfig?.() || {};
    reportClientOpLog({
      baseUrl: cfg.sidecarUrl,
      apiKey: cfg.sidecarApiKey,
      videoId: entry.videoId || entry.itemId,
      stage: 'CLIENT_PRIORITY_JUMP',
      details: 'moved_to_lane2_front',
    });

    this.callbacks.onToast?.('Moved to front of Device transfer queue (next up)', 'success');

    // Wake Lane 2 if idle (without disturbing Lane 1!)
    if (!this.lane2Active && !this.paused) {
      this.lane2Active = true;
      this._saverLane().finally(() => {
        this.lane2Active = false;
        this._emit();
      });
    }
    return true;
  }

  /**
   * Flip all paused/error items back to 'queued' (or 'staged' when their finished file may still be waiting
   * on the Home Sidecar) and start the 2-lane download pipeline immediately.
   */
  resumeQueue({ silentPreflight = false } = {}) {
    this.queue = this.queue
      .filter((e) => e && e.status !== 'done')
      .map((e) => {
        if (e.status !== 'paused' && e.status !== 'error') return e;
        const reuseStaged = e.status === 'paused' && e.jobId;
        return {
          ...e,
          status: reuseStaged ? 'staged' : 'queued',
          jobId: reuseStaged ? e.jobId : null,
          stagedInfo: reuseStaged ? e.stagedInfo : null,
          error: null,
          _cancelledSingle: false,
          progress: {
            phase: reuseStaged ? 'Ready on PC • Queued for Device' : 'Queued',
            pct: reuseStaged ? null : 0,
            speed: null,
            eta: null,
            receivedBytes: 0,
            totalBytes: 0,
          },
        };
      });

    if (this.queue.length === 0) {
      this._persistQueue();
      this._emit();
      return { started: false, pendingCount: 0 };
    }

    this.paused = false;
    this.awaitingReconnect = false;
    this.clearAllRequested = false;
    this.pauseRunnerRequested = false;
    this.disconnectedPause = false;
    this._persistQueue();
    this._emit();

    if (this.running) {
      this._flushResumeWaiters();
      return { started: true, pendingCount: this.getPendingCount() };
    }

    this._runLoop({ silentPreflight });
    return { started: true, pendingCount: this.getPendingCount() };
  }

  /**
   * Remove/cancel a single item from the queue by itemId (works for queued, paused, error, staged and active items).
   */
  removeItem(itemId) {
    if (!itemId) return;
    const target = this.queue.find(
      (e) => e.itemId === itemId && isUnfinishedStatus(e.status)
    );
    if (!target) return;

    if (
      target.status === 'queued' ||
      target.status === 'paused' ||
      target.status === 'error' ||
      target.status === 'staged'
    ) {
      // Free any finished file still staged on the PC for this item
      this._discardSidecarJob(target);
      this.queue = this.queue.filter((e) => e !== target);
      if (this.getPendingCount() === 0) {
        this.awaitingReconnect = false;
        this.paused = false;
      }
      this._persistQueue();
      this._emit();
      return;
    }

    // Active item (fetching / cooling down / saving) -> mark cancelled and abort ONLY that item's operation
    target._cancelledSingle = true;
    if (target._abort) {
      target._abort.abort();
    }
  }

  /**
   * Explicitly clear/empty the entire saved download queue (only triggered when user chooses Clear Queue).
   */
  clearQueue() {
    this._clearSignalWatch();
    this.clearAllRequested = true;
    this.paused = false;
    this.awaitingReconnect = false;
    const dropped = this.queue;
    this.queue = [];
    this._persistQueue();
    for (const e of dropped) {
      // Free finished files still staged on the PC and abort any in-flight fetch/save
      if (e?.jobId) this._discardSidecarJob(e);
      if (e?._abort) e._abort.abort();
    }
    this._flushResumeWaiters();
    this._emit();
  }

  cancelAll() {
    this.clearQueue();
  }

  cancel() {
    this._clearSignalWatch();
    this.clearQueue();
  }

  /**
   * Queue First, Check Sidecar Second:
   * Synchronously appends & persists items to localStorage BEFORE probing the Home Sidecar.
   */
  async enqueue(
    itemsInput,
    {
      playlistId = 'default',
      playlistName = null,
      format = 'mp4',
      quality = 'max',
      autoPlayOnComplete = false,
      silentPreflight = false,
      silentToast = false,
      force = false,
    } = {}
  ) {
    const rawList = Array.isArray(itemsInput) ? itemsInput : [itemsInput];
    const cleanFormat = format === 'mp3' ? 'mp3' : 'mp4';
    this._autoRestarts = 0;

    // Prune ONLY 'done' items from previous runs — NEVER wipe 'paused' or 'error' items!
    if (!this.running) {
      this.queue = this.queue.filter((e) => e && e.status !== 'done');
      this.clearAllRequested = false;
      this.pauseRunnerRequested = false;
    }

    let alreadyQueuedEntry = null;
    const addedEntries = [];

    for (const item of rawList) {
      if (!item) continue;
      const itemId = item.id || item.videoId;
      if (!itemId || String(itemId).startsWith('playlist:')) continue;
      if (item.isOfflineReady && !force) continue;

      const existing = this.queue.find(
        (e) => e.itemId === itemId && isUnfinishedStatus(e.status)
      );
      if (existing) {
        // If it was paused, errored, or admin forced re-download, refresh and queue it
        if (existing.status === 'paused' || existing.status === 'error' || force) {
          this._discardSidecarJob(existing);
          existing.format = cleanFormat;
          existing.quality = quality;
          existing.force = Boolean(force);
          existing.status = 'queued';
          existing.error = null;
          existing.progress = {
            phase: force ? 'Force re-download queued' : 'Queued',
            pct: 0,
            speed: null,
            eta: null,
            receivedBytes: 0,
            totalBytes: 0,
          };
          addedEntries.push(existing);
        } else {
          alreadyQueuedEntry = existing;
        }
        continue;
      }

      const url = getExternalUrl(item);
      if (!url || (!force && item.sourceType !== 'youtube')) continue;

      const entry = {
        itemId,
        videoId: itemId,
        playlistId: playlistId || item.playlistId || 'default',
        playlistName: playlistName || item.playlistName || null,
        url,
        title: item.title || `Lecture (${itemId})`,
        thumbnail: item.thumbnail || null,
        duration: item.duration || 0,
        localBlobId: item.localBlobId || null,
        format: cleanFormat,
        quality,
        force: Boolean(force),
        addedAt: Date.now(),
        order: this.queue.length,
        autoPlayOnComplete: Boolean(autoPlayOnComplete && rawList.length === 1),
        status: 'queued',
        retryable: true,
        progress: {
          phase: 'Queued',
          pct: 0,
          speed: null,
          eta: null,
          receivedBytes: 0,
          totalBytes: 0,
        },
        error: null,
      };
      this.queue.push(entry);
      addedEntries.push(entry);
    }

    // If user also had earlier paused items waiting, promote them to 'queued' so the whole queue attempts to run
    if (!this.running && addedEntries.length > 0) {
      for (const e of this.queue) {
        if (e.status === 'paused') {
          const reuseStaged = Boolean(e.jobId);
          e.status = reuseStaged ? 'staged' : 'queued';
          e.progress = {
            phase: reuseStaged ? 'Ready on PC • Queued for Device' : 'Queued',
            pct: reuseStaged ? null : 0,
            speed: null,
            eta: null,
            receivedBytes: 0,
            totalBytes: 0,
          };
        }
      }
    }

    // Step 1: Persist to localStorage IMMEDIATELY before any Sidecar network probe!
    this._persistQueue();
    this._emit();

    const totalPending = this.getPendingCount();

    if (addedEntries.length === 0 && totalPending === 0) {
      if (alreadyQueuedEntry && rawList.length === 1 && !silentToast) {
        const snap = this.getSnapshot().find((e) => e.itemId === alreadyQueuedEntry.itemId);
        const pos = snap?.position || 1;
        this.callbacks.onToast?.(
          pos === 1
            ? `"${alreadyQueuedEntry.title}" is currently downloading.`
            : `Already in download queue (#${pos})`,
          'info'
        );
        return {
          persisted: true,
          started: this.running,
          added: 0,
          totalPending,
          alreadyQueued: true,
          position: pos,
        };
      }
      return {
        persisted: false,
        started: this.running,
        added: 0,
        totalPending: 0,
        reason: 'nothing_to_download',
      };
    }

    if (addedEntries.length === 0 && alreadyQueuedEntry && !silentToast) {
      const snap = this.getSnapshot().find((e) => e.itemId === alreadyQueuedEntry.itemId);
      const pos = snap?.position || 1;
      if (this.running) {
        this.callbacks.onToast?.(`Already in download queue (#${pos})`, 'info');
        return {
          persisted: true,
          started: true,
          added: 0,
          totalPending,
          alreadyQueued: true,
          position: pos,
        };
      }
    }

    // If worker is ALREADY actively running, never interrupt it — just notify position!
    if (this.running) {
      const snapshot = this.getSnapshot();
      const firstAddedSnap = addedEntries[0]
        ? snapshot.find((e) => e.itemId === addedEntries[0].itemId)
        : null;
      const pos = firstAddedSnap?.position || totalPending;

      if (!silentToast && addedEntries.length > 0) {
        if (addedEntries.length === 1) {
          this.callbacks.onToast?.(`Added to download queue (#${pos})`, 'info');
        } else {
          this.callbacks.onToast?.(
            `Added ${addedEntries.length} lectures to download queue`,
            'info'
          );
        }
      }
      return {
        persisted: true,
        started: true,
        added: addedEntries.length,
        totalPending,
        position: pos,
      };
    }

    // Worker was idle -> start sequential loop (checks Sidecar health AFTER items are safely persisted!)
    this._runLoop({ silentPreflight, silentStartToast: silentToast, newlyAddedCount: addedEntries.length });
    return {
      persisted: true,
      started: true,
      added: addedEntries.length,
      totalPending,
      position: 1,
    };
  }

  _pauseAllUnfinishedForDisconnect(errorHint = null) {
    let pausedCount = 0;
    for (const entry of this.queue) {
      if (!entry || entry.status === 'done') continue;
      pausedCount += 1;
      // Abort any in-flight fetch/save (an interrupted .part file is deleted by the saver) — item stays queued
      if (entry._abort) {
        entry._abort.abort();
      }
      if (entry.status !== 'error') {
        entry.status = 'paused';
      }
      if (errorHint && entry.itemId === this.currentEntryId) {
        entry.error = errorHint;
      }
      entry.progress = {
        phase: 'Waiting for Home Sidecar...',
        pct: entry.progress?.pct || 0,
        speed: null,
        eta: null,
        receivedBytes: 0,
        totalBytes: 0,
      };
    }
    this.paused = true;
    this.disconnectedPause = true;
    this.stopLanes = true;
    this.awaitingReconnect = pausedCount > 0;
    this._persistQueue();
    this._flushResumeWaiters();
    return pausedCount;
  }

  async _waitIfPaused(signal) {
    while (
      this.paused &&
      !signal?.aborted &&
      !this.clearAllRequested &&
      !this.stopLanes
    ) {
      await new Promise((resolve) => {
        const done = () => {
          signal?.removeEventListener?.('abort', done);
          resolve();
        };
        this._resumeWaiters.push(done);
        signal?.addEventListener?.('abort', done, { once: true });
      });
    }
  }

  async _sleepOneSecond(signal) {
    if (signal.aborted || this.clearAllRequested || this.stopLanes) return;
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, 1000);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async _runCountdown({ totalSeconds, signal, onTick }) {
    for (let remaining = totalSeconds; remaining > 0; remaining--) {
      await this._waitIfPaused(signal);
      if (signal.aborted || this.clearAllRequested || this.stopLanes) return false;
      onTick?.(remaining);
      await this._sleepOneSecond(signal);
      if (signal.aborted || this.clearAllRequested || this.stopLanes) return false;
    }
    return !signal.aborted && !this.clearAllRequested && !this.stopLanes;
  }

  _discardSidecarJob(entry) {
    if (!entry?.jobId) return;
    const cfg = this.callbacks.getSidecarConfig?.() || {};
    cancelSidecarJob({ baseUrl: cfg.sidecarUrl, apiKey: cfg.sidecarApiKey, jobId: entry.jobId });
    entry.jobId = null;
    entry.stagedInfo = null;
  }

  _sleepMs(ms, signal = null) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener?.('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });
    });
  }

  _flushResumeWaiters() {
    const waiters = this._resumeWaiters;
    this._resumeWaiters = [];
    for (const fn of waiters) fn();
  }

  _countStagedForDevice() {
    return this.queue.filter((e) => e.status === 'staged' || e.status === 'saving').length;
  }

  _hasProducerWork() {
    return this.queue.some(
      (e) =>
        e.status === 'queued' ||
        e.status === 'downloading' ||
        e.status === 'cooldown' ||
        e.status === 'backoff'
    );
  }

  /**
   * Resolve the per-playlist subfolder handle inside the global Device Folder (or custom override),
   * falling back to the root general folder for standalone/unassigned videos.
   */
  async _resolveTargetDirForEntry(entry, { create = true } = {}) {
    const activeFolder = getActiveFolderHandle();
    const resolvedPl = this.callbacks.resolvePlaylistObj?.(entry?.playlistId) || null;
    const plObj = resolvedPl
      ? { id: resolvedPl.id, name: resolvedPl.name }
      : entry?.playlistId && entry?.playlistName
      ? { id: entry.playlistId, name: entry.playlistName }
      : null;

    if (plObj) {
      const subDir = await getPlaylistSubfolderHandle(activeFolder, plObj, { create });
      if (subDir) return subDir;
    }
    return activeFolder || null;
  }

  /**
   * Returns true (and marks the entry done) when the lecture already exists in the playlist subfolder,
   * linked Device Folder root, or IndexedDB.
   */
  async _bindIfAlreadyOffline(entry) {
    if (entry?.force) return false;
    const targetDir = await this._resolveTargetDirForEntry(entry, { create: false });
    const activeFolder = getActiveFolderHandle();
    const hints = { title: entry.title };
    if (targetDir || activeFolder) {
      const existingDisk =
        (targetDir
          ? await readMediaFromFolder(entry.itemId, targetDir, hints).catch(() => null)
          : null) ||
        (activeFolder && activeFolder !== targetDir
          ? await readMediaFromFolder(entry.itemId, activeFolder, hints).catch(() => null)
          : null);
      if (existingDisk?.blob) {
        const resolvedPl = this.callbacks.resolvePlaylistObj?.(entry?.playlistId) || null;
        const folderInfo = getPlaylistFolderDisplayInfo(
          resolvedPl || (entry?.playlistName ? { id: entry.playlistId, name: entry.playlistName } : null)
        );
        entry.status = 'done';
        entry.error = null;
        entry.progress = {
          phase: 'Bound from Folder',
          pct: 100,
          speed: null,
          eta: null,
          receivedBytes: existingDisk.sizeBytes,
          totalBytes: existingDisk.sizeBytes,
        };
        this._persistQueue();
        this.callbacks.onItemComplete?.(
          entry,
          {
            sourceType: 'local',
            localBlobId: existingDisk.id,
            storageBackend: 'folder',
            storageSource: 'folder',
            savedToFolder: true,
            fileName: existingDisk.fileName,
            folderFileName: existingDisk.fileName,
            subFolder: folderInfo.pathLabel,
            isOfflineReady: true,
            mimeType: existingDisk.mimeType,
            sizeBytes: existingDisk.sizeBytes,
            hasSubtitles: (existingDisk.subtitles?.length || 0) > 0,
            downloadError: null,
            updatedAt: Date.now(),
          },
          { autoPlay: entry.autoPlayOnComplete, alreadyExisted: true }
        );
        this._emit();
        return true;
      }
    } else if (
      !hasConfiguredDeviceFolder(entry?.playlistId) &&
      entry.localBlobId &&
      (await hasMediaFile(entry.localBlobId).catch(() => false))
    ) {
      entry.status = 'done';
      entry.error = null;
      this._persistQueue();
      this.callbacks.onItemComplete?.(
        entry,
        {
          sourceType: 'local',
          isOfflineReady: true,
          downloadError: null,
          updatedAt: Date.now(),
        },
        { autoPlay: entry.autoPlayOnComplete, alreadyExisted: true }
      );
      this._emit();
      return true;
    }
    return false;
  }

  _pauseForFolderReconnect(reasonMsg = null) {
    if (this.disconnectedPause) return 0;
    let pausedCount = 0;
    for (const entry of this.queue) {
      if (!entry || entry.status === 'done') continue;
      pausedCount += 1;
      if (entry._abort) entry._abort.abort();
      if (entry.status !== 'error') {
        entry.status = 'paused';
      }
      entry.progress = {
        phase: 'Reconnect Device Folder (1-Tap Allow) to save...',
        pct: entry.progress?.pct || 0,
        speed: null,
        eta: null,
        receivedBytes: 0,
        totalBytes: 0,
      };
    }
    this.paused = true;
    this.disconnectedPause = true;
    this.stopLanes = true;
    this.awaitingReconnect = false;
    this._persistQueue();
    this._flushResumeWaiters();

    const msg =
      reasonMsg ||
      `Reconnect your Device Study Folder (1-Tap Allow) so ${pausedCount} queued item${
        pausedCount === 1 ? ' saves' : 's save'
      } directly to disk.`;
    this.callbacks.onFolderReconnectRequired?.({
      count: pausedCount,
      message: msg,
    });
    return pausedCount;
  }

  _clearSignalWatch() {
    if (this._signalPollTimer) {
      clearInterval(this._signalPollTimer);
      this._signalPollTimer = null;
    }
    if (this._onlineListener && typeof window !== 'undefined') {
      window.removeEventListener('online', this._onlineListener);
      this._onlineListener = null;
    }
    this.waitingForSignal = false;
  }

  _startSignalWatch() {
    if (this._signalPollTimer || typeof window === 'undefined') return;
    this.waitingForSignal = true;

    const tryReconnect = async () => {
      if (!this.waitingForSignal || this.clearAllRequested || this.getPendingCount() === 0) {
        this._clearSignalWatch();
        return;
      }
      if (this.running) return;
      const cfg = this.callbacks.getSidecarConfig?.() || {};
      const probe = await checkSidecarHealth(cfg.sidecarUrl, cfg.sidecarApiKey, 5000).catch(
        () => ({ ok: false })
      );
      if (probe?.ok && this.waitingForSignal && !this.running) {
        this._clearSignalWatch();
        this.callbacks.onToast?.('Signal restored — resuming download queue...', 'success');
        this.resumeQueue();
      }
    };

    this._onlineListener = () => {
      tryReconnect();
    };
    window.addEventListener('online', this._onlineListener);
    this._signalPollTimer = setInterval(tryReconnect, 15_000);
  }

  _handleSidecarDisconnect(entry, err) {
    if (this.disconnectedPause) return;
    if (entry && entry.status !== 'error') entry.status = 'paused';
    entry && (entry.retryable = true);
    const savedCount = this._pauseAllUnfinishedForDisconnect(err?.message || null);
    const isSignalLoss =
      Boolean(err?.code === 'NETWORK_INTERRUPTED') ||
      (typeof navigator !== 'undefined' && !navigator.onLine) ||
      /failed to fetch|network|connection dropped|timed out|abort/i.test(String(err?.message || ''));

    if (isSignalLoss && !err?.isDraining) {
      this._startSignalWatch();
      this._emit();
      this.callbacks.onToast?.(
        `Signal lost — waiting to reconnect (${savedCount} item${
          savedCount === 1 ? '' : 's'
        } preserved)...`,
        'info'
      );
      return;
    }

    const message = err?.isDraining
      ? `Home Sidecar is restarting for maintenance — saved ${savedCount} item${
          savedCount === 1 ? '' : 's'
        } to your download queue. Will prompt to resume when it's back.`
      : `Sidecar offline — saved ${savedCount} item${
          savedCount === 1 ? '' : 's'
        } to your download queue. Will prompt to resume when back online.`;
    this.callbacks.onSidecarDisconnected?.({
      count: savedCount,
      status: err?.isDraining ? 'draining' : 'offline',
      reason: err?.isDraining ? 'draining' : 'mid_download_disconnect',
      message,
    });
  }

  async _runLoop({
    silentPreflight = false,
    silentStartToast = false,
    newlyAddedCount = 0,
  } = {}) {
    if (this.running) return;
    this.lane1Active = true; // hold the "running" flag during pre-flight
    this.paused = false;
    this.stopLanes = false;
    this.disconnectedPause = false;
    this.clearAllRequested = false;
    this.pauseRunnerRequested = false;
    this.sessionProcessed = 0;
    this._emit();

    const cfg = this.callbacks.getSidecarConfig?.() || {};
    const sidecarUrl = cfg.sidecarUrl;
    const sidecarApiKey = cfg.sidecarApiKey;

    // Step 0: If a Device Folder is configured, NEVER silently dump downloads into IndexedDB —
    // require 1-Tap Reconnect first if browser folder permission is currently 'prompt'/'denied'.
    const firstPending = this.queue.find((e) => e && isUnfinishedStatus(e.status));
    if (
      firstPending &&
      hasConfiguredDeviceFolder(firstPending.playlistId) &&
      needsDeviceFolderReconnect(firstPending.playlistId)
    ) {
      this._pauseForFolderReconnect();
      this.lane1Active = false;
      this.lane2Active = false;
      this._emit();
      return;
    }

    // Step 1: Pre-flight health check (3.5s timeout for Tailscale DERP wakeup)
    const health = await checkSidecarHealth(sidecarUrl, sidecarApiKey, 3500);
    if (!health.ok) {
      const savedCount = this._pauseAllUnfinishedForDisconnect();
      this.lane1Active = false;
      this.lane2Active = false;
      this._emit();

      if (!silentPreflight) {
        const msg =
          health.status === 'unconfigured'
            ? `Configure Home Sidecar URL & API key in Settings — saved ${savedCount} item${
                savedCount === 1 ? '' : 's'
              } to your download queue.`
            : health.status === 'unauthorized'
            ? `Sidecar rejected API key — saved ${savedCount} item${
                savedCount === 1 ? '' : 's'
              } to your download queue. Check Settings to resume.`
            : health.status === 'draining'
            ? `Home Sidecar is restarting for maintenance — saved ${savedCount} item${
                savedCount === 1 ? '' : 's'
              } to your download queue. Will prompt to resume when it's back.`
            : `Sidecar offline — saved ${savedCount} item${
                savedCount === 1 ? '' : 's'
              } to your download queue. Will prompt to resume when back online.`;
        this.callbacks.onSidecarDisconnected?.({
          count: savedCount,
          status: health.status,
          reason: 'preflight_offline',
          message: msg,
        });
      }
      return;
    }

    // Sidecar is confirmed online!
    this.awaitingReconnect = false;
    this.callbacks.onSidecarConnected?.();

    if (!silentStartToast && newlyAddedCount > 0) {
      const first = this.queue.find((e) => e.status === 'queued');
      if (newlyAddedCount === 1 && first) {
        this.callbacks.onToast?.(
          `Starting ${first.format.toUpperCase()}${
            first.format === 'mp4'
              ? ` (${first.quality === 'max' ? 'Max HD' : first.quality})`
              : ''
          } download via Home Sidecar...`,
          'info'
        );
      } else {
        this.callbacks.onToast?.(
          `Downloading ${this.getPendingCount()} queued lectures via Home Sidecar...`,
          'info'
        );
      }
    }

    this.lane2Active = true;
    try {
      await Promise.all([this._fetcherLane(), this._saverLane()]);
    } finally {
      const totalDone = this.queue.filter((e) => e.status === 'done').length;
      const totalErr = this.queue.filter((e) => e.status === 'error').length;
      const wasClearedAll = this.clearAllRequested;
      const pausedDueToDisconnect = this.disconnectedPause;

      this.lane1Active = false;
      this.lane2Active = false;
      this._flushResumeWaiters();

      // Keep any unfinished ('paused', 'queued', 'error', 'staged') items intact; prune only 'done' items!
      this.queue = this.queue.filter((e) => e && e.status !== 'done');
      const hasQueuedLeft = this.queue.some((e) => e.status === 'queued');
      if (this.queue.length === 0) {
        this.paused = false;
        this.awaitingReconnect = false;
      } else if (
        !pausedDueToDisconnect &&
        !wasClearedAll &&
        hasQueuedLeft &&
        this._autoRestarts < 3
      ) {
        // Items were enqueued in the tiny lane-shutdown window -> immediately start a fresh run
        this._autoRestarts += 1;
        this._persistQueue();
        this._emit();
        setTimeout(() => {
          this._runLoop({ silentPreflight: true, silentStartToast: true });
        }, 0);
        return;
      } else {
        this.paused = true;
      }
      this._persistQueue();
      this._emit();

      if (!pausedDueToDisconnect) {
        this.callbacks.onBatchFinished?.({
          completed: totalDone,
          failed: totalErr,
          remaining: this.queue.length,
          cancelled: wasClearedAll,
        });
      }
    }
  }

  /**
   * Lane 1 — Sidecar Fetcher (Producer): runs yt-dlp on the Home Sidecar one video at a time, then marks the
   * item 'staged' and moves on (after pacing cooldown) while Lane 2 pulls the finished file to the device.
   */
  async _fetcherLane() {
    try {
      while (!this.clearAllRequested && !this.stopLanes) {
        if (this.paused) {
          await this._waitIfPaused(null);
          continue;
        }

        const entry = this.queue.find((e) => e.status === 'queued');
        if (!entry) {
          // Linger only while Lane 2 still has staged files (new items may be enqueued meanwhile)
          if (this._countStagedForDevice() > 0) {
            await this._sleepMs(500);
            continue;
          }
          break;
        }

        // Back-pressure: at most MAX_STAGED_AHEAD finished files waiting for the device
        const stagedNow = this._countStagedForDevice();
        if (stagedNow >= MAX_STAGED_AHEAD) {
          entry.progress = {
            phase: `Waiting for device to catch up (${stagedNow} staged)...`,
            pct: 0,
            speed: null,
            eta: null,
            receivedBytes: 0,
            totalBytes: 0,
          };
          this._emit();
          await this._sleepMs(1000);
          continue;
        }

        entry._abort = new AbortController();
        const signal = entry._abort.signal;

        if (entry._cancelledSingle) {
          this.queue = this.queue.filter((e) => e !== entry);
          this._persistQueue();
          this._emit();
          continue;
        }

        // Already in linked Device Folder or IndexedDB? Bind instantly without hitting YouTube
        if (await this._bindIfAlreadyOffline(entry)) {
          continue;
        }

        // IndexedDB storage cap (only when falling back to IndexedDB without a linked Device Folder)
        if (!getActiveFolderHandle() && typeof this.callbacks.checkStorageCap === 'function') {
          const capCheck = await this.callbacks.checkStorageCap();
          if (!capCheck?.ok) {
            for (const q of this.queue) {
              if (q.status === 'queued') q.status = 'paused';
            }
            this._persistQueue();
            this.callbacks.onStorageCapReached?.(
              capCheck?.message ||
                'Storage cap reached — paused remaining items in your queue (link a Device Folder or free space to resume).'
            );
            break;
          }
        }

        const liveCfg = this.callbacks.getSidecarConfig?.() || {};

        let itemSucceeded = false;
        let wasCacheHit = false;
        let retry429Count = 0;

        while (!this.clearAllRequested && !this.stopLanes && !signal.aborted) {
          entry.status = 'downloading';
          entry.error = null;
          entry.progress = {
            phase: entry.force ? 'Force re-downloading (fresh merge)...' : 'Checking Sidecar library...',
            pct: 0,
            speed: null,
            eta: null,
            receivedBytes: 0,
            totalBytes: 0,
          };
          this._persistQueue();
          this._emit();

          try {
            const job = await waitForSidecarJob({
              baseUrl: liveCfg.sidecarUrl,
              apiKey: liveCfg.sidecarApiKey,
              adminKey: liveCfg.sidecarAdminKey || '',
              url: entry.url,
              title: entry.title || '',
              format: entry.format,
              quality: entry.quality,
              force: Boolean(entry.force),
              signal,
              onProgress: (prog) => {
                if (entry.status !== 'downloading') return;
                entry.progress = {
                  phase: prog?.phase || 'Downloading...',
                  pct: prog?.pct ?? (prog?.percent != null ? Math.round(prog.percent) : null),
                  speed: prog?.speed || null,
                  eta: prog?.eta || null,
                  receivedBytes: 0,
                  totalBytes: prog?.totalBytes || 0,
                };
                this._emit();
              },
            });

            if (this.clearAllRequested || this.stopLanes || signal.aborted) {
              cancelSidecarJob({
                baseUrl: liveCfg.sidecarUrl,
                apiKey: liveCfg.sidecarApiKey,
                jobId: job.jobId,
              });
              break;
            }

            // Lane 1 done: file is cached/staged on the PC. Hand off to Lane 2 and move on.
            wasCacheHit = Boolean(job.cacheHit);
            entry.status = 'staged';
            entry.jobId = job.jobId;
            entry.stagedInfo = {
              fileSize: job.readyFileSize || 0,
              resolution: job.readyResolution || null,
              title: job.readyTitle || entry.title || null,
              cacheHit: wasCacheHit,
              subtitleCount: Array.isArray(job.readySubtitleMeta) ? job.readySubtitleMeta.length : 0,
            };
            entry.progress = {
              phase: wasCacheHit
                ? 'Ready on PC (Cache Hit) • Queued for Device'
                : 'Ready on PC • Queued for Device',
              pct: null,
              speed: null,
              eta: null,
              receivedBytes: 0,
              totalBytes: job.readyFileSize || 0,
            };
            this.sessionProcessed += 1;
            itemSucceeded = true;
            this._persistQueue();
            this._emit();
            break;
          } catch (err) {
            if (this.disconnectedPause || this.stopLanes) break;
            if (
              this.clearAllRequested ||
              entry._cancelledSingle ||
              signal.aborted ||
              err?.name === 'AbortError'
            ) {
              break;
            }

            // PC staging buffer full -> wait for Lane 2 to free space (never an error)
            if (err?.isStagingFull) {
              entry.status = 'queued';
              entry.progress = {
                phase: 'Waiting for PC staging buffer to free up...',
                pct: 0,
                speed: null,
                eta: null,
                receivedBytes: 0,
                totalBytes: 0,
              };
              this._emit();
              await this._sleepMs(5000, signal);
              if (entry.status === 'queued') break; // re-pick from the outer loop (re-checks everything)
              continue;
            }

            const is429 =
              Boolean(err?.isRateLimit429) ||
              err?.code === 'YOUTUBE_RATE_LIMIT' ||
              /429|too many requests|rate.?limit|not a bot/i.test(String(err?.message || ''));

            if (is429) {
              retry429Count += 1;
              const cooldownSec =
                Number(err?.retryAfterSec) > 0 ? Number(err.retryAfterSec) : 600;
              const finishedBackoff = await this._runCountdown({
                totalSeconds: cooldownSec,
                signal,
                onTick: (secLeft) => {
                  entry.status = 'rate_limited';
                  const formatted = formatCooldownSeconds(secLeft);
                  entry.progress = {
                    phase: `YouTube rate limit hit — cooling down for ${formatted}...`,
                    pct: Math.round(((cooldownSec - secLeft) / cooldownSec) * 100),
                    speed: null,
                    eta: null,
                    receivedBytes: 0,
                    totalBytes: 0,
                  };
                  this._emit();
                },
              });
              if (!finishedBackoff) break;
              continue;
            }

            // Sidecar disconnected/draining OR HTTP 4xx/5xx server error?
            // NEVER mislabel HTTP 4xx/5xx responses as "Sidecar was offline"!
            let sidecarDropped = Boolean(err?.isSidecarDisconnect);
            if (!sidecarDropped && !err?.isSidecarHttpError) {
              const probe = await checkSidecarHealth(
                liveCfg.sidecarUrl,
                liveCfg.sidecarApiKey,
                3000
              );
              if (!probe.ok) sidecarDropped = true;
            }

            if (sidecarDropped) {
              reportClientOpLog({
                baseUrl: liveCfg.sidecarUrl,
                apiKey: liveCfg.sidecarApiKey,
                videoId: entry.videoId || entry.itemId,
                stage: 'CLIENT_NET_DROP',
                details: err?.message || 'sidecar_disconnected',
              });
              this._handleSidecarDisconnect(entry, err);
              break;
            }

            if (err?.isSidecarHttpError) {
              reportClientOpLog({
                baseUrl: liveCfg.sidecarUrl,
                apiKey: liveCfg.sidecarApiKey,
                videoId: entry.videoId || entry.itemId,
                stage: 'CLIENT_SAVE_ERR',
                details: `http=${err.httpStatus || 0} | msg="${String(err.message || '').slice(0, 140)}"`,
              });
            }

            // Sidecar still online -> only this item fails; persist with retry flag and continue
            this.sessionProcessed += 1;
            entry.status = 'error';
            entry.retryable = true;
            entry.error = err?.message || 'Sidecar extraction failed';
            entry.progress = {
              phase: 'Failed — tap Resume to retry',
              pct: 0,
              speed: null,
              eta: null,
              receivedBytes: 0,
              totalBytes: 0,
            };
            this._persistQueue();
            this.callbacks.onItemError?.(entry, entry.error);
            this._emit();
            break;
          }
        }

        entry._abort = null;

        if (entry._cancelledSingle) {
          this._discardSidecarJob(entry);
          this.queue = this.queue.filter((e) => e !== entry);
          this._persistQueue();
          this._emit();
          continue;
        }

        if (this.clearAllRequested || this.stopLanes) break;

        // Randomized Overnight (2m/3m/5m) or Normal (40s) pacing cooldown ONLY when YouTube was actually contacted (!wasCacheHit)
        // Non-admin users are strictly mandated to Overnight (2–5m) pacing!
        // Sidecar Cache HITs bypass the cooldown completely (0s delay) for all users.
        const nextQueued = this.queue.find((e) => e.status === 'queued');
        if (nextQueued && !wasCacheHit && (itemSucceeded || entry.status === 'error')) {
          const isAdminUser =
            typeof this.callbacks.isAdmin === 'function' ? Boolean(this.callbacks.isAdmin()) : false;
          const pacingMode = isAdminUser
            ? this.callbacks.getPacingMode?.() || loadDownloadPacing()
            : 'overnight';
          const cooldownSec = pickCooldownSeconds(pacingMode);
          const cooldownAbort = new AbortController();
          nextQueued._abort = cooldownAbort;
          nextQueued._skipCooldown = false;

          nextQueued.status = 'cooldown';
          const finishedCooldown = await this._runCountdown({
            totalSeconds: cooldownSec,
            signal: cooldownAbort.signal,
            onTick: (secLeft) => {
              nextQueued.status = 'cooldown';
              const formatted = formatCooldownSeconds(secLeft);
              nextQueued.progress = {
                phase:
                  pacingMode === 'overnight'
                    ? `Overnight cooldown: next download in ${formatted}...`
                    : `Next download in ${formatted}...`,
                pct: Math.round(((cooldownSec - secLeft) / cooldownSec) * 100),
                speed: null,
                eta: null,
                receivedBytes: 0,
                totalBytes: 0,
              };
              this._emit();
            },
          });
          const wasSkipped = Boolean(nextQueued._skipCooldown);
          nextQueued._abort = null;
          nextQueued._skipCooldown = false;

          if (nextQueued._cancelledSingle) {
            this.queue = this.queue.filter((e) => e !== nextQueued);
            this._persistQueue();
            this._emit();
            continue;
          }

          if (!finishedCooldown && !wasSkipped && (this.clearAllRequested || this.stopLanes)) break;
          if (nextQueued.status === 'cooldown') {
            nextQueued.status = 'queued';
          }
        }
      }
    } catch (laneErr) {
      console.error('[Queue] Fetcher lane crashed:', laneErr);
    } finally {
      this.lane1Active = false;
    }
  }

  /**
   * Lane 2 — Device Saver (Consumer): independently streams each staged file from the Sidecar straight to
   * the linked Device Folder (atomic .part -> final) or verified IndexedDB, then acknowledges the PC copy.
   */
  async _saverLane() {
    try {
      while (!this.clearAllRequested && !this.stopLanes) {
        if (this.paused) {
          await this._waitIfPaused(null);
          continue;
        }

        const entry = this.queue.find((e) => e.status === 'staged');
        if (!entry) {
          if (this.lane1Active) {
            await this._sleepMs(500);
            continue;
          }
          break;
        }

        if (!entry.jobId) {
          // Nothing to pull from the sidecar -> fetch again via Lane 1
          entry.status = 'queued';
          this._persistQueue();
          this._emit();
          continue;
        }

        await this._saveStagedEntry(entry);
      }
    } catch (laneErr) {
      console.error('[Queue] Saver lane crashed:', laneErr);
    } finally {
      this.lane2Active = false;
    }
  }

  async _saveStagedEntry(entry) {
    const cfg = this.callbacks.getSidecarConfig?.() || {};
    const baseUrl = cfg.sidecarUrl;
    const apiKey = cfg.sidecarApiKey;
    const ext = entry.format === 'mp3' ? 'mp3' : 'mp4';

    entry._abort = new AbortController();
    const signal = entry._abort.signal;
    entry.status = 'saving';
    entry.error = null;
    entry.progress = {
      phase: 'Saving to device...',
      pct: 0,
      speed: null,
      eta: null,
      receivedBytes: 0,
      totalBytes: entry.stagedInfo?.fileSize || 0,
    };
    this._persistQueue();
    this._emit();

    let attempt = 0;
    const folderIsConfigured = hasConfiguredDeviceFolder(entry?.playlistId);

    while (true) {
      attempt += 1;
      try {
        // Hard Rule (Part 2): Never silently fall back to IndexedDB when a Device Folder is configured!
        const targetDir = folderIsConfigured
          ? await this._resolveTargetDirForEntry(entry, { create: true })
          : null;
        if (folderIsConfigured && !targetDir) {
          const folderErr = new Error(
            'Reconnect your Device Study Folder (1-Tap Allow) to save downloads directly to disk.'
          );
          folderErr.isFolderWriteError = true;
          folderErr.needsReconnect = true;
          throw folderErr;
        }

        let subtitles = [];
        if (ext === 'mp4' && (entry.stagedInfo?.subtitleCount || 0) > 0) {
          subtitles = await fetchStagedSubtitles({ baseUrl, apiKey, jobId: entry.jobId, signal });
        }

        const opened = await openStagedDownload({
          baseUrl,
          apiKey,
          jobId: entry.jobId,
          format: ext,
          signal,
        });
        const expectedBytes = opened.totalBytes || entry.stagedInfo?.fileSize || 0;
        const resolvedTitle = opened.title || entry.stagedInfo?.title || entry.title || null;
        const resolvedResolution = opened.resolution || entry.stagedInfo?.resolution || null;

        const onProg = ({ bytesWritten, totalBytes, pct, finalizing = false }) => {
          const resolvedTotal = totalBytes || expectedBytes;
          const isFinalizing =
            Boolean(finalizing) || (resolvedTotal > 0 && bytesWritten >= resolvedTotal);
          entry.progress = {
            phase: isFinalizing ? 'Finalizing on disk...' : 'Saving to device...',
            pct: isFinalizing ? 100 : pct,
            finalizing: isFinalizing,
            speed: null,
            eta: null,
            receivedBytes: bytesWritten,
            totalBytes: resolvedTotal,
          };
          this._emit();
        };

        let blobId;
        let storageBackend;
        let savedFileName;
        let savedSubFolder = null;
        let sizeBytes;
        let mimeType;
        let info;

        if (folderIsConfigured && targetDir) {
          const resolvedPl = this.callbacks.resolvePlaylistObj?.(entry?.playlistId) || null;
          const folderInfo = getPlaylistFolderDisplayInfo(
            resolvedPl ||
              (entry?.playlistName ? { id: entry.playlistId, name: entry.playlistName } : null)
          );
          // Zero-RAM atomic direct-to-disk streaming using the exact sanitized YouTube video title!
          const saveStartTs = Date.now();
          reportClientOpLog({
            baseUrl,
            apiKey,
            videoId: entry.videoId || entry.itemId,
            stage: 'CLIENT_SAVE_START',
            details: `bytes=${expectedBytes} | cache=${opened.cacheStatus || 'UNKNOWN'}`,
          });
          const saved = await saveStreamToFolder(
            entry.itemId,
            ext,
            opened.res,
            expectedBytes,
            onProg,
            {
              signal,
              subtitles,
              mimeType: opened.mimeType,
              title: resolvedTitle || entry.title || '',
              subFolder: folderInfo.pathLabel,
            },
            targetDir
          );
          const saveElapsedSec = ((Date.now() - saveStartTs) / 1000).toFixed(1);
          reportClientOpLog({
            baseUrl,
            apiKey,
            videoId: entry.videoId || entry.itemId,
            stage: 'CLIENT_SAVE_OK',
            details: `${saveElapsedSec}s | ${(saved.sizeBytes / (1024 * 1024)).toFixed(1)} MB | file="${saved.fileName}"`,
          });
          blobId = saved.localBlobId;
          storageBackend = 'folder';
          savedFileName = saved.fileName;
          savedSubFolder = saved.subFolder || folderInfo.pathLabel;
          sizeBytes = saved.sizeBytes;
          mimeType = saved.mimeType;
          info = await extractMediaInfo(saved.file, 5).catch(() => ({}));
        } else {
          // IndexedDB storage ONLY when no Device Folder is configured (e.g. Safari/Firefox or unlinked)
          const chunks = [];
          let received = 0;
          const reader = opened.res.body?.getReader?.();
          if (reader) {
            while (true) {
              let chunk;
              try {
                chunk = await reader.read();
              } catch (readErr) {
                if (signal.aborted || readErr?.name === 'AbortError') {
                  const abortErr = new Error('Save cancelled');
                  abortErr.name = 'AbortError';
                  throw abortErr;
                }
                const netErr = new Error('Connection dropped while saving file from Home Sidecar.');
                netErr.isSidecarDisconnect = true;
                throw netErr;
              }
              if (chunk.done) break;
              if (chunk.value) {
                chunks.push(chunk.value);
                received += chunk.value.byteLength;
                onProg({
                  bytesWritten: received,
                  totalBytes: expectedBytes,
                  pct:
                    expectedBytes > 0
                      ? Math.min(100, Math.round((received / expectedBytes) * 100))
                      : null,
                });
              }
            }
          } else {
            chunks.push(await opened.res.blob());
          }
          const blob = new Blob(chunks, { type: opened.mimeType });
          if (blob.size <= 0 || (expectedBytes > 0 && blob.size !== expectedBytes)) {
            const integrityErr = new Error(
              `Incomplete download (${blob.size} of ${expectedBytes} bytes). Discarded.`
            );
            integrityErr.isIntegrityError = true;
            throw integrityErr;
          }

          const safeBase = sanitizeFilename(
            resolvedTitle || entry.title || '',
            `StudyMedia Lecture ${entry.itemId}`
          );
          const fileName = `${safeBase}.${ext}`;
          savedFileName = fileName;
          const fileLike = new File([blob], fileName, { type: opened.mimeType });
          info = await extractMediaInfo(fileLike, 5).catch(() => ({}));

          blobId = `local-upgrade:${entry.itemId}:${Date.now()}`;
          storageBackend = 'idb';
          if (entry.localBlobId && !String(entry.localBlobId).startsWith('folder:')) {
            await deleteMediaFile(entry.localBlobId).catch(() => {});
          }
          await saveMediaFile({
            id: blobId,
            fileName,
            mimeType: opened.mimeType,
            sizeBytes: blob.size,
            blob,
            expectedBytes,
            thumbnailDataUrl: entry.thumbnail || info?.thumbnailDataUrl || null,
            duration: info?.duration > 0 ? info.duration : entry.duration || 0,
            subtitles,
          });
          sizeBytes = blob.size;
          mimeType = opened.mimeType;
        }

        // Atomic write succeeded -> release Sidecar job slot (SSD cache copy stays on PC!)
        await ackStagedJob({ baseUrl, apiKey, jobId: entry.jobId });
        entry.jobId = null;
        entry.stagedInfo = null;

        entry.status = 'done';
        entry.error = null;
        entry.progress = {
          phase: 'Saved',
          pct: 100,
          speed: null,
          eta: null,
          receivedBytes: sizeBytes,
          totalBytes: sizeBytes,
        };
        this._persistQueue();

        const hasPlaceholderTitle =
          !entry.title || /^Lecture \(|^Loading /i.test(String(entry.title).trim());

        this.callbacks.onItemComplete?.(
          entry,
          {
            sourceType: 'local',
            localBlobId: blobId,
            storageBackend,
            storageSource: storageBackend === 'folder' ? 'folder' : 'idb',
            savedToFolder: storageBackend === 'folder',
            fileName: savedFileName,
            folderFileName: storageBackend === 'folder' ? savedFileName : null,
            subFolder: savedSubFolder,
            isOfflineReady: true,
            ...(resolvedTitle && hasPlaceholderTitle ? { title: resolvedTitle } : {}),
            mimeType,
            sizeBytes,
            resolution: resolvedResolution || info?.resolution || null,
            thumbnail: entry.thumbnail || info?.thumbnailDataUrl || null,
            duration: info?.duration > 0 ? info.duration : entry.duration || 0,
            hasSubtitles: subtitles.length > 0,
            downloadError: null,
            updatedAt: Date.now(),
          },
          {
            autoPlay: entry.autoPlayOnComplete,
            storageBackend,
            captionsCount: subtitles.length,
          }
        );
        entry._abort = null;
        this._emit();
        return;
      } catch (err) {
        if (this.disconnectedPause) {
          entry._abort = null;
          return;
        }
        if (entry._cancelledSingle) {
          this._discardSidecarJob(entry);
          this.queue = this.queue.filter((e) => e !== entry);
          entry._abort = null;
          this._persistQueue();
          this._emit();
          return;
        }
        if (this.clearAllRequested || signal.aborted || err?.name === 'AbortError') {
          entry._abort = null;
          return;
        }

        // Staged file vanished (sidecar restart / TTL) -> re-fetch via Lane 1 (nothing is lost)
        if (err?.isStagedGone) {
          entry.status = 'queued';
          entry.jobId = null;
          entry.stagedInfo = null;
          entry.progress = {
            phase: 'Re-queued (staged file expired)',
            pct: 0,
            speed: null,
            eta: null,
            receivedBytes: 0,
            totalBytes: 0,
          };
          entry._abort = null;
          this._persistQueue();
          this._emit();
          return;
        }

        if (err?.isSidecarDisconnect) {
          entry._abort = null;
          this._handleSidecarDisconnect(entry, err);
          return;
        }

        // Hard Rule (Part 2): When a Device Folder is configured, NEVER dump into IndexedDB —
        // pause non-destructively and prompt the user to reconnect their folder!
        if (err?.isFolderWriteError) {
          entry._abort = null;
          this._pauseForFolderReconnect(
            err?.needsReconnect
              ? null
              : `${err.message || 'Device Folder write failed'} — reconnect folder to resume saving to disk.`
          );
          return;
        }

        // Truncated/corrupted transfer (bad byte count) -> discard partial and retry from the staged file
        if (err?.isIntegrityError && attempt < MAX_SAVE_ATTEMPTS) {
          entry.progress = { ...entry.progress, phase: `Verifying failed — retrying (${attempt}/${MAX_SAVE_ATTEMPTS})...`, pct: 0 };
          this._emit();
          continue;
        }

        // Hard failure for this item only
        entry.status = 'error';
        entry.retryable = true;
        entry.error = err?.message || 'Could not save file to device';
        entry.progress = {
          phase: 'Failed — tap Resume to retry',
          pct: 0,
          speed: null,
          eta: null,
          receivedBytes: 0,
          totalBytes: 0,
        };
        this._discardSidecarJob(entry);
        entry._abort = null;
        this._persistQueue();
        this.callbacks.onItemError?.(entry, entry.error);
        this._emit();
        return;
      }
    }
  }
}

export { UnifiedSidecarQueue as SequentialPlaylistDownloader };