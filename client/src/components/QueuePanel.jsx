import React, { useState, useRef, useEffect, useMemo } from 'react';
import {
  DndContext,
  closestCenter,
  PointerSensor,
  TouchSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  Trash2,
  Play,
  Pause,
  Clock,
  ListVideo,
  History,
  ChevronUp,
  ChevronDown,
  HardDrive,
  WifiOff,
  Copy,
  Check,
  Download,
  Upload,
  ExternalLink,
  Music,
  Film,
  Server,
  Loader2,
  FolderX,
  GripVertical,
  Plus,
  Pencil,
  X,
  AlertCircle,
  Square,
  CloudUpload,
  CloudDownload,
  Cloud,
  CloudOff,
  Users,
  LayoutList,
  Image as ImageIcon,
  RefreshCw,
  ArrowUpDown,
  Pin,
  FolderOpen,
  FolderCheck,
  CheckSquare,
  MoreHorizontal,
  MoreVertical,
} from 'lucide-react';
import { formatTime } from '../utils/youtube';
import { formatBytes } from '../storage/mediaDB';
import { sanitizePlaylistFolderName } from '../storage/folderStorage';
import { getExternalUrl, isAudioItem, TRUSTED_DOWNLOADERS } from '../utils/sourceDetector';
import {
  buildConverterUrl,
  DEFAULT_FALLBACK_CONVERTER_URL,
  VIDEO_QUALITY_OPTIONS,
} from '../utils/sidecarClient';

const VIEW_MODE_KEY = 'studymedia_queue_view_v1';

const SORT_OPTIONS = [
  { id: 'custom', label: 'Custom / Manual Order' },
  { id: 'newly_added', label: 'Newly Added' },
  { id: 'date_released', label: 'Date Released' },
  { id: 'oldest_first', label: 'Oldest First' },
  { id: 'title_az', label: 'Title (A–Z)' },
];

function formatRelativeSync(ts) {
  if (!ts) return 'Never synced';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
}

function loadSavedViewMode() {
  try {
    const val = localStorage.getItem(VIEW_MODE_KEY);
    return val === 'thumbnails' || val === 'details' ? val : 'details';
  } catch {
    return 'details';
  }
}

