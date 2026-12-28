import fs from 'fs';
import path from 'path';

const MAX_LOG_BYTES = 5 * 1024 * 1024; // 5 MB
const KEEP_LINES_AFTER_TRIM = 2000;

let logFilePath = path.join(process.cwd(), 'operationlog.txt');

export function configureOperationLogger(dirPath) {
  if (dirPath) {
    fs.mkdirSync(dirPath, { recursive: true });
    logFilePath = path.join(dirPath, 'operationlog.txt');
  }
  return logFilePath;
}

export function getOperationLogPath() {
  return logFilePath;
}

function formatTag(rawVideoId) {
  const cleaned = String(rawVideoId || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleaned || cleaned.toUpperCase() === 'SYSTEM') {
    return 'SYSTEM';
  }
  return cleaned.slice(0, 6);
}

function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

function sanitizeDetails(raw) {
  return String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 320);
}

function rotateIfNeeded() {
  try {
    if (!fs.existsSync(logFilePath)) return;
    const stat = fs.statSync(logFilePath);
    if (stat.size <= MAX_LOG_BYTES) return;
    const content = fs.readFileSync(logFilePath, 'utf8');
    const lines = content.split(/\r?\n/).filter(Boolean);
    const trimmed = lines.slice(-KEEP_LINES_AFTER_TRIM).join('\n') + '\n';
    const tmpPath = `${logFilePath}.tmp`;
    fs.writeFileSync(tmpPath, trimmed, 'utf8');
    fs.renameSync(tmpPath, logFilePath);
  } catch {
    // Never crash server on log rotation failure
  }
}

/**
 * Append a clean single-line structured entry to operationlog.txt.
 * Example:
 *   [vid123] 2026-12-28 16:30:05 | REQ_RCVD     | mp4 1080p | source=tablet
 */
export function logOp(videoId, stage, details = '') {
  try {
    const tag = formatTag(videoId);
    const stageStr = String(stage || 'EVENT').toUpperCase().padEnd(12, ' ');
    const detailStr = sanitizeDetails(details);
    const line = `[${tag}] ${formatTimestamp()} | ${stageStr} | ${detailStr}\n`;
    rotateIfNeeded();
    fs.appendFileSync(logFilePath, line, 'utf8');
  } catch {
    // Logging is best-effort and must never interrupt downloads
  }
}

export function readOpLogs({ lines = 200, videoId = '' } = {}) {
  const maxLines = Math.max(1, Math.min(2000, Number(lines) || 200));
  const filterTag = videoId ? formatTag(videoId).toLowerCase() : '';
  try {
    if (!fs.existsSync(logFilePath)) {
      return { lines: [], totalMatched: 0, logPath: logFilePath };
    }
    const content = fs.readFileSync(logFilePath, 'utf8');
    let all = content.split(/\r?\n/).filter(Boolean);
    if (filterTag && filterTag !== 'system') {
      all = all.filter((ln) => ln.toLowerCase().startsWith(`[${filterTag}]`));
    } else if (filterTag === 'system') {
      all = all.filter((ln) => ln.toLowerCase().startsWith('[system]'));
    }
    const totalMatched = all.length;
    return {
      lines: all.slice(-maxLines),
      totalMatched,
      logPath: logFilePath,
    };
  } catch {
    return { lines: [], totalMatched: 0, logPath: logFilePath };
  }
}

export function clearOpLogs() {
  try {
    fs.writeFileSync(logFilePath, '', 'utf8');
    return true;
  } catch {
    return false;
  }
}
