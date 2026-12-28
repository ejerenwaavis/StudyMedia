import React, {
  useEffect,
  useRef,
  useImperativeHandle,
  forwardRef,
  useState,
  useCallback,
} from 'react';
import {
  Play,
  Pause,
  Maximize2,
  Minimize2,
  Headphones,
  RotateCcw,
  RotateCw,
  Upload,
  ExternalLink,
  Copy,
  Check,
  ShieldAlert,
  WifiOff,
  Download,
  Loader2,
  Server,
  RefreshCw,
  Hand,
  ZoomIn,
  ZoomOut,
  RotateCcw as ResetIcon,
  SkipBack,
  SkipForward,
  AlertTriangle,
} from 'lucide-react';
import SpeedPopover from './SpeedPopover';
import CaptionPopover from './CaptionPopover';
import AudioTrackPopover from './AudioTrackPopover';
import { PlayerController } from '../adapters/PlayerController';
import { usePinchZoom } from '../hooks/usePinchZoom';
import { formatTime } from '../utils/youtube';
import { formatBytes } from '../storage/mediaDB';
import { getExternalUrl } from '../utils/sourceDetector';
import {
  checkSidecarHealth,
  buildConverterUrl,
  DEFAULT_FALLBACK_CONVERTER_URL,
  VIDEO_QUALITY_OPTIONS,
} from '../utils/sidecarClient';

function resolveCaptionLangForTracks(tracks, enabled, preferredLang) {
  if (!enabled || !Array.isArray(tracks) || tracks.length === 0) return null;
  if (preferredLang) {
    const exact = tracks.find((t) => t.lang === preferredLang);
    if (exact) return exact.lang;
    const base = String(preferredLang).toLowerCase().split('-')[0];
    const prefix = tracks.find((t) => {
      const l = String(t.lang || '').toLowerCase();
      return l === base || l.startsWith(`${base}-`);
    });
    if (prefix) return prefix.lang;
  }
  return tracks[0].lang;
}

