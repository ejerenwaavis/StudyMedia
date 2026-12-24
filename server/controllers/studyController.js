const StudyItem = require('../models/StudyItem');
const UserSettings = require('../models/UserSettings');
const Playlist = require('../models/Playlist');
const DownloadQueue = require('../models/DownloadQueue');
const { ensureDBConnected, getDBStatus } = require('../config/db');
const { isR2Configured, getR2ConfigDiagnostics } = require('../services/r2Client');

function getWorkspaceId(req) {
  // Strictly scope all user records to req.user.id when authenticated
  if (req.user?.id) return `user:${req.user.id}`;
  return (req.query.workspaceId || req.body?.workspaceId || 'default').trim() || 'default';
}

function decodeXmlEntities(str = '') {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function parseLengthTextToSeconds(text) {
  if (!text || typeof text !== 'string') return 0;
  const parts = text.trim().split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

function parseRelativeDateToIso(text) {
  if (!text || typeof text !== 'string') return null;
  const clean = text.trim();
  if (!clean) return null;

  // Match e.g. "2 days ago", "Streamed 3 weeks ago", "1 year ago", "5 hours ago"
  const m = clean.match(
    /(\d+)\s+(second|minute|hour|day|week|month|year)s?\s+ago/i
  );
  if (m) {
    const amount = Number(m[1]);
    const unit = m[2].toLowerCase();
    const unitMs = {
      second: 1000,
      minute: 60 * 1000,
      hour: 60 * 60 * 1000,
      day: 24 * 60 * 60 * 1000,
      week: 7 * 24 * 60 * 60 * 1000,
      month: 30 * 24 * 60 * 60 * 1000,
      year: 365 * 24 * 60 * 60 * 1000,
    }[unit];
    if (Number.isFinite(amount) && unitMs) {
      return new Date(Date.now() - amount * unitMs).toISOString();
    }
  }

  // Fallback for explicit date strings like "May 14, 2024"
  const parsed = Date.parse(clean);
  if (Number.isFinite(parsed) && parsed > 946684800000) {
    return new Date(parsed).toISOString();
  }
  return null;
}

function extractPlaylistIdFromInput(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (/^[a-zA-Z0-9_-]{8,}$/.test(trimmed)) return trimmed;
  try {
    const parsed = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`);
    const listParam = (parsed.searchParams.get('list') || '').trim();
    if (/^[a-zA-Z0-9_-]{8,}$/.test(listParam)) return listParam;
  } catch {
    // ignore URL parse error
  }
  const match = trimmed.match(/[?&]list=([a-zA-Z0-9_-]{8,})/);
  return match ? match[1] : '';
}

/**
 * Walk a parsed YouTube ytInitialData object recursively to gather playlist items
 * across both legacy `playlistVideoRenderer` and current `lockupViewModel` schemas.
 */
function extractPlaylistItemsFromData(node, results = [], seen = new Set()) {
  if (!node || typeof node !== 'object') return results;
  if (Array.isArray(node)) {
    for (const child of node) extractPlaylistItemsFromData(child, results, seen);
    return results;
  }

  if (node.playlistVideoRenderer && node.playlistVideoRenderer.videoId) {
    const r = node.playlistVideoRenderer;
    const vid = r.videoId;
    if (/^[a-zA-Z0-9_-]{11}$/.test(vid) && !seen.has(vid)) {
      seen.add(vid);
      const infoText = (r.videoInfo?.runs || []).map((run) => run.text).join(' ');
      const publishedAt = parseRelativeDateToIso(infoText);
      results.push({
        videoId: vid,
        title:
          r.title?.runs?.map((run) => run.text).join('') ||
          r.title?.simpleText ||
          `Lecture (${vid})`,
        author: r.shortBylineText?.runs?.map((run) => run.text).join('') || '',
        duration:
          Number(r.lengthSeconds) ||
          parseLengthTextToSeconds(r.lengthText?.simpleText || ''),
        publishedAt,
      });
    }
    return results;
  }

  if (
    node.lockupViewModel &&
    typeof node.lockupViewModel.contentId === 'string' &&
    /^[a-zA-Z0-9_-]{11}$/.test(node.lockupViewModel.contentId)
  ) {
    const vm = node.lockupViewModel;
    const vid = vm.contentId;
    if (!seen.has(vid)) {
      seen.add(vid);
      const title =
        vm.metadata?.lockupMetadataViewModel?.title?.content || `Lecture (${vid})`;
      const badgeText =
        vm.contentImage?.thumbnailViewModel?.overlays?.[0]?.thumbnailOverlayBadgeViewModel
          ?.thumbnailBadges?.[0]?.thumbnailBadgeViewModel?.text || '';
      const metaRows =
        vm.metadata?.lockupMetadataViewModel?.metadata?.contentMetadataViewModel?.metadataRows || [];
      let publishedAt = null;
      let author = '';
      for (const row of metaRows) {
        const parts = (row?.metadataParts || []).map((p) => p?.text?.content || '').filter(Boolean);
        for (const part of parts) {
          const parsedDate = parseRelativeDateToIso(part);
          if (parsedDate && !publishedAt) {
            publishedAt = parsedDate;
          } else if (!author && !/views|watching/i.test(part) && !parsedDate) {
            author = part;
          }
        }
      }
      results.push({
        videoId: vid,
        title,
        author,
        duration: parseLengthTextToSeconds(badgeText),
        publishedAt,
      });
    }
    return results;
  }

  for (const key of Object.keys(node)) {
    extractPlaylistItemsFromData(node[key], results, seen);
  }
  return results;
}

function extractYtInitialDataJson(html) {
  const markers = ['var ytInitialData = ', 'window["ytInitialData"] = '];
  for (const marker of markers) {
    const startIdx = html.indexOf(marker);
    if (startIdx < 0) continue;
    const jsonStart = startIdx + marker.length;
    const endIdx = html.indexOf(';</script>', jsonStart);
    if (endIdx < 0) continue;
    try {
      return JSON.parse(html.slice(jsonStart, endIdx));
    } catch {
      // try next marker
    }
  }
  return null;
}

exports.getHealth = async (req, res) => {
  await ensureDBConnected();
  const r2Diag = getR2ConfigDiagnostics();
  res.json({
    ok: true,
    service: 'StudyMedia API',
    dbConnected: getDBStatus(),
    r2Configured: r2Diag.configured,
    r2MissingEnvVars: r2Diag.missingEnvVars,
    authConfigured: Boolean(process.env.JWT_SECRET && process.env.INVITE_CODE),
    timestamp: new Date().toISOString(),
  });
};

exports.getMediaMetadata = async (req, res) => {
  const { url, videoId, sourceType } = req.query;
  const isVimeo =
    sourceType === 'vimeo' || (typeof url === 'string' && /vimeo\.com/i.test(url));

  if (isVimeo && url) {
    try {
      const oembedUrl = `https://vimeo.com/api/oembed.json?url=${encodeURIComponent(url)}`;
      const response = await fetch(oembedUrl);
      if (!response.ok) {
        return res.status(404).json({ error: 'Could not resolve Vimeo metadata' });
      }
      const data = await response.json();
      return res.json({
        title: data.title || 'Vimeo Lecture',
        author: data.author_name || '',
        thumbnail: data.thumbnail_url || '',
        duration: Number(data.duration) || 0,
      });
    } catch (err) {
      return res.status(502).json({ error: 'Vimeo metadata fetch failed', details: err.message });
    }
  }

  const targetUrl =
    url || (videoId ? `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}` : null);

  if (!targetUrl) {
    return res.status(400).json({ error: 'Missing url or videoId query parameter' });
  }

  try {
    const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(targetUrl)}&format=json`;
    const response = await fetch(oembedUrl);
    if (response.ok) {
      const data = await response.json();
      return res.json({
        title: data.title || 'YouTube Lecture',
        author: data.author_name || '',
        thumbnail: data.thumbnail_url || '',
      });
    }

    // Fallback for embed-disabled videos (YouTube oEmbed returns 401 Unauthorized on Error 101/150 videos!)
    const watchRes = await fetch(targetUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
        Cookie: 'CONSENT=YES+1',
      },
    });
    if (watchRes.ok) {
      const html = await watchRes.text();
      const ogTitleMatch =
        html.match(/<meta\s+property="og:title"\s+content="([^"]+)"/i) ||
        html.match(/<meta\s+name="title"\s+content="([^"]+)"/i) ||
        html.match(/<title>([^<]+)<\/title>/i);
      const rawTitle = ogTitleMatch ? decodeXmlEntities(ogTitleMatch[1]).replace(/\s*-\s*YouTube\s*$/i, '').trim() : '';
      const authorMatch = html.match(/"author":"([^"]+)"/);
      const durMatch = html.match(/"lengthSeconds":"(\d+)"/);
      const thumbMatch = html.match(/<meta\s+property="og:image"\s+content="([^"]+)"/i);

      if (rawTitle) {
        return res.json({
          title: rawTitle,
          author: authorMatch ? decodeXmlEntities(authorMatch[1]) : '',
          thumbnail: thumbMatch
            ? decodeXmlEntities(thumbMatch[1])
            : videoId
            ? `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`
            : '',
          duration: durMatch ? Number(durMatch[1]) || 0 : 0,
        });
      }
    }

    return res.status(404).json({ error: 'Could not resolve YouTube metadata' });
  } catch (err) {
    return res.status(502).json({ error: 'Metadata fetch failed', details: err.message });
  }
};

exports.getYouTubePlaylist = async (req, res) => {
  const playlistId = extractPlaylistIdFromInput(
    req.query.list || req.query.playlistId || req.query.url || ''
  );
  if (!playlistId || !/^[a-zA-Z0-9_-]{8,}$/.test(playlistId)) {
    return res.status(400).json({ error: 'Invalid or missing YouTube playlist ID or URL' });
  }

  const pageUrl = `https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}`;
  const feedUrl = `https://www.youtube.com/feeds/videos.xml?playlist_id=${encodeURIComponent(playlistId)}`;

  // Fetch playlist HTML (full 100+ items) and Atom XML feed (exact ISO <published> dates) in parallel
  const [htmlOutcome, feedOutcome] = await Promise.allSettled([
    fetch(pageUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
        Cookie: 'CONSENT=YES+1',
      },
    }).then((r) => (r.ok ? r.text() : null)),
    fetch(feedUrl).then((r) => (r.ok ? r.text() : null)),
  ]);

  // Parse Atom XML feed into a map of videoId -> { publishedAt, author, title } plus fallback list
  const atomByVideoId = new Map();
  let atomTitle = '';
  const atomItems = [];
  if (feedOutcome.status === 'fulfilled' && feedOutcome.value) {
    const xml = feedOutcome.value;
    const feedTitleMatch = xml.match(/<title>([^<]+)<\/title>/);
    if (feedTitleMatch) atomTitle = decodeXmlEntities(feedTitleMatch[1]);

    const entryRegex = /<entry>([\s\S]*?)<\/entry>/g;
    let m;
    while ((m = entryRegex.exec(xml)) !== null) {
      const entry = m[1];
      const vidMatch = entry.match(/<yt:videoId>([^<]+)<\/yt:videoId>/);
      if (!vidMatch) continue;
      const vid = vidMatch[1].trim();
      const titleMatch = entry.match(/<title>([^<]+)<\/title>/);
      const authorMatch = entry.match(/<author>\s*<name>([^<]+)<\/name>/);
      const publishedMatch = entry.match(/<published>([^<]+)<\/published>/);
      const publishedAt = publishedMatch ? publishedMatch[1].trim() : null;
      const author = authorMatch ? decodeXmlEntities(authorMatch[1]) : '';
      const title = titleMatch ? decodeXmlEntities(titleMatch[1]) : `Lecture (${vid})`;

      atomByVideoId.set(vid, { publishedAt, author, title });
      atomItems.push({
        videoId: vid,
        title,
        author,
        duration: 0,
        publishedAt,
        thumbnail: `https://img.youtube.com/vi/${vid}/hqdefault.jpg`,
        sourceUrl: `https://www.youtube.com/watch?v=${vid}&list=${playlistId}`,
      });
    }
  }

  // Tier 1: Parse full playlist page ytInitialData (supports 100+ items across legacy & lockupViewModel)
  if (htmlOutcome.status === 'fulfilled' && htmlOutcome.value) {
    try {
      const data = extractYtInitialDataJson(htmlOutcome.value);
      if (data) {
        const playlistTitle =
          data?.metadata?.playlistMetadataRenderer?.title ||
          data?.header?.playlistHeaderRenderer?.title?.simpleText ||
          data?.header?.pageHeaderRenderer?.pageTitle ||
          atomTitle ||
          'YouTube Playlist';

        const extracted = extractPlaylistItemsFromData(data);
        const items = extracted.map((entry) => {
          const atomMeta = atomByVideoId.get(entry.videoId);
          return {
            videoId: entry.videoId,
            title: entry.title,
            author: entry.author || atomMeta?.author || '',
            duration: Number.isFinite(entry.duration) ? entry.duration : 0,
            publishedAt: atomMeta?.publishedAt || entry.publishedAt || null,
            thumbnail: `https://img.youtube.com/vi/${entry.videoId}/hqdefault.jpg`,
            sourceUrl: `https://www.youtube.com/watch?v=${entry.videoId}&list=${playlistId}`,
          };
        });

        if (items.length > 0) {
          return res.json({
            playlistId,
            sourcePlaylistUrl: pageUrl,
            playlistTitle,
            count: items.length,
            items,
          });
        }
      }
    } catch {
      // Fall through to Tier 2 Atom XML items
    }
  }

  // Tier 2: YouTube Atom XML feed fallback
  if (atomItems.length > 0) {
    return res.json({
      playlistId,
      sourcePlaylistUrl: pageUrl,
      playlistTitle: atomTitle || 'YouTube Playlist',
      count: atomItems.length,
      items: atomItems,
    });
  }

  return res.status(404).json({ error: 'No playable videos found in playlist' });
};

