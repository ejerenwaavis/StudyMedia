export const AUTO_BIND_THRESHOLD = 0.92;
export const NEAR_MATCH_THRESHOLD = 0.75;

const MEDIA_EXT_RE = /\.(mp4|mp3|m4a|webm|mkv|wav|ogg|aac|flac)$/i;

// Common external-downloader domains, brand tags, duplicate counters, and quality/bitrate tags
const DOWNLOADER_NOISE_PATTERNS = [
  // Duplicate browser download suffixes: " (1)", " (2)", " [1]", " - Copy"
  /\s*\(\d{1,2}\)\s*$/g,
  /\s*\[\d{1,2}\]\s*$/g,
  /\s*-\s*copy\s*$/gi,
  // Downloader domains & brand prefixes/suffixes
  /\b(?:www\.)?(?:ytmp3|ytmp4|yt1s|y2mate|y2meta|savefrom|ssyoutube|yt5s|tomp3|onlymp3|cnvmp3|genyoutube|loader)\.(?:cc|gl|com|net|org|to|io|nu|is|mobi|app)\b/gi,
  /\b(?:ytmp3|ytmp4|ytp|yt1s|y2mate|y2meta|savefrom|ssyoutube|yt5s|tomp3|onlymp3|cnvmp3|genyoutube)\b/gi,
  // Video resolution & audio bitrate tags
  /\b(?:2160p60|2160p|1440p60|1440p|1080p60|1080p|720p60|720p|480p|360p|240p|144p)\b/gi,
  /\b(?:320|256|192|160|128|96|64)\s*kbps\b/gi,
  /\[(?:4k|hd|hq|uhd|fhd|mp3|mp4)\]/gi,
  /\((?:4k|hd|hq|uhd|fhd|mp3|mp4)\)/gi,
];

/**
 * Normalize a filename or video title for fuzzy similarity comparison:
 * 1. Strips path & media file extensions (.mp4, .mp3, .m4a, .webm, etc.).
 * 2. Strips external-downloader watermarks/prefixes/suffixes (ytmp3, ytp, yt1s, y2mate, savefrom,
 *    ssyoutube, yt5s, (1), (2), 1080p, 720p, 320kbps, 128kbps, leading/trailing dashes/underscores).
 * 3. Lowercases, normalizes '&' -> 'and', strips diacritics/punctuation/emojis, and collapses whitespace.
 */
export function normalizeTitle(rawStr, stripCandidateId = '') {
  if (!rawStr || typeof rawStr !== 'string') return '';

  // Strip directory components if any
  let s = rawStr.trim().replace(/^.*[/\\]/, '');

  // Strip media extension
  s = s.replace(MEDIA_EXT_RE, '');

  // If a known playlist item videoId is embedded in the filename (e.g. "Title [dQw4w9WgXcQ]"), strip it cleanly
  if (stripCandidateId && stripCandidateId.length >= 8) {
    const escaped = stripCandidateId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    s = s.replace(new RegExp(`(?:[[( _-])${escaped}(?:[\\]) _-]|$)`, 'g'), ' ');
  }

  // Apply downloader noise patterns (run twice to peel stacked suffixes like "_1080p (1)")
  for (let pass = 0; pass < 2; pass += 1) {
    for (const pattern of DOWNLOADER_NOISE_PATTERNS) {
      s = s.replace(pattern, ' ');
    }
    s = s.replace(/^[\s\-_–—.|]+|[\s\-_–—.|]+$/g, '');
  }

  // Normalize ampersands so "A & B" matches "A and B" identically
  s = s.replace(/&/g, ' and ');

  // Replace common word separators with spaces before stripping punctuation
  s = s.replace(/[_\-–—./\\:|+~]+/g, ' ');

  // Strip accents/combining marks, then remove all remaining punctuation, symbols, and emojis
  s = s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Normalize numeric tokens without leading zeros ("04" -> "4") so "Lecture 04" === "Lecture 4"
  s = s
    .split(' ')
    .filter(Boolean)
    .map((tok) => (/^\d+$/.test(tok) ? String(Number(tok)) : tok))
    .join(' ');

  return s;
}

/**
 * Space-efficient O(min(N, M)) Levenshtein edit distance.
 */
