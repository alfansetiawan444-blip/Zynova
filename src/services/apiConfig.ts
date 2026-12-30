export const DEFAULT_NATIVE_API_BASE = '';
const API_BASE_STORAGE_KEY = 'zynova_api_base_url';

function normalizeBase(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

export function isLocalNativeOrigin(): boolean {
  if (typeof window === 'undefined') return false;
  const { protocol, hostname, port } = window.location;
  if (protocol === 'capacitor:' || protocol === 'ionic:' || protocol === 'file:') {
    return true;
  }
  // Capacitor Android serves bundled assets from https://localhost (no port)
  if (hostname === 'localhost' && (!port || port === '80' || port === '443')) {
    return true;
  }
  return false;
}

export function getApiBaseUrl(): string {
  if (typeof window !== 'undefined') {
    try {
      const saved = window.localStorage.getItem(API_BASE_STORAGE_KEY);
      if (saved && /^https?:\/\//i.test(saved.trim())) {
        return normalizeBase(saved);
      }
    } catch {
      // ignore storage restrictions
    }
  }

  const envBase =
    typeof import.meta !== 'undefined' && import.meta.env?.VITE_API_BASE_URL
      ? String(import.meta.env.VITE_API_BASE_URL).trim()
      : '';
  if (envBase && /^https?:\/\//i.test(envBase)) {
    return normalizeBase(envBase);
  }

  if (isLocalNativeOrigin()) {
    return DEFAULT_NATIVE_API_BASE;
  }

  return '';
}

export function hasBackendServer(): boolean {
  if (getApiBaseUrl()) return true;
  return !isLocalNativeOrigin();
}

export function setApiBaseUrl(url: string): void {
  if (typeof window === 'undefined') return;
  try {
    const clean = normalizeBase(url);
    if (!clean) {
      window.localStorage.removeItem(API_BASE_STORAGE_KEY);
    } else if (/^https?:\/\//i.test(clean)) {
      window.localStorage.setItem(API_BASE_STORAGE_KEY, clean);
    }
  } catch {
    // ignore storage restrictions
  }
}

export function apiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const base = getApiBaseUrl();
  return base ? `${base}${normalizedPath}` : normalizedPath;
}

export function isCrossOriginUrl(url: string): boolean {
  if (typeof window === 'undefined' || !/^https?:\/\//i.test(url)) return false;
  try {
    return new URL(url).origin !== window.location.origin;
  } catch {
    return false;
  }
}

export function getApiCandidateUrls(path: string): string[] {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const primary = apiUrl(normalizedPath);
  const candidates = [primary];
  // If a stale custom base URL was saved while running on a live web host, fall back to same-origin
  if (!isLocalNativeOrigin() && primary !== normalizedPath) {
    candidates.push(normalizedPath);
  }
  return candidates;
}

export function resolveStreamUrl(streamUrl: string): string {
  if (!streamUrl) return streamUrl;
  if (streamUrl.startsWith('/api/')) {
    return apiUrl(streamUrl);
  }
  return streamUrl;
}

export function isFullAudioUrl(url?: string): boolean {
  if (!url) return false;
  if (url.startsWith('blob:')) return true;
  if (url.includes('/api/full-audio/')) return true;
  if (/audius\.co\/v1\/tracks\/[^/]+\/stream/i.test(url)) return true;
  if (/\/tracks\/cidstream\//i.test(url)) return true;
  return false;
}
