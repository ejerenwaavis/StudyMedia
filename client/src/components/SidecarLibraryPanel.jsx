import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  HardDrive,
  RefreshCw,
  Search,
  Trash2,
  Pencil,
  Check,
  X,
  AlertCircle,
  Loader2,
} from 'lucide-react';
import {
  fetchSidecarCacheLibrary,
  deleteSidecarCacheItem,
  renameSidecarCacheItem,
} from '../utils/sidecarClient';

function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(1)} GB`;
  if (b >= 1024 ** 2) return `${(b / 1024 ** 2).toFixed(1)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(0)} KB`;
  return `${b} B`;
}

export default function SidecarLibraryPanel({ sidecarUrl, sidecarApiKey, sidecarAdminKey }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [busyKey, setBusyKey] = useState(null);
  const [editingKey, setEditingKey] = useState(null);
  const [editTitle, setEditTitle] = useState('');

  const loadLibrary = useCallback(async () => {
    if (!sidecarUrl?.trim()) {
      setError('Configure your Home Sidecar URL in General settings first.');
      setData(null);
      return;
    }
    setLoading(true);
    setError('');
    try {
      const resp = await fetchSidecarCacheLibrary({
        baseUrl: sidecarUrl,
        apiKey: sidecarApiKey,
        adminKey: sidecarAdminKey,
      });
      setData(resp);
    } catch (err) {
      setError(err?.message || 'Failed to load Sidecar Library.');
    } finally {
      setLoading(false);
    }
  }, [sidecarUrl, sidecarApiKey, sidecarAdminKey]);

  useEffect(() => {
    loadLibrary();
  }, [loadLibrary]);

  const filteredItems = useMemo(() => {
    const items = Array.isArray(data?.items) ? data.items : [];
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (it) =>
        String(it.title || '').toLowerCase().includes(q) ||
        String(it.fileName || '').toLowerCase().includes(q) ||
        String(it.videoId || '').toLowerCase().includes(q)
    );
  }, [data, query]);

  const handleDelete = async (item) => {
    if (!item?.key) return;
    setBusyKey(item.key);
    setError('');
    try {
      await deleteSidecarCacheItem({
        baseUrl: sidecarUrl,
        apiKey: sidecarApiKey,
        adminKey: sidecarAdminKey,
        key: item.key,
      });
      await loadLibrary();
    } catch (err) {
      setError(err?.message || 'Failed to delete cached item.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaveRename = async (item) => {
    const trimmed = editTitle.trim();
    if (!trimmed || !item?.key) return;
    setBusyKey(item.key);
    setError('');
    try {
      await renameSidecarCacheItem({
        baseUrl: sidecarUrl,
        apiKey: sidecarApiKey,
        adminKey: sidecarAdminKey,
        key: item.key,
        title: trimmed,
      });
      setEditingKey(null);
      setEditTitle('');
      await loadLibrary();
    } catch (err) {
      setError(err?.message || 'Failed to rename cached item.');
    } finally {
      setBusyKey(null);
    }
  };

  const totalBytes = Number(data?.totalBytes) || 0;
  const maxBytes = Number(data?.maxBytes) || 50 * 1024 ** 3;
  const usedPct = Math.min(100, Math.round((totalBytes / Math.max(1, maxBytes)) * 100));

  return (
    <div className="space-y-3">
      {/* Storage Bar */}
      <div className="rounded-xl border border-zinc-800 bg-obsidian-950 p-3.5">
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-zinc-300">
            <HardDrive className="h-3.5 w-3.5 text-indigo-400" />
            Sidecar SSD Library
          </span>
          <button
            type="button"
            disabled={loading}
            onClick={loadLibrary}
            className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-obsidian-900 px-2.5 py-1 text-[11px] font-semibold text-zinc-200 transition hover:bg-obsidian-800 disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>

        <div className="mb-2 h-2 w-full overflow-hidden rounded-full bg-obsidian-800">
          <div
            className="h-full rounded-full bg-indigo-400 transition-all"
            style={{ width: `${Math.max(usedPct, totalBytes > 0 ? 2 : 0)}%` }}
          />
        </div>

        <p className="font-mono text-[11px] text-zinc-400">
          {data
            ? `${formatBytes(totalBytes)} / ${data.maxGb || 50} GB used • ${data.count || 0} file${
                data.count === 1 ? '' : 's'
              }`
            : loading
            ? 'Loading Sidecar cache...'
            : 'No cache stats loaded'}
        </p>
      </div>

      {/* Search Filter */}
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search cached videos by title, filename, or ID..."
          className="w-full rounded-xl border border-zinc-800 bg-obsidian-950 py-2 pl-9 pr-3 text-xs text-white placeholder-zinc-500 focus:border-indigo-400/60 focus:outline-none"
        />
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-xl border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-300">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Cached Items List */}
      <div className="max-h-72 space-y-1.5 overflow-y-auto pr-1">
        {loading && !data ? (
          <div className="flex items-center justify-center py-8 text-xs text-zinc-400">
            <Loader2 className="mr-2 h-4 w-4 animate-spin text-indigo-400" />
            Loading cached videos...
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="rounded-xl border border-dashed border-zinc-800 px-4 py-8 text-center text-xs text-zinc-500">
            {query ? 'No cached files match your search.' : 'Sidecar SSD cache is currently empty.'}
          </div>
        ) : (
          filteredItems.map((item) => {
            const isEditing = editingKey === item.key;
            const isBusy = busyKey === item.key;
            return (
              <div
                key={item.key}
                className="flex flex-col gap-1.5 rounded-xl border border-zinc-800/80 bg-obsidian-950 p-2.5"
              >
                {isEditing ? (
                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      value={editTitle}
                      onChange={(e) => setEditTitle(e.target.value)}
                      autoFocus
                      className="min-w-0 flex-1 rounded-lg border border-indigo-400/60 bg-obsidian-900 px-2.5 py-1 text-xs text-white focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleSaveRename(item)}
                      className="rounded-lg bg-emerald-500/20 p-1.5 text-emerald-300 hover:bg-emerald-500/30 disabled:opacity-50"
                      title="Save rename"
                    >
                      <Check className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setEditingKey(null);
                        setEditTitle('');
                      }}
                      className="rounded-lg bg-zinc-800 p-1.5 text-zinc-300 hover:bg-zinc-700"
                      title="Cancel"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ) : (
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-semibold text-zinc-100" title={item.title}>
                        {item.title}
                      </p>
                      <p className="mt-0.5 truncate font-mono text-[10px] text-zinc-500">
                        {String(item.format || 'mp4').toUpperCase()} • {item.quality || 'max'} •{' '}
                        {formatBytes(item.fileSize)}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => {
                          setEditingKey(item.key);
                          setEditTitle(item.title || item.sanitizedTitle || '');
                        }}
                        className="rounded-lg border border-zinc-800 bg-obsidian-900 p-1.5 text-zinc-300 transition hover:border-indigo-400/50 hover:text-indigo-300 disabled:opacity-50"
                        title="Rename cached file"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleDelete(item)}
                        className="rounded-lg border border-red-500/25 bg-red-500/10 p-1.5 text-red-400 transition hover:bg-red-500/20 disabled:opacity-50"
                        title="Delete from Sidecar SSD cache"
                      >
                        {isBusy ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
