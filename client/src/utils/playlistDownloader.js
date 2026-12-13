import { checkSidecarHealth, extractViaSidecar } from './sidecarClient.js';
import { getExternalUrl } from './sourceDetector.js';
import { saveMediaFile, hasMediaFile, extractMediaInfo, deleteMediaFile } from '../storage/mediaDB.js';
import {
  getActiveFolderHandle,
  scanFolderInventory,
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

/**
 * Client-orchestrated sequential offline playlist downloader.
 * - Skips (and auto-binds) items already present in the linked Device Folder or IndexedDB.
 * - Fetches only 1 primary subtitle language per video (`primarySubLangOnly: true`) during bulk runs.
 * - Adds a randomized 15–35s pacing cooldown between consecutive YouTube extractions.
 * - Automatically pauses for a visible 120s backoff countdown and retries on YouTube 429 rate limits.
 */
export class SequentialPlaylistDownloader {
  constructor() {
    this.abortController = null;
    this.paused = false;
    this.running = false;
    this._resumeResolver = null;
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
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    if (this._resumeResolver) {
      const resolve = this._resumeResolver;
      this._resumeResolver = null;
      resolve();
    }
  }

  cancel() {
    this.paused = false;
    if (this._resumeResolver) {
      const resolve = this._resumeResolver;
      this._resumeResolver = null;
      resolve();
    }
    if (this.abortController) {
      this.abortController.abort();
    }
  }

  async _waitIfPaused(signal) {
    while (this.paused && !signal.aborted) {
      await new Promise((resolve) => {
        this._resumeResolver = resolve;
      });
    }
  }

  async _sleepOneSecond(signal) {
    if (signal.aborted) return;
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
      if (signal.aborted) return false;
      onTick?.(remaining);
      await this._sleepOneSecond(signal);
      if (signal.aborted) return false;
    }
    return !signal.aborted;
  }

  /**
   * Run pre-flight sidecar health check and sequentially download eligible YouTube items.
   */
  async start({
    playlistId,
    items,
    format = 'mp4',
    quality = 'max',
    primarySubLang = 'en',
    sidecarUrl,
    sidecarApiKey,
    onlyItemIds = null,
    silentPreflight = false,
    checkStorageCap = null,
    onStorageCapReached = null,
    onPreflightFailed,
    onStateUpdate,
    onItemComplete,
    onItemError,
  }) {
    if (this.running) return { started: false, reason: 'already_running' };

    const filterSet = Array.isArray(onlyItemIds)
      ? new Set(onlyItemIds)
      : onlyItemIds instanceof Set
      ? onlyItemIds
      : null;

    // Pre-scan linked Device Folder & IndexedDB so already-downloaded items are auto-bound & skipped
    const activeFolder = getActiveFolderHandle();
    const folderInventory = activeFolder ? await scanFolderInventory(activeFolder) : new Map();

    const pendingItems = [];
    for (const item of items || []) {
      if (!item || String(item.id).startsWith('playlist:')) continue;
      if (filterSet && !filterSet.has(item.id)) continue;
      if (item.isOfflineReady) continue;
      if (item.sourceType !== 'youtube') continue;

      const stem = toSafeFileStem(item.id);
      const folderEntry = folderInventory.get(stem);
      if (folderEntry?.hasMedia) {
        onItemComplete?.(item, {
          sourceType: 'local',
          localBlobId: `folder:${stem}`,
          storageBackend: 'folder',
          isOfflineReady: true,
          mimeType: folderEntry.mimeType || 'video/mp4',
          sizeBytes: folderEntry.sizeBytes || null,
          hasSubtitles: folderEntry.subtitles.length > 0,
          downloadError: null,
        });
        continue;
      }

      if (item.localBlobId && (await hasMediaFile(item.localBlobId).catch(() => false))) {
        onItemComplete?.(item, {
          sourceType: 'local',
          isOfflineReady: true,
          downloadError: null,
        });
        continue;
      }

      pendingItems.push(item);
    }

    if (pendingItems.length === 0) {
      return { started: false, reason: 'nothing_to_download', completed: 0, failed: 0, total: 0 };
    }

    // Step 1: Pre-flight health check (strict 1.5s timeout)
    const health = await checkSidecarHealth(sidecarUrl, sidecarApiKey, 1500);
    if (!health.ok) {
      const msg =
        health.status === 'unauthorized'
          ? 'Home Sidecar rejected API key — check Settings'
          : 'Home Sidecar is offline — connect Tailscale or start your PC sidecar';
      if (!silentPreflight) {
        onPreflightFailed?.(msg, health);
      }
      return { started: false, reason: 'sidecar_offline', message: msg };
    }

    // Step 2: Optional initial storage cap check (only applies when falling back to IndexedDB)
    if (!getActiveFolderHandle() && typeof checkStorageCap === 'function') {
      const capCheck = await checkStorageCap();
      if (!capCheck?.ok) {
        const capMsg = capCheck?.message || 'Storage cap reached — skipped auto-download';
        onStorageCapReached?.(capMsg);
        return { started: false, reason: 'storage_cap_reached', message: capMsg };
      }
    }

    this.running = true;
    this.paused = false;
    this.abortController = new AbortController();
    const { signal } = this.abortController;

    const total = pendingItems.length;
    let completed = 0;
    let failed = 0;
    let stoppedForCap = false;
    let wasCancelled = false;

    try {
      for (let idx = 0; idx < pendingItems.length; idx++) {
        await this._waitIfPaused(signal);
        if (signal.aborted) break;

        // Re-check IndexedDB storage cap before each file (when not writing to a linked Device Folder)
        if (idx > 0 && !getActiveFolderHandle() && typeof checkStorageCap === 'function') {
          const capCheck = await checkStorageCap();
          if (!capCheck?.ok) {
            stoppedForCap = true;
            onStorageCapReached?.(
              capCheck?.message || 'Storage cap reached — paused further auto-downloads'
            );
            break;
          }
        }

        const item = pendingItems[idx];
        const url = getExternalUrl(item);

        if (!url) {
          failed += 1;
          onItemError?.(item, 'Missing valid YouTube URL');
          continue;
        }

        let itemSucceeded = false;
        let retry429Count = 0;

        while (!signal.aborted) {
          onStateUpdate?.({
            playlistId,
            status: this.paused ? 'paused' : 'downloading',
            currentIndex: idx + 1,
            total,
            completed,
            failed,
            activeItemId: item.id,
            activeItemTitle: item.title,
            itemPct: 0,
            phase: 'extracting',
            format,
          });

          try {
            const result = await extractViaSidecar({
              baseUrl: sidecarUrl,
              apiKey: sidecarApiKey,
              url,
              format,
              quality,
              primarySubLangOnly: true,
              primarySubLang,
              signal,
              onProgress: (prog) => {
                onStateUpdate?.({
                  playlistId,
                  status: this.paused ? 'paused' : 'downloading',
                  currentIndex: idx + 1,
                  total,
                  completed,
                  failed,
                  activeItemId: item.id,
                  activeItemTitle: item.title,
                  itemPct: prog?.pct ?? null,
                  receivedBytes: prog?.receivedBytes || 0,
                  phase: prog?.phase || 'Downloading...',
                  speed: prog?.speed || null,
                  eta: prog?.eta || null,
                  format,
                });
              },
            });

            if (signal.aborted) break;

            const fileLike = new File([result.blob], result.fileName, { type: result.mimeType });
            const info = await extractMediaInfo(fileLike, 5);

            let blobId = `local-upgrade:${item.id}:${Date.now()}`;
            let storageBackend = 'idb';

            // Prefer direct Device Folder storage ({videoId}.{mp4|mp3} + {videoId}.{lang}.vtt) when linked
            if (getActiveFolderHandle()) {
              try {
                const savedFolder = await saveMediaToFolder(item.id, {
                  blob: result.blob,
                  mimeType: result.mimeType,
                  ext: format === 'mp3' ? 'mp3' : 'mp4',
                  subtitles: result.subtitles || [],
                });
                blobId = savedFolder.localBlobId;
                storageBackend = 'folder';
              } catch {
                storageBackend = 'idb';
              }
            }

            if (storageBackend === 'idb') {
              if (item.localBlobId && !String(item.localBlobId).startsWith('folder:')) {
                await deleteMediaFile(item.localBlobId).catch(() => {});
              }

              await saveMediaFile({
                id: blobId,
                fileName: result.fileName,
                mimeType: result.mimeType,
                sizeBytes: result.sizeBytes,
                blob: result.blob,
                thumbnailDataUrl: item.thumbnail || info.thumbnailDataUrl || null,
                duration: info.duration > 0 ? info.duration : item.duration || 0,
                subtitles: result.subtitles || [],
              });
            }

            completed += 1;
            itemSucceeded = true;

            const hasPlaceholderTitle =
              !item.title || /^Lecture \(|^Loading /i.test(String(item.title).trim());

            onItemComplete?.(item, {
              sourceType: 'local',
              localBlobId: blobId,
              storageBackend,
              isOfflineReady: true,
              ...(result.title && hasPlaceholderTitle ? { title: result.title } : {}),
              mimeType: result.mimeType,
              sizeBytes: result.sizeBytes,
              resolution: result.resolution || info.resolution || null,
              thumbnail: item.thumbnail || info.thumbnailDataUrl || null,
              duration: info.duration > 0 ? info.duration : item.duration || 0,
              hasSubtitles: (result.subtitles?.length || 0) > 0,
              downloadError: null,
            });

            onStateUpdate?.({
              playlistId,
              status: this.paused ? 'paused' : 'downloading',
              currentIndex: idx + 1,
              total,
              completed,
              failed,
              activeItemId: item.id,
              activeItemTitle: item.title,
              itemPct: 100,
              phase: 'saved',
              format,
            });
            break;
          } catch (err) {
            if (signal.aborted || err?.name === 'AbortError') {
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
                  onStateUpdate?.({
                    playlistId,
                    status: this.paused ? 'paused' : 'backoff',
                    currentIndex: idx + 1,
                    total,
                    completed,
                    failed,
                    activeItemId: item.id,
                    activeItemTitle: item.title,
                    itemPct: Math.round(((BACKOFF_429_SEC - secLeft) / BACKOFF_429_SEC) * 100),
                    phase: `YouTube 429 rate-limit backoff — retrying in ${secLeft}s`,
                    speed: null,
                    eta: null,
                    format,
                  });
                },
              });
              if (!finishedBackoff) break;
              continue; // Retry this item automatically!
            }

            failed += 1;
            onItemError?.(item, err?.message || 'Sidecar extraction failed');
            break; // Continue sequentially to the next item without aborting the playlist
          }
        }

        if (signal.aborted) break;

        // Smart randomized cooldown (15–35s) between consecutive extractions so traffic looks natural
        if (idx < pendingItems.length - 1 && (itemSucceeded || failed > 0)) {
          const cooldownSec = randomCooldownSeconds();
          const nextItem = pendingItems[idx + 1];
          const finishedCooldown = await this._runCountdown({
            totalSeconds: cooldownSec,
            signal,
            onTick: (secLeft) => {
              onStateUpdate?.({
                playlistId,
                status: this.paused ? 'paused' : 'cooldown',
                currentIndex: idx + 1,
                total,
                completed,
                failed,
                activeItemId: nextItem?.id || item.id,
                activeItemTitle: nextItem?.title || item.title,
                itemPct: 100,
                phase: `Pacing cooldown (${secLeft}s until next lecture)...`,
                speed: null,
                eta: null,
                format,
              });
            },
          });
          if (!finishedCooldown) break;
        }
      }
    } finally {
      wasCancelled = signal.aborted;
      this.running = false;
      this.paused = false;
      this.abortController = null;
      this._resumeResolver = null;

      onStateUpdate?.(null);
    }

    return {
      started: true,
      cancelled: wasCancelled,
      stoppedForCap,
      completed,
      failed,
      total,
    };
  }
}