exports.getState = async (req, res) => {
  const workspaceId = getWorkspaceId(req);
  await ensureDBConnected();
  if (!getDBStatus()) {
    return res.json({ synced: false, settings: null, items: [] });
  }

  try {
    const [settings, items] = await Promise.all([
      UserSettings.findOne({ workspaceId }).lean(),
      StudyItem.find({ workspaceId }).sort({ queueOrder: 1, lastWatchedAt: -1 }).lean(),
    ]);

    return res.json({ synced: true, settings, items });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to load state', details: err.message });
  }
};

exports.upsertItem = async (req, res) => {
  const workspaceId = getWorkspaceId(req);
  const {
    videoId,
    sourceType,
    sourceUrl,
    playlistId,
    playlistTitle,
    title,
    author,
    thumbnail,
    duration,
    lastPosition,
    inQueue,
    queueOrder,
  } = req.body;

  if (!videoId) {
    return res.status(400).json({ error: 'videoId is required' });
  }

  // Never persist device-only local IndexedDB blobs to cloud MongoDB
  if (sourceType === 'local' || String(videoId).startsWith('local:')) {
    return res.json({ synced: false, skipped: 'local-only' });
  }

  await ensureDBConnected();
  if (!getDBStatus()) {
    return res.json({ synced: false });
  }

  try {
    const update = {
      ...(sourceType !== undefined && { sourceType }),
      ...(sourceUrl !== undefined && { sourceUrl }),
      ...(playlistId !== undefined && { playlistId }),
      ...(playlistTitle !== undefined && { playlistTitle }),
      ...(title !== undefined && { title }),
      ...(author !== undefined && { author }),
      ...(thumbnail !== undefined && { thumbnail }),
      ...(duration !== undefined && { duration }),
      ...(lastPosition !== undefined && { lastPosition }),
      ...(inQueue !== undefined && { inQueue }),
      ...(queueOrder !== undefined && { queueOrder }),
      lastWatchedAt: new Date(),
    };

    const item = await StudyItem.findOneAndUpdate(
      { workspaceId, videoId },
      { $set: update, $setOnInsert: { workspaceId, videoId } },
      { upsert: true, new: true }
    ).lean();

    return res.json({ synced: true, item });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to save item', details: err.message });
  }
};