function levenshteinDistance(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;

  const [shortStr, longStr] = a.length <= b.length ? [a, b] : [b, a];
  const m = shortStr.length;
  const n = longStr.length;

  let prev = new Uint16Array(m + 1);
  let curr = new Uint16Array(m + 1);
  for (let j = 0; j <= m; j += 1) prev[j] = j;

  for (let i = 1; i <= n; i += 1) {
    curr[0] = i;
    const longCode = longStr.charCodeAt(i - 1);
    for (let j = 1; j <= m; j += 1) {
      const cost = shortStr.charCodeAt(j - 1) === longCode ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[m];
}

function extractNumericSet(normStr) {
  const nums = new Set();
  for (const tok of normStr.split(' ')) {
    if (/^\d+$/.test(tok)) {
      nums.add(String(Number(tok)));
    }
  }
  return nums;
}

function setsEqual(setA, setB) {
  if (setA.size !== setB.size) return false;
  for (const v of setA) {
    if (!setB.has(v)) return false;
  }
  return true;
}

/**
 * Compute normalized similarity score (0.0 to 1.0) between a filename and a playlist item title,
 * combining normalized Levenshtein similarity and Sørensen–Dice token-set overlap.
 */
export function computeTitleSimilarity(rawFilename, rawItemTitle, candidateVideoId = '') {
  const normFile = normalizeTitle(rawFilename, candidateVideoId);
  const normTitle = normalizeTitle(rawItemTitle);

  if (!normFile || !normTitle) return 0;
  if (normFile === normTitle) return 1.0;

  const maxLen = Math.max(normFile.length, normTitle.length);
  const minLen = Math.min(normFile.length, normTitle.length);
  const lengthRatio = minLen / maxLen;

  const editDist = levenshteinDistance(normFile, normTitle);
  const levSim = 1 - editDist / maxLen;

  const tokensA = new Set(normFile.split(' ').filter(Boolean));
  const tokensB = new Set(normTitle.split(' ').filter(Boolean));
  let intersection = 0;
  for (const tok of tokensA) {
    if (tokensB.has(tok)) intersection += 1;
  }
  const diceSim =
    tokensA.size + tokensB.size > 0 ? (2 * intersection) / (tokensA.size + tokensB.size) : 0;

  let score = 0.6 * levSim + 0.4 * diceSim;

  // Prevent short partial-subset strings from exceeding 0.92 against much longer titles
  if (lengthRatio < 0.72) {
    score = Math.min(score, 0.88 * lengthRatio + 0.2);
  }

  // Numbered-series safety guard: if both titles contain numbers (e.g. "Lecture 4" vs "Lecture 5")
  // and the numbers differ, cap below AUTO_BIND_THRESHOLD so Lecture 4 never silently binds to Lecture 5!
  const numsFile = extractNumericSet(normFile);
  const numsTitle = extractNumericSet(normTitle);
  if (numsFile.size > 0 && numsTitle.size > 0 && !setsEqual(numsFile, numsTitle)) {
    score = Math.min(score, 0.86);
  }

  return Math.max(0, Math.min(1, Number(score.toFixed(4))));
}

/**
 * Playlist-scoped bipartite matcher:
 * Compares unclaimed media files in a playlist's subfolder ONLY against unlinked items in that same playlist.
 * - Auto-binds best 1-to-1 pairs with score >= 0.92
 * - Flags near-matches (0.75 <= score < 0.92) for manual review without silent binding
 */
export function matchPlaylistExternalFiles(unclaimedFiles = [], unlinkedItems = []) {
  if (!Array.isArray(unclaimedFiles) || !Array.isArray(unlinkedItems)) {
    return { autoMatches: [], nearMatches: [] };
  }
  if (unclaimedFiles.length === 0 || unlinkedItems.length === 0) {
    return { autoMatches: [], nearMatches: [] };
  }

  const candidatePairs = [];

  for (let fIdx = 0; fIdx < unclaimedFiles.length; fIdx += 1) {
    const file = unclaimedFiles[fIdx];
    if (!file?.name) continue;

    for (let iIdx = 0; iIdx < unlinkedItems.length; iIdx += 1) {
      const item = unlinkedItems[iIdx];
      if (!item || !item.title) continue;
      const itemId = String(item.youtubeVideoId || item.videoId || item.id || '').trim();

      // Check if the external downloader embedded the exact 11-char YouTube videoId in the filename
      let score = computeTitleSimilarity(file.name, item.title, itemId);
      if (
        score < AUTO_BIND_THRESHOLD &&
        /^[a-zA-Z0-9_-]{11}$/.test(itemId) &&
        file.name.includes(itemId)
      ) {
        score = Math.max(score, 0.98);
      }

      if (score >= NEAR_MATCH_THRESHOLD) {
        candidatePairs.push({ fIdx, iIdx, file, item, score });
      }
    }
  }

  // Sort highest similarity first for greedy 1-to-1 assignment
  candidatePairs.sort((a, b) => b.score - a.score);

  const claimedFileIndices = new Set();
  const claimedItemIndices = new Set();
  const autoMatches = [];

  for (const pair of candidatePairs) {
    if (pair.score < AUTO_BIND_THRESHOLD) break;
    if (claimedFileIndices.has(pair.fIdx) || claimedItemIndices.has(pair.iIdx)) continue;
    claimedFileIndices.add(pair.fIdx);
    claimedItemIndices.add(pair.iIdx);
    autoMatches.push({
      file: pair.file,
      item: pair.item,
      score: pair.score,
    });
  }

  // Collect best near-match (0.75 <= score < 0.92) for each still-unclaimed file
  const nearMatches = [];
  for (let fIdx = 0; fIdx < unclaimedFiles.length; fIdx += 1) {
    if (claimedFileIndices.has(fIdx)) continue;
    const best = candidatePairs.find(
      (p) => p.fIdx === fIdx && !claimedItemIndices.has(p.iIdx) && p.score >= NEAR_MATCH_THRESHOLD
    );
    if (best && best.score < AUTO_BIND_THRESHOLD) {
      nearMatches.push({
        file: best.file,
        item: best.item,
        score: best.score,
      });
    }
  }

  return { autoMatches, nearMatches };
}
