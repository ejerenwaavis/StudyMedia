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
  toSafeFileStem,
} from '../storage/folderStorage.js';

const COOLDOWN_MIN_SEC = 15;
const COOLDOWN_MAX_SEC = 35;
const BACKOFF_429_SEC = 120;
const MAX_429_RETRIES_PER_ITEM = 2;

function randomCooldownSeconds() {
  return (
    Math.floor(Math.random() * (COOLDOWN_MAX_SEC - COOLDOWN_MIN_SEC + 1)) + COOLDOWN_MIN_SEC
  );
}

function isActiveEntryStatus(status) {
  return (
    status === 'queued' ||
    status === 'downloading' ||
    status === 'cooldown' ||
    status === 'backoff'
  );
}

/**
 * Unified Automatic Sequential Sidecar Download Queue.
 * - Single source of truth for ALL sidecar downloads (single-click "Sidecar", "Download Selected",
 *   "Download Playlist Offline", and auto-sync downloads).
 * - Clicking "Sidecar" while another lecture is downloading NEVER interrupts or throws "Sidecar is busy";
 *   it appends to the sequential queue, assigns a live position (#2, #3...), and starts automatically.
 * - Supports per-item cancellation ('X' on any queued or active row), global Pause/Resume, Cancel All,
 *   randomized 15–35s multi-item pacing cooldowns, 120s YouTube 429 auto-backoff, and direct Device Folder writes.
 */
export class UnifiedSidecarQueue {
  constructor() {
    this.queue = [];
    this.running = false;
    this.paused = false;
    this.cancelAllRequested = false;
    this.currentItemAbort = null;
    this.currentEntryId = null;
    this._resumeResolver = null;
    this.callbacks = {};
  }

  configure(callbacks = {}) {
    this.callbacks = { ...this.callbacks, ...callbacks };
  }

  getSnapshot() {
    // Compute 1-based queue position across all active + queued entries
    let pos = 0;
    return this.queue.map((entry) => {
      const active = isActiveEntryStatus(entry.status);
      if (active) pos += 1;
      return {
        ...entry,
        position: active ? pos : null,
        progress: entry.progress ? { ...entry.progress } : null,
      };
    });
  }

  _emit() {
    const snapshot = this.getSnapshot();
    const total = this.queue.length;
    const completed = this.queue.filter((e) => e.status === 'done').length;
    const failed = this.queue.filter((e) => e.status === 'error').length;
    const activeOrQueued = snapshot.filter((e) => isActiveEntryStatus(e.status));
    const current =
      snapshot.find(
        (e) =>
          e.status === 'downloading' ||
          e.status === 'cooldown' ||
          e.status === 'backoff'
      ) || activeOrQueued[0] || null;

    const summary =
      this.running && current
        ? {
            playlistId: current.playlistId || null,
            status: this.paused ? 'paused' : current.status,
            currentIndex: Math.min(total, completed + failed + 1),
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
          }
        : null;

    this.callbacks.onQueueChange?.(snapshot, summary);
  }

  isRunning() {
    return this.running;
  }

  isPaused() {
    return this.paused;
  }

  pause() {
    if (!this.running) return;
    this.paused = true;
    this._emit();
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    if (this._resumeResolver) {
      const resolve = this._resumeResolver;
      this._resumeResolver = null;
      resolve();
    }
    this._emit();
  }