exports.saveProgress = async (req, res) => {
  const workspaceId = getWorkspaceId(req);
  const { videoId, lastPosition, duration, title, thumbnail, sourceType, sourceUrl } = req.body;

  if (!videoId) {
    return res.status(400).json({ error: 'videoId is required' });
  }

  if (sourceType === 'local' || String(videoId).startsWith('local:')) {
    return res.json({ synced: false, skipped: 'local-only' });
  }

  await ensureDBConnected();
  if (!getDBStatus()) {
    return res.json({ synced: false });
  }

  try {
    const update = {
      lastPosition: Math.max(0, Number(lastPosition) || 0),
      lastWatchedAt: new Date(),
    };
    if (duration && duration > 0) update.duration = Number(duration);
    if (title) update.title = title;
    if (thumbnail) update.thumbnail = thumbnail;
    if (sourceType) update.sourceType = sourceType;
    if (sourceUrl) update.sourceUrl = sourceUrl;

    await StudyItem.findOneAndUpdate(
      { workspaceId, videoId },
      { $set: update, $setOnInsert: { workspaceId, videoId, inQueue: false } },
      { upsert: true }
    );

    return res.json({ synced: true });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to save progress', details: err.message });
  }
};

exports.deleteItem = async (req, res) => {
  const workspaceId = getWorkspaceId(req);
  const { videoId } = req.params;
  const hardDelete = req.query.hard === 'true';

  await ensureDBConnected();
  if (!getDBStatus()) {
    return res.json({ synced: false });
  }

  try {
    if (hardDelete) {
      await StudyItem.deleteOne({ workspaceId, videoId });
    } else {
      await StudyItem.updateOne({ workspaceId, videoId }, { $set: { inQueue: false } });
    }
    return res.json({ synced: true });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to remove item', details: err.message });
  }
};

