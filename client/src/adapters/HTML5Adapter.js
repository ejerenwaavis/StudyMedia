import { MediaAdapter } from './MediaAdapter';
import {
  getMediaFile,
  getMediaDub,
  listMediaDubs,
  saveMediaDub,
  formatResolutionLabel,
} from '../storage/mediaDB';
import {
  getActiveFolderHandle,
  hasConfiguredDeviceFolder,
  readMediaFromFolder,
  readDubFromFolder,
  listFolderDubs,
  saveDubToFolder,
} from '../storage/folderStorage';
import { isAudioItem } from '../utils/sourceDetector';
import { getR2StreamUrl, downloadR2DubBlob } from '../utils/r2Client';

const ORIGINAL_TRACK = {
  id: 'original',
  lang: 'original',
  label: 'Original Audio',
  isOriginal: true,
};

export class HTML5Adapter extends MediaAdapter {
  constructor(container, callbacks) {
    super(container, callbacks);
    this.mediaEl = null;
    this.dubAudioEl = null;
    this.objectUrl = null;
    this.dubObjectUrl = null;
    this.trackBlobUrls = [];
    this.subtitleTracks = [];
    this.activeSubtitleLang = null;
    this.audioTracks = [ORIGINAL_TRACK];
    this.activeAudioTrack = 'original';
    this.currentMediaId = null;
    this.currentSource = null;
    this.pendingRate = 1;
    this.initialSeekDone = false;
    this._listeners = [];
  }

  _clearDubAudio() {
    if (this.dubAudioEl) {
      try {
        this.dubAudioEl.pause();
        this.dubAudioEl.removeAttribute('src');
        this.dubAudioEl.load();
      } catch {
        // ignore
      }
    }
    if (this.dubObjectUrl) {
      try {
        URL.revokeObjectURL(this.dubObjectUrl);
      } catch {
        // ignore
      }
      this.dubObjectUrl = null;
    }
  }

  _revokeObjectUrl() {
    if (this.objectUrl) {
      try {
        URL.revokeObjectURL(this.objectUrl);
      } catch {
        // ignore
      }
      this.objectUrl = null;
    }
    this._clearDubAudio();
    this._revokeTrackUrls();
  }

