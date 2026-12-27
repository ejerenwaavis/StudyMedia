import { authFetch } from './authClient.js';
import { getMediaFile, saveMediaFile, extractMediaInfo, deleteMediaFile } from '../storage/mediaDB.js';
import {
  getActiveFolderHandle,
  getPlaylistSubfolderHandle,
  getPlaylistFolderDisplayInfo,
  hasConfiguredDeviceFolder,
  reconnectDeviceFolder,
  readMediaFromFolder,
  saveMediaToFolder,
} from '../storage/folderStorage.js';

/**
 * Check live Cloudflare R2 Cloud Vault server configuration & missing env vars.
 */
export async function checkR2Status() {
  try {
    const res = await fetch('/api/r2/status');
    const data = await res.json().catch(() => ({}));
    return {
      ok: res.ok,
      configured: Boolean(data?.configured),
      missingEnvVars: Array.isArray(data?.missingEnvVars) ? data.missingEnvVars : [],
      bucketName: data?.bucketName || null,
    };
  } catch (err) {
    return {
      ok: false,
      configured: false,
      missingEnvVars: [],
      error: err?.message || 'Unable to reach /api/r2/status',
    };
  }
}

/**
 * Upload a local Device Folder file or IndexedDB Blob directly to Cloudflare R2 using a 15-minute Presigned PUT URL.
 * Uses XMLHttpRequest for live upload percentage tracking.
 */
export async function uploadLocalItemToR2({ item, onProgress }) {
  const blobId = item.localBlobId || item.id;
  const isFolderRef = String(blobId || '').startsWith('folder:');
  let record = null;

  if (getActiveFolderHandle() || hasConfiguredDeviceFolder()) {
    record = await readMediaFromFolder(item.id || blobId, null, {
      fileName: item.fileName || item.folderFileName,
      title: item.title,
    }).catch(() => null);
  }
  if ((!record || !record.blob) && !isFolderRef) {
    record = await getMediaFile(blobId).catch(() => null);
  }
  if ((!record || !record.blob) && item.id && item.id !== blobId) {
    record = await getMediaFile(item.id).catch(() => null);
  }
  if (!record || !record.blob) {
    if (isFolderRef && !getActiveFolderHandle()) {
      throw new Error(
        'Reconnect your Device Study Folder first so StudyMedia can read this file and upload it to Cloud Vault.'
      );
    }
    throw new Error('Local media file not found in Device Folder or IndexedDB.');
  }

  const isAudio =
    String(record.mimeType || item.mimeType || record.blob.type || '')
      .toLowerCase()
      .startsWith('audio/');
  const contentType =
    record.mimeType || item.mimeType || record.blob.type || (isAudio ? 'audio/mpeg' : 'video/mp4');
  const ext = isAudio ? 'mp3' : 'mp4';
  const fileName = record.fileName || `${item.id || item.title || 'lecture'}.${ext}`;

  // Step 1: Request Presigned PUT URL from StudyMedia API
  const presignRes = await authFetch('/api/r2/upload-url', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fileName,
      contentType,
      sizeBytes: record.blob.size,
    }),
  });

  const presignData = await presignRes.json().catch(() => ({}));
  if (!presignRes.ok || !presignData.uploadUrl || !presignData.r2Key) {
    throw new Error(
      presignData.error ||
        (presignRes.status === 503
          ? 'Cloudflare R2 Cloud Vault is not configured on the server yet (check R2_* env vars).'
          : `Failed to obtain R2 upload URL (HTTP ${presignRes.status})`)
    );
  }

  // Step 2: PUT Blob directly from browser -> Cloudflare R2
  await new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', presignData.uploadUrl, true);
    xhr.setRequestHeader('Content-Type', contentType);

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable) {
        const pct = Math.min(100, Math.round((evt.loaded / evt.total) * 100));
        onProgress?.({ loaded: evt.loaded, total: evt.total, pct });
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress?.({ loaded: record.blob.size, total: record.blob.size, pct: 100 });
        resolve();
      } else if (xhr.status === 403) {
        reject(
          new Error(
            'Cloudflare R2 rejected upload (HTTP 403 Forbidden). Verify R2 API token has Object Read & Write access.'
          )
        );
      } else {
        reject(
          new Error(
            `Cloudflare R2 upload failed (HTTP ${xhr.status}). Check R2 bucket permissions & CORS policy.`
          )
        );
      }
    };

    xhr.onerror = () => {
      reject(
        new Error(
          'Upload blocked by CORS or network error. Add https://studymedia.aceddivision.com (PUT, GET, HEAD) to your Cloudflare R2 Bucket CORS policy.'
        )
      );
    };

    xhr.send(record.blob);
  });

  return {
    r2Key: presignData.r2Key,
    mimeType: contentType,
    sizeBytes: record.blob.size,
  };
}