exports.updateSettings = async (req, res) => {
  const workspaceId = getWorkspaceId(req);
  await ensureDBConnected();
  if (!getDBStatus()) {
    return res.json({ synced: false });
  }

  try {
    const allowedFields = [
      'seekInterval',
      'playbackSpeed',
      'doubleTapToSkip',
      'doubleTapWindow',
      'autoPlayNext',
      'audioOnlyMode',
      'wakeLockPreferred',
      'activeMode',
      'activeVideoId',
      'sidecarUrl',
      'sidecarApiKey',
      'fallbackConverterUrl',
      'offlineStorageCapMB',
      'autoCleanupWatched',
      'playlists',
    ];
    const update = {};
    for (const key of allowedFields) {
      if (req.body[key] !== undefined) {
        update[key] = req.body[key];
      }
    }

    const settings = await UserSettings.findOneAndUpdate(
      { workspaceId },
      {
        $set: {
          ...update,
          ...(req.user?.id ? { userId: req.user.id } : {}),
        },
        $setOnInsert: { workspaceId },
      },
      { upsert: true, new: true }
    ).lean();

    return res.json({ synced: true, settings });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to save settings', details: err.message });
  }
};

/**
 * GET /api/playlists
 * Return all playlists owned by req.user.id PLUS any playlists with isSharedWithFriends: true.
 */