  _revokeTrackUrls() {
    if (Array.isArray(this.trackBlobUrls) && this.trackBlobUrls.length > 0) {
      for (const url of this.trackBlobUrls) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
      }
    }
    this.trackBlobUrls = [];
    this.subtitleTracks = [];
  }

  _applyTextTrackModes(langOrNull) {
    if (!this.mediaEl || !this.mediaEl.textTracks) return;
    const target = langOrNull ? String(langOrNull).trim() : null;
    const textTracks = this.mediaEl.textTracks;
    let matchedIndex = -1;

    if (target) {
      for (let i = 0; i < textTracks.length; i++) {
        if (textTracks[i].language === target) {
          matchedIndex = i;
          break;
        }
      }
      // Fallback: prefix match (e.g. 'en' matches 'en-US' or 'en-orig')
      if (matchedIndex === -1) {
        const base = target.toLowerCase().split('-')[0];
        for (let i = 0; i < textTracks.length; i++) {
          const trackLang = (textTracks[i].language || '').toLowerCase();
          if (trackLang === base || trackLang.startsWith(`${base}-`)) {
            matchedIndex = i;
            break;
          }
        }
      }
    }

    for (let i = 0; i < textTracks.length; i++) {
      textTracks[i].mode = i === matchedIndex ? 'showing' : 'disabled';
    }
  }

  getSubtitleTracks() {
    return this.subtitleTracks || [];
  }

  setSubtitleTrack(langOrNull) {
    this.activeSubtitleLang = langOrNull || null;
    this._applyTextTrackModes(this.activeSubtitleLang);
  }

  async refreshAudioTracks(sourceDubs = null) {
    const mediaId = this.currentMediaId;
    const remoteDubs = Array.isArray(sourceDubs)
      ? sourceDubs
      : Array.isArray(this.currentSource?.dubs)
      ? this.currentSource.dubs
      : [];

    let localDubs = [];
    const rawSourceId = this.currentSource?.id || mediaId;
    if (getActiveFolderHandle() && rawSourceId) {
      try {
        const folderDubs = await listFolderDubs(rawSourceId);
        localDubs.push(...folderDubs);
      } catch {
        // ignore folder read issues
      }
    }
    if (mediaId) {
      try {
        const idbDubs = await listMediaDubs(mediaId);
        localDubs.push(...idbDubs);
      } catch {
        // ignore
      }
    }
    if (rawSourceId && rawSourceId !== mediaId) {
      try {
        const altDubs = await listMediaDubs(rawSourceId);
        localDubs.push(...altDubs);
      } catch {
        // ignore
      }
    }

    const byId = new Map();
    for (const d of remoteDubs) {
      if (!d || (!d.id && !d.lang)) continue;
      const id = String(d.id || `dub:${d.lang}`);
      byId.set(id, {
        id,
        lang: d.lang,
        label: d.label || d.lang,
        voice: d.voice || '',
        r2Key: d.r2Key || null,
        sizeBytes: d.sizeBytes || 0,
        createdAt: d.createdAt || null,
        isLocalCached: false,
        isCloudReady: Boolean(d.r2Key),
      });
    }

    for (const ld of localDubs) {
      const prev = byId.get(ld.id) || Array.from(byId.values()).find((x) => x.lang === ld.lang);
      const id = prev?.id || ld.id;
      byId.set(id, {
        ...(prev || {}),
        id,
        lang: ld.lang,
        label: ld.label || prev?.label || ld.lang,
        voice: ld.voice || prev?.voice || '',
        r2Key: prev?.r2Key || ld.r2Key || null,
        sizeBytes: ld.sizeBytes || prev?.sizeBytes || 0,
        createdAt: ld.createdAt || prev?.createdAt || null,
        isLocalCached: true,
        isCloudReady: Boolean(prev?.r2Key || ld.r2Key),
      });
    }

    this.audioTracks = [ORIGINAL_TRACK, ...Array.from(byId.values())];
    if (this.activeAudioTrack !== 'original' && !byId.has(this.activeAudioTrack)) {
      this.activeAudioTrack = 'original';
      this._clearDubAudio();
      if (this.mediaEl) this.mediaEl.muted = false;
    }

    this.callbacks.onAudioTracksChange?.(this.audioTracks, this.activeAudioTrack);
    return this.audioTracks;
  }

  getAudioTracks() {
    return this.audioTracks || [ORIGINAL_TRACK];
  }

  getActiveAudioTrack() {
    return this.activeAudioTrack || 'original';
  }

  async setAudioTrack(trackId) {
    if (!this.mediaEl || this.destroyed) return;

    if (!trackId || trackId === 'original') {
      this._clearDubAudio();
      this.activeAudioTrack = 'original';
      this.mediaEl.muted = false;
      this.callbacks.onAudioTracksChange?.(this.audioTracks, 'original');
      return;
    }

    const track =
      this.audioTracks.find((t) => t.id === trackId) ||
      this.audioTracks.find((t) => t.lang === trackId);
    if (!track) {
      throw new Error('Selected dubbed audio track was not found.');
    }

    // 1. Try linked Device Folder first, then local IndexedDB cache (instant offline!)
    let dubBlob = null;
    let dubUrl = null;
    const rawSourceId = this.currentSource?.id || this.currentMediaId;
    if (getActiveFolderHandle() && rawSourceId) {
      const folderDub = await readDubFromFolder(rawSourceId, track.id || track.lang).catch(
        () => null
      );
      if (folderDub?.blob) {
        dubBlob = folderDub.blob;
      }
    }
    if (!dubBlob && this.currentMediaId) {
      const cached = await getMediaDub(this.currentMediaId, track.id).catch(() => null);
      if (cached?.blob) {
        dubBlob = cached.blob;
      }
    }
    if (!dubBlob && rawSourceId && rawSourceId !== this.currentMediaId) {
      const altCached = await getMediaDub(rawSourceId, track.id).catch(() => null);
      if (altCached?.blob) {
        dubBlob = altCached.blob;
      }
    }

    // 2. If not cached locally, fetch from Cloudflare R2 via Presigned GET URL and cache locally (Device Folder or IndexedDB)
    if (!dubBlob && track.r2Key) {
      try {
        dubBlob = await downloadR2DubBlob({ r2Key: track.r2Key });
        if (dubBlob) {
          let cachedToDisk = false;
          if (getActiveFolderHandle() && rawSourceId) {
            const savedFolder = await saveDubToFolder(rawSourceId, {
              lang: track.lang,
              blob: dubBlob,
            }).catch(() => null);
            cachedToDisk = Boolean(savedFolder);
          }
          if (!cachedToDisk && this.currentMediaId) {
            await saveMediaDub(this.currentMediaId, {
              id: track.id,
              lang: track.lang,
              label: track.label,
              voice: track.voice,
              r2Key: track.r2Key,
              blob: dubBlob,
              sizeBytes: dubBlob.size,
              createdAt: track.createdAt,
            }).catch(() => {});
          }
          track.isLocalCached = true;
        }
      } catch {
        // Fallback: stream directly from R2 presigned URL without caching
        dubUrl = await getR2StreamUrl(track.r2Key);
      }
    }

    if (this.destroyed || !this.mediaEl) return;

    if (!dubBlob && !dubUrl) {
      throw new Error('Dubbed audio file is unavailable offline and has no Cloud Vault copy.');
    }

    this._clearDubAudio();

    if (!this.dubAudioEl) {
      this.dubAudioEl = document.createElement('audio');
      this.dubAudioEl.preload = 'auto';
      this.dubAudioEl.className = 'hidden';
      this.container?.appendChild(this.dubAudioEl);
    }

    if (dubBlob) {
      this.dubObjectUrl = URL.createObjectURL(dubBlob);
      this.dubAudioEl.src = this.dubObjectUrl;
    } else {
      this.dubAudioEl.src = dubUrl;
    }

    this.dubAudioEl.playbackRate = this.mediaEl.playbackRate || this.pendingRate || 1;
    this.dubAudioEl.volume = this.mediaEl.volume ?? 1;
    this.activeAudioTrack = track.id;
    this.mediaEl.muted = true;

    const targetTime = this.getCurrentTime();
    const syncAndStart = () => {
      if (!this.dubAudioEl || !this.mediaEl || this.activeAudioTrack !== track.id) return;
      try {
        this.dubAudioEl.currentTime = this.mediaEl.currentTime || targetTime;
        this.dubAudioEl.playbackRate = this.mediaEl.playbackRate || 1;
        this.dubAudioEl.volume = this.mediaEl.volume ?? 1;
      } catch {
        // ignore seek before ready
      }
      if (!this.mediaEl.paused) {
        this.dubAudioEl.play().catch(() => {});
      }
    };

    this.dubAudioEl.addEventListener('loadedmetadata', syncAndStart, { once: true });
    this.dubAudioEl.load();
    syncAndStart();

    this.callbacks.onAudioTracksChange?.(this.audioTracks, this.activeAudioTrack);
  }

  _syncDubPlayback(forceResync = false) {
    if (!this.dubAudioEl || !this.mediaEl || this.activeAudioTrack === 'original') return;
    const videoTime = this.mediaEl.currentTime || 0;
    const audioTime = this.dubAudioEl.currentTime || 0;

    if (forceResync || Math.abs(audioTime - videoTime) > 0.25) {
      try {
        this.dubAudioEl.currentTime = videoTime;
      } catch {
        // ignore if metadata not yet loaded
      }
    }

    if (this.dubAudioEl.playbackRate !== this.mediaEl.playbackRate) {
      try {
        this.dubAudioEl.playbackRate = this.mediaEl.playbackRate || 1;
      } catch {
        // ignore
      }
    }

    if (this.dubAudioEl.volume !== this.mediaEl.volume) {
      try {
        this.dubAudioEl.volume = this.mediaEl.volume ?? 1;
      } catch {
        // ignore
      }
    }

    if (!this.mediaEl.paused && this.dubAudioEl.paused && this.dubAudioEl.readyState >= 2) {
      this.dubAudioEl.play().catch(() => {});
    }
  }

  _bind(el, event, handler) {
    el.addEventListener(event, handler);
    this._listeners.push([el, event, handler]);
  }

  async load(source, startTime = 0, playbackRate = 1) {
    this.pendingRate = playbackRate || 1;
    this.initialSeekDone = false;
    this.activeAudioTrack = 'original';
    this.audioTracks = [ORIGINAL_TRACK];
    this.currentSource = source;
    this.currentMediaId = source?.localBlobId || source?.id || null;
    this._revokeObjectUrl();

    if (!this.container || this.destroyed) return;

    let srcUrl = null;
    let isAudio = isAudioItem(source);
    let storedSubtitles = [];

    // Steps 1–3: Linked Device Folder on disk
    // (1. exact subFolder+fileName -> 2. playlist subfolder -> 3. root legacy / >=90% fuzzy title match)
    if ((getActiveFolderHandle() || hasConfiguredDeviceFolder()) && (source.id || source.localBlobId)) {
      try {
        const folderRecord = await readMediaFromFolder(
          source.id || source.localBlobId,
          null,
          {
            fileName: source.fileName || source.folderFileName,
            subFolder: source.subFolder || '',
            title: source.title,
            playlistId: source.playlistId || '',
            playlistName: source.playlistTitle || '',
          }
        );
        if (this.destroyed) return;
        if (folderRecord && folderRecord.blob) {
          if (folderRecord.mimeType && folderRecord.mimeType.toLowerCase().startsWith('audio/')) {
            isAudio = true;
          }
          if (Array.isArray(folderRecord.subtitles) && folderRecord.subtitles.length > 0) {
            storedSubtitles = folderRecord.subtitles;
          }
          this.objectUrl = URL.createObjectURL(folderRecord.blob);
          srcUrl = this.objectUrl;
        }
      } catch {
        // Fall through seamlessly to Step 4: IndexedDB fallback -> R2 -> direct URL
      }
    }

    // Step 4: IndexedDB Fallback (Critical — ALWAYS check IndexedDB by localBlobId/id/videoId before reporting missing!)
    if (!srcUrl && (source.localBlobId || source.id || source.videoId || source.sourceType === 'local')) {
      const isFolderOnlyRef = String(source.localBlobId || '').startsWith('folder:');
      const candidateKeys = Array.from(
        new Set(
          [source.localBlobId, source.id, source.videoId].filter(
            (k) => k && !String(k).startsWith('folder:')
          )
        )
      );
      try {
        let record = null;
        for (const key of candidateKeys) {
          const rec = await getMediaFile(key).catch(() => null);
          if (rec && rec.blob) {
            record = rec;
            break;
          }
        }
        if (this.destroyed) return;

        if (record && record.blob) {
          if (record.mimeType && record.mimeType.toLowerCase().startsWith('audio/')) {
            isAudio = true;
          }
          if (Array.isArray(record.subtitles) && record.subtitles.length > 0) {
            storedSubtitles = record.subtitles;
          }
          this.objectUrl = URL.createObjectURL(record.blob);
          srcUrl = this.objectUrl;
        } else if (
          !source.r2Key &&
          (source.localBlobId || source.sourceType === 'local')
        ) {
          this.callbacks.onError({
            code: 'LOCAL_FILE_MISSING',
            message: isFolderOnlyRef
              ? 'Reconnect your Device Study Folder (top bar or Settings) to play this disk-saved lecture.'
              : 'This local media file is no longer in offline storage. Re-import the file to play it.',
            recoverable: true,
          });
          return;
        }
      } catch {
        if (!source.r2Key && (source.localBlobId || source.sourceType === 'local')) {
          if (!this.destroyed) {
            this.callbacks.onError({
              code: 'LOCAL_DB_ERROR',
              message: 'Failed to read local media from offline storage.',
              recoverable: true,
            });
          }
          return;
        }
      }
    }

    // Priority 2: Cloudflare R2 Cloud Vault via fresh 4-hour Presigned GET URL
    if (!srcUrl && source.r2Key) {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        this.callbacks.onError({
          code: 'OFFLINE_UNAVAILABLE',
          message: 'Internet connection required to stream from Cloud Vault. Use "Save Offline" while online for Airplane Mode.',
          recoverable: true,
        });
        return;
      }
      try {
        srcUrl = await getR2StreamUrl(source.r2Key);
        if (this.destroyed) return;
      } catch (err) {
        if (!this.destroyed) {
          this.callbacks.onError({
            code: 'R2_STREAM_ERROR',
            message: err?.message || 'Failed to load Cloud Vault stream URL.',
            recoverable: true,
          });
        }
        return;
      }
    }

    // Priority 3: Direct media URL
    if (!srcUrl && source.sourceUrl) {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        this.callbacks.onError({
          code: 'OFFLINE_UNAVAILABLE',
          message: 'Internet connection required to stream direct media URLs.',
          recoverable: true,
        });
        return;
      }
      srcUrl = source.sourceUrl;
    }

    if (!srcUrl) {
      this.callbacks.onError({
        code: 'INVALID_SOURCE',
        message: 'No valid media URL, Cloud Vault key, or local file found for this item.',
        recoverable: false,
      });
      return;
    }

    if (this.destroyed || !this.container) {
      this._revokeObjectUrl();
      return;
    }

    this.container.innerHTML = '';

    const mediaEl = document.createElement(isAudio ? 'audio' : 'video');
    mediaEl.preload = 'metadata';
    mediaEl.controls = false;
    mediaEl.playsInline = true;
    mediaEl.setAttribute('playsinline', 'true');
    mediaEl.setAttribute('webkit-playsinline', 'true');

    if (isAudio) {
      mediaEl.className = 'hidden';
      const wrapper = document.createElement('div');
      wrapper.className =
        'flex h-full w-full flex-col items-center justify-center bg-gradient-to-br from-zinc-900 via-zinc-950 to-black p-6 text-center';
      wrapper.innerHTML = `
        <div class="mb-3 flex h-16 w-16 items-center justify-center rounded-2xl bg-amber-500/15 ring-1 ring-amber-500/40">
          <svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#fbbf24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 18 0v7a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3"/>
          </svg>
        </div>
        <p class="max-w-md truncate text-sm font-semibold text-zinc-100"></p>
        <p class="mt-1 text-xs text-zinc-500">Native HTML5 Audio • Offline & Lock-Screen Ready</p>
      `;
      const titleNode = wrapper.querySelector('p');
      if (titleNode) titleNode.textContent = source.title || 'Local Audio Lecture';
      wrapper.appendChild(mediaEl);
      this.container.appendChild(wrapper);
    } else {
      mediaEl.className = 'h-full w-full bg-black object-contain';
      if (storedSubtitles.length > 0) {
        const trackMeta = [];
        for (const sub of storedSubtitles) {
          if (!sub || typeof sub.vtt !== 'string' || !sub.vtt.trim()) continue;
          const vttBlob = new Blob([sub.vtt], { type: 'text/vtt;charset=utf-8' });
          const vttUrl = URL.createObjectURL(vttBlob);
          this.trackBlobUrls.push(vttUrl);

          const trackEl = document.createElement('track');
          trackEl.kind = 'subtitles';
          trackEl.src = vttUrl;
          trackEl.srclang = sub.lang || 'en';
          trackEl.label = sub.label || sub.lang || 'English';
          trackEl.default = false;
          mediaEl.appendChild(trackEl);
          trackMeta.push({ lang: trackEl.srclang, label: trackEl.label });
        }
        this.subtitleTracks = trackMeta;
      }
      this.container.appendChild(mediaEl);
    }

    this.mediaEl = mediaEl;
    // Start with all tracks disabled until player preference is applied
    this._applyTextTrackModes(null);
    this.callbacks.onSubtitlesChange?.(this.subtitleTracks);
    this.refreshAudioTracks(source?.dubs);

    this._bind(mediaEl, 'loadedmetadata', () => {
      if (this.destroyed) return;
      const dur = this.getDuration();
      mediaEl.playbackRate = this.pendingRate;
      this._applyTextTrackModes(this.activeSubtitleLang);

      if (startTime > 2 && (!dur || startTime < dur - 5) && !this.initialSeekDone) {
        this.initialSeekDone = true;
        try {
          mediaEl.currentTime = startTime;
        } catch {
          // ignore
        }
      }

      this.callbacks.onReady();
      this.callbacks.onTimeUpdate(this.getCurrentTime(), dur);
      if (!isAudio && mediaEl.videoHeight > 0) {
        const resolution = formatResolutionLabel(mediaEl.videoWidth, mediaEl.videoHeight);
        if (resolution) {
          this.callbacks.onMediaMeta?.({
            width: mediaEl.videoWidth,
            height: mediaEl.videoHeight,
            resolution,
          });
        }
      }

      // Attempt autoplay; ignore browser gesture blocks gracefully
      mediaEl.play().catch(() => {
        if (!this.destroyed) {
          this.callbacks.onStateChange('paused');
        }
      });
    });

    this._bind(mediaEl, 'play', () => {
      if (!this.destroyed) {
        this._syncDubPlayback(true);
        this.callbacks.onStateChange('playing');
      }
    });

    this._bind(mediaEl, 'playing', () => {
      if (!this.destroyed) {
        this._syncDubPlayback(false);
        this.callbacks.onStateChange('playing');
      }
    });

    this._bind(mediaEl, 'pause', () => {
      this.dubAudioEl?.pause();
      if (!this.destroyed && !mediaEl.ended) this.callbacks.onStateChange('paused');
    });

    this._bind(mediaEl, 'waiting', () => {
      this.dubAudioEl?.pause();
      if (!this.destroyed) this.callbacks.onStateChange('buffering');
    });

    this._bind(mediaEl, 'seeking', () => {
      if (this.dubAudioEl && this.activeAudioTrack !== 'original') {
        try {
          this.dubAudioEl.currentTime = mediaEl.currentTime || 0;
        } catch {
          // ignore
        }
      }
    });

    this._bind(mediaEl, 'seeked', () => {
      this._syncDubPlayback(true);
    });

    this._bind(mediaEl, 'ratechange', () => {
      if (this.dubAudioEl) {
        try {
          this.dubAudioEl.playbackRate = mediaEl.playbackRate || 1;
        } catch {
          // ignore
        }
      }
    });

    this._bind(mediaEl, 'volumechange', () => {
      if (this.dubAudioEl) {
        try {
          this.dubAudioEl.volume = mediaEl.volume ?? 1;
        } catch {
          // ignore
        }
      }
    });

    this._bind(mediaEl, 'ended', () => {
      this.dubAudioEl?.pause();
      if (!this.destroyed) {
        this.callbacks.onStateChange('ended');
        this.callbacks.onTimeUpdate(this.getCurrentTime(), this.getDuration());
      }
    });

    this._bind(mediaEl, 'timeupdate', () => {
      if (!this.destroyed) {
        this._syncDubPlayback(false);
        this.callbacks.onTimeUpdate(this.getCurrentTime(), this.getDuration());
      }
    });

    this._bind(mediaEl, 'error', () => {
      if (this.destroyed) return;
      const code = mediaEl.error?.code;
      const messageMap = {
        1: 'Media playback was aborted.',
        2: 'A network error interrupted media loading.',
        3: 'Media file could not be decoded by this browser.',
        4: 'Unsupported media format or inaccessible URL.',
      };
      this.callbacks.onStateChange('paused');
      this.callbacks.onError({
        code: 'HTML5_MEDIA_ERROR',
        message: messageMap[code] || 'Failed to play this media file.',
        recoverable: true,
      });
    });

    mediaEl.src = srcUrl;
    mediaEl.load();
  }

  play() {
    if (!this.mediaEl) return;
    this.mediaEl.play().catch(() => {});
  }

  pause() {
    if (!this.mediaEl) return;
    try {
      this.mediaEl.pause();
    } catch {
      // ignore
    }
  }

  seekTo(seconds) {
    if (!this.mediaEl) return;
    const dur = this.getDuration();
    const target = Math.max(0, dur > 0 ? Math.min(dur - 0.25, seconds) : seconds);
    try {
      this.mediaEl.currentTime = target;
      this.callbacks.onTimeUpdate(target, dur);
    } catch {
      // ignore
    }
  }

  setPlaybackRate(rate) {
    this.pendingRate = rate;
    if (this.mediaEl) {
      try {
        this.mediaEl.playbackRate = rate;
      } catch {
        // ignore
      }
    }
  }

  getCurrentTime() {
    const t = this.mediaEl?.currentTime;
    return Number.isFinite(t) ? t : 0;
  }

  getDuration() {
    const d = this.mediaEl?.duration;
    return Number.isFinite(d) && d > 0 ? d : 0;
  }

  destroy() {
    this.destroyed = true;
    for (const [el, evt, fn] of this._listeners) {
      try {
        el.removeEventListener(evt, fn);
      } catch {
        // ignore
      }
    }
    this._listeners = [];

    if (this.mediaEl) {
      try {
        this.mediaEl.pause();
        this.mediaEl.removeAttribute('src');
        this.mediaEl.load();
      } catch {
        // ignore
      }
      this.mediaEl = null;
    }

    this._clearDubAudio();
    this.dubAudioEl = null;
    this._revokeObjectUrl();

    if (this.container) {
      this.container.innerHTML = '';
    }
  }
}
