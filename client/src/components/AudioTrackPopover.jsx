import React, { useState, useRef, useEffect } from 'react';
import {
  Languages,
  Check,
  HardDrive,
  Cloud,
  Sparkles,
  Loader2,
  AlertCircle,
  Clock,
} from 'lucide-react';
import {
  checkSidecarHealth,
  DUB_LANGUAGES,
  DUB_VOICES_BY_LANG,
} from '../utils/sidecarClient';

/**
 * Reusable Audio Track & Kokoro-82M AI Dubbing popover.
 * Opens upward so Fullscreen HUDs and mobile screens never clip options.
 */
export default function AudioTrackPopover({
  tracks = [{ id: 'original', lang: 'original', label: 'Original Audio', isOriginal: true }],
  activeTrackId = 'original',
  hasCaptions = false,
  hasYouTubeUrl = false,
  supportsDualAudio = false,
  sidecarConfigured = false,
  sidecarUrl = '',
  sidecarApiKey = '',
  dubProgress = null, // null | { phase, percent }
  dubError = null,
  queuedDubs = [],
  isQueueingDub = false,
  switchingTrackId = null,
  onSelectTrack,
  onGenerateDub,
  onQueueBackgroundDub,
  onOpenChange,
  variant = 'study', // 'study' | 'hud'
  align = 'right', // 'left' | 'right' | 'center'
}) {
  const [open, setOpen] = useState(false);
  const [sidecarOnline, setSidecarOnline] = useState(false);
  const [checkingSidecar, setCheckingSidecar] = useState(false);
  const [selectedLang, setSelectedLang] = useState('es');
  const [selectedVoice, setSelectedVoice] = useState('ef_dora');
  const rootRef = useRef(null);

  const setOpenState = (next) => {
    setOpen(next);
    onOpenChange?.(next);
  };

  // Close on click-outside or Escape
  useEffect(() => {
    if (!open) return;
    const handleOutside = (e) => {
      if (rootRef.current && !rootRef.current.contains(e.target)) {
        setOpenState(false);
      }
    };
    const handleKey = (e) => {
      if (e.key === 'Escape') setOpenState(false);
    };
    document.addEventListener('pointerdown', handleOutside);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('pointerdown', handleOutside);
      document.removeEventListener('keydown', handleKey);
    };
  }, [open]);

  // Probe Home Sidecar health when popover opens so the Generate section reflects live status
  useEffect(() => {
    if (!open) return;
    if (!sidecarConfigured) {
      setSidecarOnline(false);
      setCheckingSidecar(false);
      return;
    }
    let cancelled = false;
    setCheckingSidecar(true);
    checkSidecarHealth(sidecarUrl, sidecarApiKey, 1500).then((res) => {
      if (cancelled) return;
      setSidecarOnline(Boolean(res.ok && res.data?.dubbingReady !== false));
      setCheckingSidecar(false);
    });
    return () => {
      cancelled = true;
    };
  }, [open, sidecarConfigured, sidecarUrl, sidecarApiKey]);

  // Keep default voice aligned whenever selectedLang changes
  useEffect(() => {
    const voices = DUB_VOICES_BY_LANG[selectedLang] || [];
    if (voices.length > 0 && !voices.some((v) => v.id === selectedVoice)) {
      setSelectedVoice(voices[0].id);
    }
  }, [selectedLang, selectedVoice]);

  const dubTracks = (tracks || []).filter((t) => !t.isOriginal && t.id !== 'original');
  const activeQueuedJobs = (queuedDubs || []).filter(
    (q) => q && (q.state === 'queued' || q.state === 'running')
  );
  const existingLangSet = new Set([
    ...dubTracks.map((t) => String(t.lang || '').toLowerCase().split('-')[0]),
    ...activeQueuedJobs.map((q) => String(q.targetLang || '').toLowerCase().split('-')[0]),
  ]);
  const remainingLanguages = DUB_LANGUAGES.filter((l) => !existingLangSet.has(l.code));
  const selectableLanguages = remainingLanguages.length > 0 ? remainingLanguages : DUB_LANGUAGES;

  // Auto-select first remaining language when popover opens
  useEffect(() => {
    if (!open) return;
    if (!selectableLanguages.some((l) => l.code === selectedLang) && selectableLanguages[0]) {
      setSelectedLang(selectableLanguages[0].code);
    }
  }, [open, selectableLanguages, selectedLang]);

  const isDubActive = activeTrackId && activeTrackId !== 'original';
  const isGenerating = Boolean(dubProgress);
  const hasBackgroundRunning = activeQueuedJobs.length > 0;
  const activeDub = dubTracks.find((t) => t.id === activeTrackId);

  const alignClass =
    align === 'left'
      ? 'left-0'
      : align === 'center'
      ? 'left-1/2 -translate-x-1/2'
      : 'right-0';

  const triggerClass =
    variant === 'hud'
      ? `flex items-center gap-1 rounded-full border px-2.5 py-1.5 text-xs font-semibold transition ${
          isGenerating
            ? 'border-emerald-400/70 bg-emerald-500/25 text-emerald-300'
            : isDubActive
            ? 'border-amber-400/70 bg-amber-500/25 text-amber-300'
            : hasBackgroundRunning
            ? 'border-sky-400/60 bg-sky-500/20 text-sky-200'
            : 'border-white/15 bg-black/45 text-zinc-100 hover:border-amber-400/60 hover:bg-white/15'
        }`
      : `flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold transition ${
          isGenerating
            ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
            : isDubActive
            ? 'border-amber-500/50 bg-amber-500/15 text-amber-400'
            : hasBackgroundRunning
            ? 'border-sky-500/45 bg-sky-500/15 text-sky-300'
            : 'border-zinc-700 bg-obsidian-800 text-zinc-200 hover:border-amber-500/60 hover:text-white'
        }`;

  const voicesForLang = DUB_VOICES_BY_LANG[selectedLang] || [];
  const canGenerateNow =
    !isGenerating && supportsDualAudio && hasCaptions && sidecarOnline && !checkingSidecar;
  const canQueueBackground =
    !isQueueingDub &&
    (hasCaptions || hasYouTubeUrl) &&
    sidecarOnline &&
    !checkingSidecar &&
    Boolean(onQueueBackgroundDub);

  return (
    <div
      ref={rootRef}
      onPointerDown={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      className="relative inline-block"
    >
      <button
        type="button"
        onClick={() => setOpenState(!open)}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={
          isGenerating
            ? `AI Dubbing: ${dubProgress.phase}`
            : isDubActive
            ? `Audio Track: ${activeDub?.label || activeTrackId}`
            : hasBackgroundRunning
            ? `${activeQueuedJobs.length} background dub(s) queued`
            : 'Audio Track & AI Dubbing'
        }
        className={triggerClass}
      >
        {isGenerating ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <Languages className="h-3.5 w-3.5" />
        )}
        <span className="font-mono text-[11px]">
          {isGenerating
            ? `${dubProgress.percent ?? 0}%`
            : isDubActive
            ? (activeDub?.lang || 'DUB').toUpperCase().slice(0, 3)
            : hasBackgroundRunning
            ? `Dub•${activeQueuedJobs.length}`
            : 'Dub'}
        </span>
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Audio tracks and AI dubbing"
          className={`absolute bottom-full ${alignClass} z-50 mb-2 w-76 max-w-[calc(100vw-1.5rem)] overflow-hidden rounded-xl border border-zinc-700/90 bg-obsidian-950/95 p-2 shadow-2xl backdrop-blur-md`}
        >
          <div className="mb-1 flex items-center justify-between px-1.5">
            <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-500">
              Audio Tracks
            </span>
            {dubTracks.length > 0 && (
              <span className="font-mono text-[9px] text-zinc-500">
                {dubTracks.length} AI dub{dubTracks.length === 1 ? '' : 's'}
              </span>
            )}
          </div>

          {/* Original Audio + Available Dubs */}
          <div className="space-y-1">
            <button
              type="button"
              disabled={Boolean(switchingTrackId)}
              onClick={() => {
                onSelectTrack?.('original');
                setOpenState(false);
              }}
              className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-semibold transition ${
                !isDubActive
                  ? 'bg-amber-500 text-black'
                  : 'text-zinc-200 hover:bg-obsidian-800 hover:text-white'
              }`}
            >
              <span>Original Audio</span>
              {!isDubActive && <Check className="h-3.5 w-3.5 shrink-0" />}
            </button>

            {dubTracks.map((track) => {
              const selected = activeTrackId === track.id;
              const isSwitching = switchingTrackId === track.id;
              return (
                <button
                  key={track.id}
                  type="button"
                  disabled={Boolean(switchingTrackId) || !supportsDualAudio}
                  onClick={() => {
                    onSelectTrack?.(track.id);
                    setOpenState(false);
                  }}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition disabled:opacity-50 ${
                    selected
                      ? 'bg-amber-500 font-semibold text-black'
                      : 'text-zinc-200 hover:bg-obsidian-800 hover:text-white'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-semibold">
                        {track.label || track.lang}
                      </span>
                      {track.isLocalCached ? (
                        <span
                          className={`inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[9px] font-bold ${
                            selected
                              ? 'bg-black/20 text-black'
                              : 'bg-emerald-500/15 text-emerald-400'
                          }`}
                        >
                          <HardDrive className="h-2.5 w-2.5" />
                          Offline Ready
                        </span>
                      ) : track.isCloudReady ? (
                        <span
                          className={`inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[9px] font-bold ${
                            selected ? 'bg-black/20 text-black' : 'bg-sky-500/15 text-sky-300'
                          }`}
                        >
                          <Cloud className="h-2.5 w-2.5" />
                          Cloud Ready
                        </span>
                      ) : null}
                    </div>
                    {track.voice && (
                      <p
                        className={`truncate font-mono text-[9px] ${
                          selected ? 'text-black/70' : 'text-zinc-500'
                        }`}
                      >
                        Kokoro • {track.voice}
                      </p>
                    )}
                  </div>
                  {isSwitching ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                  ) : selected ? (
                    <Check className="h-3.5 w-3.5 shrink-0" />
                  ) : null}
                </button>
              );
            })}
          </div>

          {/* Active Background Cron Queue Items */}
          {activeQueuedJobs.length > 0 && (
            <div className="mt-2 space-y-1 rounded-lg border border-sky-500/30 bg-sky-500/10 p-2">
              <p className="flex items-center gap-1 text-[9px] font-bold uppercase tracking-wider text-sky-300">
                <Clock className="h-2.5 w-2.5" />
                Background Dub Queue ({activeQueuedJobs.length})
              </p>
              {activeQueuedJobs.map((job) => (
                <div
                  key={job.queueId}
                  className="flex items-center justify-between gap-2 text-[10px] text-zinc-200"
                >
                  <span className="truncate font-semibold">
                    {job.targetLabel || job.targetLang?.toUpperCase()}
                    {job.voice ? ` (${job.voice})` : ''}
                  </span>
                  <span className="flex shrink-0 items-center gap-1 font-mono text-[9px] text-sky-300">
                    {job.state === 'running' ? (
                      <>
                        <Loader2 className="h-2.5 w-2.5 animate-spin" />
                        {job.percent ?? 0}%
                      </>
                    ) : (
                      'Queued'
                    )}
                  </span>
                </div>
              ))}
            </div>
          )}

          {/* Live Dubbing Progress Bar */}
          {isGenerating && (
            <div className="mt-2 rounded-lg border border-emerald-500/35 bg-emerald-500/10 p-2">
              <div className="mb-1 flex items-center justify-between gap-2 text-[10px] font-semibold text-emerald-300">
                <span className="flex min-w-0 items-center gap-1">
                  <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                  <span className="truncate">{dubProgress.phase || 'Synthesizing...'}</span>
                </span>
                <span className="shrink-0 font-mono">{dubProgress.percent ?? 0}%</span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-obsidian-900">
                <div
                  className="h-full rounded-full bg-emerald-400 transition-all duration-300"
                  style={{ width: `${Math.max(4, dubProgress.percent ?? 0)}%` }}
                />
              </div>
            </div>
          )}

          {dubError && !isGenerating && (
            <div className="mt-2 flex items-start gap-1.5 rounded-lg border border-red-500/35 bg-red-500/10 p-2 text-[10px] text-red-300">
              <AlertCircle className="mt-0.5 h-3 w-3 shrink-0 text-red-400" />
              <span className="break-words">{dubError}</span>
            </div>
          )}

          {/* + Generate New Language Section */}
          <div className="mt-2.5 space-y-2 border-t border-zinc-800/90 pt-2">
            <div className="flex items-center justify-between px-1">
              <span className="flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-zinc-400">
                <Sparkles className="h-3 w-3 text-amber-400" />
                + AI Dub (Kokoro-82M)
              </span>
              {checkingSidecar ? (
                <Loader2 className="h-3 w-3 animate-spin text-zinc-500" />
              ) : (
                <span
                  className={`font-mono text-[9px] font-semibold ${
                    sidecarOnline ? 'text-emerald-400' : 'text-zinc-500'
                  }`}
                >
                  {sidecarOnline ? 'Sidecar Online' : 'Sidecar Offline'}
                </span>
              )}
            </div>

            {!checkingSidecar && !sidecarOnline ? (
              <p className="rounded-lg border border-zinc-800 bg-obsidian-900/80 px-2.5 py-2 text-[11px] leading-snug text-zinc-400">
                Connect Home Sidecar to generate or queue new dubs. Existing Offline &amp; Cloud Ready dubs remain playable anytime.
              </p>
            ) : !supportsDualAudio && !hasYouTubeUrl ? (
              <p className="px-1 text-[11px] leading-snug text-zinc-500">
                Save or fetch this video offline first to unlock synced AI dubbed audio tracks.
              </p>
            ) : !hasCaptions && !hasYouTubeUrl ? (
              <p className="px-1 text-[11px] leading-snug text-zinc-500">
                No captions found for this lecture. Re-fetch via Home Sidecar (MP4) to extract captions for AI dubbing.
              </p>
            ) : (
              <div className="space-y-1.5 px-0.5">
                <div className="grid grid-cols-2 gap-1.5">
                  <select
                    value={selectedLang}
                    disabled={isGenerating || isQueueingDub}
                    onChange={(e) => setSelectedLang(e.target.value)}
                    aria-label="Target dubbing language"
                    className="rounded-lg border border-zinc-700 bg-obsidian-900 px-2 py-1.5 text-[11px] font-medium text-white focus:border-amber-500 focus:outline-none disabled:opacity-50"
                  >
                    {selectableLanguages.map((lang) => (
                      <option
                        key={lang.code}
                        value={lang.code}
                        className="bg-obsidian-950 text-white"
                      >
                        {lang.label}
                      </option>
                    ))}
                  </select>

                  <select
                    value={selectedVoice}
                    disabled={isGenerating || isQueueingDub}
                    onChange={(e) => setSelectedVoice(e.target.value)}
                    aria-label="Kokoro voice"
                    className="rounded-lg border border-zinc-700 bg-obsidian-900 px-2 py-1.5 text-[11px] font-medium text-white focus:border-amber-500 focus:outline-none disabled:opacity-50"
                  >
                    {voicesForLang.map((v) => (
                      <option key={v.id} value={v.id} className="bg-obsidian-950 text-white">
                        {v.label}
                      </option>
                    ))}
                  </select>
                </div>

                {supportsDualAudio && hasCaptions && (
                  <button
                    type="button"
                    disabled={!canGenerateNow}
                    onClick={() => {
                      const langObj = DUB_LANGUAGES.find((l) => l.code === selectedLang);
                      onGenerateDub?.({
                        targetLang: selectedLang,
                        targetLabel: langObj?.label || selectedLang,
                        voice: selectedVoice,
                      });
                    }}
                    className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-bold text-black transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    {isGenerating ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        Generating...
                      </>
                    ) : (
                      <>
                        <Sparkles className="h-3.5 w-3.5" />
                        + Generate Now
                      </>
                    )}
                  </button>
                )}

                {onQueueBackgroundDub && (
                  <button
                    type="button"
                    disabled={!canQueueBackground}
                    onClick={() => {
                      const langObj = DUB_LANGUAGES.find((l) => l.code === selectedLang);
                      onQueueBackgroundDub({
                        targetLang: selectedLang,
                        targetLabel: langObj?.label || selectedLang,
                        voice: selectedVoice,
                      });
                    }}
                    title="Enqueue on Home Sidecar background cron so extra languages generate automatically when idle"
                    className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-1.5 text-[11px] font-semibold text-sky-300 transition hover:bg-sky-500/20 disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    {isQueueingDub ? (
                      <>
                        <Loader2 className="h-3 w-3 animate-spin" />
                        Queueing...
                      </>
                    ) : (
                      <>
                        <Clock className="h-3 w-3" />
                        + Queue for Background Dub
                      </>
                    )}
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
