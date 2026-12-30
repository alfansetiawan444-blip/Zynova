import { Track } from '../types';
import { apiUrl, hasBackendServer, resolveStreamUrl } from './apiConfig';
import { isPreviewOnlyAudioUrl, resolveFullAudioFromAudius } from './audiusClient';

const DB_NAME = 'zynova_offline_audio_v1';
const STORE_NAME = 'tracks';
const DB_VERSION = 1;

export interface OfflineTrackMeta {
  id: string;
  title: string;
  artist: string;
  mood: string;
  duration: number;
  cover: string;
  mimeType: string;
  sizeBytes: number;
  savedAt: number;
}

interface StoredOfflineRecord extends OfflineTrackMeta {
  blob: Blob;
}

const objectUrlCache = new Map<string, string>();

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB tidak didukung di browser ini'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Gagal membuka penyimpanan offline'));
  });
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function listOfflineTracks(): Promise<OfflineTrackMeta[]> {
  try {
    const db = await openDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => {
        const rows = (req.result || []) as StoredOfflineRecord[];
        resolve(
          rows
            .map(({ blob: _b, ...meta }) => meta)
            .sort((a, b) => b.savedAt - a.savedAt)
        );
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function getOfflineRecord(id: string): Promise<StoredOfflineRecord | null> {
  try {
    const db = await openDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(id);
      req.onsuccess = () => resolve((req.result as StoredOfflineRecord) || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function getOfflineBlobUrl(id: string): Promise<string | null> {
  const cached = objectUrlCache.get(id);
  if (cached) return cached;
  const rec = await getOfflineRecord(id);
  if (!rec || !rec.blob) return null;
  const url = URL.createObjectURL(rec.blob);
  objectUrlCache.set(id, url);
  return url;
}

function fetchTimeoutSignal(ms: number): AbortSignal | undefined {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  return undefined;
}

async function fetchValidAudioBlob(url: string, timeoutMs = 45000): Promise<{ blob: Blob; mimeType: string } | null> {
  try {
    const res = await fetch(url, { signal: fetchTimeoutSignal(timeoutMs) });
    if (!res.ok) return null;
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    // Reject HTML/JSON error pages returned with 200 OK
    if (contentType.includes('text/html') || contentType.includes('application/json')) {
      return null;
    }
    const blob = await res.blob();
    if (blob.size < 4096) return null;
    const mimeType =
      contentType.startsWith('audio/') || contentType.includes('mp4')
        ? contentType
        : blob.type || 'audio/mpeg';
    return { blob, mimeType };
  } catch {
    return null;
  }
}

export function isStorageQuotaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; message?: string };
  return (
    e.name === 'QuotaExceededError' ||
    /quota|penyimpanan perangkat penuh/i.test(String(e.message || ''))
  );
}

export async function downloadTrackOffline(
  track: Track
): Promise<{ sizeBytes: number; duration: number; mimeType: string }> {
  let blob: Blob | null = null;
  let mimeType = 'audio/mp4';
  let backendErr = '';

  // 1. Local imported blob audio
  if (track.audioUrl && track.audioUrl.startsWith('blob:')) {
    const res = await fetch(track.audioUrl);
    if (!res.ok) throw new Error('Gagal membaca file audio lokal');
    blob = await res.blob();
    mimeType = blob.type || 'audio/mpeg';
  }

  // 2. Backend full-audio stitcher / downloader (when server backend is configured)
  if (!blob && hasBackendServer()) {
    const qs = new URLSearchParams({
      title: track.title,
      artist: track.artist,
      duration: String(Math.round(track.duration || 0)),
    });
    if (track.audioUrl && !track.audioUrl.startsWith('blob:')) {
      qs.set('audioUrl', resolveStreamUrl(track.audioUrl));
    }
    const endpoint = apiUrl(`/api/offline/download?${qs.toString()}`);

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(endpoint, {
          signal: fetchTimeoutSignal(50000),
        });
        if (res.ok) {
          const contentType = (res.headers.get('content-type') || '').toLowerCase();
          if (!contentType.includes('text/html') && !contentType.includes('application/json')) {
            const downloaded = await res.blob();
            if (downloaded.size >= 4096) {
              blob = downloaded;
              mimeType = contentType || downloaded.type || 'audio/mp4';
              break;
            }
          }
          break;
        }
        try {
          const j = (await res.json()) as { error?: string };
          if (j.error) backendErr = j.error;
        } catch {
          backendErr = `Server unduhan gagal (${res.status})`;
        }
        // Only retry transient 5xx responses
        if (attempt === 0 && res.status >= 500) {
          await new Promise((r) => setTimeout(r, 500));
          continue;
        }
        break;
      } catch {
        backendErr = 'Server unduhan tidak terjangkau';
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 500));
          continue;
        }
      }
    }
  }

  // 3. Direct CORS-enabled Audius full-length MP3 fallback (works inside standalone APK & browser)
  if (!blob) {
    const audius = await resolveFullAudioFromAudius(
      track.title,
      track.artist,
      track.duration > 40 ? track.duration : 0
    );
    if (audius) {
      for (const candidateUrl of audius.candidateUrls) {
        const hit = await fetchValidAudioBlob(candidateUrl, 45000);
        if (hit) {
          blob = hit.blob;
          mimeType = hit.mimeType || 'audio/mpeg';
          break;
        }
      }
    }
  }

  // 4. Direct non-preview HTTP audio URL fallback (e.g. user-imported MP3/M4A link or already-resolved stream)
  if (
    !blob &&
    track.audioUrl &&
    /^https?:\/\//i.test(track.audioUrl) &&
    !track.audioUrl.includes('.m3u8') &&
    !isPreviewOnlyAudioUrl(track.audioUrl)
  ) {
    const hit = await fetchValidAudioBlob(resolveStreamUrl(track.audioUrl), 45000);
    if (hit) {
      blob = hit.blob;
      mimeType = hit.mimeType;
    }
  }

  if (!blob) {
    throw new Error(backendErr || `Sumber audio penuh "${track.title}" tidak ditemukan`);
  }

  if (blob.size < 4096) {
    throw new Error('File audio hasil unduhan terlalu kecil / rusak');
  }

  // Probe true duration using a temporary ObjectURL and immediately revoke it to prevent RAM leaks during batch downloads
  let measuredDur = track.duration || 180;
  const probeUrl = URL.createObjectURL(blob);
  const probe = new Audio();
  try {
    measuredDur = await new Promise<number>((resolve) => {
      const timer = window.setTimeout(() => resolve(track.duration || 180), 2500);
      probe.preload = 'metadata';
      probe.onloadedmetadata = () => {
        window.clearTimeout(timer);
        resolve(isFinite(probe.duration) && probe.duration > 5 ? Math.round(probe.duration) : measuredDur);
      };
      probe.onerror = () => {
        window.clearTimeout(timer);
        resolve(measuredDur);
      };
      probe.src = probeUrl;
    });
  } catch {
    // keep fallback duration
  } finally {
    probe.onloadedmetadata = null;
    probe.onerror = null;
    probe.removeAttribute('src');
    try {
      probe.load();
    } catch {
      // ignore
    }
    URL.revokeObjectURL(probeUrl);
  }

  const record: StoredOfflineRecord = {
    id: track.id,
    title: track.title,
    artist: track.artist,
    mood: track.mood || 'Offline',
    duration: measuredDur,
    cover: track.cover,
    mimeType,
    sizeBytes: blob.size,
    savedAt: Date.now(),
    blob,
  };

  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => {
      if (isStorageQuotaError(tx.error)) {
        reject(new Error('Penyimpanan perangkat penuh — hapus sebagian lagu offline'));
        return;
      }
      reject(tx.error || new Error('Gagal menyimpan musik offline'));
    };
    tx.onabort = () => {
      if (isStorageQuotaError(tx.error)) {
        reject(new Error('Penyimpanan perangkat penuh — hapus sebagian lagu offline'));
        return;
      }
      reject(tx.error || new Error('Penyimpanan offline dibatalkan'));
    };
  });

  // Invalidate any stale cached URL for this track ID so next playback loads the fresh blob
  const prevUrl = objectUrlCache.get(track.id);
  if (prevUrl) {
    URL.revokeObjectURL(prevUrl);
    objectUrlCache.delete(track.id);
  }

  return {
    sizeBytes: blob.size,
    duration: measuredDur,
    mimeType,
  };
}

export async function removeOfflineTrack(id: string): Promise<void> {
  const cached = objectUrlCache.get(id);
  if (cached) {
    URL.revokeObjectURL(cached);
    objectUrlCache.delete(id);
  }
  const db = await openDb();
  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

export async function exportOfflineTrackToDevice(trackId: string): Promise<boolean> {
  const rec = await getOfflineRecord(trackId);
  if (!rec || !rec.blob) return false;
  const ext = rec.mimeType.includes('wav')
    ? 'wav'
    : rec.mimeType.includes('mpeg')
    ? 'mp3'
    : 'm4a';
  const safeName = `${rec.title.replace(/[^a-zA-Z0-9 _-]/g, '').trim() || 'zynova-track'}.${ext}`;
  const url = URL.createObjectURL(rec.blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  return true;
}
