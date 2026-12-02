import React, { useState, useRef, useEffect } from 'react';
import { Subtitles, Check } from 'lucide-react';

/**
 * Reusable CC (Closed Captions) language selector popover.
 * Opens upward by default so fullscreen HUDs and mobile viewports never clip options.
 */
export default function CaptionPopover({
  tracks = [],
  activeLang = null, // null = Off
  onSelectLang,
  onOpenChange,
  variant = 'study', // 'study' | 'hud'
  align = 'right', // 'left' | 'right' | 'center'
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);

  const setOpenState = (next) => {
    setOpen(next);
    onOpenChange?.(next);
  };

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

  const hasTracks = Array.isArray(tracks) && tracks.length > 0;
  const isShowing = Boolean(hasTracks && activeLang);

  const alignClass =
    align === 'left'
      ? 'left-0'
      : align === 'center'
      ? 'left-1/2 -translate-x-1/2'
      : 'right-0';

  const triggerClass =
    variant === 'hud'
      ? `flex items-center gap-1 rounded-full border px-2.5 py-1.5 text-xs font-semibold transition ${
          isShowing
            ? 'border-amber-400/70 bg-amber-500/25 text-amber-300'
            : hasTracks
            ? 'border-white/15 bg-black/45 text-zinc-100 hover:border-amber-400/60 hover:bg-white/15'
            : 'border-white/10 bg-black/35 text-zinc-500 hover:text-zinc-300'
        }`
      : `flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold transition ${
          isShowing
            ? 'border-amber-500/50 bg-amber-500/15 text-amber-400'
            : hasTracks
            ? 'border-zinc-700 bg-obsidian-800 text-zinc-200 hover:border-amber-500/60 hover:text-white'
            : 'border-zinc-800 bg-obsidian-900 text-zinc-500 hover:text-zinc-300'
        }`;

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
          hasTracks
            ? isShowing
              ? `Captions: ${tracks.find((t) => t.lang === activeLang)?.label || activeLang}`
              : 'Captions (Off)'
            : 'Captions (fetch via Home Sidecar for offline captions)'
        }
        className={triggerClass}
      >
        <Subtitles className="h-3.5 w-3.5" />
        <span className="font-mono text-[11px]">CC</span>
      </button>

      {open && (
        <div
          role="listbox"
          aria-label="Caption tracks"
          className={`absolute bottom-full ${alignClass} z-50 mb-2 w-48 overflow-hidden rounded-xl border border-zinc-700/90 bg-obsidian-950/95 p-1 shadow-2xl backdrop-blur-md`}
        >
          <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
            Captions
          </div>
          {!hasTracks ? (
            <p className="px-2.5 py-2 text-[11px] leading-snug text-zinc-400">
              No offline captions stored for this video. Fetch via Home Sidecar to include captions.
            </p>
          ) : (
            <div className="grid grid-cols-1 gap-0.5">
              <button
                type="button"
                role="option"
                aria-selected={!activeLang}
                onClick={() => {
                  onSelectLang?.(null);
                  setOpenState(false);
                }}
                className={`flex items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs font-semibold transition ${
                  !activeLang
                    ? 'bg-amber-500 text-black'
                    : 'text-zinc-200 hover:bg-obsidian-800 hover:text-white'
                }`}
              >
                <span>Off</span>
                {!activeLang && <Check className="h-3.5 w-3.5 shrink-0" />}
              </button>

              {tracks.map((track) => {
                const selected = activeLang === track.lang;
                return (
                  <button
                    key={track.lang}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onClick={() => {
                      onSelectLang?.(track.lang);
                      setOpenState(false);
                    }}
                    className={`flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium transition ${
                      selected
                        ? 'bg-amber-500 text-black font-semibold'
                        : 'text-zinc-200 hover:bg-obsidian-800 hover:text-white'
                    }`}
                  >
                    <span className="truncate">{track.label || track.lang}</span>
                    {selected && <Check className="h-3.5 w-3.5 shrink-0" />}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
