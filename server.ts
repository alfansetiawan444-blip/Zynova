import { GoogleGenAI } from '@google/genai';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { Readable } from 'stream';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT) || 3000;

let geminiClient: GoogleGenAI | null = null;
let geminiClientKey = '';
function getGeminiClient(): GoogleGenAI | null {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return null;
  if (!geminiClient || geminiClientKey !== apiKey) {
    geminiClientKey = apiKey;
    geminiClient = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  }
  return geminiClient;
}

// Audio TTS requires v1beta (@google/genai >= 3.0.0 defaults to v1 where speech_metadata/speech_config return 404).
let audioAiClient: GoogleGenAI | null = null;
let audioAiClientKey = '';
function getGeminiAudioClient(): GoogleGenAI | null {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return null;
  if (!audioAiClient || audioAiClientKey !== apiKey) {
    audioAiClientKey = apiKey;
    audioAiClient = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  }
  return audioAiClient;
}

const VALID_AI_ACTION_TYPES = new Set([
  'set_style',
  'boost_power',
  'toggle_karaoke',
  'open_song_studio',
  'open_search',
  'open_offline',
  'open_fx',
]);

const VALID_AI_STYLE_IDS = new Set([
  'asli',
  'bening_hd',
  'bass_tebal',
  'keliling',
  'konser',
  'pelan_gema',
  'lofi',
]);

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function withAiTimeout<T>(promise: Promise<T>, ms: number, timeoutMessage: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error(timeoutMessage);
      err.name = 'AiTimeoutError';
      reject(err);
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function isRetryableAiError(err: unknown): boolean {
  if (err instanceof Error && err.name === 'AiTimeoutError') return true;
  const msg = err instanceof Error ? err.message : String(err || '');
  if (/timed? ?out|timeout|ECONNRESET|ETIMEDOUT|fetch failed|network|502|503|504|UNAVAILABLE|INTERNAL/i.test(msg)) {
    return true;
  }
  const statusHint =
    typeof err === 'object' && err !== null && 'status' in err
      ? Number((err as { status?: unknown }).status) || 0
      : 0;
  return statusHint >= 500;
}

async function withAiRetry<T>(
  factory: () => Promise<T>,
  label: string,
  timeoutsMs: readonly number[] = [10000, 12000]
): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < timeoutsMs.length; i++) {
    try {
      return await withAiTimeout(factory(), timeoutsMs[i], `${label} timeout`);
    } catch (err) {
      lastErr = err;
      if (i === timeoutsMs.length - 1 || !isRetryableAiError(err)) {
        throw err;
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`${label} failed`);
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const direct = JSON.parse(trimmed) as unknown;
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return direct as Record<string, unknown>;
    }
  } catch {
    // try fenced or substring JSON below
  }
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed.match(/\{[\s\S]*\}/)?.[0] || '';
  if (!candidate) return null;
  try {
    const parsed = JSON.parse(candidate) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

function formatAiErrorResponse(
  err: unknown,
  fallback: string
): { status: number; message: string } {
  const rawMsg = err instanceof Error ? err.message : String(err || '');
  const isTimeout =
    (err instanceof Error && err.name === 'AiTimeoutError') ||
    /timed? ?out|timeout|deadline/i.test(rawMsg);
  if (isTimeout) {
    return {
      status: 504,
      message: 'Permintaan AI melebihi batas waktu. Coba tekan kirim ulang ya.',
    };
  }
  const statusHint =
    typeof err === 'object' && err !== null && 'status' in err
      ? Number((err as { status?: unknown }).status) || 0
      : 0;
  if (statusHint === 429 || /RESOURCE_EXHAUSTED|quota|rate limit|429/i.test(rawMsg)) {
    return {
      status: 429,
      message: 'Kuota AI sementara penuh (429). Tunggu sebentar atau cek API key di Settings > Secrets.',
    };
  }
  if (
    statusHint === 403 ||
    /PERMISSION_DENIED|API_KEY_INVALID|invalid api key|api key not valid/i.test(rawMsg)
  ) {
    return {
      status: 502,
      message: 'API key Gemini belum valid atau izin ditolak. Cek kembali di Settings > Secrets.',
    };
  }
  if (statusHint === 404 || /NOT_FOUND|model.*not found/i.test(rawMsg)) {
    return {
      status: 502,
      message: 'Model AI sedang tidak ditemukan di endpoint ini. Coba lagi nanti.',
    };
  }
  return {
    status: 502,
    message: rawMsg && rawMsg.length <= 220 ? rawMsg : fallback,
  };
}

function sanitizeChatHistory(
  rawHistory: unknown,
  currentUserMsg: string
): Array<{ type: 'user_input' | 'model_output'; content: Array<{ type: 'text'; text: string }> }> {
  if (!Array.isArray(rawHistory)) return [];
  const cleaned: Array<{ role: 'user' | 'model'; text: string }> = [];
  for (const item of rawHistory) {
    if (!item || typeof item !== 'object') continue;
    const role = (item as { role?: unknown }).role === 'model' ? 'model' : 'user';
    const text = String((item as { text?: unknown }).text || '').trim().slice(0, 800);
    if (!text) continue;
    const prev = cleaned[cleaned.length - 1];
    if (prev && prev.role === role) {
      prev.text = `${prev.text}\n${text}`.slice(0, 1200);
    } else {
      cleaned.push({ role, text });
    }
  }
  // Never start a replay turn with model_output
  while (cleaned.length > 0 && cleaned[0].role !== 'user') {
    cleaned.shift();
  }
  // Drop trailing user message if it duplicates the active userMsg or breaks alternation
  while (cleaned.length > 0 && cleaned[cleaned.length - 1].role === 'user') {
    const last = cleaned[cleaned.length - 1];
    if (last.text.trim().toLowerCase() === currentUserMsg.trim().toLowerCase()) {
      cleaned.pop();
    } else {
      cleaned.pop();
    }
  }
  return cleaned.slice(-6).map((h) => ({
    type: h.role === 'user' ? ('user_input' as const) : ('model_output' as const),
    content: [{ type: 'text' as const, text: h.text }],
  }));
}

function sanitizeAiActions(
  raw: unknown
): Array<{ type: string; label: string; payload?: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ type: string; label: string; payload?: string }> = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const type = String((item as { type?: unknown }).type || '').trim();
    const label = String((item as { label?: unknown }).label || '').trim().slice(0, 40);
    const payload =
      typeof (item as { payload?: unknown }).payload === 'string'
        ? (item as { payload: string }).payload.trim().slice(0, 80)
        : undefined;
    if (!VALID_AI_ACTION_TYPES.has(type) || !label) continue;
    if (type === 'set_style' && (!payload || !VALID_AI_STYLE_IDS.has(payload))) continue;
    out.push(payload ? { type, label, payload } : { type, label });
    if (out.length >= 3) break;
  }
  return out;
}

interface ScTranscoding {
  url: string;
  preset?: string;
  duration?: number;
  snipped?: boolean;
  format?: {
    protocol?: string;
    mime_type?: string;
  };
}

interface ScTrack {
  id: number;
  title?: string;
  duration?: number;
  policy?: string;
  artwork_url?: string | null;
  genre?: string | null;
  playback_count?: number;
  user?: {
    username?: string;
  };
  publisher_metadata?: {
    artist?: string;
  };
  media?: {
    transcodings?: ScTranscoding[];
  };
}

interface AudiusTrack {
  id: string;
  title?: string;
  duration?: number;
  genre?: string;
  is_streamable?: boolean;
  artwork?: {
    '480x480'?: string;
    '150x150'?: string;
  };
  user?: {
    name?: string;
  };
}

interface ResolvedAudio {
  found: boolean;
  streamUrl?: string;
  duration?: number;
  source?: 'soundcloud' | 'audius';
  isHls?: boolean;
  cover?: string;
}

let cachedScClientId = '';
let cachedScClientIdAt = 0;
const SC_CLIENT_TTL_MS = 6 * 60 * 60 * 1000;

const scTrackMetaCache = new Map<string, { transcodingUrl: string; durationSec: number }>();
const resolveCache = new Map<string, { data: ResolvedAudio; at: number }>();
const RESOLVE_TTL_MS = 20 * 60 * 1000;

const spotifyTrackCoverCache = new Map<string, string>();
const SPOTIFY_COVER_CACHE_MAX = 2000;

const NOISE_WORDS = [
  'slowed',
  'sped up',
  'speed up',
  '8d',
  'nightcore',
  'karaoke',
  'instrumental',
  'cover',
  'remix',
  'mashup',
  'reverb',
  'bass boosted',
  'tiktok',
  'live',
];

const AUDIUS_API_HOSTS = [
  'https://discoveryprovider.audius.co',
  'https://api.audius.co',
];

async function fetchBufferWithRetry(
  url: string,
  timeoutMs: number,
  maxAttempts = 3
): Promise<Buffer> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const ab = await r.arrayBuffer();
      const buf = Buffer.from(ab);
      if (buf.length === 0) throw new Error('Empty buffer');
      return buf;
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts) {
        await new Promise((res) => setTimeout(res, 250 * attempt));
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Segment download failed');
}

async function fetchAudiusStreamBuffer(
  audId: string,
  timeoutMs = 25000
): Promise<{ buf: Buffer; contentType: string } | null> {
  for (const host of AUDIUS_API_HOSTS) {
    try {
      const upstream = await fetch(
        `${host}/v1/tracks/${encodeURIComponent(audId)}/stream?app_name=Zynova`,
        { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) }
      );
      if (!upstream.ok) continue;
      const ct = (upstream.headers.get('content-type') || 'audio/mpeg').toLowerCase();
      if (ct.includes('text/html') || ct.includes('application/json')) continue;
      const ab = await upstream.arrayBuffer();
      const buf = Buffer.from(ab);
      if (buf.length >= 4096) {
        return { buf, contentType: ct || 'audio/mpeg' };
      }
    } catch {
      // try next Audius host
    }
  }
  return null;
}