/**
 * Fetch a 4-hour Presigned GET URL for streaming or downloading an R2 Cloud Vault object.
 */
export async function getR2StreamUrl(r2Key) {
  const res = await authFetch(`/api/r2/stream-url?key=${encodeURIComponent(r2Key)}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.streamUrl) {
    throw new Error(data.error || `Failed to obtain R2 stream URL (HTTP ${res.status})`);
  }
  return data.streamUrl;
}

/**
 * Download an R2 Cloud Vault lecture via Presigned GET URL straight into IndexedDB
 * so all future plays & seeks run locally with 0 R2 requests.
 */
export async function downloadR2ItemOffline({ item, playlist = null, onProgress }) {
  if (!item?.r2Key) {
    throw new Error('This item does not have a Cloud Vault key.');
  }

  const streamUrl = await getR2StreamUrl(item.r2Key);
  const res = await fetch(streamUrl);
  if (!res.ok) {
    throw new Error(`Cloud Vault download failed (HTTP ${res.status})`);
  }

  const contentType = res.headers.get('content-type') || item.mimeType || 'video/mp4';
  const totalBytes = Number(res.headers.get('content-length')) || item.sizeBytes || 0;

  let blob;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let receivedBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        receivedBytes += value.byteLength;
        onProgress?.({
          loaded: receivedBytes,
          total: totalBytes,
          pct: totalBytes > 0 ? Math.min(100, Math.round((receivedBytes / totalBytes) * 100)) : null,
        });
      }
    }
    blob = new Blob(chunks, { type: contentType });
  } else {
    blob = await res.blob();
  }

  const fileName = item.r2Key.split('/').pop() || `${item.title || 'lecture'}.mp4`;
  const fileLike = new File([blob], fileName, { type: contentType });
  const info = await extractMediaInfo(fileLike, 5);

  let blobId = `r2-offline:${item.id}:${Date.now()}`;
  let storageBackend = 'idb';
  let savedFileName = fileName;
  let savedSubFolder = null;

  if (hasConfiguredDeviceFolder(playlist?.id)) {
    let rootDir = getActiveFolderHandle();
    if (!rootDir) {
      const recon = await reconnectDeviceFolder().catch(() => null);
      rootDir = recon?.permission === 'granted' ? recon.handle : null;
    }
    const targetSubDir = await getPlaylistSubfolderHandle(rootDir, playlist || null, {
      create: true,
    });
    if (!targetSubDir) {
      throw new Error(
        'Reconnect your Device Study Folder (1-Tap Allow) to save this lecture directly to disk.'
      );
    }
    const displayInfo = getPlaylistFolderDisplayInfo(playlist || null);
    const savedFolder = await saveMediaToFolder(
      item.id,
      {
        blob,
        title: item.title || fileName,
        subFolder: displayInfo.pathLabel,
        mimeType: contentType,
      },
      targetSubDir
    );
    blobId = savedFolder.localBlobId;
    storageBackend = 'folder';
    savedFileName = savedFolder.fileName;
    savedSubFolder = savedFolder.subFolder;
  }

  if (storageBackend === 'idb') {
    if (item.localBlobId && !String(item.localBlobId).startsWith('folder:')) {
      await deleteMediaFile(item.localBlobId).catch(() => {});
    }

    await saveMediaFile({
      id: blobId,
      fileName,
      mimeType: contentType,
      sizeBytes: blob.size,
      blob,
      thumbnailDataUrl: item.thumbnail || info.thumbnailDataUrl || null,
      duration: info.duration > 0 ? info.duration : item.duration || 0,
    });
  }

  return {
    localBlobId: blobId,
    storageBackend,
    storageSource: storageBackend === 'folder' ? 'folder' : 'idb',
    savedToFolder: storageBackend === 'folder',
    fileName: savedFileName,
    folderFileName: storageBackend === 'folder' ? savedFileName : null,
    subFolder: savedSubFolder,
    isOfflineReady: true,
    mimeType: contentType,
    sizeBytes: blob.size,
    resolution: info.resolution || item.resolution || null,
    thumbnail: item.thumbnail || info.thumbnailDataUrl || null,
    duration: info.duration > 0 ? info.duration : item.duration || 0,
  };
}

/**
 * Upload an AI-dubbed 128kbps MP3 Blob directly to Cloudflare R2 via Presigned PUT URL.
 */
export async function uploadDubBlobToR2({ blob, lang, fileName, onProgress }) {
  if (!blob) throw new Error('Dub audio blob is required for Cloud Vault upload.');

  const contentType = 'audio/mpeg';
  const presignRes = await authFetch('/api/r2/upload-url', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'dub',
      lang: lang || 'es',
      fileName: fileName || `dub-${lang || 'es'}.mp3`,
      contentType,
      sizeBytes: blob.size,
    }),
  });

  const presignData = await presignRes.json().catch(() => ({}));
  if (!presignRes.ok || !presignData.uploadUrl || !presignData.r2Key) {
    throw new Error(presignData.error || `Failed to obtain R2 upload URL (HTTP ${presignRes.status})`);
  }

  await new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', presignData.uploadUrl, true);
    xhr.setRequestHeader('Content-Type', contentType);
    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable) {
        const pct = Math.min(100, Math.round((evt.loaded / evt.total) * 100));
        onProgress?.({ loaded: evt.loaded, total: evt.total, pct });
      }
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress?.({ loaded: blob.size, total: blob.size, pct: 100 });
        resolve();
      } else {
        reject(new Error(`Cloudflare R2 dub upload failed (HTTP ${xhr.status}).`));
      }
    };
    xhr.onerror = () => reject(new Error('Network/CORS error while uploading dub to Cloudflare R2.'));
    xhr.send(blob);
  });

  return {
    r2Key: presignData.r2Key,
    sizeBytes: blob.size,
  };
}

/**
 * Download an R2 Cloud Vault dubbed MP3 via Presigned GET URL as an audio/mpeg Blob.
 */
export async function downloadR2DubBlob({ r2Key, onProgress }) {
  if (!r2Key) throw new Error('Missing R2 key for dubbed audio.');
  const streamUrl = await getR2StreamUrl(r2Key);
  const res = await fetch(streamUrl);
  if (!res.ok) {
    throw new Error(`Failed to fetch dubbed audio from Cloud Vault (HTTP ${res.status})`);
  }
  const totalBytes = Number(res.headers.get('content-length')) || 0;
  let blob;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let received = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        received += value.byteLength;
        onProgress?.({
          loaded: received,
          total: totalBytes,
          pct: totalBytes > 0 ? Math.min(100, Math.round((received / totalBytes) * 100)) : null,
        });
      }
    }
    blob = new Blob(chunks, { type: 'audio/mpeg' });
  } else {
    blob = await res.blob();
  }
  return new Blob([blob], { type: 'audio/mpeg' });
}

/**
 * Delete an object from Cloudflare R2 to free bucket storage.
 */
export async function deleteR2CloudObject(r2Key) {
  const res = await authFetch(`/api/r2/object?key=${encodeURIComponent(r2Key)}`, {
    method: 'DELETE',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Failed to delete R2 file (HTTP ${res.status})`);
  }
  return data;
}
