import React, { useState, useEffect, useCallback } from 'react';
import {
  RefreshCw,
  Copy,
  Check,
  Trash2,
  Search,
  AlertCircle,
  Loader2,
  Terminal,
} from 'lucide-react';
import { fetchSidecarOpLogs, clearSidecarOpLogs } from '../utils/sidecarClient';

export default function SidecarLogsPanel({ sidecarUrl, sidecarApiKey, sidecarAdminKey }) {
  const [lines, setLines] = useState([]);
  const [totalMatched, setTotalMatched] = useState(0);
  const [videoIdFilter, setVideoIdFilter] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [clearing, setClearing] = useState(false);

  const loadLogs = useCallback(async (overrideFilter) => {
    if (!sidecarUrl?.trim()) {
      setError('Configure your Home Sidecar URL in General settings first.');
      setLines([]);
      return;
    }
    const activeFilter = overrideFilter !== undefined ? overrideFilter : videoIdFilter;
    setLoading(true);
    setError('');
    try {
      const resp = await fetchSidecarOpLogs({
        baseUrl: sidecarUrl,
        apiKey: sidecarApiKey,
        adminKey: sidecarAdminKey,
        lines: 200,
        videoId: activeFilter.trim(),
      });
      setLines(Array.isArray(resp?.lines) ? resp.lines : []);
      setTotalMatched(Number(resp?.totalMatched) || 0);
    } catch (err) {
      setError(err?.message || 'Failed to load operation logs.');
    } finally {
      setLoading(false);
    }
  }, [sidecarUrl, sidecarApiKey, sidecarAdminKey, videoIdFilter]);

  useEffect(() => {
    loadLogs();
  }, [loadLogs]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleClear = async () => {
    setClearing(true);
    setError('');
    try {
      await clearSidecarOpLogs({
        baseUrl: sidecarUrl,
        apiKey: sidecarApiKey,
        adminKey: sidecarAdminKey,
      });
      setLines([]);
      setTotalMatched(0);
    } catch (err) {
      setError(err?.message || 'Failed to clear logs.');
    } finally {
      setClearing(false);
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-obsidian-950 p-3">
        <span className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-zinc-300">
          <Terminal className="h-3.5 w-3.5 text-emerald-400" />
          Operation Logs
          <span className="font-mono text-[10px] font-normal text-zinc-500">
            ({totalMatched} line{totalMatched === 1 ? '' : 's'})
          </span>
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={loading}
            onClick={() => loadLogs()}
            className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-obsidian-900 px-2 py-1 text-[11px] font-semibold text-zinc-200 transition hover:bg-obsidian-800 disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <button
            type="button"
            disabled={lines.length === 0}
            onClick={handleCopy}
            className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-obsidian-900 px-2 py-1 text-[11px] font-semibold text-zinc-200 transition hover:bg-obsidian-800 disabled:opacity-40"
          >
            {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
            {copied ? 'Copied' : 'Copy'}
          </button>
          <button
            type="button"
            disabled={clearing || lines.length === 0}
            onClick={handleClear}
            className="inline-flex items-center gap-1 rounded-lg border border-red-500/25 bg-red-500/10 px-2 py-1 text-[11px] font-semibold text-red-400 transition hover:bg-red-500/20 disabled:opacity-40"
          >
            <Trash2 className="h-3 w-3" />
            Clear
          </button>
        </div>
      </div>

      {/* Filter by Video ID */}
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
        <input
          type="text"
          value={videoIdFilter}
          onChange={(e) => setVideoIdFilter(e.target.value)}
          placeholder="Filter by 6-char Video ID (e.g. dQw4w9)..."
          className="w-full rounded-xl border border-zinc-800 bg-obsidian-950 py-2 pl-9 pr-3 font-mono text-xs text-white placeholder-zinc-500 focus:border-emerald-400/60 focus:outline-none"
        />
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-xl border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-300">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <div className="max-h-72 overflow-auto rounded-xl border border-zinc-800 bg-black/75 p-3 font-mono text-[10px] leading-relaxed text-zinc-300">
        {loading && lines.length === 0 ? (
          <div className="flex items-center justify-center py-6 text-zinc-400">
            <Loader2 className="mr-2 h-4 w-4 animate-spin text-emerald-400" />
            Loading operationlog.txt...
          </div>
        ) : lines.length === 0 ? (
          <p className="py-6 text-center text-zinc-500">
            {videoIdFilter ? `No log entries matching [${videoIdFilter.slice(0, 6)}].` : 'operationlog.txt is empty.'}
          </p>
        ) : (
          <pre className="whitespace-pre-wrap break-all">
            {lines.join('\n')}
          </pre>
        )}
      </div>
    </div>
  );
}