function SortableQueueCard({
  item,
  idx,
  totalCount,
  viewMode,
  isSortable,
  bulkMode = false,
  isSelected = false,
  onToggleSelect,
  isActive,
  isOnline,
  sidecarConfigured,
  r2Configured,
  r2Transfer,
  canManageCloudItem,
  isExpanded,
  isCopied,
  queueEntry = null,
  downloadError,
  onSelectVideo,
  onMoveQueueItem,
  onRemove,
  onDeleteLocalFile,
  onExportLocalFile,
  onForceRedownload,
  isAdmin = false,
  onTogglePinOffline,
  onUploadToR2,
  onSaveR2Offline,
  onDeleteFromR2,
  onCopyUrl,
  onToggleExpand,
  onOpenExternalConverter,
  onTriggerReplaceFile,
  onFetchViaSidecar,
  onCancelQueuedDownload,
  folderNeedsReconnect = false,
  onReconnectDeviceFolder,
  videoQuality = 'max',
  tab,
  reorderMode = false,
}) {
  const itemId = item.id || item.videoId;
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: itemId, disabled: !isSortable });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    zIndex: isDragging ? 30 : undefined,
  };

  const offlineLocked = !isOnline && !item.isOfflineReady;
  const externalUrl = getExternalUrl(item);
  const audioOnly = isAudioItem(item);
  const isDetailsView = viewMode === 'details';
  const isFolderStored =
    item.storageSource === 'folder' ||
    item.storageBackend === 'folder' ||
    item.savedToFolder === true ||
    String(item.localBlobId || '').startsWith('folder:');
  const pct =
    item.duration > 0
      ? Math.min(100, Math.round((item.lastPosition / item.duration) * 100))
      : 0;

  const isActivelyDownloading =
    queueEntry?.status === 'downloading' ||
    queueEntry?.status === 'saving' ||
    queueEntry?.status === 'cooldown' ||
    queueEntry?.status === 'backoff';
  const isStagedWaiting = queueEntry?.status === 'staged';
  const isQueuedWaiting = queueEntry?.status === 'queued';
  const isPausedWaiting = queueEntry?.status === 'paused';
  const isErrorRetryable = queueEntry?.status === 'error';
  const [itemMenuOpen, setItemMenuOpen] = useState(false);
  const itemMenuRef = useRef(null);
  const itemMenuTriggerRef = useRef(null);

  useEffect(() => {
    if (!itemMenuOpen) return undefined;
    const onPointerDown = (event) => {
      if (
        !itemMenuRef.current?.contains(event.target) &&
        !itemMenuTriggerRef.current?.contains(event.target)
      ) {
        setItemMenuOpen(false);
      }
    };
    const onKeyDown = (event) => {
      if (event.key === 'Escape') setItemMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [itemMenuOpen]);

  return (
    <div
      ref={setNodeRef}
      style={style}
      onClick={() => {
        if (bulkMode && onToggleSelect) {
          onToggleSelect(itemId);
        } else {
          onSelectVideo(item);
        }
      }}
      className={`group relative cursor-pointer rounded-xl border p-2.5 transition-colors ${
        isDragging
          ? 'border-amber-400 bg-obsidian-800 shadow-2xl ring-1 ring-amber-400/50'
          : bulkMode && isSelected
          ? 'border-emerald-500/80 bg-emerald-500/10 ring-1 ring-emerald-500/30'
          : isActive
          ? 'border-amber-500/80 bg-amber-500/10 shadow-[0_0_15px_rgba(245,158,11,0.12)]'
          : 'border-zinc-800/80 bg-obsidian-950/70 hover:border-zinc-700 hover:bg-obsidian-850'
      } ${offlineLocked && !isDragging && !bulkMode ? 'opacity-50' : ''}`}
    >
      <div className="flex items-start gap-2">
        {/* Bulk Select Checkbox */}
        {bulkMode && (
          <div
            onClick={(e) => {
              e.stopPropagation();
              onToggleSelect?.(itemId);
            }}
            className="mt-1 flex shrink-0 items-center justify-center"
          >
            <input
              type="checkbox"
              checked={isSelected}
              onChange={() => {}}
              aria-label={`Select ${item.title || itemId}`}
              className="h-4 w-4 cursor-pointer rounded accent-emerald-500"
            />
          </div>
        )}

        {/* Dedicated Touch-Safe Drag Handle (touchAction: none ONLY on the grip!) */}
        {reorderMode && isSortable && (
          <button
            type="button"
            {...attributes}
            {...listeners}
            onClick={(e) => e.stopPropagation()}
            style={{ touchAction: 'none' }}
            title="Drag to reorder"
            aria-label="Drag to reorder lecture"
            className="mt-0.5 flex h-8 w-5 shrink-0 cursor-grab items-center justify-center rounded-md text-zinc-600 transition hover:bg-obsidian-800 hover:text-zinc-300 active:cursor-grabbing active:text-amber-400"
          >
            <GripVertical className="h-3.5 w-3.5" />
          </button>
        )}

        {/* Details View: Compact Track Number / Play Badge */}
        {isDetailsView ? (
          <div
            className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg font-mono text-[11px] font-bold ${
              isActive
                ? 'bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/40'
                : 'bg-obsidian-800/90 text-zinc-400'
            }`}
          >
            {isActivelyDownloading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400" />
            ) : isActive ? (
              <Play className="h-3.5 w-3.5 fill-amber-400 text-amber-400" />
            ) : (
              String(idx + 1).padStart(2, '0')
            )}
          </div>
        ) : (
          /* Thumbnails View: Sleek 16:9 Thumbnail */
          <div className="relative flex h-12 w-20 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-obsidian-800">
            {item.thumbnail ? (
              <img
                src={item.thumbnail}
                alt={item.title}
                className="h-full w-full object-cover"
                loading="lazy"
              />
            ) : audioOnly ? (
              <Music className="h-4 w-4 text-amber-400/80" />
            ) : (
              <Film className="h-4 w-4 text-zinc-500" />
            )}

            {isActive && (
              <div className="absolute inset-0 flex items-center justify-center bg-black/45">
                <Play className="h-3.5 w-3.5 fill-amber-400 text-amber-400" />
              </div>
            )}

            {isActivelyDownloading && (
              <div className="absolute inset-0 flex items-center justify-center bg-black/65">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400" />
              </div>
            )}

            {item.lastPosition > 0 && (
              <span className="absolute bottom-0.5 right-0.5 rounded bg-black/80 px-1 py-0.5 font-mono text-[9px] font-medium text-zinc-200">
                {formatTime(item.lastPosition)}
              </span>
            )}
          </div>
        )}

        {/* Full-Width Readable Title & Metadata */}
        <div className="min-w-0 flex-1">
          <p
            title={item.title || `Lecture (${itemId})`}
            className={`line-clamp-2 break-words text-xs font-semibold leading-snug ${
              isActive ? 'text-amber-300' : 'text-zinc-100'
            }`}
          >
            {item.title || `Lecture (${itemId})`}
          </p>

          <div className="mt-1 flex flex-wrap items-center gap-1 text-[10px] text-zinc-500">
            {isFolderStored && folderNeedsReconnect ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onReconnectDeviceFolder?.();
                }}
                title="Saved in your Device Study Folder — tap to grant 1-Tap Allow access"
                className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 font-semibold text-amber-300 ring-1 ring-amber-500/35 hover:bg-amber-500/25"
              >
                <FolderOpen className="h-2.5 w-2.5" />
                Reconnect Folder
              </button>
            ) : (
              <span
                title={
                  item.isOfflineReady
                    ? isFolderStored
                      ? item.subFolder && item.fileName
                        ? `Saved in Device Folder: ${item.subFolder} / ${item.fileName}`
                        : 'Stored directly in your linked Device Study Folder'
                      : 'Stored offline in browser IndexedDB'
                    : 'Ready to download'
                }
                className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-semibold ${
                  item.isOfflineReady
                    ? 'bg-emerald-500/15 text-emerald-400'
                    : 'bg-zinc-800/80 text-zinc-400'
                }`}
              >
                {item.isOfflineReady ? (
                  <>
                    {isFolderStored ? (
                      <FolderCheck className="h-2.5 w-2.5" />
                    ) : (
                      <HardDrive className="h-2.5 w-2.5" />
                    )}
                    {isFolderStored ? 'Folder' : 'Offline'}
                    {item.sizeBytes ? ` • ${formatBytes(item.sizeBytes)}` : ''}
                    {item.resolution ? ` • ${item.resolution}` : ''}
                  </>
                ) : (
                  'Ready'
                )}
              </span>
            )}

            {item.r2Key && (
              <span className="inline-flex items-center gap-0.5 rounded bg-sky-500/15 px-1.5 py-0.5 font-semibold text-sky-300">
                <Cloud className="h-2.5 w-2.5" />
                Vault
              </span>
            )}

            {/* Staged / Queued / Paused / Error (#N) badge with one-tap Cancel 'X' */}
            {(isStagedWaiting || isQueuedWaiting || isPausedWaiting || isErrorRetryable) && (
              <span
                onClick={(e) => e.stopPropagation()}
                className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-bold ${
                  isErrorRetryable
                    ? 'border-red-500/40 bg-red-500/15 text-red-300'
                    : isStagedWaiting
                    ? queueEntry?.isPriorityNext || queueEntry?.stagedRank === 1
                      ? 'border-indigo-400/50 bg-indigo-500/15 text-indigo-300'
                      : 'border-zinc-600/60 bg-zinc-800/80 text-zinc-200'
                    : isPausedWaiting
                    ? 'border-sky-500/40 bg-sky-500/15 text-sky-300'
                    : 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                }`}
              >
                {isErrorRetryable
                  ? `Retry (#${queueEntry.position || 1})`
                  : isStagedWaiting
                  ? queueEntry?.isPriorityNext || queueEntry?.stagedRank === 1
                    ? 'Ready on PC • Priority #1'
                    : 'Ready on PC • Queued for Device'
                  : isPausedWaiting
                  ? `Paused (#${queueEntry.position || 1})`
                  : `Queued (#${queueEntry.position || 2})`}
                {onCancelQueuedDownload && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onCancelQueuedDownload(itemId);
                    }}
                    title="Remove from download queue"
                    className="ml-0.5 rounded p-0.5 opacity-85 hover:bg-black/30 hover:text-white hover:opacity-100"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                )}
              </span>
            )}

            {offlineLocked && (
              <span className="inline-flex items-center gap-0.5 rounded bg-zinc-800 px-1.5 py-0.5 font-medium text-zinc-400">
                <WifiOff className="h-2.5 w-2.5" />
                Requires Internet
              </span>
            )}

            {!item.isOfflineReady && item.sourceType === 'vimeo' && (
              <span className="rounded bg-sky-500/15 px-1.5 py-0.5 font-medium text-sky-400">
                Vimeo
              </span>
            )}
            {!item.isOfflineReady && item.sourceType === 'direct' && (
              <span className="rounded bg-purple-500/15 px-1.5 py-0.5 font-medium text-purple-300">
                Direct
              </span>
            )}
          </div>
        </div>

        {!bulkMode && (
          <div ref={itemMenuTriggerRef} className="relative flex shrink-0 items-center gap-0.5">
            {!item.isOfflineReady && (
              <button
                type="button"
                disabled={isActivelyDownloading || isQueuedWaiting || isStagedWaiting || isPausedWaiting}
                onClick={(event) => {
                  event.stopPropagation();
                  if (sidecarConfigured && item.sourceType === 'youtube') {
                    onFetchViaSidecar?.(item, 'mp4', videoQuality);
                  } else {
                    onOpenExternalConverter(event, item);
                  }
                }}
                title={sidecarConfigured ? 'Download with Sidecar' : 'Open External Downloader'}
                aria-label={sidecarConfigured ? 'Download with Sidecar' : 'External Download'}
                className="rounded-md p-1.5 text-emerald-400 hover:bg-emerald-500/15 disabled:opacity-40"
              >
                {isActivelyDownloading ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : sidecarConfigured ? (
                  <Server className="h-4 w-4" />
                ) : (
                  <Download className="h-4 w-4" />
                )}
              </button>
            )}
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                setItemMenuOpen((open) => !open);
              }}
              title="More item actions"
              aria-label="More item actions"
              aria-expanded={itemMenuOpen}
              className="rounded-md p-1.5 text-zinc-400 hover:bg-obsidian-800 hover:text-white"
            >
              <MoreVertical className="h-4 w-4" />
            </button>
          </div>
        )}
      </div>

      {/* Live Inline Progress Bar for Actively Downloading Item */}
      {isActivelyDownloading && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="mt-2 space-y-1 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1.5"
        >
          <div className="flex items-center justify-between gap-2 text-[10px] font-semibold text-emerald-300">
            <span className="flex min-w-0 items-center gap-1.5">
              <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
              <span className="truncate">
                {queueEntry.progress?.phase || 'Downloading...'}
                {queueEntry.progress?.pct != null ? ` ${queueEntry.progress.pct}%` : ''}
                {queueEntry.progress?.speed ? ` • ${queueEntry.progress.speed}` : ''}
              </span>
            </span>
            {onCancelQueuedDownload && (
              <button
                type="button"
                onClick={() => onCancelQueuedDownload(itemId)}
                title="Cancel this download"
                className="shrink-0 rounded p-0.5 text-zinc-400 hover:bg-red-500/20 hover:text-red-300"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-obsidian-900">
            <div
              className="h-full rounded-full bg-emerald-400 transition-all duration-300"
              style={{
                width: `${Math.max(4, Math.min(100, queueEntry.progress?.pct ?? 12))}%`,
              }}
            />
          </div>
        </div>
      )}

      {/* Per-item sequential download error badge */}
      {(queueEntry?.error || downloadError) && !item.isOfflineReady && !isActivelyDownloading && (
        <div className="mt-1.5 flex items-center gap-1.5 rounded-lg border border-red-500/30 bg-red-500/10 px-2 py-1 text-[10px] font-medium text-red-300">
          <AlertCircle className="h-3 w-3 shrink-0" />
          <span className="truncate">{queueEntry?.error || downloadError}</span>
        </div>
      )}

      {/* Playback watch progress bar */}
      {pct > 0 && !isActivelyDownloading && (
        <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-zinc-800">
          <div
            className="h-full rounded-full bg-amber-400 transition-all"
            style={{ width: `${pct}%` }}
          />
        </div>
      )}

      {/* Compact Non-Overlapping Footer Action Row */}
      {!bulkMode && itemMenuOpen && (
        <div
          ref={itemMenuRef}
          onClick={(e) => e.stopPropagation()}
          className="absolute right-2 top-full z-40 mt-1 flex max-h-[min(70vh,28rem)] w-[min(20rem,calc(100vw-2rem))] flex-col gap-1 overflow-y-auto rounded-xl border border-zinc-800 bg-obsidian-950 p-2 shadow-2xl"
        >
          <div className="flex flex-col items-stretch gap-1" onClick={() => setItemMenuOpen(false)}>
            {/* Online item actions */}
            {!item.isOfflineReady && externalUrl && (
              <>
                <button
                  type="button"
                  onClick={(e) => onCopyUrl(e, item)}
                  className="inline-flex items-center gap-1 rounded-md bg-obsidian-800/90 px-1.5 py-0.5 text-[10px] font-medium text-zinc-300 transition hover:bg-obsidian-700 hover:text-white"
                  title="Copy lecture URL"
                >
                  {isCopied ? (
                    <>
                      <Check className="h-2.5 w-2.5 text-emerald-400" />
                      <span className="text-emerald-400">Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-2.5 w-2.5" />
                      Copy URL
                    </>
                  )}
                </button>

                <a
                  href={externalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(e) => e.stopPropagation()}
                  className="inline-flex items-center gap-1 rounded-md bg-obsidian-800/90 px-1.5 py-0.5 text-[10px] font-medium text-zinc-300 transition hover:bg-obsidian-700 hover:text-white"
                  title={item.sourceType === 'youtube' ? 'Open in YouTube' : 'Open original link'}
                >
                  <ExternalLink className="h-2.5 w-2.5" />
                  {item.sourceType === 'youtube' ? 'YouTube' : 'Open'}
                </a>

                <button
                  type="button"
                  onClick={(e) => onOpenExternalConverter(e, item)}
                  className="inline-flex items-center gap-1 rounded-md border border-amber-500/35 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300 transition hover:bg-amber-500/25"
                  title="Copy YouTube URL & open External Downloader (auto-syncs when saved to playlist subfolder)"
                >
                  <Download className="h-2.5 w-2.5" />
                  External Download
                </button>

                <button
                  type="button"
                  onClick={() => onToggleExpand(itemId)}
                  className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium transition ${
                    isExpanded
                      ? 'bg-amber-500/20 text-amber-300'
                      : 'bg-obsidian-800/90 text-zinc-300 hover:bg-obsidian-700 hover:text-white'
                  }`}
                  title="Manually import a local file"
                >
                  <Upload className="h-2.5 w-2.5" />
                  Import
                </button>

                {sidecarConfigured &&
                  item.sourceType === 'youtube' &&
                  !isStagedWaiting &&
                  !isQueuedWaiting &&
                  !isPausedWaiting && (
                  <button
                    type="button"
                    disabled={isActivelyDownloading}
                    onClick={() => onFetchViaSidecar?.(item, 'mp4', videoQuality)}
                    className="inline-flex items-center gap-1 rounded-md bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300 transition hover:bg-emerald-500/25 disabled:opacity-60"
                    title={`Download via Home Sidecar (${
                      videoQuality === 'max' ? 'Max HD' : videoQuality
                    }) — auto-queues sequentially if busy`}
                  >
                    {isActivelyDownloading ? (
                      <Loader2 className="h-2.5 w-2.5 animate-spin" />
                    ) : (
                      <Server className="h-2.5 w-2.5" />
                    )}
                    {queueEntry?.status === 'saving'
                      ? 'Saving...'
                      : isActivelyDownloading
                      ? 'Downloading...'
                      : 'Sidecar'}
                  </button>
                )}
              </>
            )}

            {/* Local item NOT yet in Cloud Vault -> Save to Cloud Vault (always clickable to surface clear diagnostics!) */}
            {item.isOfflineReady && !item.r2Key && onUploadToR2 && (
              <button
                type="button"
                disabled={Boolean(r2Transfer)}
                onClick={() => onUploadToR2(item)}
                title={
                  r2Configured
                    ? 'Upload to Cloudflare R2 Cloud Vault for cross-device streaming & sharing'
                    : 'Click to check Cloudflare R2 Cloud Vault configuration status'
                }
                className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-semibold transition disabled:opacity-45 ${
                  r2Configured
                    ? 'bg-sky-500/15 text-sky-300 hover:bg-sky-500/25'
                    : 'border border-zinc-700/80 bg-obsidian-800/80 text-zinc-400 hover:border-sky-500/40 hover:text-sky-300'
                }`}
              >
                {r2Transfer?.itemId === itemId && r2Transfer.type === 'upload' ? (
                  <>
                    <Loader2 className="h-2.5 w-2.5 animate-spin" />
                    {r2Transfer.pct ?? 0}%
                  </>
                ) : (
                  <>
                    <CloudUpload className="h-2.5 w-2.5" />
                    Save to Cloud
                  </>
                )}
              </button>
            )}

            {/* Cloud Vault item NOT yet in local storage -> Save Offline */}
            {item.r2Key && !item.isOfflineReady && onSaveR2Offline && (
              <button
                type="button"
                disabled={!isOnline || Boolean(r2Transfer)}
                onClick={() => onSaveR2Offline(item)}
                title="Download from Cloud Vault to device (0 R2 requests on future plays)"
                className="inline-flex items-center gap-1 rounded-md bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300 transition hover:bg-emerald-500/25 disabled:cursor-not-allowed disabled:opacity-45"
              >
                {r2Transfer?.itemId === itemId && r2Transfer.type === 'download' ? (
                  <>
                    <Loader2 className="h-2.5 w-2.5 animate-spin" />
                    {r2Transfer.pct != null ? `${r2Transfer.pct}%` : '...'}
                  </>
                ) : (
                  <>
                    <CloudDownload className="h-2.5 w-2.5" />
                    Save Offline
                  </>
                )}
              </button>
            )}

            {item.r2Key && canManageCloudItem && onDeleteFromR2 && (
              <button
                type="button"
                disabled={!isOnline || Boolean(r2Transfer)}
                onClick={() => onDeleteFromR2(item)}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium text-zinc-400 transition hover:bg-red-500/15 hover:text-red-400 disabled:opacity-40"
                title="Delete video from Cloudflare R2 Cloud Vault"
              >
                <CloudOff className="h-2.5 w-2.5" />
              </button>
            )}

            {item.isOfflineReady && onTogglePinOffline && (
              <button
                type="button"
                onClick={() => onTogglePinOffline(item)}
                className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium transition ${
                  item.pinnedOffline
                    ? 'bg-amber-500/15 text-amber-300 hover:bg-amber-500/25'
                    : 'text-zinc-400 hover:bg-obsidian-800 hover:text-zinc-200'
                }`}
                title={
                  item.pinnedOffline
                    ? 'Bookmarked lecture (click to unpin)'
                    : 'Bookmark / pin priority lecture'
                }
              >
                <Pin className="h-2.5 w-2.5" />
                {item.pinnedOffline ? 'Pinned' : 'Pin'}
              </button>
            )}

            {item.isOfflineReady &&
              (isFolderStored ? (
                <>
                  <span
                    title={
                      item.subFolder && item.fileName
                        ? `Saved in ${item.subFolder} / ${item.fileName}`
                        : 'Already saved directly in your linked Device Study Folder'
                    }
                    className="inline-flex cursor-default items-center gap-1 rounded-md bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300"
                  >
                    <FolderCheck className="h-2.5 w-2.5" />
                    Saved to Folder &#10003;
                  </span>
                  {onExportLocalFile && (
                    <button
                      type="button"
                      onClick={() => onExportLocalFile(item, { forceExportCopy: true })}
                      className="inline-flex items-center gap-1 rounded-md bg-obsidian-800/90 px-1.5 py-0.5 text-[10px] font-medium text-zinc-400 transition hover:bg-obsidian-700 hover:text-white"
                      title="Export an additional standalone copy to browser Downloads"
                    >
                      <Download className="h-2.5 w-2.5" />
                      Export Copy
                    </button>
                  )}
                </>
              ) : item.exportedToFiles ? (
                <>
                  <span className="inline-flex cursor-default items-center gap-1 rounded-md bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300">
                    <Check className="h-2.5 w-2.5" />
                    Saved to Files &#10003;
                  </span>
                  {onExportLocalFile && (
                    <button
                      type="button"
                      onClick={() => onExportLocalFile(item, { forceExportCopy: true })}
                      className="inline-flex items-center gap-1 rounded-md bg-obsidian-800/90 px-1.5 py-0.5 text-[10px] font-medium text-zinc-400 transition hover:bg-obsidian-700 hover:text-white"
                      title="Export another copy"
                    >
                      <Download className="h-2.5 w-2.5" />
                      Export Copy
                    </button>
                  )}
                </>
              ) : (
                onExportLocalFile && (
                  <button
                    type="button"
                    onClick={() => onExportLocalFile(item)}
                    className="inline-flex items-center gap-1 rounded-md bg-obsidian-800/90 px-1.5 py-0.5 text-[10px] font-medium text-zinc-300 transition hover:bg-obsidian-700 hover:text-white"
                    title="Save directly into your Device Study Folder (or device Downloads)"
                  >
                    <Download className="h-2.5 w-2.5" />
                    Save to Files
                  </button>
                )
              ))}

            {isAdmin && onForceRedownload && item.sourceUrl && (
              <button
                type="button"
                onClick={() => onForceRedownload(item)}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium text-indigo-300 transition hover:bg-indigo-500/15 hover:text-indigo-200"
                title="Admin: bypass Sidecar SSD cache and force fresh yt-dlp + ffmpeg merge"
              >
                <RefreshCw className="h-2.5 w-2.5" />
                Force Re-download (Fresh Merge)
              </button>
            )}

            {item.isOfflineReady && onDeleteLocalFile && (
              <button
                type="button"
                onClick={() => onDeleteLocalFile(item)}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium text-zinc-400 transition hover:bg-red-500/15 hover:text-red-400"
                title="Delete local offline copy to free device storage"
              >
                <FolderX className="h-2.5 w-2.5" />
                Free Local
              </button>
            )}
          </div>

          {/* One-Thumb Move Up / Down & Remove Controls */}
          <div className="flex items-center justify-between gap-1 border-t border-zinc-800 pt-1">
            {tab === 'queue' && reorderMode && onMoveQueueItem && (
              <>
                <button
                  type="button"
                  disabled={idx === 0}
                  onClick={() => onMoveQueueItem(idx, idx - 1)}
                  className="rounded p-1 text-zinc-500 transition hover:bg-obsidian-800 hover:text-white disabled:opacity-25"
                  title="Move up"
                >
                  <ChevronUp className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  disabled={idx >= totalCount - 1}
                  onClick={() => onMoveQueueItem(idx, idx + 1)}
                  className="rounded p-1 text-zinc-500 transition hover:bg-obsidian-800 hover:text-white disabled:opacity-25"
                  title="Move down"
                >
                  <ChevronDown className="h-3 w-3" />
                </button>
              </>
            )}
            {onRemove && (
              <button
                type="button"
                onClick={() => onRemove(itemId)}
                className="rounded p-1 text-zinc-500 transition hover:bg-red-500/20 hover:text-red-400"
                title={tab === 'queue' ? 'Remove from playlist' : 'Delete from history'}
              >
                <Trash2 className="h-3 w-3" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Expanded Local Copy Drawer */}
      {isExpanded && !bulkMode && !item.isOfflineReady && externalUrl && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="mt-2 space-y-2 rounded-lg border border-zinc-800 bg-obsidian-950 p-2.5 text-[11px]"
        >
          <p className="text-[10px] text-zinc-400">
            1. Auto-copy URL &amp; download, 2. Import to upgrade this item offline:
          </p>
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              onClick={(e) => onOpenExternalConverter(e, item)}
              className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/15 px-2 py-1 text-[10px] font-bold text-amber-300 hover:bg-amber-500/25"
            >
              <ExternalLink className="h-2.5 w-2.5" />
              Open External Downloader
            </button>
            {TRUSTED_DOWNLOADERS.slice(0, 2).map((dl) => (
              <a
                key={dl.name}
                href={dl.url}
                target="_blank"
                rel="noopener noreferrer"
                title={dl.description}
                className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-obsidian-800 px-2 py-1 text-[10px] font-medium text-zinc-300 hover:text-white"
              >
                <ExternalLink className="h-2.5 w-2.5" />
                {dl.name}
              </a>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <button
              type="button"
              onClick={(e) => onTriggerReplaceFile(e, item)}
              className="inline-flex items-center gap-1 rounded-md bg-amber-500 px-2.5 py-1 text-[10px] font-bold text-black hover:bg-amber-400"
            >
              <Upload className="h-3 w-3" />
              Import Downloaded File
            </button>
            {sidecarConfigured && item.sourceType === 'youtube' && !isQueuedWaiting && (
              <button
                type="button"
                disabled={isActivelyDownloading}
                onClick={() => onFetchViaSidecar?.(item, 'mp3')}
                className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 text-[10px] font-semibold text-emerald-300 hover:bg-emerald-500/20"
              >
                <Server className="h-2.5 w-2.5" />
                Sidecar MP3
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default function QueuePanel({
  playlists = [],
  activePlaylistId,
  queue = [],
  history = [],
  activeItemId,
  currentUser = null,
  isOnline = true,
  sidecarConfigured = false,
  videoQuality = 'max',
  onChangeVideoQuality,
  isAdmin = false,
  pacingMode = 'normal',
  onChangePacingMode,
  onSkipDownloadCooldown,
  onForceRedownload,
  r2Configured = false,
  r2Transfer = null,
  fallbackConverterUrl = DEFAULT_FALLBACK_CONVERTER_URL,
  localImportProgress = null,
  sidecarQueue = [],
  batchDownload = null,
  batchErrors = {},
  bulkProgress = null,
  syncingPlaylistIds = {},
  folderStatus = null,
  playlistFolderOverrides = {},
  onLinkDeviceFolder,
  onReconnectDeviceFolder,
  onPickPlaylistFolder,
  onResetPlaylistFolder,
  onSyncExternalFiles,
  isSyncingExternal = false,
  nearMatchesByPlaylist = {},
  onBindNearMatch,
  onDismissNearMatches,
  onSelectPlaylist,
  onCreatePlaylist,
  onRenamePlaylist,
  onDeletePlaylist,
  onToggleSharePlaylist,
  onSyncPlaylist,
  onUpdatePlaylistMeta,
  onSelectVideo,
  onRemoveFromQueue,
  onDeleteHistoryItem,
  onDeleteLocalFile,
  onExportLocalFile,
  onTogglePinOffline,
  onUploadToR2,
  onSaveR2Offline,
  onDeleteFromR2,
  onMoveQueueItem,
  onReplaceWithLocalFile,
  onFetchViaSidecar,
  onCancelQueuedDownload,
  onStartPlaylistDownload,
  onTogglePausePlaylistDownload,
  onCancelPlaylistDownload,
  onResumeDownloadQueue,
  onClearDownloadQueue,
  onBulkDownloadSelected,
  onBulkSaveToFolder,
  onBulkSaveToCloud,
  onNotify,
}) {
  const [tab, setTab] = useState('queue');
  const [viewMode, setViewMode] = useState(() => loadSavedViewMode()); // 'details' | 'thumbnails'
  const [filterMode, setFilterMode] = useState('all'); // 'all' | 'downloaded'
  const [bulkMode, setBulkMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [expandedCopyId, setExpandedCopyId] = useState(null);
  const [copiedId, setCopiedId] = useState(null);
  const [batchFormat, setBatchFormat] = useState('mp4');

  const [playlistFormMode, setPlaylistFormMode] = useState(null);
  const [playlistNameDraft, setPlaylistNameDraft] = useState('');
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const [folderMenuOpen, setFolderMenuOpen] = useState(false);
  const [downloadMenuOpen, setDownloadMenuOpen] = useState(false);
  const [playlistActionsOpen, setPlaylistActionsOpen] = useState(false);
  const [reorderMode, setReorderMode] = useState(false);
  const [showNearMatchReview, setShowNearMatchReview] = useState(false);

  const replaceTargetRef = useRef(null);
  const replaceInputRef = useRef(null);
  const sortMenuRef = useRef(null);
  const folderMenuRef = useRef(null);
  const downloadMenuRef = useRef(null);
  const playlistActionsRef = useRef(null);

  useEffect(() => {
    try {
      localStorage.setItem(VIEW_MODE_KEY, viewMode);
    } catch {
      // ignore
    }
  }, [viewMode]);

  // Clear bulk selection & popovers when switching playlists
  useEffect(() => {
    setSelectedIds(new Set());
    setFolderMenuOpen(false);
    setDownloadMenuOpen(false);
    setPlaylistActionsOpen(false);
    setShowNearMatchReview(false);
  }, [activePlaylistId]);

  useEffect(() => {
    if (!folderMenuOpen) return;
    const onPointerDown = (e) => {
      if (folderMenuRef.current && !folderMenuRef.current.contains(e.target)) {
        setFolderMenuOpen(false);
      }
    };
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setFolderMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [folderMenuOpen]);

  useEffect(() => {
    if (!sortMenuOpen) return;
    const onPointerDown = (e) => {
      if (sortMenuRef.current && !sortMenuRef.current.contains(e.target)) {
        setSortMenuOpen(false);
      }
    };
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setSortMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [sortMenuOpen]);

  useEffect(() => {
    if (!downloadMenuOpen && !playlistActionsOpen) return undefined;
    const onPointerDown = (event) => {
      if (downloadMenuRef.current && !downloadMenuRef.current.contains(event.target)) {
        setDownloadMenuOpen(false);
      }
      if (playlistActionsRef.current && !playlistActionsRef.current.contains(event.target)) {
        setPlaylistActionsOpen(false);
      }
    };
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        setDownloadMenuOpen(false);
        setPlaylistActionsOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [downloadMenuOpen, playlistActionsOpen]);

  const sidecarQueueById = useMemo(() => {
    const map = new Map();
    for (const entry of sidecarQueue || []) {
      if (entry?.itemId) map.set(entry.itemId, entry);
    }
    return map;
  }, [sidecarQueue]);

  const activePlaylist =
    playlists.find((p) => p.id === activePlaylistId) || playlists[0] || null;
  const activeSortBy = activePlaylist?.sortBy || 'custom';
  const isSyncingActive = Boolean(activePlaylist && syncingPlaylistIds?.[activePlaylist.id]);
  const hasYouTubeSource = Boolean(activePlaylist?.sourcePlaylistUrl);

  const downloadedCount = useMemo(
    () => queue.filter((item) => item?.isOfflineReady).length,
    [queue]
  );

  const visibleQueue = useMemo(
    () =>
      filterMode === 'downloaded' ? queue.filter((item) => item?.isOfflineReady) : queue,
    [queue, filterMode]
  );

  const pendingYouTubeCount = useMemo(
    () =>
      queue.filter(
        (item) =>
          item.sourceType === 'youtube' &&
          !item.isOfflineReady &&
          !String(item.id).startsWith('playlist:') &&
          !sidecarQueueById.has(item.id)
      ).length,
    [queue, sidecarQueueById]
  );

  // Selected items and eligible bulk action counts
  const selectedItems = useMemo(
    () => visibleQueue.filter((item) => selectedIds.has(item.id || item.videoId)),
    [visibleQueue, selectedIds]
  );

  const bulkDownloadEligible = useMemo(
    () =>
      selectedItems.filter(
        (item) =>
          item.sourceType === 'youtube' &&
          !item.isOfflineReady &&
          !String(item.id).startsWith('playlist:')
      ),
    [selectedItems]
  );

  const bulkSaveFolderEligible = useMemo(
    () =>
      selectedItems.filter(
        (item) =>
          item.isOfflineReady &&
          !(
            item.storageSource === 'folder' ||
            item.storageBackend === 'folder' ||
            item.savedToFolder === true ||
            String(item.localBlobId || '').startsWith('folder:')
          )
      ),
    [selectedItems]
  );

  const bulkSaveCloudEligible = useMemo(
    () => selectedItems.filter((item) => item.isOfflineReady && !item.r2Key),
    [selectedItems]
  );

  const toggleSelectItem = (itemId) => {
    if (!itemId) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });
  };

  const handleSelectAllVisible = () => {
    setSelectedIds(new Set(visibleQueue.map((i) => i.id || i.videoId)));
  };

  const handleClearSelection = () => {
    setSelectedIds(new Set());
  };

  const canReorder =
    tab === 'queue' &&
    filterMode === 'all' &&
    reorderMode &&
    activePlaylist?.isOwner !== false;

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 6 },
    }),
    useSensor(TouchSensor, {
      activationConstraint: { delay: 120, tolerance: 5 },
    })
  );

  const handleDragEnd = (event) => {
    if (!canReorder) return;
    const { active, over } = event;
    if (!over || active.id === over.id || !onMoveQueueItem) return;
    const oldIndex = queue.findIndex((i) => (i.id || i.videoId) === active.id);
    const newIndex = queue.findIndex((i) => (i.id || i.videoId) === over.id);
    if (oldIndex >= 0 && newIndex >= 0 && oldIndex !== newIndex) {
      onMoveQueueItem(oldIndex, newIndex);
    }
  };

  const handleCopyUrl = async (e, item, silentToast = false) => {
    e.stopPropagation();
    const url = getExternalUrl(item);
    if (!url) return false;
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = url;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    setCopiedId(item.id);
    if (!silentToast) {
      onNotify?.('Link copied!', 'success');
    }
    setTimeout(() => setCopiedId((prev) => (prev === item.id ? null : prev)), 2000);
    return true;
  };

  const activePlaylistOverride = activePlaylist?.id
    ? playlistFolderOverrides[activePlaylist.id] || null
    : null;
  const defaultSubfolderName = sanitizePlaylistFolderName(activePlaylist?.name || 'Study Queue');
  const activeFolderPathLabel = activePlaylistOverride?.folderName
    ? activePlaylistOverride.folderName
    : folderStatus?.folderName
    ? `${folderStatus.folderName} / ${defaultSubfolderName}`
    : defaultSubfolderName;
  const activeNearMatches = activePlaylist?.id
    ? nearMatchesByPlaylist[activePlaylist.id] || []
    : [];

  const handleOpenExternalConverter = async (e, item) => {
    e.stopPropagation();
    const url = getExternalUrl(item);
    if (url) {
      await handleCopyUrl(e, item, true);
    }
    const rawId = item.youtubeVideoId || item.videoId || item.id || '';
    const target = buildConverterUrl(
      fallbackConverterUrl || DEFAULT_FALLBACK_CONVERTER_URL,
      url || '',
      rawId.startsWith('playlist:') ? '' : rawId
    );
    window.open(target, '_blank', 'noopener');
    onNotify?.(
      `URL copied — save the file into '${activeFolderPathLabel}' to auto-sync.`,
      'success'
    );
  };

  const triggerReplaceFile = (e, item) => {
    e.stopPropagation();
    replaceTargetRef.current = item;
    replaceInputRef.current?.click();
  };

  const handleFileChange = (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file && replaceTargetRef.current && onReplaceWithLocalFile) {
      onReplaceWithLocalFile(replaceTargetRef.current, file);
      setExpandedCopyId(null);
    }
    replaceTargetRef.current = null;
  };

  const handlePlaylistFormSubmit = (e) => {
    e.preventDefault();
    const trimmed = playlistNameDraft.trim();
    if (!trimmed) return;
    if (playlistFormMode === 'create') {
      onCreatePlaylist?.(trimmed);
    } else if (playlistFormMode === 'rename' && activePlaylist) {
      onRenamePlaylist?.(activePlaylist.id, trimmed);
    }
    setPlaylistFormMode(null);
    setPlaylistNameDraft('');
  };

  const items = tab === 'queue' ? visibleQueue : history;
  const sortableIds = visibleQueue.map((i) => i.id || i.videoId);

  return (
    <aside className="flex max-h-[65vh] flex-col overflow-hidden rounded-2xl border border-zinc-800/80 bg-obsidian-900/90 p-3.5 lg:h-full lg:max-h-none lg:min-h-0">
      <input
        ref={replaceInputRef}
        type="file"
        accept="video/*,audio/*"
        onChange={handleFileChange}
        className="hidden"
      />

      {/* 1-Tap Reconnect Study Folder Pill when browser permission requires a gesture */}
      {folderStatus?.linked && folderStatus?.permission !== 'granted' && onReconnectDeviceFolder && (
        <button
          type="button"
          onClick={onReconnectDeviceFolder}
          className="mb-2 flex shrink-0 items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-left text-[11px] font-semibold text-amber-300 transition hover:bg-amber-500/20"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <FolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-400" />
            <span className="truncate">
              Reconnect Study Folder ({folderStatus.folderName || 'StudyMedia'})
            </span>
          </span>
          <span className="shrink-0 rounded-md bg-amber-500 px-2 py-0.5 text-[10px] font-bold text-black">
            1-Tap Allow
          </span>
        </button>
      )}

      {/* Tabs + Google Drive–Style View Toggle (Details vs Thumbnails) */}
      <div className="mb-2.5 flex shrink-0 items-center gap-2">
        <div className="flex flex-1 rounded-xl bg-obsidian-950 p-1">
          <button
            type="button"
            onClick={() => setTab('queue')}
            className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-semibold transition ${
              tab === 'queue'
                ? 'bg-obsidian-800 text-amber-400 shadow-sm'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <ListVideo className="h-3.5 w-3.5" />
            Playlists ({queue.length})
          </button>
          <button
            type="button"
            onClick={() => {
              setTab('history');
              setBulkMode(false);
              setSelectedIds(new Set());
            }}
            className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-semibold transition ${
              tab === 'history'
                ? 'bg-obsidian-800 text-amber-400 shadow-sm'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <History className="h-3.5 w-3.5" />
            History ({history.length})
          </button>
        </div>

        {/* Top-Right Sort Menu + Details vs Thumbnails Explorer Toggle */}
        <div className="flex shrink-0 items-center gap-1.5">
          {tab === 'queue' && activePlaylist && (
            <div ref={sortMenuRef} className="relative">
              <button
                type="button"
                onClick={() => setSortMenuOpen((prev) => !prev)}
                title={`Sort playlist (${
                  SORT_OPTIONS.find((o) => o.id === activeSortBy)?.label || 'Custom'
                })`}
                aria-label="Sort playlist"
                className={`relative rounded-xl border p-1.5 transition ${
                  sortMenuOpen || activeSortBy !== 'custom'
                    ? 'border-amber-500/50 bg-amber-500/15 text-amber-300'
                    : 'border-zinc-800 bg-obsidian-950 text-zinc-400 hover:border-zinc-700 hover:text-white'
                }`}
              >
                <ArrowUpDown className="h-3.5 w-3.5" />
                {activeSortBy !== 'custom' && (
                  <span className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-amber-400" />
                )}
              </button>

              {sortMenuOpen && (
                <div className="absolute right-0 top-full z-40 mt-1.5 w-60 rounded-xl border border-zinc-800 bg-obsidian-950 p-1.5 shadow-2xl backdrop-blur-md">
                  <p className="px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-zinc-500">
                    Sort Playlist
                  </p>
                  <div className="space-y-0.5">
                    {SORT_OPTIONS.map((opt) => {
                      const selected = activeSortBy === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => {
                            onUpdatePlaylistMeta?.(activePlaylist.id, { sortBy: opt.id });
                            setSortMenuOpen(false);
                          }}
                          className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs font-medium transition ${
                            selected
                              ? 'bg-amber-500/15 text-amber-300'
                              : 'text-zinc-300 hover:bg-obsidian-800 hover:text-white'
                          }`}
                        >
                          <span>{opt.label}</span>
                          {selected && <Check className="h-3.5 w-3.5 shrink-0 text-amber-400" />}
                        </button>
                      );
                    })}
                  </div>

                  {hasYouTubeSource && activePlaylist.isOwner !== false && (
                    <div className="mt-1.5 space-y-2 border-t border-zinc-800/90 px-2 pb-1 pt-2">
                      <div className="flex items-center justify-between">
                        <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">
                          YouTube Sync
                        </span>
                        <span className="font-mono text-[9px] text-zinc-500">
                          {formatRelativeSync(activePlaylist.lastSyncedAt)}
                        </span>
                      </div>

                      <label className="flex cursor-pointer items-center justify-between gap-2 text-[11px] text-zinc-300">
                        <span>Auto-sync (every 6h)</span>
                        <input
                          type="checkbox"
                          checked={activePlaylist.autoSync !== false}
                          onChange={(e) =>
                            onUpdatePlaylistMeta?.(activePlaylist.id, {
                              autoSync: e.target.checked,
                            })
                          }
                          className="h-3.5 w-3.5 accent-amber-500"
                        />
                      </label>

                      <label className="flex cursor-pointer items-center justify-between gap-2 text-[11px] text-zinc-300">
                        <span>Auto-download new</span>
                        <input
                          type="checkbox"
                          checked={Boolean(activePlaylist.autoDownloadNew)}
                          onChange={(e) =>
                            onUpdatePlaylistMeta?.(activePlaylist.id, {
                              autoDownloadNew: e.target.checked,
                            })
                          }
                          className="h-3.5 w-3.5 accent-emerald-500"
                        />
                      </label>

                      {activePlaylist.autoDownloadNew && (
                        <div className="flex items-center justify-between gap-2 pt-0.5">
                          <span className="text-[10px] text-zinc-400">Download format</span>
                          <div className="flex rounded-md bg-obsidian-900 p-0.5 text-[10px] font-bold">
                            <button
                              type="button"
                              onClick={() =>
                                onUpdatePlaylistMeta?.(activePlaylist.id, {
                                  autoDownloadFormat: 'mp4',
                                })
                              }
                              className={`rounded px-1.5 py-0.5 transition ${
                                (activePlaylist.autoDownloadFormat || 'mp4') === 'mp4'
                                  ? 'bg-emerald-500 text-black'
                                  : 'text-zinc-400 hover:text-white'
                              }`}
                            >
                              MP4
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                onUpdatePlaylistMeta?.(activePlaylist.id, {
                                  autoDownloadFormat: 'mp3',
                                })
                              }
                              className={`rounded px-1.5 py-0.5 transition ${
                                activePlaylist.autoDownloadFormat === 'mp3'
                                  ? 'bg-emerald-500 text-black'
                                  : 'text-zinc-400 hover:text-white'
                              }`}
                            >
                              MP3
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          <div
            className="flex shrink-0 items-center rounded-xl border border-zinc-800 bg-obsidian-950 p-0.5"
            title="Switch between Details list (full titles) and Thumbnails view"
          >
            <button
              type="button"
              onClick={() => setViewMode('details')}
              title="Details View (Full Titles, No Thumbnails)"
              aria-label="Details View"
              className={`rounded-lg p-1.5 transition ${
                viewMode === 'details'
                  ? 'bg-amber-500 text-black'
                  : 'text-zinc-400 hover:text-white'
              }`}
            >
              <LayoutList className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setViewMode('thumbnails')}
              title="Thumbnails View"
              aria-label="Thumbnails View"
              className={`rounded-lg p-1.5 transition ${
                viewMode === 'thumbnails'
                  ? 'bg-amber-500 text-black'
                  : 'text-zinc-400 hover:text-white'
              }`}
            >
              <ImageIcon className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* Named Playlist Switcher Bar, Filter (All | Downloaded), Select Mode & Download Queue */}
      {tab === 'queue' && (
        <div className="mb-2 shrink-0">
          <div className="flex min-w-0 items-center gap-1">
            <select
              value={activePlaylist?.id || ''}
              onChange={(event) => onSelectPlaylist?.(event.target.value)}
              aria-label="Select active playlist"
              className="min-w-0 flex-1 truncate rounded-lg border border-zinc-800 bg-obsidian-950 px-2 py-1.5 text-[11px] font-semibold text-zinc-100 focus:border-amber-500/70 focus:outline-none"
            >
              {playlists.map((pl) => (
                <option key={pl.id} value={pl.id} className="bg-obsidian-950 text-zinc-100">
                  {pl.isOwner === false ? `[Shared] ${pl.name}` : pl.name} ({pl.items.length})
                </option>
              ))}
            </select>

            <div className="flex shrink-0 items-center rounded-lg border border-zinc-800 bg-obsidian-950 p-0.5 text-[10px] font-semibold">
              <button
                type="button"
                onClick={() => setFilterMode('all')}
                className={`rounded-md px-1.5 py-1 ${
                  filterMode === 'all' ? 'bg-obsidian-800 text-white' : 'text-zinc-400'
                }`}
              >
                All ({queue.length})
              </button>
              <button
                type="button"
                onClick={() => setFilterMode('downloaded')}
                className={`rounded-md px-1.5 py-1 ${
                  filterMode === 'downloaded'
                    ? 'bg-emerald-500/20 text-emerald-300'
                    : 'text-zinc-400'
                }`}
              >
                Offline ({downloadedCount})
              </button>
            </div>

            <div ref={downloadMenuRef} className="relative shrink-0">
              <button
                type="button"
                onClick={() => setDownloadMenuOpen((open) => !open)}
                aria-label="Playlist download options"
                aria-expanded={downloadMenuOpen}
                title={`Download Playlist Offline (${pendingYouTubeCount})`}
                className={`flex items-center gap-1 rounded-lg border px-2 py-1.5 text-[10px] font-bold ${
                  downloadMenuOpen || pendingYouTubeCount > 0
                    ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                    : 'border-zinc-800 bg-obsidian-950 text-zinc-400'
                }`}
              >
                <Download className="h-3.5 w-3.5" />
                <span>{pendingYouTubeCount}</span>
              </button>
              {downloadMenuOpen && (
                <div className="absolute right-0 top-full z-50 mt-1.5 w-[min(19rem,calc(100vw-2rem))] space-y-2 rounded-xl border border-zinc-800 bg-obsidian-950 p-2.5 shadow-2xl">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[10px] font-semibold text-zinc-400">Format</span>
                    <div className="flex rounded-md bg-obsidian-900 p-0.5 text-[10px] font-bold">
                      {['mp4', 'mp3'].map((format) => (
                        <button
                          key={format}
                          type="button"
                          onClick={() => setBatchFormat(format)}
                          className={`rounded px-2 py-1 uppercase ${
                            batchFormat === format
                              ? 'bg-emerald-500 text-black'
                              : 'text-zinc-400 hover:text-white'
                          }`}
                        >
                          {format}
                        </button>
                      ))}
                    </div>
                  </div>
                  {batchFormat === 'mp4' && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-semibold text-zinc-400">Quality</span>
                      <div className="flex rounded-md bg-obsidian-900 p-0.5 text-[10px] font-bold">
                        {VIDEO_QUALITY_OPTIONS.map((option) => (
                          <button
                            key={option.id}
                            type="button"
                            onClick={() => onChangeVideoQuality?.(option.id)}
                            className={`rounded px-1.5 py-1 ${
                              videoQuality === option.id
                                ? 'bg-amber-500 text-black'
                                : 'text-zinc-400 hover:text-white'
                            }`}
                          >
                            {option.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[10px] font-semibold text-zinc-400">Pacing</span>
                    {isAdmin ? (
                      <div className="flex rounded-md bg-obsidian-900 p-0.5 text-[10px] font-bold">
                        <button
                          type="button"
                          onClick={() => onChangePacingMode?.('normal')}
                          className={`rounded px-1.5 py-1 transition ${
                            pacingMode !== 'overnight'
                              ? 'bg-emerald-500 text-black'
                              : 'text-zinc-400 hover:text-white'
                          }`}
                          title="40s cooldown between YouTube downloads (0s on Sidecar cache hits)"
                        >
                          Normal (40s)
                        </button>
                        <button
                          type="button"
                          onClick={() => onChangePacingMode?.('overnight')}
                          className={`rounded px-1.5 py-1 transition ${
                            pacingMode === 'overnight'
                              ? 'bg-indigo-400 text-black'
                              : 'text-zinc-400 hover:text-white'
                          }`}
                          title="Random 2m, 3m, or 5m stealth cooldown between YouTube downloads (0s on Sidecar cache hits)"
                        >
                          Overnight (2–5m)
                        </button>
                      </div>
                    ) : (
                      <span
                        className="rounded-md border border-indigo-400/35 bg-indigo-500/10 px-2 py-0.5 text-[10px] font-semibold text-indigo-300"
                        title="Mandated randomized cooldown between uncached YouTube downloads (cache hits are instant)"
                      >
                        Overnight Pacing (2–5m)
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={!pendingYouTubeCount}
                    onClick={() => {
                      if (activePlaylist) {
                        onStartPlaylistDownload?.(activePlaylist, batchFormat, videoQuality);
                        setDownloadMenuOpen(false);
                      }
                    }}
                    className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-emerald-500/15 px-2.5 py-1.5 text-[11px] font-bold text-emerald-300 ring-1 ring-emerald-500/35 hover:bg-emerald-500/25 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Download className="h-3.5 w-3.5" />
                    Download Playlist Offline ({pendingYouTubeCount})
                  </button>
                </div>
              )}
            </div>

            <div ref={playlistActionsRef} className="relative shrink-0">
              <button
                type="button"
                onClick={() => setPlaylistActionsOpen((open) => !open)}
                aria-label="Playlist actions"
                aria-expanded={playlistActionsOpen}
                title="Playlist actions"
                className={`rounded-lg border p-1.5 ${
                  playlistActionsOpen
                    ? 'border-amber-500/50 bg-amber-500/15 text-amber-300'
                    : 'border-zinc-800 bg-obsidian-950 text-zinc-400 hover:text-white'
                }`}
              >
                <MoreHorizontal className="h-4 w-4" />
              </button>
              {playlistActionsOpen && (
                <div className="absolute right-0 top-full z-50 mt-1.5 max-h-[min(75vh,32rem)] w-[min(17rem,calc(100vw-2rem))] overflow-y-auto rounded-xl border border-zinc-800 bg-obsidian-950 p-1.5 shadow-2xl">
                  <button
                    type="button"
                    onClick={() => {
                      setPlaylistFormMode('create');
                      setPlaylistNameDraft('');
                      setPlaylistActionsOpen(false);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-zinc-200 hover:bg-obsidian-800"
                  >
                    <Plus className="h-3.5 w-3.5 text-amber-400" /> + New Playlist
                  </button>
                  <button
                    type="button"
                    onClick={() => setFolderMenuOpen((open) => !open)}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-zinc-200 hover:bg-obsidian-800"
                  >
                    <FolderOpen className="h-3.5 w-3.5 text-emerald-400" /> Playlist Folder
                  </button>
                  {folderMenuOpen && (
                    <div
                      ref={folderMenuRef}
                      className="mx-1 mb-1 space-y-1 rounded-lg border border-zinc-800 bg-obsidian-900 p-2"
                    >
                      <p className="truncate px-1 text-[10px] font-semibold text-emerald-300" title={activeFolderPathLabel}>
                        {activeFolderPathLabel}
                      </p>
                      {!folderStatus?.linked && onLinkDeviceFolder && (
                        <button type="button" onClick={onLinkDeviceFolder} className="w-full rounded px-2 py-1.5 text-left text-[10px] text-zinc-300 hover:bg-obsidian-800">
                          Link Study Folder
                        </button>
                      )}
                      {folderStatus?.linked && folderStatus.permission !== 'granted' && onReconnectDeviceFolder && (
                        <button type="button" onClick={onReconnectDeviceFolder} className="w-full rounded px-2 py-1.5 text-left text-[10px] text-amber-300 hover:bg-obsidian-800">
                          Reconnect Study Folder
                        </button>
                      )}
                      {onPickPlaylistFolder && activePlaylist && (
                        <button type="button" onClick={() => onPickPlaylistFolder(activePlaylist.id)} className="w-full rounded px-2 py-1.5 text-left text-[10px] text-zinc-300 hover:bg-obsidian-800">
                          Pick Custom Playlist Folder...
                        </button>
                      )}
                      {activePlaylistOverride && onResetPlaylistFolder && (
                        <button type="button" onClick={() => onResetPlaylistFolder(activePlaylist.id)} className="w-full rounded px-2 py-1.5 text-left text-[10px] text-zinc-300 hover:bg-obsidian-800">
                          Reset to Default Folder
                        </button>
                      )}
                    </div>
                  )}
                  {onSyncExternalFiles && (
                    <button
                      type="button"
                      disabled={isSyncingExternal}
                      onClick={() => {
                        if (folderStatus?.linked && folderStatus.permission !== 'granted' && !activePlaylistOverride) {
                          onReconnectDeviceFolder?.();
                        } else {
                          onSyncExternalFiles(true);
                        }
                        setPlaylistActionsOpen(false);
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-zinc-200 hover:bg-obsidian-800 disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${isSyncingExternal ? 'animate-spin' : ''}`} /> Sync External Files
                    </button>
                  )}
                  {hasYouTubeSource && activePlaylist?.isOwner !== false && (
                    <button
                      type="button"
                      disabled={!isOnline || isSyncingActive}
                      onClick={() => {
                        onSyncPlaylist?.(activePlaylist.id, true);
                        setPlaylistActionsOpen(false);
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-zinc-200 hover:bg-obsidian-800 disabled:opacity-50"
                    >
                      <RefreshCw className="h-3.5 w-3.5" /> Sync YouTube Playlist
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={visibleQueue.length === 0 && !bulkMode}
                    onClick={() => {
                      const next = !reorderMode;
                      setReorderMode(next);
                      setBulkMode(next);
                      if (!next) setSelectedIds(new Set());
                      setPlaylistActionsOpen(false);
                    }}
                    className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium hover:bg-obsidian-800 ${
                      reorderMode ? 'text-amber-300' : 'text-zinc-200'
                    }`}
                  >
                    <CheckSquare className="h-3.5 w-3.5" /> {reorderMode ? 'Done Selecting / Reordering' : 'Select / Reorder'}
                  </button>
                  {activePlaylist?.isOwner !== false && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setPlaylistFormMode('rename');
                          setPlaylistNameDraft(activePlaylist?.name || '');
                          setPlaylistActionsOpen(false);
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-zinc-200 hover:bg-obsidian-800"
                      >
                        <Pencil className="h-3.5 w-3.5" /> Rename
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          onToggleSharePlaylist?.(activePlaylist?.id);
                          setPlaylistActionsOpen(false);
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-zinc-200 hover:bg-obsidian-800"
                      >
                        <Users className="h-3.5 w-3.5" /> {activePlaylist?.isSharedWithFriends ? 'Stop Sharing' : 'Share'}
                      </button>
                      {playlists.filter((playlist) => playlist.isOwner !== false).length > 1 && (
                        <button
                          type="button"
                          onClick={() => {
                            onDeletePlaylist?.(activePlaylist.id);
                            setPlaylistActionsOpen(false);
                          }}
                          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-red-300 hover:bg-red-500/10"
                        >
                          <Trash2 className="h-3.5 w-3.5" /> Delete
                        </button>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="hidden">
            <select
              value={activePlaylist?.id || ''}
              onChange={(e) => onSelectPlaylist?.(e.target.value)}
              aria-label="Select active playlist"
              className="min-w-0 flex-1 truncate rounded-xl border border-zinc-800 bg-obsidian-950 px-2.5 py-1.5 text-xs font-semibold text-zinc-100 focus:border-amber-500/70 focus:outline-none"
            >
              {playlists.map((pl) => (
                <option key={pl.id} value={pl.id} className="bg-obsidian-950 text-zinc-100">
                  {pl.isOwner === false ? `[Shared] ${pl.name}` : pl.name} ({pl.items.length})
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={() => {
                setPlaylistFormMode('create');
                setPlaylistNameDraft('');
              }}
              title="New Playlist"
              className="flex shrink-0 items-center gap-1 rounded-xl border border-zinc-800 bg-obsidian-950 px-2 py-1.5 text-[11px] font-semibold text-amber-400 transition hover:border-amber-500/50 hover:bg-obsidian-800"
            >
              <Plus className="h-3.5 w-3.5" />
              <span className="hidden xl:inline">New</span>
            </button>

            {/* Per-Playlist Subfolder Button + Popover */}
            {folderStatus?.supported && activePlaylist && (
              <div ref={folderMenuRef} className="relative shrink-0">
                <button
                  type="button"
                  onClick={() => setFolderMenuOpen((prev) => !prev)}
                  title={`Playlist folder: ${activeFolderPathLabel}`}
                  aria-label="Playlist download folder"
                  className={`relative rounded-xl border p-1.5 transition ${
                    folderMenuOpen || activePlaylistOverride
                      ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                      : folderStatus?.permission === 'granted'
                      ? 'border-zinc-800 bg-obsidian-950 text-emerald-400/90 hover:border-emerald-500/40 hover:text-emerald-300'
                      : 'border-zinc-800 bg-obsidian-950 text-zinc-400 hover:border-zinc-700 hover:text-white'
                  }`}
                >
                  {folderStatus?.permission === 'granted' || activePlaylistOverride ? (
                    <FolderCheck className="h-3.5 w-3.5" />
                  ) : (
                    <FolderOpen className="h-3.5 w-3.5" />
                  )}
                  {activePlaylistOverride && (
                    <span className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-emerald-400" />
                  )}
                </button>

                {folderMenuOpen && (
                  <div className="absolute right-0 top-full z-40 mt-1.5 w-64 space-y-2 rounded-xl border border-zinc-800 bg-obsidian-950 p-2.5 text-[11px] shadow-2xl backdrop-blur-md">
                    <div>
                      <p className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">
                        Playlist Download Subfolder
                      </p>
                      <p className="mt-0.5 break-words font-mono text-[11px] font-semibold text-emerald-300">
                        {activeFolderPathLabel}
                      </p>
                      <p className="mt-0.5 text-[10px] text-zinc-500">
                        {activePlaylistOverride
                          ? 'Using custom folder override for this playlist.'
                          : folderStatus?.linked
                          ? 'Auto-created inside your Device Study Folder.'
                          : 'Link your Device Study Folder or pick a folder specifically for this playlist.'}
                      </p>
                    </div>

                    <div className="space-y-1 border-t border-zinc-800/80 pt-2">
                      {!folderStatus?.linked && onLinkDeviceFolder && (
                        <button
                          type="button"
                          onClick={async () => {
                            setFolderMenuOpen(false);
                            await onLinkDeviceFolder();
                          }}
                          className="flex w-full items-center gap-1.5 rounded-lg bg-emerald-500 px-2.5 py-1.5 text-left text-[11px] font-bold text-black transition hover:bg-emerald-400"
                        >
                          <FolderOpen className="h-3.5 w-3.5 shrink-0" />
                          Link Root Device Folder...
                        </button>
                      )}

                      {folderStatus?.linked &&
                        folderStatus?.permission !== 'granted' &&
                        onReconnectDeviceFolder && (
                          <button
                            type="button"
                            onClick={async () => {
                              setFolderMenuOpen(false);
                              await onReconnectDeviceFolder();
                            }}
                            className="flex w-full items-center gap-1.5 rounded-lg bg-amber-500 px-2.5 py-1.5 text-left text-[11px] font-bold text-black transition hover:bg-amber-400"
                          >
                            <RefreshCw className="h-3.5 w-3.5 shrink-0" />
                            Reconnect &ldquo;{folderStatus.folderName}&rdquo;
                          </button>
                        )}

                      {onPickPlaylistFolder && (
                        <button
                          type="button"
                          onClick={async () => {
                            setFolderMenuOpen(false);
                            await onPickPlaylistFolder(activePlaylist.id);
                          }}
                          className="flex w-full items-center gap-1.5 rounded-lg border border-zinc-700 bg-obsidian-800 px-2.5 py-1.5 text-left text-[11px] font-semibold text-zinc-200 transition hover:border-emerald-500/40 hover:text-white"
                        >
                          <FolderOpen className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                          Pick Custom Playlist Folder...
                        </button>
                      )}

                      {activePlaylistOverride && onResetPlaylistFolder && (
                        <button
                          type="button"
                          onClick={async () => {
                            setFolderMenuOpen(false);
                            await onResetPlaylistFolder(activePlaylist.id);
                          }}
                          className="flex w-full items-center gap-1.5 rounded-lg border border-zinc-800 px-2.5 py-1.5 text-left text-[11px] font-medium text-zinc-400 transition hover:border-amber-500/40 hover:text-amber-300"
                        >
                          <FolderX className="h-3.5 w-3.5 shrink-0" />
                          Reset to Default ({defaultSubfolderName})
                        </button>
                      )}

                      {onSyncExternalFiles &&
                        (folderStatus?.permission === 'granted' ||
                          activePlaylistOverride?.permission === 'granted') && (
                          <button
                            type="button"
                            disabled={isSyncingExternal}
                            onClick={async () => {
                              setFolderMenuOpen(false);
                              await onSyncExternalFiles(true);
                            }}
                            className="flex w-full items-center gap-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-left text-[11px] font-semibold text-amber-300 transition hover:bg-amber-500/20 disabled:opacity-50"
                          >
                            <RefreshCw
                              className={`h-3.5 w-3.5 shrink-0 ${
                                isSyncingExternal ? 'animate-spin' : ''
                              }`}
                            />
                            Sync External Files Now
                          </button>
                        )}
                    </div>
                  </div>
                )}
              </div>
            )}

            {activePlaylist?.isOwner !== false && (
              <>
                {hasYouTubeSource && (
                  <button
                    type="button"
                    disabled={!isOnline || isSyncingActive}
                    onClick={() => activePlaylist && onSyncPlaylist?.(activePlaylist.id, true)}
                    title={
                      isSyncingActive
                        ? 'Checking YouTube for new episodes...'
                        : `Sync YouTube playlist (${formatRelativeSync(activePlaylist.lastSyncedAt)})`
                    }
                    aria-label="Sync YouTube playlist"
                    className={`shrink-0 rounded-xl border p-1.5 transition disabled:opacity-50 ${
                      isSyncingActive
                        ? 'border-amber-500/50 bg-amber-500/15 text-amber-400'
                        : 'border-zinc-800 bg-obsidian-950 text-zinc-400 hover:border-amber-500/40 hover:text-amber-300'
                    }`}
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${isSyncingActive ? 'animate-spin' : ''}`} />
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => activePlaylist && onToggleSharePlaylist?.(activePlaylist.id)}
                  title={
                    activePlaylist?.isSharedWithFriends
                      ? 'Shared with Friends (click to make private)'
                      : 'Private Playlist (click to share with friends)'
                  }
                  className={`shrink-0 rounded-xl border p-1.5 transition ${
                    activePlaylist?.isSharedWithFriends
                      ? 'border-sky-500/50 bg-sky-500/15 text-sky-300'
                      : 'border-zinc-800 bg-obsidian-950 text-zinc-400 hover:border-zinc-700 hover:text-white'
                  }`}
                >
                  <Users className="h-3.5 w-3.5" />
                </button>

                <button
                  type="button"
                  onClick={() => {
                    if (!activePlaylist) return;
                    setPlaylistFormMode('rename');
                    setPlaylistNameDraft(activePlaylist.name);
                  }}
                  title="Rename Playlist"
                  className="shrink-0 rounded-xl border border-zinc-800 bg-obsidian-950 p-1.5 text-zinc-400 transition hover:border-zinc-700 hover:text-white"
                >
                  <Pencil className="h-3.5 w-3.5" />
                </button>

                {playlists.filter((p) => p.isOwner !== false).length > 1 && (
                  <button
                    type="button"
                    onClick={() => activePlaylist && onDeletePlaylist?.(activePlaylist.id)}
                    title="Delete Playlist"
                    className="shrink-0 rounded-xl border border-zinc-800 bg-obsidian-950 p-1.5 text-zinc-400 transition hover:border-red-500/40 hover:text-red-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </>
            )}
          </div>

          {/* Filter Pill (All | Downloaded) + Sync External Files + Selective Bulk Mode Toggle */}
          <div className="hidden">
            <div className="flex items-center rounded-xl border border-zinc-800 bg-obsidian-950 p-0.5 text-[11px] font-semibold">
              <button
                type="button"
                onClick={() => setFilterMode('all')}
                className={`rounded-lg px-2.5 py-1 transition ${
                  filterMode === 'all'
                    ? 'bg-obsidian-800 text-white shadow-sm'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                All ({queue.length})
              </button>
              <button
                type="button"
                onClick={() => setFilterMode('downloaded')}
                className={`flex items-center gap-1 rounded-lg px-2.5 py-1 transition ${
                  filterMode === 'downloaded'
                    ? 'bg-emerald-500/20 text-emerald-300 shadow-sm'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                <HardDrive className="h-3 w-3" />
                Downloaded ({downloadedCount})
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              {folderStatus?.supported &&
                onSyncExternalFiles &&
                (folderStatus?.linked || activePlaylistOverride) && (
                  <button
                    type="button"
                    disabled={isSyncingExternal}
                    onClick={() => {
                      if (
                        folderStatus?.linked &&
                        folderStatus?.permission !== 'granted' &&
                        !activePlaylistOverride
                      ) {
                        onReconnectDeviceFolder?.();
                      } else {
                        onSyncExternalFiles(true);
                      }
                    }}
                    title={`Scan '${activeFolderPathLabel}' for externally downloaded files (≥92% title match)`}
                    className="inline-flex items-center gap-1 rounded-xl border border-zinc-800 bg-obsidian-950 px-2 py-1 text-[11px] font-semibold text-emerald-300 transition hover:border-emerald-500/40 hover:text-emerald-200 disabled:opacity-45"
                  >
                    <RefreshCw
                      className={`h-3 w-3 ${isSyncingExternal ? 'animate-spin' : ''}`}
                    />
                    <span>Sync External Files</span>
                  </button>
                )}

              <button
                type="button"
                disabled={visibleQueue.length === 0 && !bulkMode}
                onClick={() => {
                  setBulkMode((prev) => {
                    const next = !prev;
                    if (!next) setSelectedIds(new Set());
                    return next;
                  });
                }}
                className={`inline-flex items-center gap-1 rounded-xl border px-2.5 py-1 text-[11px] font-semibold transition disabled:opacity-40 ${
                  bulkMode
                    ? 'border-amber-500/60 bg-amber-500 text-black'
                    : 'border-zinc-800 bg-obsidian-950 text-zinc-300 hover:border-zinc-700 hover:text-white'
                }`}
              >
                <CheckSquare className="h-3.5 w-3.5" />
                {bulkMode ? 'Done' : 'Select'}
              </button>
            </div>
          </div>

          {/* Near-Match Guard Indicator (75% <= similarity < 92% — manual review, never silent-bound) */}
          {activeNearMatches.length > 0 && (
            <div className="space-y-1.5 rounded-xl border border-amber-500/35 bg-amber-500/10 p-2 text-[10px]">
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => setShowNearMatchReview((prev) => !prev)}
                  className="flex min-w-0 items-center gap-1.5 text-left font-semibold text-amber-300 hover:text-amber-200"
                >
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">
                    {activeNearMatches.length} unmatched file
                    {activeNearMatches.length === 1 ? '' : 's'} in &lsquo;{activeFolderPathLabel}&rsquo;
                    (75–91% title match — click to review)
                  </span>
                </button>
                {onDismissNearMatches && (
                  <button
                    type="button"
                    onClick={() => onDismissNearMatches(activePlaylist.id)}
                    title="Dismiss near-match notice"
                    className="shrink-0 rounded p-0.5 text-zinc-400 hover:text-white"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>

              {showNearMatchReview && (
                <div className="space-y-1.5 border-t border-amber-500/20 pt-1.5">
                  {activeNearMatches.map((nm) => (
                    <div
                      key={`${nm.fileName}:${nm.itemId}`}
                      className="flex items-center justify-between gap-2 rounded-lg bg-obsidian-950/85 px-2 py-1.5"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-mono text-[10px] text-zinc-200" title={nm.fileName}>
                          File: {nm.fileName}
                        </p>
                        <p className="truncate text-[10px] text-zinc-400" title={nm.itemTitle}>
                          Closest ({Math.round(nm.score * 100)}%): {nm.itemTitle}
                        </p>
                      </div>
                      {onBindNearMatch && (
                        <button
                          type="button"
                          onClick={() => onBindNearMatch(activePlaylist.id, nm)}
                          className="shrink-0 rounded-md bg-emerald-500 px-2 py-1 text-[10px] font-bold text-black hover:bg-emerald-400"
                        >
                          Bind
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Bulk Select Helper Row & Action Bar */}
          {bulkMode && (
            <div className="space-y-2 rounded-xl border border-amber-500/35 bg-obsidian-950/95 p-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <span className="font-semibold text-amber-300">
                  {selectedItems.length} selected
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={handleSelectAllVisible}
                    className="rounded-md border border-zinc-700 bg-obsidian-800 px-2 py-0.5 text-[10px] font-semibold text-zinc-200 hover:border-amber-500/40 hover:text-white"
                  >
                    Select All Visible ({visibleQueue.length})
                  </button>
                  {selectedItems.length > 0 && (
                    <button
                      type="button"
                      onClick={handleClearSelection}
                      className="rounded-md border border-zinc-800 px-2 py-0.5 text-[10px] font-medium text-zinc-400 hover:text-white"
                    >
                      Clear
                    </button>
                  )}
                </div>
              </div>

              {/* Format & Quality Selector for Bulk Downloads */}
              {bulkDownloadEligible.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-zinc-800/80 pt-1.5">
                  <div className="flex rounded-lg bg-obsidian-900 p-0.5 text-[10px] font-bold">
                    <button
                      type="button"
                      onClick={() => setBatchFormat('mp4')}
                      className={`rounded-md px-2 py-0.5 transition ${
                        batchFormat === 'mp4'
                          ? 'bg-emerald-500 text-black'
                          : 'text-zinc-400 hover:text-white'
                      }`}
                    >
                      MP4
                    </button>
                    <button
                      type="button"
                      onClick={() => setBatchFormat('mp3')}
                      className={`rounded-md px-2 py-0.5 transition ${
                        batchFormat === 'mp3'
                          ? 'bg-emerald-500 text-black'
                          : 'text-zinc-400 hover:text-white'
                      }`}
                    >
                      MP3
                    </button>
                  </div>

                  {batchFormat === 'mp4' && (
                    <div className="flex rounded-lg bg-obsidian-900 p-0.5 text-[10px] font-bold">
                      {VIDEO_QUALITY_OPTIONS.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => onChangeVideoQuality?.(opt.id)}
                          className={`rounded-md px-1.5 py-0.5 transition ${
                            videoQuality === opt.id
                              ? 'bg-amber-500 text-black'
                              : 'text-zinc-400 hover:text-white'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Live Bulk Folder / Cloud Transfer Progress */}
              {bulkProgress && (
                <div className="space-y-1 rounded-lg border border-sky-500/35 bg-sky-500/10 px-2.5 py-1.5 text-[10px] font-semibold text-sky-300">
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                      <span className="truncate">{bulkProgress.label}</span>
                    </span>
                    <span className="shrink-0 font-mono">
                      {bulkProgress.current}/{bulkProgress.total}
                    </span>
                  </div>
                </div>
              )}

              {/* Bulk Action Buttons (rendered whenever 1+ items are checked) */}
              {selectedItems.length > 0 && (
                <div className="grid grid-cols-1 gap-1.5 pt-0.5">
                  <button
                    type="button"
                    disabled={bulkDownloadEligible.length === 0}
                    onClick={async () => {
                      const res = await onBulkDownloadSelected?.(
                        bulkDownloadEligible,
                        batchFormat,
                        videoQuality
                      );
                      // Only clear checkboxes AFTER items are safely stored in downloadQueue & localStorage!
                      if (res?.persisted !== false) {
                        setBulkMode(false);
                        setSelectedIds(new Set());
                      }
                    }}
                    className="flex items-center justify-center gap-1.5 rounded-lg bg-emerald-500/15 px-2.5 py-1.5 text-[11px] font-bold text-emerald-300 ring-1 ring-emerald-500/35 transition hover:bg-emerald-500/25 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Server className="h-3.5 w-3.5" />
                    Download Selected ({bulkDownloadEligible.length})
                  </button>

                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      disabled={bulkSaveFolderEligible.length === 0 || Boolean(bulkProgress)}
                      onClick={async () => {
                        await onBulkSaveToFolder?.(bulkSaveFolderEligible);
                        setSelectedIds(new Set());
                      }}
                      title="Write checked IndexedDB videos (+ captions & dubs) directly into your linked Device Folder as {videoId}.mp4"
                      className="flex items-center justify-center gap-1 rounded-lg border border-amber-500/35 bg-amber-500/15 px-2 py-1.5 text-[11px] font-bold text-amber-300 transition hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <FolderOpen className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">
                        Save to Folder ({bulkSaveFolderEligible.length})
                      </span>
                    </button>

                    <button
                      type="button"
                      disabled={bulkSaveCloudEligible.length === 0 || Boolean(bulkProgress)}
                      onClick={async () => {
                        await onBulkSaveToCloud?.(bulkSaveCloudEligible);
                        setSelectedIds(new Set());
                      }}
                      title="Upload checked offline videos to Cloudflare R2 Cloud Vault and sync MongoDB"
                      className="flex items-center justify-center gap-1 rounded-lg border border-sky-500/35 bg-sky-500/15 px-2 py-1.5 text-[11px] font-bold text-sky-300 transition hover:bg-sky-500/25 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <CloudUpload className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">
                        Save to Cloud ({bulkSaveCloudEligible.length})
                      </span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {activePlaylist?.isOwner === false && (
            <div className="flex items-center gap-1.5 rounded-lg border border-sky-500/25 bg-sky-500/10 px-2.5 py-1 text-[10px] font-semibold text-sky-300">
              <Users className="h-3 w-3" />
              <span>Shared by {activePlaylist.ownerName || 'Friend'}</span>
            </div>
          )}

          {playlistFormMode && (
            <form
              onSubmit={handlePlaylistFormSubmit}
              className="flex items-center gap-1.5 rounded-xl border border-amber-500/40 bg-obsidian-950 p-1.5"
            >
              <input
                type="text"
                autoFocus
                value={playlistNameDraft}
                onChange={(e) => setPlaylistNameDraft(e.target.value)}
                placeholder={
                  playlistFormMode === 'create' ? 'New playlist name...' : 'Rename playlist...'
                }
                className="min-w-0 flex-1 bg-transparent px-2 py-1 text-xs text-white placeholder-zinc-500 focus:outline-none"
              />
              <button
                type="submit"
                className="rounded-lg bg-amber-500 px-2.5 py-1 text-[11px] font-bold text-black hover:bg-amber-400"
              >
                Save
              </button>
              <button
                type="button"
                onClick={() => {
                  setPlaylistFormMode(null);
                  setPlaylistNameDraft('');
                }}
                className="rounded-lg p-1 text-zinc-400 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </form>
          )}

          {localImportProgress && (
            <div className="flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-[11px] font-medium text-emerald-300">
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
              <span className="truncate">
                Importing {localImportProgress.current} of {localImportProgress.total} files...
              </span>
            </div>
          )}

          {/* Persistent Paused / Saved Download Queue Card (survives refresh & Sidecar offline!) */}
          {batchDownload && !batchDownload.isRunning && batchDownload.pendingCount > 0 && (
            <div className="space-y-2 rounded-xl border border-amber-500/45 bg-obsidian-950/95 p-2.5 shadow-lg">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="flex min-w-0 items-center gap-1.5 font-bold text-amber-300">
                  <Pause className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                  <span className="truncate">
                    {batchDownload.waitingForSignal
                      ? 'Signal lost — waiting to reconnect...'
                      : `Saved Download Queue (${batchDownload.pendingCount} ${
                          batchDownload.pendingCount === 1 ? 'item' : 'items'
                        })`}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={onClearDownloadQueue || onCancelPlaylistDownload}
                  title="Clear saved download queue"
                  className="shrink-0 rounded-md border border-red-500/30 bg-red-500/10 px-2 py-0.5 text-[10px] font-semibold text-red-400 hover:bg-red-500/20"
                >
                  {batchDownload.waitingForSignal ? 'Cancel' : 'Clear Queue'}
                </button>
              </div>

              <p className="text-[10px] leading-snug text-zinc-400">
                {batchDownload.waitingForSignal
                  ? `Preserved position (${batchDownload.pendingCount} remaining). Checking connection automatically every 15s...`
                  : batchDownload.awaitingReconnect
                  ? 'Sidecar was offline — your selected items are safely saved and will prompt to resume when back online.'
                  : 'Your download queue is paused and saved on this device.'}
              </p>

              <button
                type="button"
                onClick={onResumeDownloadQueue || onTogglePausePlaylistDownload}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-[11px] font-bold text-black transition hover:bg-emerald-400"
              >
                <Play className="h-3.5 w-3.5 fill-current" />
                {batchDownload.waitingForSignal
                  ? 'Resume Now'
                  : `Resume Queue (${batchDownload.pendingCount})`}
              </button>
            </div>
          )}

          {/* Unified Sticky Active 2-Lane Sidecar Queue Progress Bar */}
          {batchDownload && batchDownload.isRunning && (
            <div
              className={`space-y-1.5 rounded-xl border bg-obsidian-950/95 p-2.5 shadow-lg ${
                batchDownload.status === 'rate_limited' || batchDownload.isRateLimited
                  ? 'border-amber-500/50'
                  : 'border-emerald-500/40'
              }`}
            >
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span
                  className={`flex min-w-0 items-center gap-1.5 font-semibold ${
                    batchDownload.status === 'rate_limited' || batchDownload.isRateLimited
                      ? 'text-amber-300'
                      : 'text-emerald-300'
                  }`}
                >
                  {batchDownload.status === 'paused' ? (
                    <Pause className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                  ) : (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                  )}
                  <span
                    className="truncate"
                    title={batchDownload.laneText || batchDownload.phase || 'Downloading...'}
                  >
                    {batchDownload.status === 'paused'
                      ? `Paused • ${batchDownload.completed} of ${batchDownload.total}`
                      : batchDownload.laneText
                      ? `${batchDownload.laneText}${
                          batchDownload.speed ? ` • ${batchDownload.speed}` : ''
                        }`
                      : `${batchDownload.currentIndex}/${batchDownload.total} • ${
                          batchDownload.phase || 'Downloading...'
                        }${batchDownload.itemPct != null ? ` ${batchDownload.itemPct}%` : ''}${
                          batchDownload.speed ? ` • ${batchDownload.speed}` : ''
                        }`}
                  </span>
                </span>

                <div className="flex shrink-0 items-center gap-1">
                  {isAdmin && batchDownload.status === 'cooldown' && onSkipDownloadCooldown && (
                    <button
                      type="button"
                      onClick={onSkipDownloadCooldown}
                      title="Skip cooldown wait and start next download now"
                      className="rounded-md border border-indigo-400/40 bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-bold text-indigo-300 transition hover:bg-indigo-500/25"
                    >
                      Skip Wait
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={onTogglePausePlaylistDownload}
                    title={
                      batchDownload.status === 'paused'
                        ? 'Resume queue'
                        : 'Pause queue after current step'
                    }
                    className="rounded-md border border-zinc-700 bg-obsidian-800 p-1 text-zinc-200 hover:border-amber-500/50 hover:text-amber-300"
                  >
                    {batchDownload.status === 'paused' ? (
                      <Play className="h-3 w-3 fill-current" />
                    ) : (
                      <Pause className="h-3 w-3" />
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={onCancelPlaylistDownload}
                    title="Cancel all remaining downloads (completed files stay saved)"
                    className="rounded-md border border-red-500/30 bg-red-500/10 p-1 text-red-400 hover:bg-red-500/20"
                  >
                    <Square className="h-3 w-3 fill-current" />
                  </button>
                </div>
              </div>

              {batchDownload.fetching && batchDownload.saving ? (
                <div className="space-y-0.5 text-[10px] text-zinc-400">
                  <p className="truncate">
                    <span className="font-semibold text-emerald-300/90">Lane 1 (PC): </span>
                    {batchDownload.fetching.title}
                  </p>
                  <p className="truncate">
                    <span className="font-semibold text-sky-300/90">Lane 2 (Device): </span>
                    {batchDownload.saving.title}
                  </p>
                </div>
              ) : (
                batchDownload.activeItemTitle && (
                  <p className="truncate text-[10px] text-zinc-400">
                    {batchDownload.status === 'cooldown'
                      ? 'Up next: '
                      : batchDownload.status === 'backoff'
                      ? 'Auto-retrying: '
                      : batchDownload.saving
                      ? 'Saving to device: '
                      : 'Current: '}
                    {batchDownload.activeItemTitle}
                  </p>
                )
              )}

              <div className="h-1.5 w-full overflow-hidden rounded-full bg-obsidian-800">
                <div
                  className={`h-full rounded-full bg-emerald-400 transition-all duration-300 ${
                    batchDownload.isFinalizing ||
                    String(batchDownload.phase || '').toLowerCase().includes('finalizing')
                      ? 'animate-pulse bg-sky-400'
                      : ''
                  }`}
                  style={{
                    width: `${Math.min(
                      100,
                      Math.round(
                        ((batchDownload.completed +
                          (batchDownload.fetching?.pct != null
                            ? (batchDownload.fetching.pct / 100) * 0.5
                            : 0) +
                          (batchDownload.saving?.pct != null
                            ? 0.5 + (batchDownload.saving.pct / 100) * 0.5
                            : batchDownload.itemPct != null && !batchDownload.fetching
                            ? batchDownload.itemPct / 100
                            : 0)) /
                          Math.max(1, batchDownload.total)) *
                          100
                      )
                    )}%`,
                  }}
                />
              </div>
            </div>
          )}

          {!bulkMode && !batchDownload && pendingYouTubeCount > 0 && filterMode === 'all' && (
            <div className="space-y-1.5 rounded-xl border border-emerald-500/25 bg-emerald-500/5 p-1.5">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <div className="flex rounded-lg bg-obsidian-950 p-0.5 text-[10px] font-bold">
                  <button
                    type="button"
                    onClick={() => setBatchFormat('mp4')}
                    className={`rounded-md px-2 py-1 transition ${
                      batchFormat === 'mp4'
                        ? 'bg-emerald-500 text-black'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    MP4
                  </button>
                  <button
                    type="button"
                    onClick={() => setBatchFormat('mp3')}
                    className={`rounded-md px-2 py-1 transition ${
                      batchFormat === 'mp3'
                        ? 'bg-emerald-500 text-black'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    MP3
                  </button>
                </div>

                {batchFormat === 'mp4' && (
                  <div
                    className="flex rounded-lg bg-obsidian-950 p-0.5 text-[10px] font-bold"
                    title="Select video quality for MP4 downloads"
                  >
                    {VIDEO_QUALITY_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => onChangeVideoQuality?.(opt.id)}
                        className={`rounded-md px-1.5 py-1 transition ${
                          videoQuality === opt.id
                            ? 'bg-amber-500 text-black'
                            : 'text-zinc-400 hover:text-white'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={() =>
                  activePlaylist &&
                  onStartPlaylistDownload?.(activePlaylist, batchFormat, videoQuality)
                }
                className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-emerald-500/15 px-2.5 py-1.5 text-[11px] font-bold text-emerald-300 ring-1 ring-emerald-500/35 transition hover:bg-emerald-500/25"
              >
                <Download className="h-3.5 w-3.5" />
                Download Playlist Offline ({pendingYouTubeCount})
              </button>
            </div>
          )}
        </div>
      )}

      {/* Independently Scrollable Lecture List */}
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1">
        {items.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-zinc-800 py-10 text-center">
            <p className="text-xs font-medium text-zinc-400">
              {tab === 'queue'
                ? filterMode === 'downloaded'
                  ? `No downloaded lectures in "${activePlaylist?.name || 'Study Queue'}" yet`
                  : `"${activePlaylist?.name || 'Study Queue'}" is empty`
                : 'No watch history yet'}
            </p>
            <p className="mt-1 px-4 text-[11px] text-zinc-600">
              {tab === 'queue' && filterMode === 'downloaded'
                ? 'Switch filter back to "All" and click Sidecar on any lecture to save it offline'
                : 'Paste a YouTube, playlist, Vimeo, direct URL, or import local MP4/MP3 files above'}
            </p>
          </div>
        ) : tab === 'queue' ? (
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={handleDragEnd}
          >
            <SortableContext items={sortableIds} strategy={verticalListSortingStrategy}>
              {visibleQueue.map((item, idx) => {
                const itemId = item.id || item.videoId;
                return (
                  <SortableQueueCard
                    key={itemId}
                    item={item}
                    idx={idx}
                    totalCount={visibleQueue.length}
                    viewMode={viewMode}
                    isSortable={canReorder}
                    bulkMode={bulkMode}
                    isSelected={selectedIds.has(itemId)}
                    onToggleSelect={toggleSelectItem}
                    isActive={itemId === activeItemId}
                    isOnline={isOnline}
                    sidecarConfigured={sidecarConfigured}
                    r2Configured={r2Configured}
                    r2Transfer={r2Transfer}
                    canManageCloudItem={
                      activePlaylist?.isOwner !== false || currentUser?.role === 'admin'
                    }
                    isExpanded={expandedCopyId === itemId}
                    isCopied={copiedId === itemId}
                    queueEntry={sidecarQueueById.get(itemId) || null}
                    downloadError={batchErrors[itemId] || item.downloadError}
                    onSelectVideo={onSelectVideo}
                    onMoveQueueItem={canReorder ? onMoveQueueItem : null}
                    onRemove={activePlaylist?.isOwner !== false ? onRemoveFromQueue : null}
                    onDeleteLocalFile={onDeleteLocalFile}
                    onExportLocalFile={onExportLocalFile}
                    onForceRedownload={onForceRedownload}
                    isAdmin={isAdmin}
                    onTogglePinOffline={onTogglePinOffline}
                    onUploadToR2={onUploadToR2}
                    onSaveR2Offline={onSaveR2Offline}
                    onDeleteFromR2={onDeleteFromR2}
                    onCopyUrl={handleCopyUrl}
                    onToggleExpand={(id) =>
                      setExpandedCopyId((prev) => (prev === id ? null : id))
                    }
                    onOpenExternalConverter={handleOpenExternalConverter}
                    onTriggerReplaceFile={triggerReplaceFile}
                    onFetchViaSidecar={onFetchViaSidecar}
                    onCancelQueuedDownload={onCancelQueuedDownload}
                    folderNeedsReconnect={Boolean(
                      activePlaylistOverride
                        ? activePlaylistOverride.permission !== 'granted'
                        : folderStatus?.linked && folderStatus?.permission !== 'granted'
                    )}
                    onReconnectDeviceFolder={onReconnectDeviceFolder}
                    videoQuality={videoQuality}
                    tab="queue"
                    reorderMode={reorderMode}
                  />
                );
              })}
            </SortableContext>
          </DndContext>
        ) : (
          history.map((item, idx) => {
            const itemId = item.id || item.videoId;
            return (
              <SortableQueueCard
                key={itemId}
                item={item}
                idx={idx}
                totalCount={history.length}
                viewMode={viewMode}
                isSortable={false}
                bulkMode={false}
                isActive={itemId === activeItemId}
                isOnline={isOnline}
                sidecarConfigured={sidecarConfigured}
                r2Configured={r2Configured}
                r2Transfer={r2Transfer}
                canManageCloudItem={true}
                isExpanded={expandedCopyId === itemId}
                isCopied={copiedId === itemId}
                queueEntry={sidecarQueueById.get(itemId) || null}
                downloadError={batchErrors[itemId] || item.downloadError}
                onSelectVideo={onSelectVideo}
                onMoveQueueItem={null}
                onRemove={onDeleteHistoryItem}
                onDeleteLocalFile={onDeleteLocalFile}
                onExportLocalFile={onExportLocalFile}
                onTogglePinOffline={onTogglePinOffline}
                onUploadToR2={onUploadToR2}
                onSaveR2Offline={onSaveR2Offline}
                onDeleteFromR2={onDeleteFromR2}
                onCopyUrl={handleCopyUrl}
                onToggleExpand={(id) =>
                  setExpandedCopyId((prev) => (prev === id ? null : id))
                }
                onOpenExternalConverter={handleOpenExternalConverter}
                onTriggerReplaceFile={triggerReplaceFile}
                onFetchViaSidecar={onFetchViaSidecar}
                onCancelQueuedDownload={onCancelQueuedDownload}
                folderNeedsReconnect={Boolean(
                  folderStatus?.linked && folderStatus?.permission !== 'granted'
                )}
                onReconnectDeviceFolder={onReconnectDeviceFolder}
                videoQuality={videoQuality}
                tab="history"
              />
            );
          })
        )}
      </div>
    </aside>
  );
}