exports.getPlaylists = async (req, res) => {
  await ensureDBConnected();
  if (!getDBStatus()) {
    return res.json({ synced: false, playlists: [] });
  }

  try {
    const docs = await Playlist.find({
      $or: [{ userId: req.user.id }, { isSharedWithFriends: true }],
    })
      .populate('userId', 'displayName email')
      .sort({ createdAt: 1 })
      .lean();

    const playlists = docs.map((doc) => {
      const ownerId = doc.userId?._id ? String(doc.userId._id) : String(doc.userId);
      const isOwner = ownerId === String(req.user.id);
      return {
        id: doc.playlistId,
        playlistId: doc.playlistId,
        name: doc.name,
        isSharedWithFriends: Boolean(doc.isSharedWithFriends),
        isOwner,
        ownerName: doc.userId?.displayName || 'Friend',
        sourcePlaylistUrl: doc.sourcePlaylistUrl || null,
        sourcePlaylistId: doc.sourcePlaylistId || null,
        lastSyncedAt: doc.lastSyncedAt || null,
        autoSync: Boolean(doc.autoSync),
        autoDownloadNew: Boolean(doc.autoDownloadNew),
        autoDownloadFormat: doc.autoDownloadFormat === 'mp3' ? 'mp3' : 'mp4',
        sortBy: doc.sortBy || 'custom',
        createdAt: doc.createdAt || Date.now(),
        updatedAt: doc.updatedAt || Date.now(),
        items: Array.isArray(doc.items) ? doc.items : [],
      };
    });

    return res.json({ synced: true, playlists });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to fetch playlists', details: err.message });
  }
};