  /**
   * Remove/cancel a single item from the queue by itemId (works for both 'queued' and active 'downloading' items).
   */
  removeItem(itemId) {
    if (!itemId) return;
    const target = this.queue.find(
      (e) => e.itemId === itemId && isActiveEntryStatus(e.status)
    );
    if (!target) return;

    if (target.status === 'queued') {
      this.queue = this.queue.filter((e) => e !== target);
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
   * Cancel all active and queued downloads (already completed files remain safely saved offline).
   */
  cancelAll() {
    this.cancelAllRequested = true;
    this.paused = false;
    this.queue = this.queue.filter((e) => e.status === 'done' || e.status === 'error');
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

  // Alias for backward compatibility
  cancel() {
    this.cancelAll();
  }

  /**
   * Enqueue one or multiple YouTube items into the unified sequential Sidecar queue.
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

    // Reset finished session list when starting a fresh run
    if (!this.running) {
      this.queue = [];
      this.cancelAllRequested = false;
    }

    let alreadyQueuedEntry = null;
    const addedEntries = [];

    for (const item of rawList) {
      if (!item) continue;
      const itemId = item.id || item.videoId;
      if (!itemId || String(itemId).startsWith('playlist:')) continue;
      if (item.isOfflineReady) continue;

      const existing = this.queue.find(
        (e) => e.itemId === itemId && isActiveEntryStatus(e.status)
      );
      if (existing) {
        alreadyQueuedEntry = existing;
        continue;
      }

      const url = getExternalUrl(item);
      if (!url || item.sourceType !== 'youtube') continue;

      // Clear any previous failed entry for the same itemId before re-queueing
      this.queue = this.queue.filter((e) => e.itemId !== itemId);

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

    if (addedEntries.length === 0) {
      if (alreadyQueuedEntry && rawList.length === 1 && !silentToast) {
        const snap = this.getSnapshot().find((e) => e.itemId === alreadyQueuedEntry.itemId);
        const pos = snap?.position || 1;
        this.callbacks.onToast?.(
          pos === 1
            ? `"${alreadyQueuedEntry.title}" is currently downloading.`
            : `Already in download queue (#${pos})`,
          'info'
        );
        return { started: this.running, added: 0, alreadyQueued: true, position: pos };
      }
      return { started: this.running, added: 0, reason: 'nothing_to_download' };
    }

    this._emit();

    // If worker is ALREADY running, never interrupt it — just notify the user of the queue position!
    if (this.running) {
      const snapshot = this.getSnapshot();
      const firstAddedSnap = snapshot.find((e) => e.itemId === addedEntries[0].itemId);
      const pos = firstAddedSnap?.position || snapshot.filter((e) => isActiveEntryStatus(e.status)).length;

      if (!silentToast) {
        if (addedEntries.length === 1) {
          this.callbacks.onToast?.(`Added to download queue (#${pos})`, 'info');
        } else {
          this.callbacks.onToast?.(
            `Added ${addedEntries.length} lectures to download queue`,
            'info'
          );
        }
      }
      return { started: true, added: addedEntries.length, position: pos };
    }

    // Worker was idle -> kick off sequential queue loop (non-blocking to caller if desired, or return run promise)
    if (!silentToast) {
      if (addedEntries.length === 1) {
        this.callbacks.onToast?.(
          `Starting ${cleanFormat.toUpperCase()}${
            cleanFormat === 'mp4' ? ` (${quality === 'max' ? 'Max HD' : quality})` : ''
          } download via Home Sidecar...`,
          'info'
        );
      } else {
        this.callbacks.onToast?.(
          `Queued ${addedEntries.length} lectures for sequential offline download`,
          'info'
        );
      }
    }

    this._runLoop({ silentPreflight });
    return { started: true, added: addedEntries.length, position: 1 };
  }

  async _waitIfPaused(signal) {
    while (this.paused && !signal.aborted && !this.cancelAllRequested) {
      await new Promise((resolve) => {
        this._resumeResolver = resolve;
      });
    }
  }

  async _sleepOneSecond(signal) {
    if (signal.aborted || this.cancelAllRequested) return;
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

  async _runCountdown({ totalSeconds, signal, stopIfQueueEmpty = false, onTick }) {
    for (let remaining = totalSeconds; remaining > 0; remaining--) {
      await this._waitIfPaused(signal);
      if (signal.aborted || this.cancelAllRequested) return false;
      if (stopIfQueueEmpty && !this.queue.some((e) => e.status === 'queued')) {
        return true;
      }
      onTick?.(remaining);
      await this._sleepOneSecond(signal);
      if (signal.aborted || this.cancelAllRequested) return false;
    }
    return !signal.aborted && !this.cancelAllRequested;
  }

  async _runLoop({ silentPreflight = false } = {}) {
    if (this.running) return;
    this.running = true;
    this.paused = false;
    this.cancelAllRequested = false;

    const cfg = this.callbacks.getSidecarConfig?.() || {};
    const sidecarUrl = cfg.sidecarUrl;
    const sidecarApiKey = cfg.sidecarApiKey;

    // Step 1: Pre-flight health check (1.5s timeout)
    const health = await checkSidecarHealth(sidecarUrl, sidecarApiKey, 1500);
    if (!health.ok) {
      const msg =
        health.status === 'unauthorized'
          ? 'Home Sidecar rejected API key — check Settings'
          : 'Home Sidecar is offline — connect Tailscale or start your PC sidecar';
      this.queue = [];
      this.running = false;
      this._emit();
      if (!silentPreflight) {
        this.callbacks.onPreflightFailed?.(msg, health);
      }
      return;
    }

    let processedCount = 0;

    try {
      while (!this.cancelAllRequested) {
        const entry = this.queue.find((e) => e.status === 'queued');
        if (!entry) break;

        this.currentItemAbort = new AbortController();
        const { signal } = this.currentItemAbort;
        this.currentEntryId = entry.itemId;

        await this._waitIfPaused(signal);
        if (this.cancelAllRequested) break;
        if (entry._cancelledSingle || signal.aborted) {
          this.queue = this.queue.filter((e) => e !== entry);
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
            entry.progress = {
              phase: 'Bound from Folder',
              pct: 100,
              speed: null,
              eta: null,
              receivedBytes: existingDisk.sizeBytes,
              totalBytes: existingDisk.sizeBytes,
            };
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
            this.callbacks.onStorageCapReached?.(
              capCheck?.message || 'Storage cap reached — paused remaining downloads'
            );
            // Clear remaining queued items cleanly so UI isn't stuck
            this.queue = this.queue.filter((e) => e.status !== 'queued');
            this._emit();
            break;
          }
        }

        const liveCfg = this.callbacks.getSidecarConfig?.() || cfg;
        const primarySubLang = this.callbacks.getPrimarySubLang?.() || 'en';
        const isBulkSession =
          processedCount > 0 || this.queue.filter((e) => e.status === 'queued').length > 1;

        let itemSucceeded = false;
        let retry429Count = 0;

        while (!this.cancelAllRequested && !signal.aborted) {
          entry.status = 'downloading';
          entry.progress = {
            phase: 'Starting yt-dlp...',
            pct: 0,
            speed: null,
            eta: null,
            receivedBytes: 0,
            totalBytes: 0,
          };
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

            if (signal.aborted || this.cancelAllRequested) break;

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
            entry.progress = {
              phase: 'Saved',
              pct: 100,
              speed: null,
              eta: null,
              receivedBytes: result.sizeBytes,
              totalBytes: result.sizeBytes,
            };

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
            if (this.cancelAllRequested || entry._cancelledSingle || signal.aborted || err?.name === 'AbortError') {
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

            processedCount += 1;
            entry.status = 'error';
            entry.error = err?.message || 'Sidecar extraction failed';
            this.callbacks.onItemError?.(entry, entry.error);
            this._emit();
            break;
          }
        }

        if (entry._cancelledSingle) {
          this.queue = this.queue.filter((e) => e !== entry);
          this._emit();
          continue;
        }

        if (this.cancelAllRequested) break;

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
            stopIfQueueEmpty: false,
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
            this._emit();
            continue;
          }

          if (!finishedCooldown && this.cancelAllRequested) break;
          // Transition nextQueued back to 'queued' so the top of the while-loop picks it up cleanly
          if (nextQueued.status === 'cooldown') {
            nextQueued.status = 'queued';
          }
        }
      }
    } finally {
      const totalDone = this.queue.filter((e) => e.status === 'done').length;
      const totalErr = this.queue.filter((e) => e.status === 'error').length;
      const wasCancelledAll = this.cancelAllRequested;

      this.running = false;
      this.paused = false;
      this.currentItemAbort = null;
      this.currentEntryId = null;
      this._resumeResolver = null;
      this.queue = [];
      this._emit();

      this.callbacks.onBatchFinished?.({
        completed: totalDone,
        failed: totalErr,
        cancelled: wasCancelledAll,
      });
    }
  }
}

export { UnifiedSidecarQueue as SequentialPlaylistDownloader };