function foldAccents(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[’‘`´]/g, "'")
    .trim();
}

function cleanQueryPart(raw: string): string {
  return raw
    .replace(/\u00a0/g, ' ')
    .replace(
      /\s*\((?:feat\.?|ft\.?|with|prod\.?|remaster(?:ed)?|single|version|ver\.?|explicit|official\s*(?:music\s*)?(?:video|audio|lyric(?:s)?(?:\s*video)?|visualizer|mv)|lyric(?:s)?(?:\s*video)?|lirik|audio|video|mv|live\s*(?:radio|session|performance)?|radio\s*edit|hd|4k)[^)]*\)/gi,
      ''
    )
    .replace(
      /\s*\[(?:official|lyric|lirik|audio|video|mv|hd|4k|prod|feat|ft|remaster)[^\]]*\]/gi,
      ''
    )
    .replace(/\s*-\s*(?:single|remaster(?:ed)?|radio edit|official\s*(?:audio|video|music\s*video)).*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeTokens(str: string): string[] {
  return foldAccents(str)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

async function getScClientId(forceRefresh = false): Promise<string> {
  if (!forceRefresh && cachedScClientId && Date.now() - cachedScClientIdAt < SC_CLIENT_TTL_MS) {
    return cachedScClientId;
  }
  try {
    const htmlRes = await fetch('https://soundcloud.com/', {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      signal: AbortSignal.timeout(7000),
    });
    const html = await htmlRes.text();
    const scripts = [...html.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js/g)].map((m) => m[0]);
    for (const sUrl of scripts.slice(-5).reverse()) {
      const js = await fetch(sUrl, { signal: AbortSignal.timeout(6000) }).then((r) => r.text());
      const m = js.match(/client_id:"([a-zA-Z0-9]{20,40})"/);
      if (m?.[1]) {
        cachedScClientId = m[1];
        cachedScClientIdAt = Date.now();
        return cachedScClientId;
      }
    }
  } catch {
    // ignore
  }
  return cachedScClientId;
}

function pickBestScTranscoding(t: ScTrack): ScTranscoding | null {
  const list = t.media?.transcodings || [];
  // Strictly exclude snipped previews AND DRM-encrypted streams (cbc-encrypted-hls / ctr-encrypted-hls)
  const playable = list.filter((tr) => {
    if (tr.snipped) return false;
    const proto = (tr.format?.protocol || '').toLowerCase();
    return proto === 'hls' || proto === 'progressive';
  });
  if (playable.length === 0) return null;
  return (
    playable.find((tr) => tr.format?.protocol === 'progressive' && tr.format?.mime_type?.includes('mpeg')) ||
    playable.find((tr) => tr.format?.protocol === 'hls' && tr.preset === 'aac_160k') ||
    playable.find((tr) => tr.format?.protocol === 'hls' && tr.format?.mime_type?.includes('mp4')) ||
    playable.find((tr) => tr.format?.protocol === 'hls') ||
    playable.find((tr) => tr.format?.protocol === 'progressive') ||
    null
  );
}

function scoreCandidate(
  candTitle: string,
  candArtist: string,
  candDurationSec: number,
  targetTitle: string,
  targetArtist: string,
  expectedDurSec: number,
  playCount = 0
): { score: number; titleHits: number; hasNoise: boolean } {
  const foldedCandTitle = foldAccents(candTitle).toLowerCase();
  const combinedCand = `${foldedCandTitle} ${foldAccents(candArtist).toLowerCase()}`;
  const combinedTarget = foldAccents(`${targetTitle} ${targetArtist}`).toLowerCase();
  const titleTokens = normalizeTokens(targetTitle);
  const artistTokens = normalizeTokens(targetArtist);

  let score = 0;
  let titleHits = 0;
  for (const tok of titleTokens) {
    if (foldedCandTitle.includes(tok)) {
      score += 16;
      titleHits++;
    } else if (combinedCand.includes(tok)) {
      score += 9;
      titleHits++;
    }
  }
  if (titleTokens.length > 0 && titleHits === titleTokens.length) {
    score += 24;
  }

  let artistHits = 0;
  for (const tok of artistTokens) {
    if (combinedCand.includes(tok)) {
      score += 12;
      artistHits++;
    }
  }
  if (artistTokens.length > 0 && artistHits === 0) {
    score -= 10;
  }

  // Strongly prefer original recordings over sped-up / slowed / remix / karaoke
  // unless the target itself is a DJ / remix / variant query.
  const isDjOrRemixTarget = /\b(dj|remix|rmx|jedag|jedug|breakbeat|koplo|bootleg|flip)\b/.test(
    combinedTarget
  );
  let hasNoise = false;
  for (const nw of NOISE_WORDS) {
    if (nw === 'remix' && isDjOrRemixTarget) continue;
    if (combinedCand.includes(nw) && !combinedTarget.includes(nw)) {
      score -= 32;
      hasNoise = true;
    }
  }

  // Prefer real full songs (90s to 540s)
  if (candDurationSec >= 90 && candDurationSec <= 540) {
    score += 20;
  } else if (candDurationSec < 55) {
    score -= 90;
  }

  // Match expected duration closely when known (Spotify / iTunes trackTimeMillis)
  if (expectedDurSec > 55) {
    const diff = Math.abs(candDurationSec - expectedDurSec);
    if (diff <= 6) score += 38;
    else if (diff <= 15) score += 24;
    else if (diff <= 32) score += 12;
    else if (diff > 90) score -= 18;
  }

  if (playCount > 50000) score += 8;
  else if (playCount > 10000) score += 4;
  return { score, titleHits, hasNoise };
}

function buildSearchQueries(title: string, artist: string): string[] {
  const cleanT = cleanQueryPart(title) || title;
  const cleanA = cleanQueryPart(artist.split(/[,&]| feat\.? | ft\.? /i)[0] || artist);
  const foldedT = foldAccents(cleanT).replace(/['"]/g, '');
  const foldedA = foldAccents(cleanA).replace(/['"]/g, '');
  const raw = [
    cleanA ? `${cleanT} ${cleanA}` : cleanT,
    foldedA ? `${foldedT} ${foldedA}` : foldedT,
    cleanT,
    foldedT,
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const q of raw) {
    const t = q.replace(/\s+/g, ' ').trim();
    const k = t.toLowerCase();
    if (t && !seen.has(k)) {
      seen.add(k);
      out.push(t);
    }
  }
  return out;
}

async function resolveSoundCloudCandidates(
  title: string,
  artist: string,
  expectedDurSec: number,
  maxCount = 4
): Promise<Array<{ track: ScTrack; transcoding: ScTranscoding; score: number }>> {
  let clientId = await getScClientId();
  if (!clientId) return [];

  const queries = buildSearchQueries(title, artist);
  const titleTokensCount = normalizeTokens(title).length;
  const cleanMap = new Map<number, { track: ScTrack; transcoding: ScTranscoding; score: number }>();
  const fallbackMap = new Map<number, { track: ScTrack; transcoding: ScTranscoding; score: number }>();

  for (const q of queries) {
    let res: Response;
    try {
      res = await fetch(
        `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(q)}&client_id=${clientId}&limit=25`,
        { signal: AbortSignal.timeout(7000) }
      );
      if (res.status === 401 || res.status === 403) {
        const freshId = await getScClientId(true);
        if (!freshId) break;
        clientId = freshId;
        res = await fetch(
          `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(q)}&client_id=${clientId}&limit=25`,
          { signal: AbortSignal.timeout(7000) }
        );
      }
    } catch {
      continue;
    }
    if (!res.ok) continue;
    const json = (await res.json()) as { collection?: ScTrack[] };
    const candidates = (json.collection || []).filter((t) => {
      const durSec = Math.round((t.duration || 0) / 1000);
      const allowedPolicy = !t.policy || t.policy === 'ALLOW' || t.policy === 'MONETIZE';
      return durSec >= 55 && allowedPolicy && Boolean(pickBestScTranscoding(t));
    });

    for (const tr of candidates) {
      const tc = pickBestScTranscoding(tr);
      if (!tc) continue;
      const durSec = Math.round((tr.duration || 0) / 1000);
      const candArtist = tr.publisher_metadata?.artist || tr.user?.username || '';
      const { score, titleHits, hasNoise } = scoreCandidate(
        tr.title || '',
        candArtist,
        durSec,
        title,
        artist,
        expectedDurSec,
        tr.playback_count || 0
      );
      const entry = { track: tr, transcoding: tc, score };
      if (!hasNoise && score >= 10) {
        const prev = cleanMap.get(tr.id);
        if (!prev || score > prev.score) cleanMap.set(tr.id, entry);
      } else if (
        titleTokensCount > 0 &&
        titleHits >= Math.ceil(titleTokensCount * 0.55) &&
        score >= 6
      ) {
        const prev = fallbackMap.get(tr.id);
        if (!prev || score > prev.score) fallbackMap.set(tr.id, entry);
      }
    }

    const strongClean = [...cleanMap.values()].filter((c) => c.score >= 42);
    if (strongClean.length >= maxCount) {
      break;
    }
  }

  const orderedClean = [...cleanMap.values()].sort((a, b) => b.score - a.score);
  const orderedFallback = [...fallbackMap.values()]
    .filter((f) => !cleanMap.has(f.track.id))
    .sort((a, b) => b.score - a.score);

  return [...orderedClean, ...orderedFallback].slice(0, maxCount);
}

async function resolveFromSoundCloud(
  title: string,
  artist: string,
  expectedDurSec: number
): Promise<{ track: ScTrack; transcoding: ScTranscoding; score: number } | null> {
  const list = await resolveSoundCloudCandidates(title, artist, expectedDurSec, 1);
  return list[0] || null;
}

async function resolveFromAudius(
  title: string,
  artist: string,
  expectedDurSec: number
): Promise<{ track: AudiusTrack; score: number } | null> {
  const queries = buildSearchQueries(title, artist).slice(0, 3);
  let best: { track: AudiusTrack; score: number } | null = null;
  for (const q of queries) {
    for (const host of AUDIUS_API_HOSTS) {
      try {
        const res = await fetch(
          `${host}/v1/tracks/search?query=${encodeURIComponent(q)}&app_name=Zynova&limit=18`,
          { signal: AbortSignal.timeout(6500) }
        );
        if (!res.ok) continue;
        const json = (await res.json()) as { data?: AudiusTrack[] };
        const list = (json.data || []).filter((t) => t.is_streamable && (t.duration || 0) >= 55);
        for (const tr of list) {
          const durSec = Math.round(tr.duration || 0);
          const { score } = scoreCandidate(
            tr.title || '',
            tr.user?.name || '',
            durSec,
            title,
            artist,
            expectedDurSec
          );
          if (!best || score > best.score) {
            best = { track: tr, score };
          }
        }
        if (best && best.score >= 38) {
          return best;
        }
        // Host responded OK, no need to retry exact same query on secondary host
        break;
      } catch {
        // try next Audius host
      }
    }
  }
  return best && best.score >= 12 ? best : null;
}

function isAllowedMediaHost(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    return (
      h.endsWith('.soundcloud.cloud') ||
      h.endsWith('.sndcdn.com') ||
      h.endsWith('.audius.co')
    );
  } catch {
    return false;
  }
}

function parseSpotifyInput(input: string): {
  type: 'playlist' | 'album' | 'track' | 'artist';
  id: string;
  url: string;
  embedUrl: string;
} | null {
  const raw = input.trim();
  if (!raw) return null;
  const uriMatch = raw.match(/^spotify:(playlist|album|track|artist):([a-zA-Z0-9]+)$/);
  if (uriMatch) {
    const type = uriMatch[1] as 'playlist' | 'album' | 'track' | 'artist';
    const id = uriMatch[2];
    return {
      type,
      id,
      url: `https://open.spotify.com/${type}/${id}`,
      embedUrl: `https://open.spotify.com/embed/${type}/${id}?utm_source=generator&theme=0`,
    };
  }
  const urlMatch = raw.match(
    /open\.spotify\.com\/(?:intl-[a-z-]+\/)?(playlist|album|track|artist)\/([a-zA-Z0-9]+)/i
  );
  if (urlMatch) {
    const type = urlMatch[1].toLowerCase() as 'playlist' | 'album' | 'track' | 'artist';
    const id = urlMatch[2];
    return {
      type,
      id,
      url: `https://open.spotify.com/${type}/${id}`,
      embedUrl: `https://open.spotify.com/embed/${type}/${id}?utm_source=generator&theme=0`,
    };
  }
  return null;
}

async function lookupCoverArt(title: string, artist: string): Promise<string> {
  try {
    const term = `${cleanQueryPart(title)} ${cleanQueryPart(artist.split(',')[0] || '')}`.trim();
    const res = await fetch(
      `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&media=music&entity=song&limit=1&country=ID`,
      { signal: AbortSignal.timeout(2600) }
    );
    if (!res.ok) return '';
    const json = (await res.json()) as { results?: Array<{ artworkUrl100?: string }> };
    const art = json.results?.[0]?.artworkUrl100;
    return art ? art.replace('100x100bb', '600x600bb') : '';
  } catch {
    return '';
  }
}

async function lookupSpotifyTrackCover(
  trackId: string,
  title: string,
  artist: string
): Promise<string> {
  const safeId = /^[a-zA-Z0-9]{10,40}$/.test(trackId) ? trackId : '';
  if (safeId && spotifyTrackCoverCache.has(safeId)) {
    return spotifyTrackCoverCache.get(safeId) || '';
  }

  let coverUrl = '';
  if (safeId) {
    try {
      const html = await fetch(`https://open.spotify.com/embed/track/${safeId}`, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        },
        signal: AbortSignal.timeout(4500),
      }).then((r) => (r.ok ? r.text() : ''));
      const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
      if (m?.[1]) {
        const parsed = JSON.parse(m[1]) as {
          props?: {
            pageProps?: {
              state?: {
                data?: {
                  entity?: {
                    coverArt?: { sources?: Array<{ url?: string; width?: number }> };
                    visualIdentity?: { image?: Array<{ url?: string; maxWidth?: number }> };
                  };
                };
              };
            };
          };
        };
        const ent = parsed?.props?.pageProps?.state?.data?.entity;
        const visualImgs = (ent?.visualIdentity?.image || [])
          .slice()
          .sort((a, b) => (b.maxWidth || 0) - (a.maxWidth || 0));
        const artImgs = (ent?.coverArt?.sources || [])
          .slice()
          .sort((a, b) => (b.width || 0) - (a.width || 0));
        coverUrl = visualImgs[0]?.url || artImgs[0]?.url || '';
      }
    } catch {
      coverUrl = '';
    }
  }

  if (!coverUrl && title) {
    coverUrl = await lookupCoverArt(title, artist);
  }

  if (safeId && coverUrl) {
    if (spotifyTrackCoverCache.size >= SPOTIFY_COVER_CACHE_MAX) {
      const firstKey = spotifyTrackCoverCache.keys().next().value;
      if (firstKey) spotifyTrackCoverCache.delete(firstKey);
    }
    spotifyTrackCoverCache.set(safeId, coverUrl);
  }
  return coverUrl;
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>
): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await worker(items[idx], idx);
    }
  });
  await Promise.allSettled(runners);
}