/**
 * PUT /api/playlists/sync
 * Upsert req.user.id's owned playlists, item order, r2Key refs, and lastPosition timestamps.
 */
exports.syncPlaylists = async (req, res) => {
  await ensureDBConnected();
  if (!getDBStatus()) {
    return res.json({ synced: false });
  }

  const incoming = req.body?.playlists;
  const deletedPlaylistIds = Array.isArray(req.body?.deletedPlaylistIds)
    ? req.body.deletedPlaylistIds.map((id) => String(id || '').trim()).filter(Boolean)
    : [];

  if (!Array.isArray(incoming)) {
    return res.status(400).json({ error: 'playlists array is required' });
  }

  try {
    const ownedPlaylists = incoming.filter((pl) => pl && pl.id && pl.isOwner !== false);
    const keepIds = [];

    // Load existing user playlists so concurrent device syncs never clobber newer cloud changes, r2Keys, or dubs
    const existingDocs = await Playlist.find({ userId: req.user.id }).lean();
    const existingDocById = new Map();
    const existingItemByKey = new Map();
    for (const doc of existingDocs) {
      existingDocById.set(doc.playlistId, doc);
      for (const it of doc.items || []) {
        if (it?.id) {
          existingItemByKey.set(`${doc.playlistId}::${it.id}`, it);
        }
      }
    }

    const mergeItemDubs = (existingList, incomingList) => {
      const byKey = new Map();
      const ingest = (list) => {
        if (!Array.isArray(list)) return;
        for (const d of list) {
          if (!d || (!d.id && !d.lang)) continue;
          const dubId = String(d.id || `dub:${d.lang}`).trim();
          const lang = String(d.lang || '').trim();
          if (!lang) continue;
          const prev = byKey.get(dubId);
          byKey.set(dubId, {
            id: dubId,
            lang,
            label: String(d.label || prev?.label || lang).trim(),
            voice: String(d.voice || prev?.voice || '').trim(),
            r2Key: d.r2Key || prev?.r2Key || null,
            sizeBytes: Number(d.sizeBytes) || Number(prev?.sizeBytes) || 0,
            createdAt: d.createdAt ? new Date(d.createdAt) : prev?.createdAt || new Date(),
          });
        }
      };
      ingest(existingList);
      ingest(incomingList);
      return Array.from(byKey.values());
    };

    for (const pl of ownedPlaylists) {
      const playlistId = String(pl.id).trim();
      if (!playlistId || deletedPlaylistIds.includes(playlistId)) continue;
      keepIds.push(playlistId);

      const existingDoc = existingDocById.get(playlistId);
      const incomingUpdatedAt = Number(pl.updatedAt) || Date.now();
      const serverIsNewer =
        existingDoc && Number(existingDoc.updatedAt || 0) > incomingUpdatedAt;

      // If another device saved a strictly newer version of this playlist, only merge non-destructive item progress/r2Key/dubs
      if (serverIsNewer) {
        const incomingById = new Map(
          (Array.isArray(pl.items) ? pl.items : [])
            .filter((it) => it && (it.id || it.videoId))
            .map((it) => [String(it.id || it.videoId), it])
        );
        let progressMerged = false;
        const nextServerItems = (existingDoc.items || []).map((srvItem) => {
          const inc = incomingById.get(srvItem.id);
          if (!inc) return srvItem;
          const nextPos = Math.max(Number(srvItem.lastPosition) || 0, Number(inc.lastPosition) || 0);
          const nextR2 = srvItem.r2Key || inc.r2Key || null;
          const nextDubs = mergeItemDubs(srvItem.dubs, inc.dubs);
          if (
            nextPos !== (srvItem.lastPosition || 0) ||
            nextR2 !== (srvItem.r2Key || null) ||
            nextDubs.length !== (srvItem.dubs?.length || 0)
          ) {
            progressMerged = true;
            return {
              ...srvItem,
              lastPosition: nextPos,
              r2Key: nextR2,
              sourceType: nextR2 && srvItem.sourceType !== 'youtube' ? 'r2' : srvItem.sourceType,
              dubs: nextDubs,
              updatedAt: Math.max(Number(srvItem.updatedAt) || 0, Number(inc.updatedAt) || 0),
            };
          }
          return srvItem;
        });

        if (progressMerged) {
          await Playlist.updateOne(
            { userId: req.user.id, playlistId },
            { $set: { items: nextServerItems } }
          );
        }
        continue;
      }

      const cleanItems = Array.isArray(pl.items)
        ? pl.items
            .filter((item) => item && (item.id || item.videoId))
            .map((item, idx) => {
              const id = String(item.id || item.videoId);
              const existingItem = existingItemByKey.get(`${playlistId}::${id}`);
              const resolvedR2Key =
                item.r2Key !== undefined ? item.r2Key || null : existingItem?.r2Key || null;

              // Persist R2 items, YouTube, Vimeo, Direct; strip transient device-only localBlobId
              const effectiveSourceType =
                item.sourceType === 'local' && resolvedR2Key
                  ? 'r2'
                  : item.sourceType === 'local' && item.sourceUrl
                  ? 'youtube'
                  : item.sourceType || 'youtube';

              const mergedDubs = mergeItemDubs(existingItem?.dubs, item.dubs);
              const itemUpdatedAt =
                Number(item.updatedAt) ||
                Number(existingItem?.updatedAt) ||
                incomingUpdatedAt;

              return {
                id,
                videoId: id,
                sourceType: effectiveSourceType,
                sourceUrl: item.sourceUrl || existingItem?.sourceUrl || null,
                r2Key: resolvedR2Key,
                playlistId: item.playlistId || existingItem?.playlistId || null,
                playlistTitle: item.playlistTitle || existingItem?.playlistTitle || null,
                title: item.title || existingItem?.title || `Lecture (${id})`,
                author: item.author || existingItem?.author || '',
                // Avoid storing massive base64 canvas data URLs in MongoDB if they exceed 40KB
                thumbnail:
                  typeof item.thumbnail === 'string' && item.thumbnail.length <= 45000
                    ? item.thumbnail
                    : existingItem?.thumbnail || null,
                duration: Number(item.duration) || Number(existingItem?.duration) || 0,
                lastPosition: Math.max(
                  Number(item.lastPosition) || 0,
                  Number(existingItem?.lastPosition) || 0
                ),
                mimeType: item.mimeType || existingItem?.mimeType || null,
                sizeBytes: item.sizeBytes ? Number(item.sizeBytes) : existingItem?.sizeBytes || null,
                resolution: item.resolution || existingItem?.resolution || null,
                queueOrder: idx,
                lastWatchedAt: item.lastWatchedAt || new Date().toISOString(),
                publishedAt: item.publishedAt || existingItem?.publishedAt || null,
                addedAt: Number(item.addedAt) || Number(existingItem?.addedAt) || Number(pl.createdAt) || Date.now(),
                updatedAt: itemUpdatedAt,
                pinnedOffline: Boolean(item.pinnedOffline),
                completedAt: item.completedAt
                  ? Number(item.completedAt)
                  : existingItem?.completedAt || null,
                dubs: mergedDubs,
              };
            })
        : [];

      const validSorts = ['custom', 'newly_added', 'date_released', 'oldest_first', 'title_az'];
      const safeSortBy = validSorts.includes(pl.sortBy) ? pl.sortBy : 'custom';

      await Playlist.findOneAndUpdate(
        { userId: req.user.id, playlistId },
        {
          $set: {
            name: String(pl.name || 'Study Queue').trim() || 'Study Queue',
            isSharedWithFriends: Boolean(pl.isSharedWithFriends),
            sourcePlaylistUrl: pl.sourcePlaylistUrl || null,
            sourcePlaylistId: pl.sourcePlaylistId || null,
            lastSyncedAt: pl.lastSyncedAt ? Number(pl.lastSyncedAt) : null,
            autoSync: Boolean(pl.autoSync),
            autoDownloadNew: Boolean(pl.autoDownloadNew),
            autoDownloadFormat: pl.autoDownloadFormat === 'mp3' ? 'mp3' : 'mp4',
            sortBy: safeSortBy,
            items: cleanItems,
            updatedAt: incomingUpdatedAt,
          },
          $setOnInsert: {
            userId: req.user.id,
            playlistId,
            createdAt: Number(pl.createdAt) || Date.now(),
          },
        },
        { upsert: true }
      );
    }

    // Strictly delete ONLY playlists explicitly deleted by the user (never wipe playlists created on another device!)
    if (deletedPlaylistIds.length > 0) {
      await Playlist.deleteMany({
        userId: req.user.id,
        playlistId: { $in: deletedPlaylistIds },
      });
    }

    return res.json({
      synced: true,
      count: keepIds.length,
      deletedCount: deletedPlaylistIds.length,
      serverTime: Date.now(),
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to sync playlists', details: err.message });
  }
};

function sanitizeQueueItems(rawItems) {
  if (!Array.isArray(rawItems)) return [];
  const seen = new Set();
  const clean = [];
  const validQualities = ['max', '1080p', '720p'];

  for (let i = 0; i < rawItems.length; i += 1) {
    const item = rawItems[i];
    if (!item || typeof item !== 'object') continue;
    const videoId = String(item.videoId || item.itemId || '').trim();
    if (!videoId || videoId.startsWith('playlist:') || seen.has(videoId)) continue;
    if (item.status === 'done') continue;
    seen.add(videoId);

    // Strip transient/non-serializable fields (progress, abort flags, FileSystemFileHandle, error stacks)
    // and normalize in-flight states ('downloading', 'staged', 'saving', 'cooldown', 'backoff') to 'queued'
    const rawStatus = String(item.status || 'queued').toLowerCase();
    let cleanStatus = 'queued';
    if (rawStatus === 'error') cleanStatus = 'error';
    else if (rawStatus === 'paused') cleanStatus = 'paused';
    else cleanStatus = 'queued';

    const cleanQuality = validQualities.includes(item.quality) ? item.quality : 'max';
    const rawErr =
      cleanStatus === 'error' && typeof item.error === 'string'
        ? item.error.split('\n')[0].trim().slice(0, 240)
        : null;

    clean.push({
      videoId: videoId.slice(0, 140),
      url: typeof item.url === 'string' ? item.url.trim().slice(0, 500) : '',
      title: typeof item.title === 'string' ? item.title.trim().slice(0, 300) : `Lecture (${videoId})`,
      thumbnail: typeof item.thumbnail === 'string' ? item.thumbnail.trim().slice(0, 500) : null,
      duration: Number.isFinite(Number(item.duration)) ? Math.max(0, Number(item.duration)) : 0,
      playlistId:
        typeof item.playlistId === 'string' && item.playlistId.trim()
          ? item.playlistId.trim().slice(0, 120)
          : 'default',
      format: item.format === 'mp3' ? 'mp3' : 'mp4',
      quality: cleanQuality,
      status: cleanStatus,
      error: rawErr || null,
      addedAt: Number.isFinite(Number(item.addedAt)) ? Number(item.addedAt) : Date.now(),
      order: Number.isFinite(Number(item.order)) ? Number(item.order) : clean.length,
    });

    if (clean.length >= 500) break;
  }

  clean.sort((a, b) => a.order - b.order);
  return clean.map((entry, idx) => ({ ...entry, order: idx }));
}

exports.getDownloadQueue = async (req, res) => {
  const connected = await ensureDBConnected();
  if (!connected) {
    return res.status(503).json({ error: 'MongoDB temporarily unavailable' });
  }

  try {
    const doc = await DownloadQueue.findOne({ userId: req.user.id }).lean();
    return res.json({
      items: Array.isArray(doc?.items) ? doc.items : [],
      updatedAt: doc?.updatedAt || 0,
      serverTime: Date.now(),
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to load download queue', details: err.message });
  }
};

exports.saveDownloadQueue = async (req, res) => {
  const connected = await ensureDBConnected();
  if (!connected) {
    return res.status(503).json({ error: 'MongoDB temporarily unavailable' });
  }

  try {
    const cleanItems = sanitizeQueueItems(req.body?.items);
    const now = Date.now();

    await DownloadQueue.findOneAndUpdate(
      { userId: req.user.id },
      {
        $set: {
          items: cleanItems,
          updatedAt: now,
        },
        $setOnInsert: {
          userId: req.user.id,
        },
      },
      { upsert: true }
    );

    return res.json({
      saved: true,
      count: cleanItems.length,
      updatedAt: now,
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to save download queue', details: err.message });
  }
};