const VideoPlayer = forwardRef(function VideoPlayer(
  {
    source,
    initialTime = 0,
    playbackSpeed = 1.25,
    seekInterval = 15,
    audioOnlyMode = false,
    theaterMode = false,
    isOnline = true,
    sidecarUrl = '',
    sidecarApiKey = '',
    videoQuality = 'max',
    captionsEnabled = false,
    preferredCaptionLang = 'en',
    fallbackConverterUrl = DEFAULT_FALLBACK_CONVERTER_URL,
  playlistFolderLabel = 'Study Queue',
    extractingItemId = null,
    extractProgress = null,
    extractError = null,
    dubProgress = null,
    dubError = null,
    queuedDubs = [],
    isQueueingDub = false,
    switchingAudioTrackId = null,
    hasPrevTrack = false,
    hasNextTrack = false,
    onStateChange,
    onTimeUpdate,
    onProgressSave,
    onEnded,
    onPrevTrack,
    onNextTrack,
    onChangeSpeed,
    onChangeVideoQuality,
    onChangeCaptionPref,
    onSubtitlesChange,
    onAudioTracksChange,
    onMediaMeta,
    onSelectAudioTrack,
    onGenerateDub,
    onQueueBackgroundDub,
    onExitTheater,
    onReplaceWithLocalFile,
    onFetchViaSidecar,
    onPrioritizeStagedItem,
    onStreamFromPcNow,
    stagedEntry = null,
    onNotify,
  },
  ref
) {
  const containerRef = useRef(null);
  const contentRef = useRef(null);
  const overlayRef = useRef(null);
  const stageRef = useRef(null);
  const controllerRef = useRef(null);
  const replaceInputRef = useRef(null);
  const lastTapRef = useRef({ time: 0, zone: null });
  const seekFeedbackTimerRef = useRef(null);
  const [seekFeedback, setSeekFeedback] = useState(null); // null | { zone: 'left'|'right', amount: number }

  const [playerState, setPlayerState] = useState('paused');
  const [currentTime, setCurrentTime] = useState(initialTime || 0);
  const [duration, setDuration] = useState(source?.duration || 0);
  const [hudVisible, setHudVisible] = useState(true);
  const [playerError, setPlayerError] = useState(null);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [retryToken, setRetryToken] = useState(0);

  // Fullscreen & Native-Controls Pass-Through State
  const [isNativeFullscreen, setIsNativeFullscreen] = useState(false);
  const [isCssFullscreen, setIsCssFullscreen] = useState(false);
  const [interactMode, setInteractMode] = useState(false);
  const [speedMenuOpen, setSpeedMenuOpen] = useState(false);
  const [captionMenuOpen, setCaptionMenuOpen] = useState(false);
  const [audioMenuOpen, setAudioMenuOpen] = useState(false);
  const [subtitleTracks, setSubtitleTracks] = useState([]);
  const [activeCaptionLang, setActiveCaptionLang] = useState(null);
  const [audioTracks, setAudioTracks] = useState([
    { id: 'original', lang: 'original', label: 'Original Audio', isOriginal: true },
  ]);
  const [activeAudioTrack, setActiveAudioTrack] = useState('original');

  // 3-Tier Cascade State for Error 101/150
  const [sidecarHealth, setSidecarHealth] = useState('idle');
  const [sidecarFormat, setSidecarFormat] = useState('mp4');

  const hudTimerRef = useRef(null);
  const isPlaying = playerState === 'playing';
  const isFullscreen = isNativeFullscreen || isCssFullscreen;
  const isExtracting = Boolean(extractingItemId && source?.id === extractingItemId);
  const sidecarConfigured = Boolean(sidecarUrl?.trim() && sidecarApiKey?.trim());

  const hudVisibleRef = useRef(hudVisible);
  hudVisibleRef.current = hudVisible;
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;
  const speedMenuOpenRef = useRef(speedMenuOpen);
  speedMenuOpenRef.current = speedMenuOpen;
  const captionMenuOpenRef = useRef(captionMenuOpen);
  captionMenuOpenRef.current = captionMenuOpen;
  const audioMenuOpenRef = useRef(audioMenuOpen);
  audioMenuOpenRef.current = audioMenuOpen;

  const latestPropsRef = useRef({});
  latestPropsRef.current = {
    initialTime,
    playbackSpeed,
    captionsEnabled,
    preferredCaptionLang,
    onStateChange,
    onTimeUpdate,
    onProgressSave,
    onEnded,
    onSubtitlesChange,
    onAudioTracksChange,
    onMediaMeta,
  };

  // Single canonical helper to show HUD and schedule 3.5s auto-hide (while playing & popovers closed)
  const showHud = useCallback(
    (durationMs = 3500) => {
      setHudVisible(true);
      clearTimeout(hudTimerRef.current);
      hudTimerRef.current = null;
      const anyPopoverOpen =
        speedMenuOpenRef.current || captionMenuOpenRef.current || audioMenuOpenRef.current;
      if ((theaterMode || isFullscreen) && !anyPopoverOpen) {
        hudTimerRef.current = setTimeout(() => {
          hudTimerRef.current = null;
          const stillOpen =
            speedMenuOpenRef.current || captionMenuOpenRef.current || audioMenuOpenRef.current;
          if (isPlayingRef.current && !stillOpen) {
            setHudVisible(false);
          }
        }, durationMs);
      }
    },
    [theaterMode, isFullscreen]
  );

  // Pause 3.5s HUD auto-hide while the speed popover is open; resume when closed
  const handleSpeedMenuOpenChange = useCallback(
    (isOpen) => {
      speedMenuOpenRef.current = isOpen;
      setSpeedMenuOpen(isOpen);
      if (isOpen) {
        clearTimeout(hudTimerRef.current);
        hudTimerRef.current = null;
        setHudVisible(true);
      } else {
        showHud(3500);
      }
    },
    [showHud]
  );

  // Pause 3.5s HUD auto-hide while the CC caption popover is open; resume when closed
  const handleCaptionMenuOpenChange = useCallback(
    (isOpen) => {
      captionMenuOpenRef.current = isOpen;
      setCaptionMenuOpen(isOpen);
      if (isOpen) {
        clearTimeout(hudTimerRef.current);
        hudTimerRef.current = null;
        setHudVisible(true);
      } else {
        showHud(3500);
      }
    },
    [showHud]
  );

  // Pause 3.5s HUD auto-hide while the Audio/Dub popover is open; resume when closed
  const handleAudioMenuOpenChange = useCallback(
    (isOpen) => {
      audioMenuOpenRef.current = isOpen;
      setAudioMenuOpen(isOpen);
      if (isOpen) {
        clearTimeout(hudTimerRef.current);
        hudTimerRef.current = null;
        setHudVisible(true);
      } else {
        showHud(3500);
      }
    },
    [showHud]
  );

  const handleSelectCaptionLang = useCallback(
    (langOrNull) => {
      setActiveCaptionLang(langOrNull || null);
      controllerRef.current?.setSubtitleTrack(langOrNull || null);
      onChangeCaptionPref?.(Boolean(langOrNull), langOrNull || preferredCaptionLang || 'en');
    },
    [onChangeCaptionPref, preferredCaptionLang]
  );

  const hideHud = useCallback(() => {
    clearTimeout(hudTimerRef.current);
    hudTimerRef.current = null;
    setHudVisible(false);
  }, []);

  // Immediately show HUD for 3.5s whenever fullscreen or theater mode is entered
  useEffect(() => {
    showHud(3500);
    return () => {
      clearTimeout(hudTimerRef.current);
      hudTimerRef.current = null;
    };
  }, [theaterMode, isFullscreen, showHud]);

  // Keep HUD visible while paused; restart 3.5s auto-hide countdown when playback resumes
  useEffect(() => {
    if (!theaterMode && !isFullscreen) return;
    if (!isPlaying) {
      clearTimeout(hudTimerRef.current);
      hudTimerRef.current = null;
      setHudVisible(true);
    } else if (hudVisibleRef.current) {
      showHud(3500);
    }
  }, [isPlaying, theaterMode, isFullscreen, showHud]);

  // Single-tap handler from usePinchZoom (fires strictly once per tap, debounced past double-tap):
  // - In Fullscreen or Theater: show for 3.5s if hidden, hide immediately if visible
  // - In Study Mode: toggle Play/Pause
  const handleSingleTap = useCallback(() => {
    if (isFullscreen || theaterMode) {
      if (hudVisibleRef.current) {
        hideHud();
      } else {
        showHud(3500);
      }
    } else {
      controllerRef.current?.togglePlay();
    }
  }, [isFullscreen, theaterMode, showHud, hideHud]);

  // Pinch-to-Zoom (1x–4x) & Pan Hook (resets cleanly on track switch or fullscreen toggle)
  const gestureActive = !audioOnlyMode && !playerError && !interactMode;
  const { zoomLevel, isZoomed, isDragging, zoomIn, zoomOut, resetZoom } = usePinchZoom({
    stageRef,
    contentRef,
    overlayRef,
    enabled: gestureActive,
    onSingleTap: handleSingleTap,
    onActivity: () => showHud(3500),
    resetKey: `${source?.id || ''}|${isFullscreen}|${audioOnlyMode}`,
  });

  // Double-tap left/right third seek handler (300ms window, accumulates consecutive rapid taps)
  const handleOverlayPointerUp = useCallback((e) => {
    if (!overlayRef.current || audioOnlyMode || playerError || interactMode) return;
    const rect = overlayRef.current.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const relX = e.clientX - rect.left;
    const relY = e.clientY - rect.top;
    // Ignore taps in the bottom control bar region
    if ((isFullscreen || theaterMode) && relY > rect.height - 96) return;

    const zone =
      relX < rect.width * 0.33 ? 'left' : relX > rect.width * 0.67 ? 'right' : 'center';
    if (zone === 'center') {
      lastTapRef.current = { time: 0, zone: null };
      return;
    }

    const now = Date.now();
    const prev = lastTapRef.current;
    if (prev.zone === zone && now - prev.time <= 300) {
      const delta = zone === 'left' ? -15 : 15;
      const cur = controllerRef.current?.getCurrentTime?.() ?? currentTime;
      const dur = controllerRef.current?.getDuration?.() ?? duration;
      const nextTime =
        delta < 0
          ? Math.max(0, cur + delta)
          : dur > 0
          ? Math.min(dur, cur + delta)
          : cur + delta;
      controllerRef.current?.seekTo?.(nextTime);
      setCurrentTime(nextTime);
      lastTapRef.current = { time: now, zone };

      setSeekFeedback((prevFb) => ({
        zone,
        amount: prevFb && prevFb.zone === zone ? prevFb.amount + 15 : 15,
      }));
      clearTimeout(seekFeedbackTimerRef.current);
      seekFeedbackTimerRef.current = setTimeout(() => setSeekFeedback(null), 600);
      showHud(3500);
    } else {
      lastTapRef.current = { time: now, zone };
    }
  }, [audioOnlyMode, playerError, interactMode, isFullscreen, theaterMode, currentTime, duration, showHud]);

  // Reset interactMode when switching tracks or entering audio-only mode
  useEffect(() => {
    setInteractMode(false);
  }, [source?.id, audioOnlyMode]);

  // Listen to native Fullscreen API changes (Esc / Android back gesture)
  useEffect(() => {
    const onFsChange = () => {
      const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
      const active = Boolean(fsEl && stageRef.current && fsEl === stageRef.current);
      setIsNativeFullscreen(active);
      if (!active) {
        try {
          window.screen?.orientation?.unlock?.();
        } catch {
          // ignore unsupported orientation unlock
        }
      }
    };
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('webkitfullscreenchange', onFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      document.removeEventListener('webkitfullscreenchange', onFsChange);
    };
  }, []);

  // Lock body scroll & listen for Escape when using iOS CSS Fullscreen fallback
  useEffect(() => {
    if (!isCssFullscreen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        setIsCssFullscreen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);

    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
      try {
        window.screen?.orientation?.unlock?.();
      } catch {
        // ignore
      }
    };
  }, [isCssFullscreen]);

  // Mount & load active source via unified PlayerController
  const sourceKey = source
    ? `${source.id}|${source.sourceType}|${source.localBlobId || ''}|${source.sourceUrl || ''}|${retryToken}`
    : '';

  useEffect(() => {
    if (!source || !containerRef.current) return;

    setPlayerError(null);
    setSidecarHealth('idle');
    setPlayerState('buffering');
    setCurrentTime(latestPropsRef.current.initialTime || 0);
    setDuration(source.duration || 0);

    if (!isOnline && !source.isOfflineReady && source.sourceType !== 'local') {
      setPlayerState('paused');
      setPlayerError({
        code: 'OFFLINE_UNAVAILABLE',
        message: 'Internet connection is required to stream this online lecture.',
        recoverable: true,
      });
      return;
    }

    const controller = new PlayerController(containerRef.current, {
      onReady: () => {},
      onStateChange: (nextState) => {
        setPlayerState(nextState);
        latestPropsRef.current.onStateChange?.(nextState === 'playing', nextState);
      },
      onTimeUpdate: (cur, dur) => {
        setCurrentTime(cur);
        if (dur > 0) setDuration(dur);
        latestPropsRef.current.onTimeUpdate?.(cur, dur);
      },
      onProgressSave: (cur, dur) => {
        latestPropsRef.current.onProgressSave?.(cur, dur);
      },
      onEnded: () => {
        latestPropsRef.current.onEnded?.();
      },
      onError: (err) => {
        setPlayerState('paused');
        setPlayerError(err);
        latestPropsRef.current.onStateChange?.(false, 'paused');
      },
      onSubtitlesChange: (tracks) => {
        const list = Array.isArray(tracks) ? tracks : [];
        setSubtitleTracks(list);
        const resolved = resolveCaptionLangForTracks(
          list,
          latestPropsRef.current.captionsEnabled,
          latestPropsRef.current.preferredCaptionLang
        );
        setActiveCaptionLang(resolved);
        controller.setSubtitleTrack(resolved);
        latestPropsRef.current.onSubtitlesChange?.(list, resolved);
      },
      onAudioTracksChange: (tracks, activeId) => {
        const list =
          Array.isArray(tracks) && tracks.length > 0
            ? tracks
            : [{ id: 'original', lang: 'original', label: 'Original Audio', isOriginal: true }];
        setAudioTracks(list);
        setActiveAudioTrack(activeId || 'original');
        latestPropsRef.current.onAudioTracksChange?.(list, activeId || 'original');
      },
      onMediaMeta: (meta) => {
        latestPropsRef.current.onMediaMeta?.(meta);
      },
    });

    controllerRef.current = controller;
    controller.load(source, {
      startTime: latestPropsRef.current.initialTime || 0,
      playbackRate: latestPropsRef.current.playbackSpeed || 1,
    });

    return () => {
      controller.destroy();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
  }, [sourceKey, isOnline]);

  // Tier 1 Auto-Probe on EMBED_RESTRICTED (1.5s timeout)
  useEffect(() => {
    if (playerError?.code !== 'EMBED_RESTRICTED') {
      setSidecarHealth('idle');
      return;
    }

    if (!sidecarUrl?.trim()) {
      setSidecarHealth('unconfigured');
      return;
    }

    let cancelled = false;
    setSidecarHealth('checking');

    checkSidecarHealth(sidecarUrl, sidecarApiKey, 1500).then((res) => {
      if (cancelled) return;
      setSidecarHealth(res.ok ? 'online' : 'offline');
    });

    return () => {
      cancelled = true;
    };
  }, [playerError?.code, source?.id, sidecarUrl, sidecarApiKey]);

  // Apply playback speed updates
  useEffect(() => {
    controllerRef.current?.setPlaybackRate(playbackSpeed);
  }, [playbackSpeed]);

  // Keep caption tracks synced when preference changes from Study Mode main bar or Settings
  useEffect(() => {
    const resolved = resolveCaptionLangForTracks(
      subtitleTracks,
      captionsEnabled,
      preferredCaptionLang
    );
    setActiveCaptionLang(resolved);
    controllerRef.current?.setSubtitleTrack(resolved);
  }, [subtitleTracks, captionsEnabled, preferredCaptionLang]);

  // Expose canonical controller methods to App & MediaSession
  useImperativeHandle(ref, () => ({
    seekRelative(delta) {
      controllerRef.current?.seekRelative(delta);
    },
    seekTo(time) {
      controllerRef.current?.seekTo(time);
      setCurrentTime(time);
    },
    play() {
      controllerRef.current?.play();
    },
    pause() {
      controllerRef.current?.pause();
    },
    togglePlay() {
      controllerRef.current?.togglePlay();
    },
    setSubtitleTrack(langOrNull) {
      setActiveCaptionLang(langOrNull || null);
      controllerRef.current?.setSubtitleTrack(langOrNull || null);
    },
    async setAudioTrack(trackId) {
      return await controllerRef.current?.setAudioTrack(trackId);
    },
    async refreshAudioTracks(sourceDubs) {
      return await controllerRef.current?.refreshAudioTracks(sourceDubs);
    },
    getAudioTracks() {
      return controllerRef.current?.getAudioTracks() || [];
    },
    getCurrentTime() {
      return controllerRef.current?.getCurrentTime() || 0;
    },
    getDuration() {
      return controllerRef.current?.getDuration() || 0;
    },
  }));

  // Fullscreen the Outer Stage (so gesture overlay, pinch-zoom & HUD remain active)
  // Falls back cleanly to CSS Fullscreen on iOS Safari where div.requestFullscreen is unavailable
  const handleToggleFullscreen = async () => {
    const el = stageRef.current;
    if (!el) return;

    // Exit fullscreen if active
    if (isCssFullscreen) {
      setIsCssFullscreen(false);
      try {
        window.screen?.orientation?.unlock?.();
      } catch {
        // ignore
      }
      return;
    }

    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (fsEl) {
      try {
        if (document.exitFullscreen) {
          await document.exitFullscreen();
        } else if (document.webkitExitFullscreen) {
          await document.webkitExitFullscreen();
        }
      } catch {
        setIsNativeFullscreen(false);
      }
      return;
    }

    // Enter fullscreen on the outer stage container
    const reqFs = el.requestFullscreen || el.webkitRequestFullscreen;
    if (typeof reqFs === 'function') {
      try {
        await reqFs.call(el);
        try {
          await window.screen?.orientation?.lock?.('landscape');
        } catch {
          // Orientation lock optional
        }
        return;
      } catch {
        // Fall through to CSS fullscreen fallback
      }
    }

    // iOS Safari / restricted WebView CSS Fullscreen fallback
    setIsCssFullscreen(true);
    try {
      await window.screen?.orientation?.lock?.('landscape');
    } catch {
      // Orientation lock optional
    }
  };

  const externalUrl = getExternalUrl(source);

  const copyTextToClipboard = async (text) => {
    if (!text) return false;
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        return true;
      } catch {
        return false;
      }
    }
  };

  const handleCopyExternalUrl = async () => {
    if (!externalUrl) return;
    await copyTextToClipboard(externalUrl);
    setCopiedUrl(true);
    onNotify?.('Link copied!', 'success');
    setTimeout(() => setCopiedUrl(false), 2000);
  };

  const handleOpenExternalDownloader = async () => {
    if (externalUrl) {
      await copyTextToClipboard(externalUrl);
      setCopiedUrl(true);
      onNotify?.(
        `URL copied — save the file into '${playlistFolderLabel || 'Study Queue'}' to auto-sync.`,
        'success'
      );
      setTimeout(() => setCopiedUrl(false), 2500);
    }

    const rawId = source?.youtubeVideoId || source?.videoId || source?.id || '';
    const targetUrl = buildConverterUrl(
      fallbackConverterUrl || DEFAULT_FALLBACK_CONVERTER_URL,
      externalUrl || '',
      rawId.startsWith('playlist:') ? '' : rawId
    );
    window.open(targetUrl, '_blank', 'noopener');
  };

  const handleReplaceFileSelect = (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file && source && onReplaceWithLocalFile) {
      onReplaceWithLocalFile(source, file);
    }
  };

  const progressPct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;
  const isEmbedRestricted = playerError?.code === 'EMBED_RESTRICTED';
  const showFloatingHud = !audioOnlyMode && !playerError;
  const showBottomHud = showFloatingHud && (isFullscreen || theaterMode);

  return (
    <div
      ref={stageRef}
      onMouseMove={(e) => {
        // Desktop pointer movement only (never fires prematurely from mobile touchstart)
        if ((isFullscreen || theaterMode) && (e.movementX !== 0 || e.movementY !== 0)) {
          showHud(3500);
        }
      }}
      className={`touch-manipulation select-none overflow-hidden bg-black shadow-2xl transition-all duration-300 ${
        isCssFullscreen
          ? 'fixed inset-0 z-50 h-[100dvh] w-screen rounded-none border-0'
          : isNativeFullscreen
          ? 'relative h-full w-full rounded-none border-0'
          : theaterMode
          ? 'relative aspect-[16/9] w-full rounded-2xl border border-zinc-800/80 lg:aspect-auto lg:h-full'
          : 'relative aspect-video w-full rounded-2xl border border-zinc-800/80 lg:aspect-auto lg:h-full'
      }`}
    >
      {/* Hidden local file replacement input */}
      <input
        ref={replaceInputRef}
        type="file"
        accept="video/*,audio/*"
        onChange={handleReplaceFileSelect}
        className="hidden"
      />

      {/* Inner Transform Wrapper (Pinch-Zoom 1x-4x & Pan target) */}
      <div
        ref={contentRef}
        className={`h-full w-full origin-center will-change-transform transition-opacity duration-300 ${
          audioOnlyMode || playerError ? 'pointer-events-none opacity-0' : 'opacity-100'
        }`}
      >
        <div ref={containerRef} className="h-full w-full" />
      </div>

      {/* Transparent Gesture Overlay (z-10, touch-action: none; switches to pointer-events-none in Interact Mode) */}
      {showFloatingHud && (
        <div
          ref={overlayRef}
          onPointerUp={handleOverlayPointerUp}
          style={{ touchAction: 'none' }}
          className={`group absolute inset-0 z-10 flex items-center justify-center transition-colors ${
            interactMode
              ? 'pointer-events-none'
              : isZoomed
              ? isDragging
                ? 'cursor-grabbing'
                : 'cursor-grab'
              : 'cursor-pointer hover:bg-black/15'
          }`}
        >
          {/* Subtle Center Play/Pause Icon (Study Mode non-fullscreen, non-zoomed, non-interact) */}
          {!theaterMode && !isFullscreen && !interactMode && !isZoomed && (
            <div
              className={`pointer-events-none flex h-16 w-16 items-center justify-center rounded-full bg-black/60 text-white backdrop-blur-md transition-all duration-200 ${
                isPlaying
                  ? 'scale-90 opacity-0 group-hover:scale-100 group-hover:opacity-100'
                  : 'scale-100 opacity-100'
              }`}
            >
              {isPlaying ? <Pause className="h-7 w-7" /> : <Play className="ml-1 h-7 w-7" />}
            </div>
          )}

          {/* Non-blocking Double-Tap Seek Feedback Badge (fades after 600ms) */}
          {seekFeedback && (
            <div
              className={`pointer-events-none absolute top-1/2 -translate-y-1/2 rounded-full bg-black/70 px-4 py-2 text-sm font-bold text-white shadow-xl ring-1 ring-white/15 backdrop-blur-md transition-opacity duration-200 ${
                seekFeedback.zone === 'left' ? 'left-6 sm:left-10' : 'right-6 sm:right-10'
              }`}
            >
              {seekFeedback.zone === 'left'
                ? `⏪ -${seekFeedback.amount}s`
                : `+${seekFeedback.amount}s ⏩`}
            </div>
          )}
        </div>
      )}

      {/* Top-Right Floating Controls: Zoom HUD Pill & Native Controls "Interact" Escape Hatch (z-20) */}
      {showFloatingHud && (
        <div
          onPointerDown={(e) => {
            e.stopPropagation();
            showHud(3500);
          }}
          onTouchStart={(e) => {
            e.stopPropagation();
            showHud(3500);
          }}
          onClick={(e) => e.stopPropagation()}
          className={`absolute right-3 top-3 z-20 flex items-center gap-2 transition-opacity duration-200 ${
            (isFullscreen || theaterMode) && !hudVisible && !isZoomed && !interactMode
              ? 'pointer-events-none opacity-0'
              : 'opacity-100'
          }`}
        >
          {/* Live Zoom Level Pill + One-Tap Reset (visible whenever scale > 1.05) */}
          {isZoomed && (
            <div className="flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-black/50 px-2.5 py-1 text-xs font-bold text-amber-300 backdrop-blur-sm">
              <span className="font-mono">{zoomLevel.toFixed(1)}x</span>
              <button
                type="button"
                onClick={() => {
                  resetZoom(true);
                  showHud(3500);
                }}
                className="flex items-center gap-1 rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-bold text-amber-200 transition hover:bg-amber-500/35"
              >
                <ResetIcon className="h-3 w-3" />
                Reset
              </button>
            </div>
          )}

          {/* Native Controls Escape Hatch ("Interact" Pass-Through Toggle) */}
          <button
            type="button"
            onClick={() => {
              setInteractMode((prev) => !prev);
              showHud(3500);
            }}
            title={
              interactMode
                ? 'Pass-through active: tap to return to Pinch-Zoom & Pan mode'
                : 'Interact Mode: temporarily pass taps through to YouTube/Vimeo CC, quality & settings'
            }
            className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1.5 text-[11px] font-semibold backdrop-blur-sm transition ${
              interactMode
                ? 'border-amber-400 bg-amber-500 text-black shadow-lg'
                : 'border-white/15 bg-black/45 text-zinc-100 hover:border-white/30 hover:bg-black/65 hover:text-white'
            }`}
          >
            <Hand className="h-3.5 w-3.5" />
            <span>{interactMode ? 'Interact ON' : 'Interact'}</span>
          </button>
        </div>
      )}

      {/* Audio-Only / Minimal Distraction Overlay */}
      {audioOnlyMode && !playerError && (
        <div
          onClick={() => controllerRef.current?.togglePlay()}
          className="absolute inset-0 z-20 flex cursor-pointer flex-col items-center justify-center bg-gradient-to-br from-obsidian-900 via-obsidian-950 to-zinc-900 p-6 text-center"
        >
          {source?.thumbnail && (
            <img
              src={source.thumbnail}
              alt={source.title}
              className="mb-4 h-24 w-40 rounded-xl object-cover opacity-50 ring-1 ring-zinc-700/60"
            />
          )}
          <div className="mb-2 flex items-center gap-2 rounded-full border border-amber-500/30 bg-amber-500/10 px-3 py-1 text-xs font-medium text-amber-400">
            <Headphones className="h-3.5 w-3.5" />
            Audio-Only Focus Mode
          </div>
          <p className="max-w-md truncate text-base font-semibold text-zinc-100">
            {source?.title || 'Playing Lecture Audio'}
          </p>
          <p className="mt-1 text-xs text-zinc-400">
            Video hidden to save battery &amp; reduce distraction • Tap to {isPlaying ? 'pause' : 'play'}
          </p>
        </div>
      )}

      {/* 3-Tier Error 101/150 (EMBED_RESTRICTED) & Offline Fallback Overlay */}
      {playerError && (
        <div className="absolute inset-0 z-30 flex flex-col items-center justify-center overflow-y-auto bg-gradient-to-br from-obsidian-950 via-obsidian-900 to-zinc-950 p-5 text-center sm:p-8">
          <div
            className={`mb-2.5 flex h-11 w-11 items-center justify-center rounded-2xl ring-1 ${
              playerError.code === 'OFFLINE_UNAVAILABLE'
                ? 'bg-sky-500/15 text-sky-400 ring-sky-500/30'
                : 'bg-amber-500/15 text-amber-400 ring-amber-500/30'
            }`}
          >
            {playerError.code === 'OFFLINE_UNAVAILABLE' ? (
              <WifiOff className="h-5 w-5" />
            ) : (
              <ShieldAlert className="h-5 w-5" />
            )}
          </div>

          <h3 className="text-base font-bold text-white sm:text-lg">
            {isEmbedRestricted
              ? 'Playback on external sites is disabled by the creator.'
              : playerError.code === 'OFFLINE_UNAVAILABLE'
              ? 'Offline Mode — Requires Internet'
              : playerError.code === 'LOCAL_FILE_MISSING'
              ? 'Local Media File Missing'
              : 'Unable to Play Stream'}
          </h3>

          {isEmbedRestricted && source?.sourceType === 'youtube' && (
            <div className="mt-2">
              {sidecarHealth === 'checking' && (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-zinc-700 bg-obsidian-900 px-3 py-0.5 text-[11px] font-medium text-zinc-300">
                  <Loader2 className="h-3 w-3 animate-spin text-amber-400" />
                  Checking Home Sidecar...
                </span>
              )}
              {sidecarHealth === 'online' && (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/40 bg-emerald-500/15 px-3 py-0.5 text-[11px] font-semibold text-emerald-300">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  Home Sidecar Online
                </span>
              )}
              {(sidecarHealth === 'offline' || sidecarHealth === 'unconfigured') && (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-zinc-700/80 bg-zinc-900/90 px-3 py-0.5 text-[11px] font-medium text-zinc-400">
                  <span className="h-1.5 w-1.5 rounded-full bg-zinc-500" />
                  Home Sidecar Offline
                </span>
              )}
            </div>
          )}

          {!isEmbedRestricted && (
            <p className="mt-1.5 max-w-md text-xs leading-relaxed text-zinc-400">
              {playerError.message}
            </p>
          )}

          {isExtracting && (() => {
            const isStagedOnly =
              extractProgress?.state === 'staged' || stagedEntry?.status === 'staged';
            const isPriority = Boolean(stagedEntry?.isPriorityNext || stagedEntry?.stagedRank === 1);
            const isActivelySaving =
              extractProgress?.state === 'saving' || stagedEntry?.status === 'saving';
            const isFinalizing = Boolean(
              extractProgress?.finalizing ||
                String(extractProgress?.phase || '').toLowerCase().includes('finalizing')
            );

            if (isStagedOnly && !isActivelySaving) {
              return (
                <div className="mt-3 w-full max-w-md space-y-2.5 rounded-xl border border-zinc-700/80 bg-obsidian-950/90 p-3 text-left">
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${
                        isPriority
                          ? 'border-indigo-400/50 bg-indigo-500/15 text-indigo-300'
                          : 'border-zinc-600/60 bg-zinc-800/80 text-zinc-200'
                      }`}
                    >
                      {isPriority
                        ? 'Ready on PC • Priority #1'
                        : 'Ready on PC • Queued for Device'}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={isPriority}
                      onClick={() => onPrioritizeStagedItem?.(source?.id || source?.videoId)}
                      className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-bold transition ${
                        isPriority
                          ? 'cursor-default border border-indigo-400/40 bg-indigo-500/15 text-indigo-300'
                          : 'bg-amber-500 text-black hover:bg-amber-400'
                      }`}
                    >
                      <Download className="h-3.5 w-3.5" />
                      {isPriority ? 'Queued Next ✓' : 'Save to Device Next'}
                    </button>
                    {stagedEntry?.jobId && onStreamFromPcNow && (
                      <button
                        type="button"
                        onClick={() => onStreamFromPcNow?.(source, stagedEntry)}
                        className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-emerald-500/45 bg-emerald-500/15 px-3 py-2 text-xs font-bold text-emerald-300 transition hover:bg-emerald-500/25"
                      >
                        <Play className="h-3.5 w-3.5 fill-current" />
                        Stream from PC Now
                      </button>
                    )}
                  </div>
                </div>
              );
            }

            return (
            <div className="mt-3 w-full max-w-md rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-left">
              <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] font-semibold text-emerald-300">
                <span className="flex min-w-0 items-center gap-1.5">
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                  <span className="truncate">
                    {isFinalizing
                      ? 'Finalizing on disk...'
                      : extractProgress?.phase || 'Extracting on Home Sidecar...'}
                  </span>
                </span>
                <span className="shrink-0 font-mono">
                  {extractProgress?.pct != null
                    ? `${extractProgress.pct}%`
                    : extractProgress?.receivedBytes
                    ? formatBytes(extractProgress.receivedBytes)
                    : sidecarFormat.toUpperCase()}
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-obsidian-950">
                <div
                  className={`h-full rounded-full transition-all duration-300 ${
                    isFinalizing ? 'animate-pulse bg-sky-400' : 'bg-emerald-400'
                  } ${
                    extractProgress?.pct == null ||
                    (extractProgress?.state === 'queued' && extractProgress?.pct === 0)
                      ? 'w-1/3 animate-pulse'
                      : ''
                  }`}
                  style={
                    extractProgress?.pct != null &&
                    !(extractProgress?.state === 'queued' && extractProgress?.pct === 0)
                      ? { width: `${Math.max(3, extractProgress.pct)}%` }
                      : undefined
                  }
                />
              </div>
              {(extractProgress?.speed ||
                extractProgress?.eta ||
                (extractProgress?.state === 'saving' && extractProgress?.totalBytes > 0)) && (
                <div className="mt-1.5 flex items-center justify-between font-mono text-[10px] text-emerald-200/80">
                  <span>
                    {extractProgress?.speed
                      ? `${extractProgress.speed}`
                      : extractProgress?.state === 'saving' && extractProgress?.totalBytes > 0
                      ? `${formatBytes(extractProgress.receivedBytes)} / ${formatBytes(
                          extractProgress.totalBytes
                        )}`
                      : ''}
                  </span>
                  <span>{extractProgress?.eta ? `ETA ${extractProgress.eta}` : ''}</span>
                </div>
              )}
              {isActivelySaving && stagedEntry?.jobId && onStreamFromPcNow && (
                <button
                  type="button"
                  onClick={() => onStreamFromPcNow?.(source, stagedEntry)}
                  className="mt-2.5 flex w-full items-center justify-center gap-1.5 rounded-lg border border-emerald-500/45 bg-emerald-500/15 px-3 py-1.5 text-[11px] font-bold text-emerald-300 transition hover:bg-emerald-500/25"
                >
                  <Play className="h-3 w-3 fill-current" />
                  Stream from PC Now
                </button>
              )}
            </div>
            );
          })()}

          {!isExtracting && extractError && (
            <div className="mt-3 w-full max-w-md rounded-xl border border-red-500/40 bg-red-500/10 px-3.5 py-2.5 text-left text-xs text-red-200">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-400" />
                <div className="min-w-0 flex-1">
                  <p className="font-semibold text-red-300">Sidecar Extraction Error</p>
                  <p className="mt-0.5 break-words text-[11px] leading-relaxed text-red-200/90">
                    {extractError}
                  </p>
                </div>
              </div>
            </div>
          )}

          <div className="mt-4 flex flex-wrap items-center justify-center gap-2.5">
            {isEmbedRestricted &&
              source?.sourceType === 'youtube' &&
              sidecarConfigured &&
              sidecarHealth === 'online' && (
                <div className="flex flex-wrap items-center justify-center gap-1.5 rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-1">
                  <div className="flex rounded-lg bg-obsidian-950 p-0.5 text-[11px] font-bold">
                    <button
                      type="button"
                      disabled={isExtracting}
                      onClick={() => setSidecarFormat('mp4')}
                      className={`rounded-md px-2 py-1 transition ${
                        sidecarFormat === 'mp4'
                          ? 'bg-emerald-500 text-black'
                          : 'text-zinc-400 hover:text-white'
                      }`}
                    >
                      MP4
                    </button>
                    <button
                      type="button"
                      disabled={isExtracting}
                      onClick={() => setSidecarFormat('mp3')}
                      className={`rounded-md px-2 py-1 transition ${
                        sidecarFormat === 'mp3'
                          ? 'bg-emerald-500 text-black'
                          : 'text-zinc-400 hover:text-white'
                      }`}
                    >
                      MP3
                    </button>
                  </div>

                  {sidecarFormat === 'mp4' && (
                    <div
                      className="flex rounded-lg bg-obsidian-950 p-0.5 text-[10px] font-bold"
                      title="Select video resolution quality"
                    >
                      {VIDEO_QUALITY_OPTIONS.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          disabled={isExtracting}
                          onClick={() => onChangeVideoQuality?.(opt.id)}
                          className={`rounded-md px-2 py-1 transition ${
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

                  <button
                    type="button"
                    disabled={isExtracting}
                    onClick={() => onFetchViaSidecar?.(source, sidecarFormat, videoQuality)}
                    className="flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-bold text-black shadow-lg transition hover:bg-emerald-400 disabled:opacity-60"
                  >
                    {isExtracting ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Server className="h-4 w-4" />
                    )}
                    {isExtracting ? 'Fetching...' : 'Fetch via Home Sidecar'}
                  </button>
                </div>
              )}

            {isEmbedRestricted &&
              externalUrl &&
              sidecarHealth !== 'online' &&
              sidecarHealth !== 'checking' && (
                <button
                  type="button"
                  onClick={handleOpenExternalDownloader}
                  className="flex items-center gap-2 rounded-xl border border-amber-500/50 bg-amber-500/15 px-4 py-2.5 text-xs font-bold text-amber-300 transition hover:bg-amber-500/25"
                >
                  <Download className="h-4 w-4" />
                  Open External Downloader
                </button>
              )}

            <button
              type="button"
              onClick={() => replaceInputRef.current?.click()}
              className="flex items-center gap-2 rounded-xl bg-amber-500 px-4 py-2.5 text-xs font-bold text-black shadow-lg transition hover:bg-amber-400"
            >
              <Upload className="h-4 w-4" />
              Import Local Copy
            </button>

            {!isEmbedRestricted && playerError.code !== 'LOCAL_FILE_MISSING' && (
              <button
                type="button"
                onClick={() => setRetryToken((t) => t + 1)}
                className="flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-obsidian-800 px-3.5 py-2.5 text-xs font-semibold text-zinc-300 hover:bg-obsidian-700"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Retry
              </button>
            )}
          </div>

          {externalUrl && source?.sourceType !== 'local' && (
            <div className="mt-3.5 flex flex-wrap items-center justify-center gap-2 text-[11px] text-zinc-400">
              <button
                type="button"
                onClick={handleCopyExternalUrl}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 bg-obsidian-900 px-2.5 py-1.5 font-medium text-zinc-300 transition hover:border-zinc-700 hover:text-white"
              >
                {copiedUrl ? (
                  <>
                    <Check className="h-3 w-3 text-emerald-400" />
                    <span className="text-emerald-400">Link Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" />
                    Copy URL
                  </>
                )}
              </button>

              <a
                href={externalUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 bg-obsidian-900 px-2.5 py-1.5 font-medium text-zinc-300 transition hover:border-zinc-700 hover:text-white"
              >
                <ExternalLink className="h-3 w-3" />
                {source?.sourceType === 'youtube' ? 'Open in YouTube' : 'Open Original Link'}
              </a>

              <button
                type="button"
                onClick={handleOpenExternalDownloader}
                className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/15 px-2.5 py-1.5 font-semibold text-amber-300 transition hover:bg-amber-500/25"
                title={`Copy URL & open external downloader — save into '${playlistFolderLabel}' to auto-sync`}
              >
                <Download className="h-3 w-3" />
                External Download
              </button>
            </div>
          )}
        </div>
      )}

      {/* Bottom-Right Zoom & Fullscreen Controls (Study Mode, non-fullscreen, non-theater) */}
      {showFloatingHud && !theaterMode && !isFullscreen && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="absolute bottom-3 right-3 z-20 flex items-center gap-1.5"
        >
          <button
            type="button"
            onClick={zoomOut}
            disabled={!isZoomed}
            title="Zoom Out (Ctrl + Scroll)"
            className="rounded-lg bg-black/65 p-2 text-zinc-300 backdrop-blur-md transition hover:bg-black/85 hover:text-white disabled:opacity-35"
          >
            <ZoomOut className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={zoomIn}
            disabled={zoomLevel >= 4}
            title="Zoom In (Ctrl + Scroll or Pinch)"
            className="rounded-lg bg-black/65 p-2 text-zinc-300 backdrop-blur-md transition hover:bg-black/85 hover:text-white disabled:opacity-35"
          >
            <ZoomIn className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={handleToggleFullscreen}
            title="Fullscreen (keeps Pinch-Zoom & StudyMedia HUD active)"
            className="rounded-lg bg-black/65 p-2 text-zinc-300 backdrop-blur-md transition hover:bg-black/85 hover:text-white"
          >
            <Maximize2 className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Semi-Transparent Auto-Hiding Bottom HUD for Fullscreen & Theater Modes */}
      {showBottomHud && (
        <div
          onPointerDown={(e) => {
            e.stopPropagation();
            showHud(3500);
          }}
          onTouchStart={(e) => {
            e.stopPropagation();
            showHud(3500);
          }}
          onClick={(e) => e.stopPropagation()}
          className={`absolute inset-x-3 bottom-3 z-20 rounded-2xl border border-white/10 bg-black/45 px-4 py-3 backdrop-blur-sm transition-opacity duration-200 sm:inset-x-5 sm:bottom-4 ${
            hudVisible ? 'opacity-100' : 'pointer-events-none opacity-0'
          }`}
        >
          {/* Amber Progress Bar */}
          <div className="relative mb-2.5 flex items-center">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/20">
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
                controllerRef.current?.seekTo(val);
                setCurrentTime(val);
                showHud(3500);
              }}
              className="study-scrubber absolute inset-0 h-full w-full opacity-0 hover:opacity-100"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-semibold text-white">
                {source?.title || 'Lecture Playing'}
              </p>
              <p className="font-mono text-xs text-zinc-300">
                {formatTime(currentTime)} / {formatTime(duration)}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {/* Previous Track */}
              <button
                type="button"
                disabled={!hasPrevTrack}
                onClick={(e) => {
                  e.stopPropagation();
                  showHud(3500);
                  onPrevTrack?.();
                }}
                title="Previous Lecture"
                aria-label="Previous Lecture"
                className="rounded-full border border-white/10 bg-black/45 p-2 text-zinc-100 transition hover:bg-white/15 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <SkipBack className="h-4 w-4" />
              </button>

              {/* Scrub Back */}
              <button
                type="button"
                onClick={() => {
                  controllerRef.current?.seekRelative(-seekInterval);
                  showHud(3500);
                }}
                className="flex items-center gap-1 rounded-full border border-white/10 bg-black/45 px-2.5 py-1.5 text-xs font-semibold text-zinc-100 hover:bg-white/15"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                {seekInterval}s
              </button>

              {/* Play / Pause */}
              <button
                type="button"
                onClick={() => {
                  controllerRef.current?.togglePlay();
                  showHud(3500);
                }}
                className="flex h-10 w-10 items-center justify-center rounded-full bg-white/95 text-black transition hover:scale-105"
              >
                {isPlaying ? <Pause className="h-5 w-5" /> : <Play className="ml-0.5 h-5 w-5" />}
              </button>

              {/* Scrub Forward */}
              <button
                type="button"
                onClick={() => {
                  controllerRef.current?.seekRelative(seekInterval);
                  showHud(3500);
                }}
                className="flex items-center gap-1 rounded-full border border-white/10 bg-black/45 px-2.5 py-1.5 text-xs font-semibold text-zinc-100 hover:bg-white/15"
              >
                {seekInterval}s
                <RotateCw className="h-3.5 w-3.5" />
              </button>

              {/* Next Track */}
              <button
                type="button"
                disabled={!hasNextTrack}
                onClick={(e) => {
                  e.stopPropagation();
                  showHud(3500);
                  onNextTrack?.();
                }}
                title="Next Lecture"
                aria-label="Next Lecture"
                className="rounded-full border border-white/10 bg-black/45 p-2 text-zinc-100 transition hover:bg-white/15 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <SkipForward className="h-4 w-4" />
              </button>

              {/* Zoom Controls (- / Reset / +) */}
              <div className="flex items-center gap-1 rounded-full border border-white/10 bg-black/45 p-0.5">
                <button
                  type="button"
                  onClick={() => {
                    zoomOut();
                    showHud(3500);
                  }}
                  disabled={!isZoomed}
                  title="Zoom Out"
                  className="rounded-full p-1.5 text-zinc-200 hover:bg-white/15 hover:text-white disabled:opacity-35"
                >
                  <ZoomOut className="h-3.5 w-3.5" />
                </button>
                {isZoomed ? (
                  <button
                    type="button"
                    onClick={() => {
                      resetZoom(true);
                      showHud(3500);
                    }}
                    title="Reset Zoom to 1x"
                    className="rounded-full bg-amber-500/25 px-2 py-0.5 font-mono text-[11px] font-bold text-amber-300 hover:bg-amber-500/40"
                  >
                    {zoomLevel.toFixed(1)}x
                  </button>
                ) : (
                  <span className="px-1 font-mono text-[11px] text-zinc-300">1.0x</span>
                )}
                <button
                  type="button"
                  onClick={() => {
                    zoomIn();
                    showHud(3500);
                  }}
                  disabled={zoomLevel >= 4}
                  title="Zoom In"
                  className="rounded-full p-1.5 text-zinc-200 hover:bg-white/15 hover:text-white disabled:opacity-35"
                >
                  <ZoomIn className="h-3.5 w-3.5" />
                </button>
              </div>

              {/* Interact Toggle inside Fullscreen HUD */}
              <button
                type="button"
                onClick={() => {
                  setInteractMode((prev) => !prev);
                  showHud(3500);
                }}
                title="Toggle Native Player Pass-Through"
                className={`rounded-lg border p-2 transition ${
                  interactMode
                    ? 'border-amber-400 bg-amber-500 text-black'
                    : 'border-white/10 bg-black/45 text-zinc-200 hover:bg-white/15 hover:text-white'
                }`}
              >
                <Hand className="h-4 w-4" />
              </button>

              {/* Multi-Language CC Captions Popover (opens upward; pauses HUD auto-hide while open) */}
              <CaptionPopover
                tracks={subtitleTracks}
                activeLang={activeCaptionLang}
                variant="hud"
                align="right"
                onOpenChange={handleCaptionMenuOpenChange}
                onSelectLang={(lang) => {
                  handleSelectCaptionLang(lang);
                  showHud(3500);
                }}
              />

              {/* Audio Track & Kokoro-82M AI Dubbing Popover (opens upward; pauses HUD auto-hide) */}
              <AudioTrackPopover
                tracks={audioTracks}
                activeTrackId={activeAudioTrack}
                hasCaptions={subtitleTracks.length > 0}
                hasYouTubeUrl={Boolean(getExternalUrl(source))}
                supportsDualAudio={Boolean(
                  source &&
                    ((source.isOfflineReady && source.localBlobId) ||
                      source.sourceType === 'local' ||
                      source.sourceType === 'direct' ||
                      source.sourceType === 'r2' ||
                      source.r2Key)
                )}
                sidecarConfigured={sidecarConfigured}
                sidecarUrl={sidecarUrl}
                sidecarApiKey={sidecarApiKey}
                dubProgress={dubProgress}
                dubError={dubError}
                queuedDubs={queuedDubs}
                isQueueingDub={isQueueingDub}
                switchingTrackId={switchingAudioTrackId}
                variant="hud"
                align="right"
                onOpenChange={handleAudioMenuOpenChange}
                onSelectTrack={(trackId) => {
                  onSelectAudioTrack?.(trackId);
                  showHud(3500);
                }}
                onGenerateDub={(opts) => {
                  onGenerateDub?.(opts);
                  showHud(3500);
                }}
                onQueueBackgroundDub={(opts) => {
                  onQueueBackgroundDub?.(opts);
                  showHud(3500);
                }}
              />

              {/* Direct-Select Speed Popover (opens upward; pauses HUD auto-hide while open) */}
              <SpeedPopover
                speed={playbackSpeed}
                variant="hud"
                align="right"
                onOpenChange={handleSpeedMenuOpenChange}
                onSelectSpeed={(rate) => {
                  controllerRef.current?.setPlaybackRate(rate);
                  onChangeSpeed?.(rate);
                  showHud(3500);
                }}
              />

              {/* Fullscreen Toggle / Exit */}
              {isFullscreen ? (
                <button
                  type="button"
                  onClick={handleToggleFullscreen}
                  title="Exit Fullscreen"
                  className="rounded-lg border border-white/10 bg-black/45 p-2 text-zinc-100 hover:bg-white/15 hover:text-white"
                >
                  <Minimize2 className="h-4 w-4" />
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={handleToggleFullscreen}
                    title="Enter Fullscreen"
                    className="rounded-lg border border-white/10 bg-black/45 p-2 text-zinc-100 hover:bg-white/15 hover:text-white"
                  >
                    <Maximize2 className="h-4 w-4" />
                  </button>
                  {theaterMode && onExitTheater && (
                    <button
                      type="button"
                      onClick={onExitTheater}
                      title="Exit Theater Mode"
                      className="rounded-lg border border-white/10 bg-black/45 p-2 text-zinc-200 hover:bg-white/15 hover:text-white"
                    >
                      <Minimize2 className="h-4 w-4" />
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
});

export default VideoPlayer;