async function startServer() {
  const app = express();
  const httpServer = http.createServer(app);
  app.set('trust proxy', true);

  // Enable CORS on all API & full-audio routes BEFORE body parsing so even
  // malformed JSON / payload errors return proper CORS headers (never bare Failed to fetch).
  app.use('/api', (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range, Authorization, Accept');
    res.setHeader(
      'Access-Control-Expose-Headers',
      'Content-Length, Content-Range, Accept-Ranges, Content-Type'
    );
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(express.json({ limit: '2mb' }));

  app.get('/api/ai/health', (_req, res) => {
    res.json({ ok: true, hasKey: Boolean((process.env.GEMINI_API_KEY || '').trim()) });
  });

  // 1. Full-song resolver (SoundCloud 160kbps AAC HLS / Audius MP3)
  app.get('/api/full-audio/resolve', async (req, res) => {
    const rawTitle = String(req.query.title || '').trim();
    const rawArtist = String(req.query.artist || '').trim();
    const expectedDurSec = Number(req.query.duration || 0) || 0;

    if (!rawTitle) {
      res.status(400).json({ found: false, error: 'title wajib diisi' });
      return;
    }

    const cleanTitle = cleanQueryPart(rawTitle) || rawTitle;
    const cleanArtist = cleanQueryPart(rawArtist.split(/[,&]| feat\.? | ft\.? /i)[0] || rawArtist);
    const cacheKey = `v2::${cleanTitle.toLowerCase()}::${cleanArtist.toLowerCase()}`;
    const cached = resolveCache.get(cacheKey);
    if (cached && Date.now() - cached.at < RESOLVE_TTL_MS) {
      res.json(cached.data);
      return;
    }

    try {
      const [scCandidates, auRes] = await Promise.all([
        resolveSoundCloudCandidates(cleanTitle, cleanArtist, expectedDurSec, 3),
        resolveFromAudius(cleanTitle, cleanArtist, expectedDurSec),
      ]);

      const checkScPlayable = async (
        cand: { track: ScTrack; transcoding: ScTranscoding; score: number }
      ): Promise<boolean> => {
        if (cand.transcoding.format?.protocol !== 'hls') return true;
        try {
          let clientId = await getScClientId();
          if (!clientId) return false;
          const sep = cand.transcoding.url.includes('?') ? '&' : '?';
          let transRes = await fetch(`${cand.transcoding.url}${sep}client_id=${clientId}`, {
            signal: AbortSignal.timeout(4500),
          });
          if (transRes.status === 401 || transRes.status === 403) {
            clientId = await getScClientId(true);
            if (!clientId) return false;
            transRes = await fetch(`${cand.transcoding.url}${sep}client_id=${clientId}`, {
              signal: AbortSignal.timeout(4500),
            });
          }
          if (!transRes.ok) return false;
          const transJson = (await transRes.json()) as { url?: string };
          if (!transJson.url || !isAllowedMediaHost(transJson.url)) return false;
          const m3u8Res = await fetch(transJson.url, { signal: AbortSignal.timeout(4500) });
          if (!m3u8Res.ok) return false;
          const m3u8Text = await m3u8Res.text();
          return !m3u8Text.includes('#EXT-X-KEY:') && m3u8Text.includes('http');
        } catch {
          return false;
        }
      };

      let payload: ResolvedAudio = { found: false };
      let pickedSc: { track: ScTrack; transcoding: ScTranscoding; score: number } | null = null;
      for (const cand of scCandidates) {
        if (auRes && auRes.score > cand.score) break;
        if (await checkScPlayable(cand)) {
          pickedSc = cand;
          break;
        }
      }

      if (pickedSc) {
        const scId = String(pickedSc.track.id);
        const durSec = Math.round((pickedSc.track.duration || 0) / 1000);
        scTrackMetaCache.set(scId, {
          transcodingUrl: pickedSc.transcoding.url,
          durationSec: durSec,
        });
        const isHls = pickedSc.transcoding.format?.protocol === 'hls';
        payload = {
          found: true,
          streamUrl: isHls
            ? `/api/full-audio/hls/${scId}/playlist.m3u8`
            : `/api/full-audio/prog/${scId}`,
          duration: durSec,
          source: 'soundcloud',
          isHls,
          cover: pickedSc.track.artwork_url
            ? pickedSc.track.artwork_url.replace('-large.', '-t500x500.')
            : undefined,
        };
      } else if (auRes) {
        payload = {
          found: true,
          streamUrl: `/api/full-audio/audius/${encodeURIComponent(auRes.track.id)}`,
          duration: Math.round(auRes.track.duration || 180),
          source: 'audius',
          isHls: false,
          cover: auRes.track.artwork?.['480x480'] || auRes.track.artwork?.['150x150'],
        };
      } else {
        // If Audius wasn't higher scored earlier, still verify remaining SC candidates
        for (const cand of scCandidates) {
          if (await checkScPlayable(cand)) {
            const scId = String(cand.track.id);
            const durSec = Math.round((cand.track.duration || 0) / 1000);
            scTrackMetaCache.set(scId, {
              transcodingUrl: cand.transcoding.url,
              durationSec: durSec,
            });
            const isHls = cand.transcoding.format?.protocol === 'hls';
            payload = {
              found: true,
              streamUrl: isHls
                ? `/api/full-audio/hls/${scId}/playlist.m3u8`
                : `/api/full-audio/prog/${scId}`,
              duration: durSec,
              source: 'soundcloud',
              isHls,
              cover: cand.track.artwork_url
                ? cand.track.artwork_url.replace('-large.', '-t500x500.')
                : undefined,
            };
            break;
          }
        }
      }

      if (payload.found) {
        resolveCache.set(cacheKey, { data: payload, at: Date.now() });
      }
      res.json(payload);
    } catch {
      res.json({ found: false });
    }
  });

  // 2. Same-origin HLS playlist rewriter for SoundCloud fMP4/MP3 VOD streams
  app.get('/api/full-audio/hls/:scId/playlist.m3u8', async (req, res) => {
    const scId = String(req.params.scId || '').replace(/[^0-9]/g, '');
    if (!scId) {
      res.status(400).send('Invalid track ID');
      return;
    }

    try {
      let clientId = await getScClientId();
      let meta = scTrackMetaCache.get(scId);
      if (!meta && clientId) {
        const trackRes = await fetch(
          `https://api-v2.soundcloud.com/tracks/${scId}?client_id=${clientId}`,
          { signal: AbortSignal.timeout(6000) }
        );
        if (trackRes.ok) {
          const t = (await trackRes.json()) as ScTrack;
          const tc = pickBestScTranscoding(t);
          if (tc) {
            meta = { transcodingUrl: tc.url, durationSec: Math.round((t.duration || 0) / 1000) };
            scTrackMetaCache.set(scId, meta);
          }
        }
      }
      if (!meta) {
        res.status(404).send('Track stream unavailable');
        return;
      }

      const sep = meta.transcodingUrl.includes('?') ? '&' : '?';
      let transRes = await fetch(`${meta.transcodingUrl}${sep}client_id=${clientId}`, {
        signal: AbortSignal.timeout(6000),
      });
      if (transRes.status === 401 || transRes.status === 403) {
        clientId = await getScClientId(true);
        transRes = await fetch(`${meta.transcodingUrl}${sep}client_id=${clientId}`, {
          signal: AbortSignal.timeout(6000),
        });
      }
      if (!transRes.ok) {
        res.status(502).send('Failed to get transcoding stream');
        return;
      }
      const transJson = (await transRes.json()) as { url?: string };
      if (!transJson.url || !isAllowedMediaHost(transJson.url)) {
        res.status(502).send('Missing or disallowed playlist URL');
        return;
      }

      const m3u8Text = await fetch(transJson.url, { signal: AbortSignal.timeout(6000) }).then((r) =>
        r.text()
      );
      if (m3u8Text.includes('#EXT-X-KEY:')) {
        res.status(422).send('DRM encrypted stream not playable in browser');
        return;
      }
      const rewritten = m3u8Text
        .split('\n')
        .map((line) => {
          const trimmed = line.trim();
          if (trimmed.startsWith('#EXT-X-MAP:')) {
            return trimmed.replace(/URI="([^"]+)"/, (_, uri: string) => {
              const absUri = /^https?:\/\//i.test(uri) ? uri : new URL(uri, transJson.url).toString();
              return `URI="/api/full-audio/seg?u=${encodeURIComponent(absUri)}"`;
            });
          }
          if (trimmed && !trimmed.startsWith('#')) {
            const absUri = /^https?:\/\//i.test(trimmed)
              ? trimmed
              : new URL(trimmed, transJson.url).toString();
            return `/api/full-audio/seg?u=${encodeURIComponent(absUri)}`;
          }
          return line;
        })
        .join('\n');

      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'no-store');
      res.send(rewritten);
    } catch {
      res.status(502).send('Stream proxy error');
    }
  });

  // 3. Same-origin progressive SoundCloud MP3 proxy (if progressive transcoding exists)
  app.get('/api/full-audio/prog/:scId', async (req, res) => {
    const scId = String(req.params.scId || '').replace(/[^0-9]/g, '');
    const meta = scTrackMetaCache.get(scId);
    if (!meta) {
      res.status(404).send('Track unavailable');
      return;
    }
    try {
      let clientId = await getScClientId();
      const sep = meta.transcodingUrl.includes('?') ? '&' : '?';
      let transRes = await fetch(`${meta.transcodingUrl}${sep}client_id=${clientId}`, {
        signal: AbortSignal.timeout(6000),
      });
      if (transRes.status === 401 || transRes.status === 403) {
        clientId = await getScClientId(true);
        transRes = await fetch(`${meta.transcodingUrl}${sep}client_id=${clientId}`, {
          signal: AbortSignal.timeout(6000),
        });
      }
      const transJson = (await transRes.json()) as { url?: string };
      if (!transJson.url || !isAllowedMediaHost(transJson.url)) {
        res.status(502).send('Invalid progressive URL');
        return;
      }
      const upstream = await fetch(transJson.url, {
        headers: req.headers.range ? { Range: String(req.headers.range) } : undefined,
        signal: AbortSignal.timeout(12000),
      });
      const ct = (upstream.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('mpegurl') || ct.includes('x-mpegurl')) {
        res.status(422).send('Stream is an HLS playlist, not progressive audio');
        return;
      }
      res.status(upstream.status);
      ['content-type', 'content-length', 'content-range', 'accept-ranges'].forEach((h) => {
        const val = upstream.headers.get(h);
        if (val) res.setHeader(h, val);
      });
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (upstream.body) {
        Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]).pipe(res);
      } else {
        res.end();
      }
    } catch {
      res.status(502).send('Audio proxy error');
    }
  });

  // 4. SSRF-safe media segment proxy for fMP4 / MP3 chunks
  app.get('/api/full-audio/seg', async (req, res) => {
    const u = String(req.query.u || '');
    if (!u || !isAllowedMediaHost(u)) {
      res.status(403).send('Forbidden media host');
      return;
    }
    try {
      const upstream = await fetch(u, {
        headers: req.headers.range ? { Range: String(req.headers.range) } : undefined,
        signal: AbortSignal.timeout(12000),
      });
      res.status(upstream.status);
      ['content-type', 'content-length', 'content-range', 'accept-ranges'].forEach((h) => {
        const val = upstream.headers.get(h);
        if (val) res.setHeader(h, val);
      });
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      if (upstream.body) {
        Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]).pipe(res);
      } else {
        res.end();
      }
    } catch {
      res.status(502).send('Segment fetch failed');
    }
  });

  // 5. Same-origin Audius full-track stream proxy
  app.get('/api/full-audio/audius/:id', async (req, res) => {
    const id = String(req.params.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!id) {
      res.status(400).send('Invalid Audius ID');
      return;
    }
    try {
      const upstream = await fetch(
        `https://discoveryprovider.audius.co/v1/tracks/${id}/stream?app_name=Zynova`,
        {
          headers: req.headers.range ? { Range: String(req.headers.range) } : undefined,
          redirect: 'follow',
          signal: AbortSignal.timeout(15000),
        }
      );
      res.status(upstream.status);
      ['content-type', 'content-length', 'content-range', 'accept-ranges'].forEach((h) => {
        const val = upstream.headers.get(h);
        if (val) res.setHeader(h, val);
      });
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (upstream.body) {
        Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]).pipe(res);
      } else {
        res.end();
      }
    } catch {
      res.status(502).send('Audius stream error');
    }
  });

  // 6. Spotify Playlist / Album / Track Full Extractor (no iframe lock-in!)
  const resolveSingleFullAudioHelper = async (
    title: string,
    artist: string,
    expectedDur = 0
  ): Promise<{ audioUrl: string; previewUrl: string; duration: number; cover: string; fullResolved: boolean }> => {
    const cTitle = cleanQueryPart(title) || title;
    const cArtist = cleanQueryPart(
      (artist === 'YouTube Music' || artist === 'Artis Spotify' ? '' : artist).split(/[,&]| feat\.? | ft\.? /i)[0] || ''
    );
    const [scRes, auRes, itRes] = await Promise.all([
      resolveFromSoundCloud(cTitle, cArtist, expectedDur).catch(() => null),
      resolveFromAudius(cTitle, cArtist, expectedDur).catch(() => null),
      lookupItunesAudio(`${cTitle} ${cArtist}`.trim()).catch(() => null),
    ]);
    if (scRes && (!auRes || scRes.score >= auRes.score)) {
      const scId = String(scRes.track.id);
      const durSec = Math.round((scRes.track.duration || 0) / 1000);
      scTrackMetaCache.set(scId, {
        transcodingUrl: scRes.transcoding.url,
        durationSec: durSec,
      });
      const isHls = scRes.transcoding.format?.protocol === 'hls';
      const streamUrl = isHls
        ? `/api/full-audio/hls/${scId}/playlist.m3u8`
        : `/api/full-audio/prog/${scId}`;
      return {
        audioUrl: streamUrl,
        previewUrl: itRes?.audioUrl || '',
        duration: durSec || itRes?.duration || expectedDur || 210,
        cover: scRes.track.artwork_url?.replace('-large.', '-t500x500.') || itRes?.cover || '',
        fullResolved: true,
      };
    }
    if (auRes) {
      return {
        audioUrl: `/api/full-audio/audius/${encodeURIComponent(auRes.track.id)}`,
        previewUrl: itRes?.audioUrl || '',
        duration: Math.round(auRes.track.duration || itRes?.duration || expectedDur || 210),
        cover: auRes.track.artwork?.['480x480'] || itRes?.cover || '',
        fullResolved: true,
      };
    }
    return {
      audioUrl: itRes?.audioUrl || '',
      previewUrl: itRes?.audioUrl || '',
      duration: itRes?.duration || expectedDur || 210,
      cover: itRes?.cover || '',
      fullResolved: false,
    };
  };

  const extractSpotifyPayload = async (rawUrl: string) => {
    const parsed = parseSpotifyInput(rawUrl);
    if (!parsed) return null;

    const html = await fetch(parsed.embedUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
      signal: AbortSignal.timeout(9000),
    }).then((r) => r.text());

    const match = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!match?.[1]) return null;

    const nextData = JSON.parse(match[1]) as {
      props?: {
        pageProps?: {
          state?: {
            data?: {
              entity?: {
                type?: string;
                name?: string;
                subtitle?: string;
                duration?: number;
                uri?: string;
                coverArt?: { sources?: Array<{ url?: string }> };
                visualIdentity?: { image?: Array<{ url?: string; maxWidth?: number }> };
                audioPreview?: { url?: string };
                trackList?: Array<{
                  uri?: string;
                  title?: string;
                  subtitle?: string;
                  duration?: number;
                  audioPreview?: { url?: string };
                }>;
              };
            };
          };
        };
      };
    };

    const entity = nextData?.props?.pageProps?.state?.data?.entity;
    if (!entity) return null;

    const visualImages = entity.visualIdentity?.image || [];
    const largestVisual =
      visualImages.slice().sort((a, b) => (b.maxWidth || 0) - (a.maxWidth || 0))[0]?.url || '';
    const cover = entity.coverArt?.sources?.[0]?.url || largestVisual || '';

    const rawItems =
      Array.isArray(entity.trackList) && entity.trackList.length > 0
        ? entity.trackList
        : parsed.type === 'track' && entity.name
        ? [
            {
              uri: entity.uri || `spotify:track:${parsed.id}`,
              title: entity.name,
              subtitle: entity.subtitle || 'Artis Spotify',
              duration: entity.duration || 180000,
              audioPreview: entity.audioPreview,
            },
          ]
        : [];

    const embedAccessToken = (
      nextData?.props?.pageProps as
        | { state?: { settings?: { session?: { accessToken?: string } } } }
        | undefined
    )?.state?.settings?.session?.accessToken;

    let pathfinderName = '';
    let pathfinderCover = '';
    let pathfinderTotal = 0;
    const pathfinderTracks: Array<{
      id: string;
      spotifyTrackId: string;
      title: string;
      artist: string;
      duration: number;
      audioUrl: string;
      previewUrl: string;
      cover: string;
      hasOwnCover: boolean;
      fullResolved: boolean;
    }> = [];

    // Full unlimited Spotify playlist pagination via Pathfinder API using the embed's live anonymous token
    if (parsed.type === 'playlist' && embedAccessToken) {
      const PF_HASH = 'bb67e0af06e8d6f52b531f97468ee4acd44cd0f82b988e15c2ea47b1148efc77';
      const fetchPfPage = async (offset: number, limit = 100) => {
        const pfRes = await fetch('https://api-partner.spotify.com/pathfinder/v2/query', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${embedAccessToken}`,
            'Content-Type': 'application/json',
            'app-platform': 'WebPlayer',
          },
          body: JSON.stringify({
            variables: {
              uri: `spotify:playlist:${parsed.id}`,
              offset,
              limit,
              enableWatchFeedEntrypoint: false,
            },
            operationName: 'fetchPlaylist',
            extensions: { persistedQuery: { version: 1, sha256Hash: PF_HASH } },
          }),
          signal: AbortSignal.timeout(10000),
        });
        if (!pfRes.ok) return null;
        return (await pfRes.json()) as {
          data?: {
            playlistV2?: {
              name?: string;
              images?: { items?: Array<{ sources?: Array<{ url?: string; width?: number }> }> };
              content?: {
                totalCount?: number;
                items?: Array<{
                  itemV2?: {
                    data?: {
                      __typename?: string;
                      uri?: string;
                      name?: string;
                      trackDuration?: { totalMilliseconds?: number };
                      artists?: { items?: Array<{ profile?: { name?: string } }> };
                      albumOfTrack?: { coverArt?: { sources?: Array<{ url?: string; width?: number }> } };
                    };
                  };
                }>;
              };
            };
          };
        };
      };

      const pickCover = (sources?: Array<{ url?: string; width?: number }>): string => {
        if (!Array.isArray(sources) || sources.length === 0) return '';
        const sorted = sources
          .filter((s) => Boolean(s?.url))
          .slice()
          .sort((a, b) => (b.width || 0) - (a.width || 0));
        const ideal = sorted.find((s) => (s.width || 0) >= 300 && (s.width || 0) <= 640);
        return ideal?.url || sorted[0]?.url || '';
      };

      try {
        const first = await fetchPfPage(0, 100);
        const plData = first?.data?.playlistV2;
        const firstContent = plData?.content;
        if (plData && firstContent && Array.isArray(firstContent.items) && firstContent.items.length > 0) {
          pathfinderName = plData.name || '';
          pathfinderCover = pickCover(plData.images?.items?.[0]?.sources);
          pathfinderTotal = Number(firstContent.totalCount || firstContent.items.length);

          const allPfItems = [...firstContent.items];
          const remainingOffsets: number[] = [];
          for (let off = firstContent.items.length; off < pathfinderTotal; off += 100) {
            remainingOffsets.push(off);
          }

          if (remainingOffsets.length > 0) {
            const extraPages: Array<{ offset: number; items: typeof firstContent.items }> = [];
            await runWithConcurrency(remainingOffsets, 4, async (off) => {
              const page = await fetchPfPage(off, 100).catch(() => null);
              const items = page?.data?.playlistV2?.content?.items;
              if (Array.isArray(items) && items.length > 0) {
                extraPages.push({ offset: off, items });
              }
            });
            extraPages.sort((a, b) => a.offset - b.offset);
            for (const p of extraPages) {
              if (p.items) allPfItems.push(...p.items);
            }
          }

          // Map previewUrls from embed trackList if available
          const embedPreviewMap = new Map<string, string>();
          for (const em of rawItems) {
            const idPart = (em.uri || '').split(':').pop() || '';
            if (idPart && em.audioPreview?.url) {
              embedPreviewMap.set(idPart, em.audioPreview.url);
            }
          }

          const pfSeen = new Set<string>();
          allPfItems.forEach((entry, idx) => {
            const d = entry?.itemV2?.data;
            if (!d || !d.name) return;
            const cleanTitle = d.name.replace(/\u00a0/g, ' ').trim();
            const artistList = (d.artists?.items || [])
              .map((a) => a?.profile?.name?.trim())
              .filter(Boolean)
              .join(', ');
            const cleanArtist = (artistList || 'Artis Spotify').replace(/\u00a0/g, ' ').trim();
            const rawTrackId = (d.uri || '').split(':').pop() || '';
            const spotifyTrackId = /^[a-zA-Z0-9]{10,40}$/.test(rawTrackId) ? rawTrackId : '';
            let trackId = spotifyTrackId ? `sp-tr-${spotifyTrackId}` : `sp-tr-${parsed.id}-${idx}`;
            if (pfSeen.has(trackId)) {
              trackId = `${trackId}-${idx}`;
            }
            pfSeen.add(trackId);
            const art = pickCover(d.albumOfTrack?.coverArt?.sources);
            pathfinderTracks.push({
              id: trackId,
              spotifyTrackId,
              title: cleanTitle,
              artist: cleanArtist,
              duration: Math.max(30, Math.round((d.trackDuration?.totalMilliseconds || 180000) / 1000)),
              audioUrl: '',
              previewUrl: spotifyTrackId ? embedPreviewMap.get(spotifyTrackId) || '' : '',
              cover: art,
              hasOwnCover: Boolean(art),
              fullResolved: false,
            });
          });
        }
      } catch {
        // fallback cleanly to embed __NEXT_DATA__ trackList below
      }
    }

    const usedPathfinder = pathfinderTracks.length > 0;
    const seenIds = new Set<string>();
    const baseTracks = usedPathfinder
      ? pathfinderTracks
      : rawItems.map((item, idx) => {
          const cleanTitle = (item.title || `Lagu ${idx + 1}`).replace(/\u00a0/g, ' ').trim();
          const cleanArtist = (item.subtitle || 'Artis Spotify').replace(/\u00a0/g, ' ').trim();
          const rawTrackId = (item.uri || '').split(':').pop() || '';
          const spotifyTrackId = /^[a-zA-Z0-9]{10,40}$/.test(rawTrackId) ? rawTrackId : '';
          let trackId = spotifyTrackId ? `sp-tr-${spotifyTrackId}` : `sp-tr-${parsed.id}-${idx}`;
          if (seenIds.has(trackId)) {
            trackId = `${trackId}-${idx}`;
          }
          seenIds.add(trackId);
          const exactFromParent = parsed.type === 'album' || parsed.type === 'track';
          return {
            id: trackId,
            spotifyTrackId,
            title: cleanTitle,
            artist: cleanArtist,
            duration: Math.max(30, Math.round((item.duration || 180000) / 1000)),
            audioUrl: '',
            previewUrl: item.audioPreview?.url || '',
            cover: exactFromParent ? cover : '',
            hasOwnCover: exactFromParent && Boolean(cover),
            fullResolved: false,
          };
        });

    let totalTracks: number | undefined = usedPathfinder ? pathfinderTotal : undefined;
    const metaPromise =
      parsed.type === 'playlist' && !usedPathfinder
        ? fetch(parsed.url, {
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            },
            signal: AbortSignal.timeout(3000),
          })
            .then((r) => (r.ok ? r.text() : ''))
            .then((pageHtml) => {
              const mc = pageHtml.match(/name="music:song_count" content="(\d+)"/i);
              if (mc?.[1]) totalTracks = parseInt(mc[1], 10);
            })
            .catch(() => {})
        : Promise.resolve();

    const coverPromise =
      parsed.type === 'playlist' && !usedPathfinder && baseTracks.length > 0
        ? Promise.race([
            runWithConcurrency(baseTracks.slice(0, 18), 6, async (tr) => {
              const art = await lookupSpotifyTrackCover(tr.spotifyTrackId, tr.title, tr.artist);
              if (art) {
                tr.cover = art;
                tr.hasOwnCover = true;
              }
            }),
            new Promise<void>((resolve) => setTimeout(resolve, 4500)),
          ])
        : Promise.resolve();

    // Pre-resolve full-length audio for first 3 tracks immediately so playback is never stuck at 30s
    const fullAudioPromise =
      baseTracks.length > 0
        ? Promise.race([
            runWithConcurrency(baseTracks.slice(0, 3), 3, async (tr) => {
              const full = await resolveSingleFullAudioHelper(tr.title, tr.artist, tr.duration);
              if (full.fullResolved && full.audioUrl) {
                tr.audioUrl = full.audioUrl;
                tr.fullResolved = true;
                if (full.duration >= 40) tr.duration = full.duration;
              }
            }),
            new Promise<void>((resolve) => setTimeout(resolve, 4200)),
          ])
        : Promise.resolve();

    await Promise.allSettled([metaPromise, coverPromise, fullAudioPromise]);

    return {
      name: pathfinderName || entity.name || `Spotify ${parsed.type}`,
      type: parsed.type,
      url: parsed.url,
      embedUrl: parsed.embedUrl,
      cover: pathfinderCover || cover,
      totalTracks: totalTracks && totalTracks > baseTracks.length ? totalTracks : baseTracks.length,
      sourceKind: 'spotify' as const,
      tracks: baseTracks,
    };
  };

  app.get('/api/spotify/extract', async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    if (!parseSpotifyInput(rawUrl)) {
      res.status(400).json({ error: 'Link Spotify tidak valid' });
      return;
    }

    try {
      const payload = await extractSpotifyPayload(rawUrl);
      if (!payload) {
        res.status(404).json({ error: 'Playlist atau lagu Spotify tidak ditemukan' });
        return;
      }
      res.json(payload);
    } catch {
      res.status(502).json({ error: 'Gagal mengambil data dari Spotify' });
    }
  });

  // 6a. Batched exact Spotify per-track album cover hydrator (SSRF-safe ID validation)
  app.post('/api/spotify/covers', async (req, res) => {
    const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
    const batch = rawItems.slice(0, 24) as Array<{
      id?: string;
      spotifyTrackId?: string;
      title?: string;
      artist?: string;
    }>;
    const covers: Record<string, string> = {};
    if (batch.length === 0) {
      res.json({ covers });
      return;
    }

    await runWithConcurrency(batch, 6, async (item) => {
      const key = typeof item?.id === 'string' ? item.id.slice(0, 100) : '';
      const rawSpId =
        typeof item?.spotifyTrackId === 'string' && item.spotifyTrackId
          ? item.spotifyTrackId
          : key.replace(/^sp-tr-/, '').split('-')[0];
      const safeSpId = /^[a-zA-Z0-9]{10,40}$/.test(rawSpId) ? rawSpId : '';
      const title = typeof item?.title === 'string' ? item.title.slice(0, 160) : '';
      const artist = typeof item?.artist === 'string' ? item.artist.slice(0, 160) : '';
      if (!key || (!safeSpId && !title)) return;
      const art = await lookupSpotifyTrackCover(safeSpId, title, artist);
      if (art) covers[key] = art;
    });

    res.json({ covers });
  });

  // SSRF-safe external URL validator for general music links
  function isSafeExternalUrl(rawUrl: string): URL | null {
    try {
      const parsed = new URL(rawUrl.trim());
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
      const host = parsed.hostname.toLowerCase();
      if (
        !host ||
        host === 'localhost' ||
        host === '0.0.0.0' ||
        host === '::1' ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        /^127\./.test(host) ||
        /^10\./.test(host) ||
        /^192\.168\./.test(host) ||
        /^169\.254\./.test(host) ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
        /^fc00:|^fd00:|^fe80:/i.test(host)
      ) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  async function lookupItunesAudio(query: string): Promise<{
    audioUrl: string;
    cover: string;
    duration: number;
    title?: string;
    artist?: string;
  } | null> {
    try {
      const r = await fetch(
        `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&entity=song&limit=1&country=ID`,
        { signal: AbortSignal.timeout(3000) }
      );
      if (!r.ok) return null;
      const j = (await r.json()) as {
        results?: Array<{
          previewUrl?: string;
          artworkUrl100?: string;
          trackTimeMillis?: number;
          trackName?: string;
          artistName?: string;
        }>;
      };
      const first = j.results?.[0];
      if (!first?.previewUrl) return null;
      return {
        audioUrl: first.previewUrl,
        cover: first.artworkUrl100 ? first.artworkUrl100.replace('100x100bb', '600x600bb') : '',
        duration: first.trackTimeMillis ? Math.max(30, Math.round(first.trackTimeMillis / 1000)) : 180,
        title: first.trackName,
        artist: first.artistName,
      };
    } catch {
      return null;
    }
  }

  // 6b. YouTube & YouTube Music Real Extractor (Video oEmbed + Modern Playlist/Mix Parser + Full Audio Resolve)
  app.get('/api/youtube/extract', async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    const safe = isSafeExternalUrl(rawUrl);
    if (!safe && !/^[a-zA-Z0-9_-]{10,14}$/.test(rawUrl)) {
      res.status(400).json({ error: 'Link YouTube tidak valid' });
      return;
    }

    const listMatch = rawUrl.match(/[?&]list=([a-zA-Z0-9_-]+)/i);
    const vidMatch = rawUrl.match(/(?:youtube\.com\/watch\?(?:.*&)?v=|youtu\.be\/|youtube\.com\/shorts\/|music\.youtube\.com\/watch\?(?:.*&)?v=)([a-zA-Z0-9_-]{10,14})/i);
    const directId = /^[a-zA-Z0-9_-]{10,14}$/.test(rawUrl) ? rawUrl : '';
    const videoId = vidMatch?.[1] || directId;
    const listId = (listMatch?.[1] || '').replace(/^VL(?=PL|OLAK|RD|UU|FL|LL)/i, '');

    if (!videoId && !listId) {
      res.status(400).json({ error: 'URL YouTube tidak mengandung ID video atau playlist' });
      return;
    }

    const ytHeaders = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8',
      Cookie: 'CONSENT=YES+cb.20210328-17-p0.en+FX+999',
    };

    const parseDurText = (txt: string): number => {
      const clean = (txt || '').trim();
      const parts = clean.split(/[:.]/).map((p) => parseInt(p, 10));
      if (parts.length === 2 && parts.every(Number.isFinite)) {
        return parts[0] * 60 + parts[1];
      }
      if (parts.length === 3 && parts.every(Number.isFinite)) {
        return parts[0] * 3600 + parts[1] * 60 + parts[2];
      }
      const asSec = parseInt(clean, 10);
      return Number.isFinite(asSec) && asSec >= 20 ? asSec : 0;
    };

    const readText = (node: unknown): string => {
      if (!node || typeof node !== 'object') return '';
      const n = node as { simpleText?: string; content?: string; runs?: Array<{ text?: string }> };
      if (typeof n.simpleText === 'string') return n.simpleText;
      if (typeof n.content === 'string') return n.content;
      if (Array.isArray(n.runs)) return n.runs.map((r) => r?.text || '').join('');
      return '';
    };

    const resolveSingleFullAudio = async (
      title: string,
      artist: string,
      expectedDur = 0
    ): Promise<{ audioUrl: string; previewUrl: string; duration: number; cover: string; fullResolved: boolean }> => {
      const cTitle = cleanQueryPart(title) || title;
      const cArtist = cleanQueryPart(
        (artist === 'YouTube Music' ? '' : artist).split(/[,&]| feat\.? | ft\.? /i)[0] || ''
      );
      const [scRes, auRes, itRes] = await Promise.all([
        resolveFromSoundCloud(cTitle, cArtist, expectedDur).catch(() => null),
        resolveFromAudius(cTitle, cArtist, expectedDur).catch(() => null),
        lookupItunesAudio(`${cTitle} ${cArtist}`.trim()).catch(() => null),
      ]);
      if (scRes && (!auRes || scRes.score >= auRes.score)) {
        const scId = String(scRes.track.id);
        const durSec = Math.round((scRes.track.duration || 0) / 1000);
        scTrackMetaCache.set(scId, {
          transcodingUrl: scRes.transcoding.url,
          durationSec: durSec,
        });
        const isHls = scRes.transcoding.format?.protocol === 'hls';
        const streamUrl = isHls
          ? `/api/full-audio/hls/${scId}/playlist.m3u8`
          : `/api/full-audio/prog/${scId}`;
        return {
          audioUrl: streamUrl,
          previewUrl: itRes?.audioUrl || '',
          duration: durSec || itRes?.duration || expectedDur || 210,
          cover:
            scRes.track.artwork_url?.replace('-large.', '-t500x500.') || itRes?.cover || '',
          fullResolved: true,
        };
      }
      if (auRes) {
        const streamUrl = `/api/full-audio/audius/${encodeURIComponent(auRes.track.id)}`;
        return {
          audioUrl: streamUrl,
          previewUrl: itRes?.audioUrl || '',
          duration: Math.round(auRes.track.duration || itRes?.duration || expectedDur || 210),
          cover: auRes.track.artwork?.['480x480'] || itRes?.cover || '',
          fullResolved: true,
        };
      }
      return {
        audioUrl: itRes?.audioUrl || '',
        previewUrl: itRes?.audioUrl || '',
        duration: itRes?.duration || expectedDur || 210,
        cover: itRes?.cover || '',
        fullResolved: false,
      };
    };

    const walkYtTracksAndContinuation = (
      rootJson: unknown,
      seen: Set<string>,
      items: Array<{ videoId: string; title: string; artist: string; duration: number }>
    ): string | null => {
      let nextToken: string | null = null;
      const walk = (obj: unknown) => {
        if (!obj || typeof obj !== 'object') return;
        if (Array.isArray(obj)) {
          for (const el of obj) walk(el);
          return;
        }
        const rec = obj as Record<string, unknown>;

        // Capture playlist continuation token (modern 2026 continuationItemViewModel + classic continuationItemRenderer)
        if (!nextToken) {
          const contVm = rec.continuationItemViewModel as
            | { continuationCommand?: { innertubeCommand?: { continuationCommand?: { token?: string } } } }
            | undefined;
          const tokVm = contVm?.continuationCommand?.innertubeCommand?.continuationCommand?.token;
          if (typeof tokVm === 'string' && tokVm.length > 20) {
            nextToken = tokVm;
          } else {
            const contRend = rec.continuationItemRenderer as
              | { continuationEndpoint?: { continuationCommand?: { token?: string } } }
              | undefined;
            const tokRend = contRend?.continuationEndpoint?.continuationCommand?.token;
            if (typeof tokRend === 'string' && tokRend.length > 20) {
              nextToken = tokRend;
            }
          }
        }

        // 1. Modern YouTube 2025/2026 playlist item: lockupViewModel
        const lockup = rec.lockupViewModel as Record<string, unknown> | undefined;
        if (lockup && typeof lockup.contentId === 'string') {
          const vid = lockup.contentId;
          if (/^[a-zA-Z0-9_-]{10,14}$/.test(vid) && !seen.has(vid)) {
            const metaWrap = (lockup.metadata as Record<string, unknown> | undefined)
              ?.lockupMetadataViewModel as Record<string, unknown> | undefined;
            const rawTitle = readText(metaWrap?.title).trim();
            let rawArtist = 'YouTube Music';
            const rows = (
              (metaWrap?.metadata as Record<string, unknown> | undefined)
                ?.contentMetadataViewModel as Record<string, unknown> | undefined
            )?.metadataRows;
            if (Array.isArray(rows) && rows.length > 0) {
              const firstRow = rows[0] as { metadataParts?: Array<{ text?: unknown }> };
              const partText = readText(firstRow?.metadataParts?.[0]?.text).trim();
              if (partText) rawArtist = partText.replace(/\s*-\s*Topic$/i, '').trim();
            }
            let lenSec = 0;
            const overlays = (
              (lockup.contentImage as Record<string, unknown> | undefined)
                ?.thumbnailViewModel as Record<string, unknown> | undefined
            )?.overlays;
            if (Array.isArray(overlays)) {
              for (const ov of overlays) {
                const badges = (
                  (ov as Record<string, unknown>)?.thumbnailBottomOverlayViewModel as
                    | Record<string, unknown>
                    | undefined
                )?.badges;
                if (Array.isArray(badges)) {
                  for (const b of badges) {
                    const bTxt = String(
                      ((b as Record<string, unknown>)?.thumbnailBadgeViewModel as
                        | Record<string, unknown>
                        | undefined)?.text || ''
                    ).trim();
                    const d = parseDurText(bTxt);
                    if (d >= 20) {
                      lenSec = d;
                      break;
                    }
                  }
                }
                if (lenSec >= 20) break;
              }
            }
            if (rawTitle) {
              seen.add(vid);
              items.push({
                videoId: vid,
                title: rawTitle,
                artist: rawArtist || 'YouTube Music',
                duration: lenSec >= 20 ? lenSec : 200,
              });
            }
          }
          return;
        }

        // 2. Classic playlistVideoRenderer / playlistPanelVideoRenderer (Mix & RD playlists)
        const renderer =
          (rec.playlistVideoRenderer as Record<string, unknown> | undefined) ||
          (rec.playlistPanelVideoRenderer as Record<string, unknown> | undefined);
        if (renderer && typeof renderer.videoId === 'string') {
          const vid = renderer.videoId;
          if (/^[a-zA-Z0-9_-]{10,14}$/.test(vid) && !seen.has(vid)) {
            const rawTitle = readText(renderer.title).trim();
            const rawArtist = (
              readText(renderer.shortBylineText) ||
              readText(renderer.longBylineText) ||
              'YouTube Music'
            )
              .replace(/\s*-\s*Topic$/i, '')
              .trim();
            const lenSec =
              parseInt(String(renderer.lengthSeconds || ''), 10) ||
              parseDurText(readText(renderer.lengthText));
            if (rawTitle) {
              seen.add(vid);
              items.push({
                videoId: vid,
                title: rawTitle,
                artist: rawArtist || 'YouTube Music',
                duration: Number.isFinite(lenSec) && lenSec >= 20 ? lenSec : 200,
              });
            }
          }
          return;
        }

        for (const key of Object.keys(rec)) {
          walk(rec[key]);
        }
      };
      walk(rootJson);
      return nextToken;
    };

    const parseTracksFromYtHtml = (html: string): {
      items: Array<{ videoId: string; title: string; artist: string; duration: number }>;
      continuation: string | null;
      apiKey: string;
      clientVersion: string;
      seen: Set<string>;
    } => {
      const items: Array<{ videoId: string; title: string; artist: string; duration: number }> = [];
      const seen = new Set<string>();
      const apiKey = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/)?.[1] || '';
      const clientVersion = html.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/)?.[1] || '2.20261222.00.00';
      const ytDataMatch = html.match(/var ytInitialData\s*=\s*(\{[\s\S]*?\});\s*<\/script>/);
      if (!ytDataMatch?.[1]) return { items, continuation: null, apiKey, clientVersion, seen };

      let continuation: string | null = null;
      try {
        const ytJson = JSON.parse(ytDataMatch[1]) as unknown;
        continuation = walkYtTracksAndContinuation(ytJson, seen, items);
      } catch {
        // Regex fallback for malformed ytInitialData
        const rendererRegex =
          /"(?:playlistVideoRenderer|playlistPanelVideoRenderer)":\{"videoId":"([a-zA-Z0-9_-]{10,14})"[\s\S]*?"title":\{"runs":\[\{"text":"([^"\\]*(?:\\.[^"\\]*)*)"/g;
        let m: RegExpExecArray | null;
        while ((m = rendererRegex.exec(ytDataMatch[1])) !== null) {
          const vid = m[1];
          if (seen.has(vid)) continue;
          seen.add(vid);
          let rawTitle = m[2];
          try {
            rawTitle = JSON.parse(`"${rawTitle}"`) as string;
          } catch {
            // keep rawTitle
          }
          const snippet = ytDataMatch[1].slice(m.index, m.index + 1600);
          const artistMatch = snippet.match(/"shortBylineText":\{"runs":\[\{"text":"([^"]+)"/);
          const durMatch = snippet.match(/"lengthSeconds":"(\d+)"/);
          items.push({
            videoId: vid,
            title: rawTitle.trim(),
            artist: (artistMatch?.[1] || 'YouTube Music').replace(/\s*-\s*Topic$/i, '').trim(),
            duration: durMatch?.[1] ? Math.max(30, parseInt(durMatch[1], 10)) : 200,
          });
        }
      }
      return { items, continuation, apiKey, clientVersion, seen };
    };

    try {
      // 1. PRIORITY: Playlist extraction whenever list= is present (even if URL also contains v=!)
      if (listId && listId.length >= 6) {
        const playlistUrl = `https://www.youtube.com/playlist?list=${encodeURIComponent(listId)}`;
        let plName = 'YouTube Music Playlist';
        let extractedItems: Array<{
          videoId: string;
          title: string;
          artist: string;
          duration: number;
        }> = [];

        try {
          const html = await fetch(playlistUrl, {
            headers: ytHeaders,
            signal: AbortSignal.timeout(9500),
          }).then((r) => r.text());
          const ogTitleMatch = html.match(/<meta property="og:title" content="([^"]+)"/i);
          if (ogTitleMatch?.[1]?.trim()) {
            plName = ogTitleMatch[1]
              .replace(/&amp;/g, '&')
              .replace(/&quot;/g, '"')
              .replace(/&#39;/g, "'")
              .trim();
          }
          const parsedYt = parseTracksFromYtHtml(html);
          extractedItems = parsedYt.items;

          // Follow ALL YouTube Innertube continuation pages so playlists have NO 100-track limit!
          let nextTok = parsedYt.continuation;
          const usedTokens = new Set<string>();
          let safetyLoops = 0;
          while (nextTok && parsedYt.apiKey && !usedTokens.has(nextTok) && safetyLoops < 200) {
            usedTokens.add(nextTok);
            safetyLoops++;
            try {
              const prevCount = extractedItems.length;
              const contRes = await fetch(
                `https://www.youtube.com/youtubei/v1/browse?key=${encodeURIComponent(parsedYt.apiKey)}`,
                {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    'User-Agent': ytHeaders['User-Agent'],
                  },
                  body: JSON.stringify({
                    context: {
                      client: {
                        clientName: 'WEB',
                        clientVersion: parsedYt.clientVersion,
                        hl: 'id',
                        gl: 'ID',
                      },
                    },
                    continuation: nextTok,
                  }),
                  signal: AbortSignal.timeout(8000),
                }
              );
              if (!contRes.ok) break;
              const contJson = (await contRes.json()) as unknown;
              nextTok = walkYtTracksAndContinuation(contJson, parsedYt.seen, extractedItems);
              if (extractedItems.length === prevCount) break;
            } catch {
              break;
            }
          }
        } catch {
          // continue to watch?list fallback below
        }

        // Fallback for Mix / Radio playlists (e.g. RD... / RDCLAK...) using watch page panel
        if (extractedItems.length === 0 && videoId) {
          try {
            const watchListUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(
              videoId
            )}&list=${encodeURIComponent(listId)}`;
            const watchHtml = await fetch(watchListUrl, {
              headers: ytHeaders,
              signal: AbortSignal.timeout(9500),
            }).then((r) => r.text());
            const panelTitleMatch = watchHtml.match(
              /"playlist":\{"title":"([^"\\]*(?:\\.[^"\\]*)*)"/
            );
            if (panelTitleMatch?.[1]) {
              try {
                plName = JSON.parse(`"${panelTitleMatch[1]}"`) as string;
              } catch {
                plName = panelTitleMatch[1];
              }
            }
            extractedItems = parseTracksFromYtHtml(watchHtml).items;
          } catch {
            // fall through to single video fallback if any
          }
        }

        if (extractedItems.length > 0) {
          const enriched = extractedItems.map((it) => ({
            id: `yt-pl-${it.videoId}`,
            title: it.title,
            artist: it.artist,
            duration: it.duration,
            cover: `https://i.ytimg.com/vi/${it.videoId}/hqdefault.jpg`,
            audioUrl: '',
            previewUrl: '',
            videoUrl: `https://www.youtube.com/watch?v=${it.videoId}`,
            embedUrl: `https://www.youtube.com/embed/${it.videoId}?autoplay=1&mute=1&playsinline=1&rel=0&modestbranding=1&enablejsapi=1`,
            isYouTubeMusic: true,
            fullResolved: false,
          }));

          // Resolve full-length audio for first 5 tracks immediately (rest resolve cleanly on play/prefetch!)
          await Promise.race([
            runWithConcurrency(enriched.slice(0, 5), 4, async (tr) => {
              const full = await resolveSingleFullAudio(tr.title, tr.artist, tr.duration);
              if (full.audioUrl) {
                tr.audioUrl = full.audioUrl;
                tr.previewUrl = full.previewUrl;
                tr.fullResolved = full.fullResolved;
                if (full.duration >= 40) tr.duration = full.duration;
              }
            }),
            new Promise<void>((resolve) => setTimeout(resolve, 5200)),
          ]);

          res.json({
            name: plName,
            type: 'playlist',
            url: playlistUrl,
            embedUrl: `https://www.youtube.com/embed/videoseries?list=${encodeURIComponent(listId)}`,
            cover: enriched[0]?.cover || '',
            totalTracks: enriched.length,
            tracks: enriched,
          });
          return;
        }
      }

      // 2. Single video extraction via YouTube oEmbed + FULL audio resolution (not 30s preview!)
      if (videoId) {
        const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
        const oembedRes = await fetch(
          `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`,
          { signal: AbortSignal.timeout(5000) }
        );
        let title = `Video YouTube (${videoId})`;
        let artist = 'YouTube Music';
        let cover = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
        if (oembedRes.ok) {
          const oe = (await oembedRes.json()) as {
            title?: string;
            author_name?: string;
            thumbnail_url?: string;
          };
          if (oe.title) title = oe.title;
          if (oe.author_name) artist = oe.author_name.replace(/\s*-\s*Topic$/i, '').trim();
          if (oe.thumbnail_url) cover = oe.thumbnail_url;
        }
        const resolved = await resolveSingleFullAudio(title, artist);
        res.json({
          name: title,
          type: 'video',
          url: watchUrl,
          embedUrl: `https://www.youtube.com/embed/${videoId}?autoplay=1&mute=1&playsinline=1&rel=0&modestbranding=1&enablejsapi=1`,
          cover: cover || resolved.cover || '',
          tracks: [
            {
              id: `yt-vid-${videoId}`,
              title,
              artist,
              duration: resolved.duration || 210,
              cover: cover || resolved.cover || '',
              audioUrl: resolved.audioUrl || '',
              previewUrl: resolved.previewUrl || '',
              videoUrl: watchUrl,
              embedUrl: `https://www.youtube.com/embed/${videoId}?autoplay=1&mute=1&playsinline=1&rel=0&modestbranding=1&enablejsapi=1`,
              isYouTubeMusic: true,
              fullResolved: resolved.fullResolved,
            },
          ],
        });
        return;
      }

      res.status(404).json({ error: 'Playlist YouTube tidak ditemukan atau bersifat privat' });
    } catch {
      res.status(502).json({ error: 'Gagal mengekstrak data dari YouTube Music' });
    }
  });

  // 6b-2. YouTube Music Real Song Search (returns playable video tracks via ytInitialData JSON)
  app.get('/api/youtube/search', async (req, res) => {
    const rawQ = String(req.query.q || '').trim().slice(0, 140);
    const limit = Math.min(20, Math.max(1, Number(req.query.limit || 12)));
    if (!rawQ) {
      res.json({ tracks: [] });
      return;
    }

    const parseLenSec = (raw: string): number => {
      const cleaned = raw.trim().replace(/\s+/g, '');
      if (!cleaned) return 210;
      const parts = cleaned.split(/[:.]/).map((p) => parseInt(p, 10));
      if (parts.some((n) => !Number.isFinite(n))) return 210;
      if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
      if (parts.length === 2) return parts[0] * 60 + parts[1];
      return Math.max(30, parts[0] || 210);
    };

    try {
      const searchTerm = /\b(music|song|lagu|audio|mv|official|lyric|lirik)\b/i.test(rawQ)
        ? rawQ
        : `${rawQ} official audio music`;
      const html = await fetch(
        `https://www.youtube.com/results?search_query=${encodeURIComponent(searchTerm)}`,
        {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8',
          },
          signal: AbortSignal.timeout(7000),
        }
      ).then((r) => r.text());

      const ytDataMatch = html.match(/var ytInitialData\s*=\s*(\{[\s\S]*?\});\s*<\/script>/);
      const readText = (node: unknown): string => {
        if (!node || typeof node !== 'object') return '';
        const n = node as { simpleText?: string; runs?: Array<{ text?: string }> };
        if (typeof n.simpleText === 'string') return n.simpleText;
        if (Array.isArray(n.runs)) return n.runs.map((r) => r?.text || '').join('');
        return '';
      };

      const rawResults: Array<{
        videoId: string;
        title: string;
        artist: string;
        duration: number;
      }> = [];
      const seenVid = new Set<string>();

      if (ytDataMatch?.[1]) {
        const ytJson = JSON.parse(ytDataMatch[1]) as unknown;
        const walk = (obj: unknown) => {
          if (!obj || typeof obj !== 'object' || rawResults.length >= limit * 2) return;
          if (Array.isArray(obj)) {
            for (const el of obj) walk(el);
            return;
          }
          const rec = obj as Record<string, unknown>;
          const vr = rec.videoRenderer as Record<string, unknown> | undefined;
          if (vr && typeof vr.videoId === 'string') {
            const vid = vr.videoId;
            if (/^[a-zA-Z0-9_-]{10,14}$/.test(vid) && !seenVid.has(vid)) {
              const title = readText(vr.title).trim();
              const artist = (
                readText(vr.ownerText) ||
                readText(vr.shortBylineText) ||
                'YouTube Music'
              )
                .replace(/\s*-\s*Topic$/i, '')
                .trim();
              const lenStr = readText(vr.lengthText);
              const duration = parseLenSec(lenStr);
              // Prefer single songs (25s to 12 min), skip huge multi-hour compilations
              if (title && duration >= 25 && duration <= 720) {
                seenVid.add(vid);
                rawResults.push({
                  videoId: vid,
                  title,
                  artist: artist || 'YouTube Music',
                  duration,
                });
              }
            }
            return;
          }
          for (const key of Object.keys(rec)) {
            walk(rec[key]);
          }
        };
        walk(ytJson);
      }

      const trimmed = rawResults.slice(0, limit).map((it) => ({
        id: `yt-s-${it.videoId}`,
        title: it.title,
        artist: it.artist,
        duration: it.duration,
        cover: `https://i.ytimg.com/vi/${it.videoId}/hqdefault.jpg`,
        audioUrl: '',
        previewUrl: '',
        videoUrl: `https://www.youtube.com/watch?v=${it.videoId}`,
        embedUrl: `https://www.youtube.com/embed/${it.videoId}?autoplay=1&mute=1&playsinline=1&rel=0&modestbranding=1&enablejsapi=1`,
        isYouTubeMusic: true,
      }));

      // Fast concurrent preview hydration (full audio auto-resolves on play!)
      if (trimmed.length > 0) {
        await Promise.race([
          runWithConcurrency(trimmed.slice(0, 10), 5, async (tr) => {
            const cleaned = cleanQueryPart(tr.title);
            const hit = await lookupItunesAudio(
              `${cleaned} ${tr.artist !== 'YouTube Music' ? tr.artist : ''}`.trim()
            );
            if (hit?.audioUrl) {
              tr.audioUrl = hit.audioUrl;
              tr.previewUrl = hit.audioUrl;
            }
          }),
          new Promise<void>((resolve) => setTimeout(resolve, 2500)),
        ]);
      }

      res.json({ tracks: trimmed });
    } catch {
      res.json({ tracks: [] });
    }
  });

  // 6c. Universal Music Link Inspector (Direct audio URLs, SoundCloud, Bandcamp, Apple Music, atau halaman musik manapun)
  app.get('/api/link/inspect', async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    const safeUrl = isSafeExternalUrl(rawUrl);
    if (!safeUrl) {
      res.status(400).json({ error: 'URL tidak valid atau tidak diizinkan' });
      return;
    }

    try {
      const lowerPath = safeUrl.pathname.toLowerCase();
      // 1. Direct audio link by extension
      if (/\.(mp3|m4a|wav|ogg|aac|flac|opus|m3u8)$/i.test(lowerPath)) {
        const rawFile = decodeURIComponent(safeUrl.pathname.split('/').pop() || 'Audio Tautan').replace(/\.[^.]+$/, '');
        const cleanTitle = rawFile.replace(/[_-]+/g, ' ').trim() || 'Audio Tautan';
        res.json({
          name: cleanTitle,
          type: 'track',
          url: safeUrl.toString(),
          cover: '',
          tracks: [
            {
              id: `lnk-${Date.now()}`,
              title: cleanTitle,
              artist: safeUrl.hostname.replace(/^www\./, ''),
              duration: 210,
              cover: '',
              audioUrl: safeUrl.toString(),
              fullResolved: true,
              isYouTubeMusic: false,
            },
          ],
        });
        return;
      }

      // 2. Inspect URL response headers / HTML metadata
      const upstream = await fetch(safeUrl.toString(), {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(6500),
      });

      const contentType = (upstream.headers.get('content-type') || '').toLowerCase();
      if (contentType.startsWith('audio/') || contentType.includes('mpegurl')) {
        const rawFile = decodeURIComponent(safeUrl.pathname.split('/').pop() || 'Audio Stream').replace(/\.[^.]+$/, '');
        const cleanTitle = rawFile.replace(/[_-]+/g, ' ').trim() || 'Audio Stream';
        res.json({
          name: cleanTitle,
          type: 'track',
          url: safeUrl.toString(),
          cover: '',
          tracks: [
            {
              id: `lnk-${Date.now()}`,
              title: cleanTitle,
              artist: safeUrl.hostname.replace(/^www\./, ''),
              duration: 210,
              cover: '',
              audioUrl: safeUrl.toString(),
              fullResolved: true,
              isYouTubeMusic: false,
            },
          ],
        });
        return;
      }

      const finalUrl = upstream.url || safeUrl.toString();

      // 2a. Redirected Spotify short links (spotify.link / spoti.fi / spotify.app.link) -> full Spotify playlist!
      if (parseSpotifyInput(finalUrl)) {
        const spPayload = await extractSpotifyPayload(finalUrl);
        if (spPayload && spPayload.tracks.length > 0) {
          res.json(spPayload);
          return;
        }
      }

      // 2b. SoundCloud track or playlist (sets) via SoundCloud resolve API
      if (/^https?:\/\/(?:www\.|m\.)?soundcloud\.com\//i.test(finalUrl)) {
        try {
          const cid = await getScClientId();
          if (cid) {
            const scRes = await fetch(
              `https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(finalUrl)}&client_id=${cid}`,
              { signal: AbortSignal.timeout(7000) }
            );
            if (scRes.ok) {
              const scData = (await scRes.json()) as {
                kind?: string;
                title?: string;
                artwork_url?: string | null;
                tracks?: ScTrack[];
                id?: number;
                duration?: number;
                user?: { username?: string };
                media?: { transcodings?: ScTranscoding[] };
              };
              let scList: ScTrack[] =
                scData.kind === 'playlist' && Array.isArray(scData.tracks)
                  ? scData.tracks
                  : scData.kind === 'track' && scData.id
                  ? [scData as ScTrack]
                  : [];

              // Hydrate stub track objects (missing title) so SoundCloud sets import ALL tracks without limit
              const stubIds = scList
                .filter((tr) => tr?.id && !tr.title)
                .map((tr) => String(tr.id));
              if (stubIds.length > 0) {
                const hydratedMap = new Map<number, ScTrack>();
                const chunks: string[][] = [];
                for (let i = 0; i < stubIds.length; i += 50) {
                  chunks.push(stubIds.slice(i, i + 50));
                }
                await runWithConcurrency(chunks, 4, async (chunk) => {
                  try {
                    const hr = await fetch(
                      `https://api-v2.soundcloud.com/tracks?ids=${chunk.join(',')}&client_id=${cid}`,
                      { signal: AbortSignal.timeout(7000) }
                    );
                    if (!hr.ok) return;
                    const hList = (await hr.json()) as ScTrack[];
                    if (Array.isArray(hList)) {
                      for (const item of hList) {
                        if (item?.id) hydratedMap.set(item.id, item);
                      }
                    }
                  } catch {
                    // skip failed chunk
                  }
                });
                scList = scList.map((tr) => (tr.title ? tr : hydratedMap.get(tr.id) || tr));
              }

              const mappedSc = scList
                .filter((tr) => Boolean(tr?.title))
                .map((tr) => {
                  const tc = pickBestScTranscoding(tr);
                  const scId = String(tr.id || '');
                  const durSec = Math.round((tr.duration || 0) / 1000);
                  if (tc && scId) {
                    scTrackMetaCache.set(scId, {
                      transcodingUrl: tc.url,
                      durationSec: durSec,
                    });
                  }
                  const isHls = tc?.format?.protocol === 'hls';
                  const audioUrl = tc
                    ? isHls
                      ? `/api/full-audio/hls/${scId}/playlist.m3u8`
                      : `/api/full-audio/prog/${scId}`
                    : '';
                  return {
                    id: `sc-tr-${scId || Math.random().toString(36).slice(2, 8)}`,
                    title: tr.title || 'SoundCloud Track',
                    artist: tr.publisher_metadata?.artist || tr.user?.username || 'SoundCloud',
                    duration: durSec >= 20 ? durSec : 200,
                    cover:
                      tr.artwork_url?.replace('-large.', '-t500x500.') ||
                      scData.artwork_url?.replace('-large.', '-t500x500.') ||
                      '',
                    audioUrl,
                    previewUrl: '',
                    fullResolved: Boolean(audioUrl),
                    isYouTubeMusic: false,
                  };
                })
                .filter((t) => Boolean(t.title));
              if (mappedSc.length > 0) {
                res.json({
                  name: scData.title || mappedSc[0].title,
                  type: scData.kind === 'playlist' || mappedSc.length > 1 ? 'playlist' : 'track',
                  url: finalUrl,
                  cover: scData.artwork_url?.replace('-large.', '-t500x500.') || mappedSc[0].cover || '',
                  totalTracks: mappedSc.length,
                  sourceKind: 'link',
                  tracks: mappedSc,
                });
                return;
              }
            }
          }
        } catch {
          // continue to HTML metadata fallback
        }
      }

      const html = (await upstream.text()).slice(0, 480000);

      // 2c. Apple Music playlist / album JSON-LD extraction
      if (/music\.apple\.com/i.test(finalUrl) && /\/(playlist|album)\//i.test(finalUrl)) {
        const ldBlocks = [...html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
        const appleTracks: Array<{
          id: string;
          title: string;
          artist: string;
          duration: number;
          cover: string;
          audioUrl: string;
          previewUrl: string;
          fullResolved: boolean;
          isYouTubeMusic: boolean;
        }> = [];
        let appleName = '';
        let appleCover = '';
        for (const blk of ldBlocks) {
          try {
            const parsedLd = JSON.parse(blk[1]) as {
              name?: string;
              image?: string;
              track?: Array<{
                name?: string;
                url?: string;
                duration?: string;
                byArtist?: { name?: string } | Array<{ name?: string }>;
              }>;
            };
            if (parsedLd?.name && !appleName) appleName = parsedLd.name;
            if (typeof parsedLd?.image === 'string' && !appleCover) appleCover = parsedLd.image;
            if (Array.isArray(parsedLd?.track) && parsedLd.track.length > 0) {
              for (const tr of parsedLd.track) {
                const tTitle = String(tr?.name || '').trim();
                if (!tTitle) continue;
                const byA = tr?.byArtist;
                const tArtist = Array.isArray(byA)
                  ? String(byA[0]?.name || 'Apple Music')
                  : String(byA?.name || 'Apple Music');
                const durMatch = String(tr?.duration || '').match(/PT(?:(\d+)M)?(?:(\d+)S)?/i);
                const durSec = durMatch
                  ? (parseInt(durMatch[1] || '0', 10) * 60 + parseInt(durMatch[2] || '0', 10)) || 200
                  : 200;
                const idSlug = (tr?.url || tTitle).split('/').pop()?.replace(/[^a-zA-Z0-9_-]/g, '') || String(appleTracks.length);
                appleTracks.push({
                  id: `am-tr-${idSlug}-${appleTracks.length}`,
                  title: tTitle,
                  artist: tArtist,
                  duration: durSec >= 20 ? durSec : 200,
                  cover: appleCover,
                  audioUrl: '',
                  previewUrl: '',
                  fullResolved: false,
                  isYouTubeMusic: false,
                });
              }
            }
          } catch {
            // ignore malformed ld+json
          }
        }
        if (appleTracks.length > 0) {
          await Promise.race([
            runWithConcurrency(appleTracks.slice(0, 3), 3, async (tr) => {
              const full = await resolveSingleFullAudioHelper(tr.title, tr.artist, tr.duration);
              if (full.audioUrl) {
                tr.audioUrl = full.audioUrl;
                tr.previewUrl = full.previewUrl;
                tr.fullResolved = full.fullResolved;
                if (full.duration >= 40) tr.duration = full.duration;
                if (full.cover) tr.cover = full.cover;
              }
            }),
            new Promise<void>((resolve) => setTimeout(resolve, 4200)),
          ]);
          res.json({
            name: appleName || 'Apple Music Playlist',
            type: /\/album\//i.test(finalUrl) ? 'album' : 'playlist',
            url: finalUrl,
            cover: appleCover || appleTracks[0]?.cover || '',
            totalTracks: appleTracks.length,
            sourceKind: 'link',
            tracks: appleTracks,
          });
          return;
        }
      }
      const decodeMeta = (s: string) =>
        s
          .replace(/&amp;/g, '&')
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'")
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .trim();

      const ogTitle =
        html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
        html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] ||
        safeUrl.hostname;
      const ogImage =
        html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)?.[1] || '';
      const ogAudio =
        html.match(/<meta[^>]+property=["']og:audio(?::url)?["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
        html.match(/<audio[^>]+src=["']([^"']+)["']/i)?.[1] ||
        '';

      const cleanTitle = decodeMeta(ogTitle)
        .replace(/\s*\|\s*(?:SoundCloud|Apple Music|Bandcamp|YouTube).*$/i, '')
        .slice(0, 100);
      const safeCover = ogImage && isSafeExternalUrl(ogImage) ? ogImage : '';
      const safeAudio = ogAudio && isSafeExternalUrl(ogAudio) ? ogAudio : '';

      let resolvedAudio = safeAudio;
      let resolvedCover = safeCover;
      let resolvedDuration = 210;
      let resolvedArtist = safeUrl.hostname.replace(/^www\./, '');
      let fullResolved = Boolean(safeAudio);

      if (!safeAudio) {
        const cleaned = cleanQueryPart(cleanTitle) || cleanTitle;
        const [scRes, auRes, itFallback] = await Promise.all([
          resolveFromSoundCloud(cleaned, '', 0).catch(() => null),
          resolveFromAudius(cleaned, '', 0).catch(() => null),
          lookupItunesAudio(cleaned).catch(() => null),
        ]);
        if (scRes && (!auRes || scRes.score >= auRes.score)) {
          const scId = String(scRes.track.id);
          const durSec = Math.round((scRes.track.duration || 0) / 1000);
          scTrackMetaCache.set(scId, {
            transcodingUrl: scRes.transcoding.url,
            durationSec: durSec,
          });
          resolvedAudio =
            scRes.transcoding.format?.protocol === 'hls'
              ? `/api/full-audio/hls/${scId}/playlist.m3u8`
              : `/api/full-audio/prog/${scId}`;
          resolvedDuration = durSec || itFallback?.duration || 210;
          resolvedCover =
            safeCover ||
            scRes.track.artwork_url?.replace('-large.', '-t500x500.') ||
            itFallback?.cover ||
            '';
          resolvedArtist =
            scRes.track.publisher_metadata?.artist ||
            scRes.track.user?.username ||
            itFallback?.artist ||
            resolvedArtist;
          fullResolved = true;
        } else if (auRes) {
          resolvedAudio = `/api/full-audio/audius/${encodeURIComponent(auRes.track.id)}`;
          resolvedDuration = Math.round(auRes.track.duration || itFallback?.duration || 210);
          resolvedCover = safeCover || auRes.track.artwork?.['480x480'] || itFallback?.cover || '';
          resolvedArtist = auRes.track.user?.name || itFallback?.artist || resolvedArtist;
          fullResolved = true;
        } else if (itFallback) {
          resolvedAudio = itFallback.audioUrl;
          resolvedDuration = itFallback.duration || 210;
          resolvedCover = safeCover || itFallback.cover || '';
          resolvedArtist = itFallback.artist || resolvedArtist;
        }
      }

      res.json({
        name: cleanTitle,
        type: 'track',
        url: safeUrl.toString(),
        cover: resolvedCover,
        tracks: [
          {
            id: `lnk-${Date.now()}`,
            title: cleanTitle,
            artist: resolvedArtist,
            duration: resolvedDuration,
            cover: resolvedCover,
            audioUrl: resolvedAudio,
            previewUrl: resolvedAudio,
            fullResolved,
            isYouTubeMusic: false,
          },
        ],
      });
    } catch {
      res.status(502).json({ error: 'Gagal membaca tautan musik tersebut' });
    }
  });

  // 7. Full-track Audius discovery search endpoint for Indie/Lo-Fi/Phonk full tracks
  app.get('/api/full-audio/search', async (req, res) => {
    const q = String(req.query.q || '').trim();
    const limit = Math.min(20, Math.max(1, Number(req.query.limit || 10)));
    if (!q) {
      res.json({ tracks: [] });
      return;
    }
    try {
      const r = await fetch(
        `https://discoveryprovider.audius.co/v1/tracks/search?query=${encodeURIComponent(q)}&app_name=Zynova&limit=${limit}`,
        { signal: AbortSignal.timeout(6000) }
      );
      if (!r.ok) {
        res.json({ tracks: [] });
        return;
      }
      const json = (await r.json()) as { data?: AudiusTrack[] };
      const tracks = (json.data || [])
        .filter((t) => t.is_streamable && (t.duration || 0) >= 45)
        .map((t) => ({
          id: `au-${t.id}`,
          title: t.title || 'Tanpa Judul',
          artist: t.user?.name || 'Artis',
          mood: t.genre || 'Musik',
          duration: Math.round(t.duration || 180),
          cover: t.artwork?.['480x480'] || t.artwork?.['150x150'] || '',
          audioUrl: `/api/full-audio/audius/${encodeURIComponent(t.id)}`,
        }));
      res.json({ tracks });
    } catch {
      res.json({ tracks: [] });
    }
  });

  // 8. Offline Music Downloader (multi-source fallback: SoundCloud candidates + Audius hosts + per-segment HLS retry)
  app.get('/api/offline/download', async (req, res) => {
    const rawTitle = String(req.query.title || '').trim();
    const rawArtist = String(req.query.artist || '').trim();
    const expectedDurSec = Number(req.query.duration || 0) || 0;
    const passedUrl = String(req.query.audioUrl || '').trim();

    if (!rawTitle && !passedUrl) {
      res.status(400).json({ error: 'Judul atau sumber audio wajib diisi' });
      return;
    }

    const safeFilename = `${(rawTitle || 'zynova-track').replace(/[^a-zA-Z0-9 _-]/g, '').trim() || 'zynova-track'}`;
    let sawDrm = false;

    const sendAudioBuffer = (buf: Buffer, contentType: string, ext: string) => {
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Length', String(buf.length));
      res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}.${ext}"`);
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.send(buf);
    };

    const ensureScMeta = async (scId: string): Promise<{ transcodingUrl: string; durationSec: number } | null> => {
      const cached = scTrackMetaCache.get(scId);
      if (cached) return cached;
      let clientId = await getScClientId();
      if (!clientId) return null;
      let tRes = await fetch(
        `https://api-v2.soundcloud.com/tracks/${scId}?client_id=${clientId}`,
        { signal: AbortSignal.timeout(7000) }
      );
      if (tRes.status === 401 || tRes.status === 403) {
        clientId = await getScClientId(true);
        if (!clientId) return null;
        tRes = await fetch(
          `https://api-v2.soundcloud.com/tracks/${scId}?client_id=${clientId}`,
          { signal: AbortSignal.timeout(7000) }
        );
      }
      if (!tRes.ok) return null;
      const t = (await tRes.json()) as ScTrack;
      const tc = pickBestScTranscoding(t);
      if (!tc) return null;
      const meta = { transcodingUrl: tc.url, durationSec: Math.round((t.duration || 0) / 1000) };
      scTrackMetaCache.set(scId, meta);
      return meta;
    };

    const tryDownloadScHls = async (scId: string): Promise<{ buf: Buffer; contentType: string; ext: string } | null> => {
      try {
        const meta = await ensureScMeta(scId);
        if (!meta) return null;
        let clientId = await getScClientId();
        const sep = meta.transcodingUrl.includes('?') ? '&' : '?';
        let transRes = await fetch(`${meta.transcodingUrl}${sep}client_id=${clientId}`, {
          signal: AbortSignal.timeout(7000),
        });
        if (transRes.status === 401 || transRes.status === 403) {
          clientId = await getScClientId(true);
          transRes = await fetch(`${meta.transcodingUrl}${sep}client_id=${clientId}`, {
            signal: AbortSignal.timeout(7000),
          });
        }
        if (!transRes.ok) return null;
        const transJson = (await transRes.json()) as { url?: string };
        if (!transJson.url || !isAllowedMediaHost(transJson.url)) return null;
        const m3u8Res = await fetch(transJson.url, { signal: AbortSignal.timeout(8000) });
        if (!m3u8Res.ok) return null;
        const m3u8 = await m3u8Res.text();
        if (m3u8.includes('#EXT-X-KEY:')) {
          sawDrm = true;
          return null;
        }
        const segUrls: string[] = [];
        for (const rawLine of m3u8.split('\n')) {
          const line = rawLine.trim();
          if (line.startsWith('#EXT-X-MAP:')) {
            const m = line.match(/URI="([^"]+)"/);
            if (m?.[1] && isAllowedMediaHost(m[1])) segUrls.push(m[1]);
          } else if (line && !line.startsWith('#') && /^https?:\/\//i.test(line) && isAllowedMediaHost(line)) {
            segUrls.push(line);
          }
        }
        if (segUrls.length === 0) return null;

        // Download up to 180 segments in parallel batches of 6 with per-segment retry
        const limitedUrls = segUrls.slice(0, 180);
        const chunks: Buffer[] = new Array(limitedUrls.length);
        for (let i = 0; i < limitedUrls.length; i += 6) {
          const batch = limitedUrls.slice(i, i + 6);
          await Promise.all(
            batch.map(async (segUrl, offset) => {
              chunks[i + offset] = await fetchBufferWithRetry(segUrl, 12000, 3);
            })
          );
        }
        const combined = Buffer.concat(chunks);
        if (combined.length < 4096) return null;
        return { buf: combined, contentType: 'audio/mp4', ext: 'm4a' };
      } catch {
        return null;
      }
    };

    const tryDownloadScProg = async (scId: string): Promise<{ buf: Buffer; contentType: string; ext: string } | null> => {
      try {
        const meta = await ensureScMeta(scId);
        if (!meta) return null;
        let clientId = await getScClientId();
        const sep = meta.transcodingUrl.includes('?') ? '&' : '?';
        let transRes = await fetch(`${meta.transcodingUrl}${sep}client_id=${clientId}`, {
          signal: AbortSignal.timeout(7000),
        });
        if (transRes.status === 401 || transRes.status === 403) {
          clientId = await getScClientId(true);
          transRes = await fetch(`${meta.transcodingUrl}${sep}client_id=${clientId}`, {
            signal: AbortSignal.timeout(7000),
          });
        }
        if (!transRes.ok) return null;
        const transJson = (await transRes.json()) as { url?: string };
        if (!transJson.url || !isAllowedMediaHost(transJson.url)) return null;
        const upstream = await fetch(transJson.url, { signal: AbortSignal.timeout(25000) });
        if (!upstream.ok) return null;
        const ct = (upstream.headers.get('content-type') || 'audio/mpeg').toLowerCase();
        if (ct.includes('text/html') || ct.includes('application/json')) return null;
        const ab = await upstream.arrayBuffer();
        const buf = Buffer.from(ab);
        if (buf.length < 4096) return null;
        return { buf, contentType: 'audio/mpeg', ext: 'mp3' };
      } catch {
        return null;
      }
    };

    const tryDownloadAudius = async (audId: string): Promise<{ buf: Buffer; contentType: string; ext: string } | null> => {
      const hit = await fetchAudiusStreamBuffer(audId, 25000);
      if (!hit) return null;
      return { buf: hit.buf, contentType: hit.contentType || 'audio/mpeg', ext: 'mp3' };
    };

    type AttemptTarget =
      | { kind: 'sc-hls'; id: string }
      | { kind: 'sc-prog'; id: string }
      | { kind: 'audius'; id: string };

    const attempts: AttemptTarget[] = [];
    const seenKeys = new Set<string>();
    const enqueue = (target: AttemptTarget) => {
      const key = `${target.kind}:${target.id}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        attempts.push(target);
      }
    };

    try {
      // 1. Honor already-resolved full-audio URL first
      if (passedUrl.includes('/api/full-audio/') && !passedUrl.includes('fallback')) {
        const hlsMatch = passedUrl.match(/\/api\/full-audio\/hls\/([0-9]+)\/playlist\.m3u8/);
        const progMatch = passedUrl.match(/\/api\/full-audio\/prog\/([0-9]+)/);
        const audMatch = passedUrl.match(/\/api\/full-audio\/audius\/([a-zA-Z0-9_-]+)/);
        if (hlsMatch) enqueue({ kind: 'sc-hls', id: hlsMatch[1] });
        else if (progMatch) enqueue({ kind: 'sc-prog', id: progMatch[1] });
        else if (audMatch) enqueue({ kind: 'audius', id: decodeURIComponent(audMatch[1]) });
      }

      // 2. Always resolve backup candidates when title is provided so failures/DRM fall back seamlessly
      if (rawTitle) {
        const cleanTitle = cleanQueryPart(rawTitle) || rawTitle;
        const cleanArtist = cleanQueryPart(
          rawArtist.split(/[,&]| feat\.? | ft\.? /i)[0] || rawArtist
        );
        const [scCandidates, auRes] = await Promise.all([
          resolveSoundCloudCandidates(cleanTitle, cleanArtist, expectedDurSec, 4),
          resolveFromAudius(cleanTitle, cleanArtist, expectedDurSec),
        ]);

        const scEntries: Array<{ score: number; target: AttemptTarget }> = scCandidates.map((c) => {
          const scId = String(c.track.id);
          scTrackMetaCache.set(scId, {
            transcodingUrl: c.transcoding.url,
            durationSec: Math.round((c.track.duration || 0) / 1000),
          });
          return {
            score: c.score,
            target:
              c.transcoding.format?.protocol === 'hls'
                ? { kind: 'sc-hls', id: scId }
                : { kind: 'sc-prog', id: scId },
          };
        });

        const topSc = scEntries[0];
        if (auRes && (!topSc || auRes.score > topSc.score)) {
          enqueue({ kind: 'audius', id: auRes.track.id });
          for (const e of scEntries) enqueue(e.target);
        } else {
          if (topSc) enqueue(topSc.target);
          if (auRes) enqueue({ kind: 'audius', id: auRes.track.id });
          for (const e of scEntries.slice(1)) enqueue(e.target);
        }
      }

      for (const item of attempts) {
        const result =
          item.kind === 'sc-hls'
            ? await tryDownloadScHls(item.id)
            : item.kind === 'sc-prog'
            ? await tryDownloadScProg(item.id)
            : await tryDownloadAudius(item.id);
        if (result) {
          sendAudioBuffer(result.buf, result.contentType, result.ext);
          return;
        }
      }

      // 3. Direct HTTPS non-preview fallback (reject iTunes 30s AudioPreview so offline downloads stay full-length)
      if (/^https:\/\//i.test(passedUrl) && !/AudioPreview/i.test(passedUrl)) {
        const u = new URL(passedUrl);
        const h = u.hostname.toLowerCase();
        if (
          h.endsWith('.sndcdn.com') ||
          h.endsWith('.audius.co') ||
          h.endsWith('.scdn.co') ||
          h.endsWith('.mzstatic.com')
        ) {
          const upstream = await fetch(passedUrl, { signal: AbortSignal.timeout(20000) });
          if (upstream.ok) {
            const ct = (upstream.headers.get('content-type') || 'audio/mp4').toLowerCase();
            if (!ct.includes('text/html') && !ct.includes('application/json')) {
              const ab = await upstream.arrayBuffer();
              const buf = Buffer.from(ab);
              if (buf.length >= 4096) {
                sendAudioBuffer(buf, ct, ct.includes('mpeg') ? 'mp3' : 'm4a');
                return;
              }
            }
          }
        }
      }

      if (sawDrm) {
        res.status(422).json({ error: 'Lagu ini dilindungi DRM dan tidak tersedia versi penuh gratis' });
        return;
      }
      res.status(404).json({ error: 'Audio penuh belum tersedia untuk diunduh offline' });
    } catch {
      res.status(502).json({ error: 'Gagal mengunduh lagu offline, coba lagi.' });
    }
  });

  // 9. Zynova AI endpoint powered by @google/genai Interactions API (gemini-3.5-flash-lite for fast responses)
  app.post('/api/ai/chat', async (req, res) => {
    const body = (req.body || {}) as {
      message?: string;
      history?: Array<{ role: 'user' | 'model'; text: string }>;
      appContext?: {
        currentTrack?: string;
        soundStyle?: string;
        volume?: number;
        volumeBoost?: number;
        karaokeMode?: boolean;
        libraryCount?: number;
        offlineCount?: number;
        playlistCount?: number;
      };
    };

    const userMsg = String(body.message || '').trim().slice(0, 1500);
    if (!userMsg) {
      res.status(400).json({ error: 'Pesan tidak boleh kosong.' });
      return;
    }

    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error: 'Zynova AI membutuhkan GEMINI_API_KEY di Settings > Secrets.',
      });
      return;
    }

    const ctxInfo = body.appContext || {};
    const systemInstruction = [
      'Kamu adalah "Zynova AI", asisten pintar resmi di dalam aplikasi pemutar musik Zynova.',
      'Jawab selalu dalam bahasa Indonesia yang ramah, santai, jelas, dan langsung membantu (maksimal 2-4 kalimat padat atau poin singkat).',
      'Pengetahuan fitur lengkap Zynova yang wajib kamu kuasai:',
      '1. Pemutaran Full, Crossfade & Gapless: Putar lagu penuh dari Beranda, Pencarian Online, file HP (MP3/WAV/M4A), atau playlist Spotify. Dukung Crossfade halus (0-12 detik) & Gapless Playback tanpa jeda.',
      '2. Suara Besar Power Amp & DSP: Fitur Power Amp Booster (hingga 200%), Gaya Suara (Bening HD, Bass Tebal, Keliling 8D, Konser, Pelan+Gema, Lo-Fi, Cepat, Melesat), Equalizer 5-band, Mode Karaoke, Balance Kiri-Kanan, serta Mixer Suara Alam (Hujan, Vinyl Crackle, Kafe Malam).',
      '3. Studio Lagu AI & Playlist Cerdas: Pengguna bisa bikin lagu orisinal sendiri lengkap dengan lirik, vokal nyanyi AI & audio .WAV di Studio Lagu AI! Juga ada Playlist Cerdas otomatis (Sering Diputar, Lagu Favoritku, Karya Lagu AI, Baru Diputar) & Download Offline.',
      '4. Tampilan Estetik & Produktivitas: Mode Vinyl Putar, Kaset Retro, Layar Ambien (Jam Standby), Tema Atmosfer Ruang, Lirik otomatis + Buat Kartu Lirik, Kunci Gitar, Loop A-B, Momen Tersimpan, Dynamic Island, dan Kunci PIN 4 digit.',
      `Kondisi aplikasi pengguna saat ini: Lagu diputar=${ctxInfo.currentTrack || 'belum ada'}, Gaya suara=${ctxInfo.soundStyle || 'Asli'}, Volume=${ctxInfo.volume ?? 92}%, Power Amp=${ctxInfo.volumeBoost ?? 145}%, Mode Karaoke=${ctxInfo.karaokeMode ? 'Aktif' : 'Mati'}, Total Lagu=${ctxInfo.libraryCount ?? 0}, Lagu Offline=${ctxInfo.offlineCount ?? 0}, Playlist=${ctxInfo.playlistCount ?? 0}.`,
      'Berikan 1 sampai 3 tombol aksi cepat ("actions") jika relevan dengan pertanyaan pengguna. Gunakan hanya type valid:',
      '- "set_style" dengan payload salah satu: "asli" | "bening_hd" | "bass_tebal" | "keliling" | "konser" | "pelan_gema" | "lofi"',
      '- "boost_power" (mengaktifkan Power Amp 175% + volume 100%)',
      '- "toggle_karaoke" (menyalakan/mematikan Mode Karaoke)',
      '- "open_song_studio" (membuka Studio Lagu AI)',
      '- "open_search" dengan payload kata kunci lagu/genre',
      '- "open_offline" (membuka Musik Offline)',
      '- "open_fx" (membuka tab Audio FX)',
    ].join('\n');

    const priorTurns = sanitizeChatHistory(body.history, userMsg);
    const inputPayload =
      priorTurns.length > 0
        ? [
            ...priorTurns,
            { type: 'user_input' as const, content: [{ type: 'text' as const, text: userMsg }] },
          ]
        : userMsg;

    try {
      const interaction = await withAiRetry(
        () =>
          ai.interactions.create({
            model: 'gemini-3.5-flash-lite',
            system_instruction: systemInstruction,
            input: inputPayload,
            store: false,
            generation_config: { thinking_level: 'minimal' },
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema: {
                type: 'object',
                properties: {
                  reply: {
                    type: 'string',
                    description: 'Jawaban ramah dan jelas untuk pengguna dalam Bahasa Indonesia.',
                  },
                  actions: {
                    type: 'array',
                    description: 'Daftar 0-3 tombol aksi cepat relevan di aplikasi Zynova.',
                    items: {
                      type: 'object',
                      properties: {
                        type: {
                          type: 'string',
                          enum: [
                            'set_style',
                            'boost_power',
                            'toggle_karaoke',
                            'open_song_studio',
                            'open_search',
                            'open_offline',
                            'open_fx',
                          ],
                          description: 'Tipe aksi valid di Zynova.',
                        },
                        label: {
                          type: 'string',
                          description: 'Teks singkat tombol aksi (maks 4 kata).',
                        },
                        payload: {
                          type: 'string',
                          description: 'Parameter opsional misal style id atau kata kunci pencarian.',
                        },
                      },
                      required: ['type', 'label'],
                    },
                  },
                },
                required: ['reply', 'actions'],
              },
            },
          }),
        'Zynova AI',
        [10000, 12000]
      );

      const rawText = (interaction.output_text || '').trim();
      const parsed = extractJsonObject(rawText);
      const reply =
        parsed && typeof parsed.reply === 'string' && parsed.reply.trim()
          ? parsed.reply.trim()
          : rawText || 'Siap! Ada lagi yang ingin ditanyakan tentang Zynova?';
      const actions = parsed ? sanitizeAiActions(parsed.actions) : [];

      res.json({ reply, actions });
    } catch (err: unknown) {
      const formatted = formatAiErrorResponse(err, 'Gagal menghubungi Zynova AI.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  // 10. AI Song Composer endpoint (fast musical blueprint + timed lyrics via gemini-3.5-flash-lite)
  app.post('/api/ai/compose-song', async (req, res) => {
    const body = (req.body || {}) as {
      prompt?: string;
      genre?: string;
      mood?: string;
      tempoMode?: 'pelan' | 'sedang' | 'cepat';
      durationSec?: number;
      artistName?: string;
    };

    const prompt = String(body.prompt || '').trim().slice(0, 600);
    const genre = String(body.genre || 'Lo-Fi Chill').trim().slice(0, 60);
    const mood = String(body.mood || 'Estetik').trim().slice(0, 60);
    const tempoMode =
      body.tempoMode === 'pelan' || body.tempoMode === 'cepat' ? body.tempoMode : 'sedang';
    const durationSec = Math.min(90, Math.max(30, Number(body.durationSec || 45)));
    const artistName = String(body.artistName || 'Zynova Studio').trim().slice(0, 40);

    if (!prompt) {
      res.status(400).json({ error: 'Deskripsikan ide atau tema lagu yang ingin dibuat.' });
      return;
    }

    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error: 'Pembuat Lagu AI membutuhkan GEMINI_API_KEY di Settings > Secrets.',
      });
      return;
    }

    const bpmHint =
      tempoMode === 'pelan' ? '74-92 BPM' : tempoMode === 'cepat' ? '124-146 BPM' : '98-118 BPM';

    const systemInstruction = [
      'Kamu adalah komposer musik profesional & penulis lirik untuk studio musik Zynova AI.',
      'Buat rancangan komposisi lagu orisinal yang harmonis, enak didengar, dan lirik puitis yang pas ketukan.',
      `Target durasi lagu adalah ${durationSec} detik. Gunakan ${bpmHint} sesuai genre "${genre}" dan mood "${mood}".`,
      `Nama artis default adalah "${artistName}" kecuali pengguna menyebut nama artis lain.`,
      'Aturan ketat format output:',
      '- rootHz: frekuensi nada dasar angka antara 130 dan 330 Hz (misal 220, 261.63, 196, 174.61).',
      '- scaleSemis: array 5 sampai 7 angka interval semitone tangga nada (misal [0,3,5,7,10] atau [0,2,4,7,9,12]).',
      '- chordRoots: array 4 angka offset semitone progresi akor (misal [0,-4,-2,-5] atau [0,5,7,3]).',
      '- drumStyle: pilih satu dari "pop" | "lofi" | "phonk" | "acoustic" | "synth".',
      '- leadTimbre: pilih satu dari "piano" | "synth" | "guitar" | "bell".',
      '- c1 & c2: WAJIB dua kode warna hex 6 digit berawalan # (contoh "#1E293B" dan "#10B981"), BUKAN nama akor.',
      `- lyrics: 8 sampai 10 baris lirik tersinkron dengan timestamp "t" merata dari 2 hingga ${durationSec - 5} detik, berbahasa sesuai prompt pengguna.`,
    ].join('\n');

    try {
      const interaction = await withAiRetry(
        () =>
          ai.interactions.create({
            model: 'gemini-3.5-flash-lite',
            system_instruction: systemInstruction,
            input: `Ide lagu: "${prompt}". Genre: ${genre}. Mood: ${mood}. Tempo: ${tempoMode}. Durasi: ${durationSec} detik.`,
            store: false,
            generation_config: { thinking_level: 'minimal' },
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema: {
                type: 'object',
                properties: {
                  title: { type: 'string', description: 'Judul lagu singkat dan puitis.' },
                  artist: { type: 'string', description: 'Nama artis atau pencipta.' },
                  mood: { type: 'string', description: 'Suasana lagu singkat.' },
                  bpm: { type: 'number', description: 'Tempo BPM antara 68 dan 165.' },
                  rootHz: { type: 'number', description: 'Frekuensi nada dasar Hz antara 130 dan 330.' },
                  scaleSemis: {
                    type: 'array',
                    items: { type: 'number' },
                    description: '5-7 angka interval semitone tangga nada.',
                  },
                  chordRoots: {
                    type: 'array',
                    items: { type: 'number' },
                    description: '4 angka offset semitone progresi akor.',
                  },
                  drumStyle: {
                    type: 'string',
                    enum: ['pop', 'lofi', 'phonk', 'acoustic', 'synth'],
                    description: 'Gaya pola drum.',
                  },
                  leadTimbre: {
                    type: 'string',
                    enum: ['piano', 'synth', 'guitar', 'bell'],
                    description: 'Karakter instrumen melodi utama.',
                  },
                  c1: {
                    type: 'string',
                    description: 'Warna gradien sampul 1 dalam format hex #RRGGBB, misal #1E293B.',
                  },
                  c2: {
                    type: 'string',
                    description: 'Warna gradien sampul 2 dalam format hex #RRGGBB, misal #10B981.',
                  },
                  lyrics: {
                    type: 'array',
                    description: '8-10 baris lirik dengan waktu mulai dalam detik.',
                    items: {
                      type: 'object',
                      properties: {
                        t: { type: 'number', description: 'Waktu mulai baris dalam detik.' },
                        text: { type: 'string', description: 'Isi baris lirik.' },
                      },
                      required: ['t', 'text'],
                    },
                  },
                },
                required: [
                  'title',
                  'artist',
                  'mood',
                  'bpm',
                  'rootHz',
                  'scaleSemis',
                  'chordRoots',
                  'drumStyle',
                  'leadTimbre',
                  'c1',
                  'c2',
                  'lyrics',
                ],
              },
            },
          }),
        'Composer AI',
        [10000, 12000]
      );

      const raw = (interaction.output_text || '').trim();
      const parsed = extractJsonObject(raw);
      if (!parsed) {
        res.status(502).json({ error: 'Respons komposisi AI tidak valid. Coba ulangi lagi.' });
        return;
      }

      const VALID_DRUMS = new Set(['pop', 'lofi', 'phonk', 'acoustic', 'synth']);
      const VALID_TIMBRES = new Set(['piano', 'synth', 'guitar', 'bell']);
      const genreDefaultColors: Record<string, [string, string]> = {
        lofi: ['#1e293b', '#475569'],
        synth: ['#3b0764', '#06b6d4'],
        phonk: ['#1f2937', '#ef4444'],
        acoustic: ['#422006', '#d97706'],
        pop: ['#0f766e', '#1ed760'],
      };
      const rawDrum = String(parsed.drumStyle || 'pop').toLowerCase();
      const drumStyle = VALID_DRUMS.has(rawDrum) ? rawDrum : 'pop';
      const fallbackColors = genreDefaultColors[drumStyle] || ['#0f766e', '#1ed760'];

      const rawTimbre = String(parsed.leadTimbre || 'piano').toLowerCase();
      const leadTimbre = VALID_TIMBRES.has(rawTimbre) ? rawTimbre : 'piano';

      const c1Candidate = String(parsed.c1 || '').trim();
      const c2Candidate = String(parsed.c2 || '').trim();
      const c1 = HEX_COLOR_RE.test(c1Candidate) ? c1Candidate : fallbackColors[0];
      const c2 = HEX_COLOR_RE.test(c2Candidate) ? c2Candidate : fallbackColors[1];

      const bpmVal = Math.max(68, Math.min(165, Math.round(Number(parsed.bpm) || 108)));
      const rootHzVal = Math.max(130, Math.min(330, Number(parsed.rootHz) || 220));
      const scaleSemis = Array.isArray(parsed.scaleSemis)
        ? parsed.scaleSemis.map((n) => Number(n)).filter((n) => Number.isFinite(n)).slice(0, 8)
        : [];
      const chordRoots = Array.isArray(parsed.chordRoots)
        ? parsed.chordRoots.map((n) => Number(n)).filter((n) => Number.isFinite(n)).slice(0, 4)
        : [];
      const lyrics = Array.isArray(parsed.lyrics)
        ? parsed.lyrics
            .map((l) => {
              if (!l || typeof l !== 'object') return null;
              const text = String((l as { text?: unknown }).text || '').trim().slice(0, 160);
              const t = Math.max(0, Math.min(durationSec - 2, Number((l as { t?: unknown }).t) || 0));
              return text ? { t: Math.round(t * 10) / 10, text } : null;
            })
            .filter((x): x is { t: number; text: string } => Boolean(x))
            .sort((a, b) => a.t - b.t)
        : [];

      res.json({
        title: String(parsed.title || 'Melodi Zynova').trim().slice(0, 80) || 'Melodi Zynova',
        artist: String(parsed.artist || artistName).trim().slice(0, 60) || artistName,
        mood: String(parsed.mood || mood).trim().slice(0, 40) || mood,
        bpm: bpmVal,
        rootHz: rootHzVal,
        scaleSemis: scaleSemis.length >= 4 ? scaleSemis : [0, 3, 5, 7, 10],
        chordRoots: chordRoots.length >= 4 ? chordRoots : [0, -4, -2, -5],
        drumStyle,
        leadTimbre,
        c1,
        c2,
        lyrics,
      });
    } catch (err: unknown) {
      const formatted = formatAiErrorResponse(err, 'Gagal membuat komposisi lagu AI.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  // 11. AI Singing/Vocal TTS endpoint via dedicated v1beta audioAi client (gemini-3.8-flash-tts / lite)
  app.post('/api/ai/vocal-tts', async (req, res) => {
    const body = (req.body || {}) as {
      lyrics?: Array<{ t?: number; text?: string }>;
      voice?: string;
      genre?: string;
      mood?: string;
      tempoMode?: 'pelan' | 'sedang' | 'cepat';
    };

    const rawLines = Array.isArray(body.lyrics)
      ? body.lyrics
          .map((l, idx) => ({
            idx,
            t: Math.max(0, Number(l?.t) || 0),
            text: String(l?.text || '').trim().slice(0, 180),
          }))
          .filter((l) => l.text.length > 0)
      : [];

    if (rawLines.length === 0) {
      res.status(400).json({ error: 'Lirik lagu kosong untuk direkam vokal.' });
      return;
    }

    const audioAi = getGeminiAudioClient();
    if (!audioAi) {
      res.status(503).json({
        error: 'Vokal AI membutuhkan GEMINI_API_KEY di Settings > Secrets.',
      });
      return;
    }

    const VALID_VOICES = new Set(['Kore', 'Puck', 'Zephyr', 'Charon', 'Fenrir']);
    const voice = VALID_VOICES.has(String(body.voice || '')) ? String(body.voice) : 'Kore';
    const genre = String(body.genre || 'Pop Indo').trim().slice(0, 60);
    const mood = String(body.mood || 'Hangat').trim().slice(0, 60);
    const tempoMode =
      body.tempoMode === 'pelan' || body.tempoMode === 'cepat' ? body.tempoMode : 'sedang';

    const pacingHint =
      tempoMode === 'pelan'
        ? 'slow, gentle, dreamy rhythm with soft pauses between lines'
        : tempoMode === 'cepat'
        ? 'upbeat, energetic, rhythmic vocal flow with crisp phrasing'
        : 'steady, melodic mid-tempo pop flow with smooth musical phrasing';

    const stylePrompt =
      `Expressive melodic ${genre} singer performing vocals in Indonesian (${mood}). ` +
      `Use a lyrical, musical singing cadence with ${pacingHint}, warm emotion, clear pronunciation, and brief musical breaths between phrases.`;

    // Group lyrics into 2 balanced musical sections (Verse & Chorus) so vocals align across song duration
    const chunks: Array<{ lineIndices: number[]; startT: number; text: string; sectionLabel: string }> = [];
    if (rawLines.length >= 4) {
      const splitAt = Math.ceil(rawLines.length / 2);
      const partA = rawLines.slice(0, splitAt);
      const partB = rawLines.slice(splitAt);
      chunks.push({
        lineIndices: partA.map((l) => l.idx),
        startT: partA[0].t,
        text: partA.map((l) => l.text).join(' ... <breath> '),
        sectionLabel: 'verse',
      });
      chunks.push({
        lineIndices: partB.map((l) => l.idx),
        startT: partB[0].t,
        text: partB.map((l) => l.text).join(' ... <breath> '),
        sectionLabel: 'chorus',
      });
    } else {
      chunks.push({
        lineIndices: rawLines.map((l) => l.idx),
        startT: rawLines[0].t,
        text: rawLines.map((l) => l.text).join(' ... <breath> '),
        sectionLabel: 'main',
      });
    }

    const synthesizeChunk = async (chunk: (typeof chunks)[number]) => {
      const sectionStyle =
        chunk.sectionLabel === 'chorus'
          ? `${stylePrompt} Lift your energy and emotional projection slightly for the chorus.`
          : stylePrompt;

      const models = [
        { name: 'gemini-3.8-flash-tts', timeoutMs: 22000 },
        { name: 'gemini-3.8-flash-lite-tts', timeoutMs: 20000 },
      ] as const;
      let lastErr: unknown = null;

      for (const { name: model, timeoutMs } of models) {
        try {
          const cleanText =
            model === 'gemini-3.8-flash-lite-tts'
              ? chunk.text.replace(/<breath>/g, '')
              : chunk.text;

          const interaction = await withAiTimeout(
            audioAi.interactions.create({
              model,
              input: [
                {
                  type: 'text',
                  text: cleanText,
                  annotations: [
                    {
                      type: 'speech_metadata',
                      style: sectionStyle,
                    },
                  ],
                },
              ],
              response_format: { type: 'audio' },
              generation_config: {
                speech_config: [
                  {
                    language: 'id-ID',
                    voice,
                  },
                ],
              },
              store: false,
            }),
            timeoutMs,
            'Vokal AI timeout'
          );

          const base64Data = interaction.output_audio?.data;
          if (base64Data) {
            return {
              lineIndices: chunk.lineIndices,
              startT: chunk.startT,
              audioBase64: base64Data,
              mimeType: interaction.output_audio?.mime_type || 'audio/wav',
              model,
            };
          }
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr instanceof Error ? lastErr : new Error('Model vokal AI tidak mengembalikan audio.');
    };

    try {
      const sections = await Promise.all(chunks.map((c) => synthesizeChunk(c)));
      res.json({
        voice,
        sections,
      });
    } catch (err: unknown) {
      const formatted = formatAiErrorResponse(err, 'Gagal merekam vokal AI.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  // Ensure API middleware errors (e.g., malformed JSON) always return JSON with CORS headers
  app.use('/api', (err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status =
      typeof err === 'object' && err !== null && 'status' in err
        ? Number((err as { status?: unknown }).status) || 400
        : 500;
    const message = err instanceof Error ? err.message : 'Terjadi kesalahan pada server API.';
    if (!res.headersSent) {
      res.status(status).json({ error: message });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer } = await import('vite');
    const vite = await createServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  // Match Cloud Run reverse-proxy keep-alive so sockets are not reset mid-request
  httpServer.keepAliveTimeout = 65000;
  httpServer.headersTimeout = 66000;

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Zynova server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
