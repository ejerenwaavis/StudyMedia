import { checkSidecarHealth, extractViaSidecar } from './sidecarClient.js';
import { getExternalUrl } from './sourceDetector.js';
import {
  saveMediaFile,
  hasMediaFile,
  extractMediaInfo,
  deleteMediaFile,
} from '../storage/mediaDB.js';
import {
  getActiveFolderHandle,
  readMediaFromFolder,
  saveMediaToFolder,
} from '../storage/folderStorage.js';

export const DOWNLOAD_QUEUE_STORAGE_KEY = 'studymedia_download_queue';

const COOLDOWN_MIN_SEC = 15;
const COOLDOWN_MAX_SEC = 35;
const BACKOFF_429_SEC = 120;
const MAX_429_RETRIES_PER_ITEM = 2;

function randomCooldownSeconds() {
  return (
    Math.floor(Math.random() * (COOLDOWN_MAX_SEC - COOLDOWN_MIN_SEC + 1)) + COOLDOWN_MIN_SEC
  );
}

function isUnfinishedStatus(status) {
  return (
    status === 'queued' ||
    status === 'downloading' ||
    status === 'cooldown' ||
    status === 'backoff' ||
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
      if (!item || !item.itemId || !item.url || item.status === 'done') continue;
      if (seen.has(item.itemId)) continue;
      seen.add(item.itemId);

      // Reset any interrupted 'downloading' / 'queued' / 'cooldown' / 'backoff' item to 'paused' on reload
      const normalizedStatus = item.status === 'error' ? 'error' : 'paused';
      restored.push({
        itemId: String(item.itemId),
        playlistId: String(item.playlistId || 'default'),
        url: String(item.url),
        title: String(item.title || `Lecture (${item.itemId})`),
        thumbnail: item.thumbnail || null,
        duration: Number(item.duration) || 0,
        localBlobId: item.localBlobId || null,
        format: item.format === 'mp3' ? 'mp3' : 'mp4',
        quality: item.quality || 'max',
        autoPlayOnComplete: false,
        status: normalizedStatus,
        retryable: true,
        error: item.error || null,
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
    this.running = false;
    this.paused = this.queue.length > 0;
    this.awaitingReconnect = this.queue.length > 0;
    this.clearAllRequested = false;
    this.pauseRunnerRequested = false;
    this.currentItemAbort = null;
    this.currentEntryId = null;
    this._resumeResolver = null;
    this.callbacks = {};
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

  _persistQueue() {
    if (typeof localStorage === 'undefined') return;
    try {
      const unfinished = this.queue.filter((e) => e && isUnfinishedStatus(e.status));
      if (unfinished.length === 0) {
        localStorage.removeItem(DOWNLOAD_QUEUE_STORAGE_KEY);
        return;
      }
      const serializable = unfinished.map((e) => ({
        itemId: e.itemId,
        playlistId: e.playlistId || 'default',
        url: e.url,
        title: e.title,
        thumbnail: e.thumbnail || null,
        duration: e.duration || 0,
        localBlobId: e.localBlobId || null,
        format: e.format === 'mp3' ? 'mp3' : 'mp4',
        quality: e.quality || 'max',
        status:
          e.status === 'downloading' || e.status === 'cooldown' || e.status === 'backoff'
            ? 'paused'
            : e.status,
        error: e.error || null,
        retryable: true,
      }));
      localStorage.setItem(DOWNLOAD_QUEUE_STORAGE_KEY, JSON.stringify(serializable));
    } catch {
      // Ignore storage quota issues
    }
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
    return this.queue.map((entry) => {
      const unfinished = isUnfinishedStatus(entry.status);
      if (unfinished) pos += 1;
      return {
        ...entry,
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
    const current =
      snapshot.find(
        (e) =>
          e.status === 'downloading' ||
          e.status === 'cooldown' ||
          e.status === 'backoff'
      ) ||
      unfinished[0] ||
      null;

    let summary = null;
    if (this.running && current) {
      summary = {
        isRunning: true,
        isPaused: this.paused,
        awaitingReconnect: false,
        pendingCount: unfinished.length,
        playlistId: current.playlistId || null,
        status: this.paused ? 'paused' : current.status,
        currentIndex: Math.min(total, completed + 1),
        total: Math.max(1, total),
        completed,
        failed,
        queuedCount: snapshot.filter((e) => e.status === 'queued').length,
        activeItemId: current.itemId,
        activeItemTitle: current.title,
        itemPct: current.progress?.pct ?? null,
        receivedBytes: current.progress?.receivedBytes || 0,
        totalBytes: current.progress?.totalBytes || 0,
        phase: current.progress?.phase || 'Downloading...',
        speed: current.progress?.speed || null,
        eta: current.progress?.eta || null,
        format: current.format,
      };
    } else if (!this.running && unfinished.length > 0) {
      summary = {
        isRunning: false,
        isPaused: true,
        awaitingReconnect: Boolean(this.awaitingReconnect),
        pendingCount: unfinished.length,
        playlistId: current?.playlistId || null,
        status: 'paused',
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
    if (this._resumeResolver) {
      const resolve = this._resumeResolver;
      this._resumeResolver = null;
      resolve();
    }
    this._persistQueue();
    this._emit();
  }

  /**
   * Flip all paused/error items back to 'queued' and start sequential downloading immediately.
   */
  resumeQueue({ silentPreflight = false } = {}) {
    // Drop already-finished items, flip paused/error items back to 'queued'
    this.queue = this.queue
      .filter((e) => e && e.status !== 'done')
      .map((e) => ({
        ...e,
        status: isUnfinishedStatus(e.status) ? 'queued' : e.status,
        error: null,
        _cancelledSingle: false,
        progress: {
          phase: 'Queued',
          pct: 0,
          speed: null,
          eta: null,
          receivedBytes: 0,
          totalBytes: 0,
        },
      }));

    if (this.queue.length === 0) {
      this._persistQueue();
      this._emit();
      return { started: false, pendingCount: 0 };
    }

    this.paused = false;
    this.awaitingReconnect = false;
    this.clearAllRequested = false;
    this.pauseRunnerRequested = false;
    this._persistQueue();
    this._emit();

    if (this.running) {
      if (this._resumeResolver) {
        const resolve = this._resumeResolver;
        this._resumeResolver = null;
        resolve();
      }
      return { started: true, pendingCount: this.getPendingCount() };
    }

    this._runLoop({ silentPreflight });
    return { started: true, pendingCount: this.getPendingCount() };
  }

  /**
   * Remove/cancel a single item from the queue by itemId (works for queued, paused, error, and active items).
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
      target.status === 'error'
    ) {
      this.queue = this.queue.filter((e) => e !== target);
      if (this.getPendingCount() === 0) {
        this.awaitingReconnect = false;
        this.paused = false;
      }
      this._persistQueue();
      this._emit();
      return;
    }

    // Active item -> mark cancelled and abort ONLY the current item's AbortController
    target._cancelledSingle = true;
    if (this.currentItemAbort) {
      this.currentItemAbort.abort();
    }
  }

  /**
   * Explicitly clear/empty the entire saved download queue (only triggered when user chooses Clear Queue).
   */
  clearQueue() {
    this.clearAllRequested = true;
    this.paused = false;
    this.awaitingReconnect = false;
    this.queue = [];
    this._persistQueue();
    if (this._resumeResolver) {
      const resolve = this._resumeResolver;
      this._resumeResolver = null;
      resolve();
    }
    if (this.currentItemAbort) {
      this.currentItemAbort.abort();
    }
    this._emit();
  }

  cancelAll() {
    this.clearQueue();
  }

  cancel() {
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
      format = 'mp4',
      quality = 'max',
      autoPlayOnComplete = false,
      silentPreflight = false,
      silentToast = false,
    } = {}
  ) {
    const rawList = Array.isArray(itemsInput) ? itemsInput : [itemsInput];
    const cleanFormat = format === 'mp3' ? 'mp3' : 'mp4';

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
      if (item.isOfflineReady) continue;

      const existing = this.queue.find(
        (e) => e.itemId === itemId && isUnfinishedStatus(e.status)
      );
      if (existing) {
        // If it was paused or errored, refresh its format/quality and ready it to run
        if (existing.status === 'paused' || existing.status === 'error') {
          existing.format = cleanFormat;
          existing.quality = quality;
          existing.status = 'queued';
          existing.error = null;
          existing.progress = {
            phase: 'Queued',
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
      if (!url || item.sourceType !== 'youtube') continue;

      const entry = {
        itemId,
        playlistId: playlistId || item.playlistId || 'default',
        url,
        title: item.title || `Lecture (${itemId})`,
        thumbnail: item.thumbnail || null,
        duration: item.duration || 0,
        localBlobId: item.localBlobId || null,
        format: cleanFormat,
        quality,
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
          e.status = 'queued';
          e.progress = {
            phase: 'Queued',
            pct: 0,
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
    this.awaitingReconnect = pausedCount > 0;
    this._persistQueue();
    return pausedCount;
  }

  async _waitIfPaused(signal) {
    while (this.paused && !signal.aborted && !this.clearAllRequested) {
      await new Promise((resolve) => {
        this._resumeResolver = resolve;
      });
    }
  }

  async _sleepOneSecond(signal) {
    if (signal.aborted || this.clearAllRequested) return;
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
      if (signal.aborted || this.clearAllRequested) return false;
      onTick?.(remaining);
      await this._sleepOneSecond(signal);
      if (signal.aborted || this.clearAllRequested) return false;
    }
    return !signal.aborted && !this.clearAllRequested;
  }

  async _runLoop({
    silentPreflight = false,
    silentStartToast = false,
    newlyAddedCount = 0,
  } = {}) {
    if (this.running) return;
    this.running = true;
    this.paused = false;
    this.clearAllRequested = false;
    this.pauseRunnerRequested = false;
    this._emit();

    const cfg = this.callbacks.getSidecarConfig?.() || {};
    const sidecarUrl = cfg.sidecarUrl;
    const sidecarApiKey = cfg.sidecarApiKey;

    // Step 1: Pre-flight health check (3.5s timeout for Tailscale DERP wakeup)
    const health = await checkSidecarHealth(sidecarUrl, sidecarApiKey, 3500);
    if (!health.ok) {
      const savedCount = this._pauseAllUnfinishedForDisconnect();
      this.running = false;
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

    let processedCount = 0;
    let pausedDueToDisconnect = false;

    try {
      while (!this.clearAllRequested && !pausedDueToDisconnect) {
        const entry = this.queue.find((e) => e.status === 'queued');
        if (!entry) break;

        this.currentItemAbort = new AbortController();
        const { signal } = this.currentItemAbort;
        this.currentEntryId = entry.itemId;

        await this._waitIfPaused(signal);
        if (this.clearAllRequested) break;
        if (entry._cancelledSingle || signal.aborted) {
          this.queue = this.queue.filter((e) => e !== entry);
          this._persistQueue();
          this._emit();
          continue;
        }

        // Check if file already exists in linked Device Folder or IndexedDB before hitting YouTube
        const activeFolder = getActiveFolderHandle();
        if (activeFolder) {
          const existingDisk = await readMediaFromFolder(entry.itemId, activeFolder).catch(
            () => null
          );
          if (existingDisk?.blob) {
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
            continue;
          }
        } else if (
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
          continue;
        }

        // Check IndexedDB storage cap (only when falling back to IndexedDB without a linked Device Folder)
        if (!getActiveFolderHandle() && typeof this.callbacks.checkStorageCap === 'function') {
          const capCheck = await this.callbacks.checkStorageCap();
          if (!capCheck?.ok) {
            // Pause remaining items non-destructively instead of discarding them!
            for (const q of this.queue) {
              if (q.status === 'queued') q.status = 'paused';
            }
            this.paused = true;
            this._persistQueue();
            this.callbacks.onStorageCapReached?.(
              capCheck?.message ||
                'Storage cap reached — paused remaining items in your queue (link a Device Folder or free space to resume).'
            );
            break;
          }
        }

        const liveCfg = this.callbacks.getSidecarConfig?.() || cfg;
        const primarySubLang = this.callbacks.getPrimarySubLang?.() || 'en';
        const isBulkSession =
          processedCount > 0 || this.queue.filter((e) => e.status === 'queued').length > 1;

        let itemSucceeded = false;
        let retry429Count = 0;

        while (!this.clearAllRequested && !signal.aborted) {
          entry.status = 'downloading';
          entry.error = null;
          entry.progress = {
            phase: 'Starting yt-dlp...',
            pct: 0,
            speed: null,
            eta: null,
            receivedBytes: 0,
            totalBytes: 0,
          };
          this._persistQueue();
          this._emit();

          try {
            const result = await extractViaSidecar({
              baseUrl: liveCfg.sidecarUrl || sidecarUrl,
              apiKey: liveCfg.sidecarApiKey || sidecarApiKey,
              url: entry.url,
              format: entry.format,
              quality: entry.quality,
              primarySubLangOnly: isBulkSession,
              primarySubLang,
              signal,
              onProgress: (prog) => {
                entry.status = 'downloading';
                entry.progress = {
                  phase: prog?.phase || 'Downloading...',
                  pct: prog?.pct ?? (prog?.percent != null ? Math.round(prog.percent) : null),
                  speed: prog?.speed || null,
                  eta: prog?.eta || null,
                  receivedBytes: prog?.receivedBytes || 0,
                  totalBytes: prog?.totalBytes || 0,
                };
                this._emit();
              },
            });

            if (signal.aborted || this.clearAllRequested) break;

            entry.progress = {
              phase: 'Saving to device...',
              pct: 100,
              speed: null,
              eta: null,
              receivedBytes: result.sizeBytes,
              totalBytes: result.sizeBytes,
            };
            this._emit();

            const fileLike = new File([result.blob], result.fileName, { type: result.mimeType });
            const info = await extractMediaInfo(fileLike, 5);

            let blobId = `local-upgrade:${entry.itemId}:${Date.now()}`;
            let storageBackend = 'idb';

            // Save directly to linked Device Folder ({videoId}.{mp4|mp3} + .vtt) if linked & writable
            if (getActiveFolderHandle()) {
              try {
                const savedFolder = await saveMediaToFolder(entry.itemId, {
                  blob: result.blob,
                  mimeType: result.mimeType,
                  ext: entry.format === 'mp3' ? 'mp3' : 'mp4',
                  subtitles: result.subtitles || [],
                });
                blobId = savedFolder.localBlobId;
                storageBackend = 'folder';
              } catch {
                storageBackend = 'idb';
              }
            }

            if (storageBackend === 'idb') {
              if (entry.localBlobId && !String(entry.localBlobId).startsWith('folder:')) {
                await deleteMediaFile(entry.localBlobId).catch(() => {});
              }

              await saveMediaFile({
                id: blobId,
                fileName: result.fileName,
                mimeType: result.mimeType,
                sizeBytes: result.sizeBytes,
                blob: result.blob,
                thumbnailDataUrl: entry.thumbnail || info.thumbnailDataUrl || null,
                duration: info.duration > 0 ? info.duration : entry.duration || 0,
                subtitles: result.subtitles || [],
              });
            }

            processedCount += 1;
            itemSucceeded = true;
            entry.status = 'done';
            entry.error = null;
            entry.progress = {
              phase: 'Saved',
              pct: 100,
              speed: null,
              eta: null,
              receivedBytes: result.sizeBytes,
              totalBytes: result.sizeBytes,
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
                isOfflineReady: true,
                ...(result.title && hasPlaceholderTitle ? { title: result.title } : {}),
                mimeType: result.mimeType,
                sizeBytes: result.sizeBytes,
                resolution: result.resolution || info.resolution || null,
                thumbnail: entry.thumbnail || info.thumbnailDataUrl || null,
                duration: info.duration > 0 ? info.duration : entry.duration || 0,
                hasSubtitles: (result.subtitles?.length || 0) > 0,
                downloadError: null,
                updatedAt: Date.now(),
              },
              {
                autoPlay: entry.autoPlayOnComplete,
                storageBackend,
                captionsCount: result.subtitles?.length || 0,
              }
            );
            this._emit();
            break;
          } catch (err) {
            if (
              this.clearAllRequested ||
              entry._cancelledSingle ||
              signal.aborted ||
              err?.name === 'AbortError'
            ) {
              break;
            }

            const is429 =
              Boolean(err?.isRateLimit429) ||
              /429|too many requests|rate.?limit/i.test(String(err?.message || ''));

            if (is429 && retry429Count < MAX_429_RETRIES_PER_ITEM) {
              retry429Count += 1;
              const finishedBackoff = await this._runCountdown({
                totalSeconds: BACKOFF_429_SEC,
                signal,
                onTick: (secLeft) => {
                  entry.status = 'backoff';
                  entry.progress = {
                    phase: `YouTube 429 rate-limit backoff — retrying in ${secLeft}s`,
                    pct: Math.round(((BACKOFF_429_SEC - secLeft) / BACKOFF_429_SEC) * 100),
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

            // Determine whether Sidecar disconnected/dropped OR if only this single YouTube video failed
            let sidecarDropped = Boolean(err?.isSidecarDisconnect);
            if (!sidecarDropped) {
              const probe = await checkSidecarHealth(
                liveCfg.sidecarUrl || sidecarUrl,
                liveCfg.sidecarApiKey || sidecarApiKey,
                3000
              );
              if (!probe.ok) sidecarDropped = true;
            }

            if (sidecarDropped) {
              // Non-destructive disconnect pause: keep current + ALL remaining items saved!
              entry.status = 'paused';
              entry.retryable = true;
              const savedCount = this._pauseAllUnfinishedForDisconnect(err?.message || null);
              pausedDueToDisconnect = true;
              this.callbacks.onSidecarDisconnected?.({
                count: savedCount,
                status: 'offline',
                reason: 'mid_download_disconnect',
                message: `Sidecar offline — saved ${savedCount} item${
                  savedCount === 1 ? '' : 's'
                } to your download queue. Will prompt to resume when back online.`,
              });
              break;
            }

            // Sidecar is still online -> mark only this item as 'error' (persisted with retry flag) and continue queue
            processedCount += 1;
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

        if (entry._cancelledSingle) {
          this.queue = this.queue.filter((e) => e !== entry);
          this._persistQueue();
          this._emit();
          continue;
        }

        if (this.clearAllRequested || pausedDueToDisconnect) break;

        // Randomized 15–35s pacing cooldown ONLY when another queued item is waiting next
        const nextQueued = this.queue.find((e) => e.status === 'queued');
        if (nextQueued && (itemSucceeded || entry.status === 'error')) {
          const cooldownSec = randomCooldownSeconds();
          const cooldownAbort = new AbortController();
          this.currentItemAbort = cooldownAbort;
          this.currentEntryId = nextQueued.itemId;

          nextQueued.status = 'cooldown';
          const finishedCooldown = await this._runCountdown({
            totalSeconds: cooldownSec,
            signal: cooldownAbort.signal,
            onTick: (secLeft) => {
              nextQueued.status = 'cooldown';
              nextQueued.progress = {
                phase: `Pacing cooldown (${secLeft}s until start)...`,
                pct: Math.round(((cooldownSec - secLeft) / cooldownSec) * 100),
                speed: null,
                eta: null,
                receivedBytes: 0,
                totalBytes: 0,
              };
              this._emit();
            },
          });

          if (nextQueued._cancelledSingle) {
            this.queue = this.queue.filter((e) => e !== nextQueued);
            this._persistQueue();
            this._emit();
            continue;
          }

          if (!finishedCooldown && this.clearAllRequested) break;
          if (nextQueued.status === 'cooldown') {
            nextQueued.status = 'queued';
          }
        }
      }
    } finally {
      const totalDone = this.queue.filter((e) => e.status === 'done').length;
      const totalErr = this.queue.filter((e) => e.status === 'error').length;
      const wasClearedAll = this.clearAllRequested;

      this.running = false;
      this.currentItemAbort = null;
      this.currentEntryId = null;
      this._resumeResolver = null;

      // Keep any unfinished ('paused', 'queued', 'error') items intact; prune only 'done' items!
      this.queue = this.queue.filter((e) => e && e.status !== 'done');
      if (this.queue.length === 0) {
        this.paused = false;
        this.awaitingReconnect = false;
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
}

export { UnifiedSidecarQueue as SequentialPlaylistDownloader };
