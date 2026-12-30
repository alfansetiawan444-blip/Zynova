const AUDIUS_HOSTS = [
  'https://discoveryprovider.audius.co',
  'https://api.audius.co',
];

const AUDIUS_APP_NAME = 'Zynova';

export interface AudiusRawTrack {
  id?: string | number;
  title?: string;
  duration?: number;
  is_streamable?: boolean;
  is_delete?: boolean;
  is_available?: boolean;
  is_unlisted?: boolean;
  artwork?: {
    '150x150'?: string;
    '480x480'?: string;
    '1000x1000'?: string;
  } | null;
  stream?: {
    url?: string;
    mirrors?: string[];
  } | null;
  user?: {
    name?: string;
    handle?: string;
  } | null;
}

export interface AudiusResolvedTrack {
  id: string;
  streamUrl: string;
  candidateUrls: string[];
  duration: number;
  source: 'audius';
  isHls: false;
  cover?: string;
}

export function cleanTrackLookupPart(raw: string): string {
  return String(raw || '')
    .replace(
      /\s*\((?:official|music video|lyric|lyrics|audio|mv|visualizer|video|lirik|feat\.?|ft\.?|with|prod\.?|remix|version|ver\.?|remaster(?:ed)?|live|acoustic|sped up|slowed)[^)]*\)/gi,
      ''
    )
    .replace(/\s*\[[^\]]*\]/g, '')
    .replace(/\s*-\s*(?:single|remaster(?:ed)?|radio edit|live|acoustic|official).*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function cleanArtistLookupPart(raw: string): string {
  return cleanTrackLookupPart(String(raw || '').split(/[,&]| feat\.? | ft\.? /i)[0] || '');
}

export function isPreviewOnlyAudioUrl(url?: string): boolean {
  if (!url) return false;
  return /audio-ssl\.itunes\.apple\.com\/.*AudioPreview/i.test(url);
}

function normalizeMatchText(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(s: string): string[] {
  return normalizeMatchText(s)
    .split(' ')
    .filter((w) => w.length >= 2);
}

export function scoreAudiusCandidate(
  track: AudiusRawTrack,
  cleanTitle: string,
  cleanArtist: string,
  expectedDurSec = 0
): number {
  if (!track || track.id === undefined || track.id === null || track.id === '') return -1;
  if (track.is_delete || track.is_streamable === false || track.is_available === false) return -1;
  const dur = Number(track.duration) || 0;
  // Reject clips/previews under 45 seconds so songs never stop at ~30s
  if (dur < 45) return -1;

  const candTitle = normalizeMatchText(track.title || '');
  const candArtist = normalizeMatchText(
    `${track.user?.name || ''} ${track.user?.handle || ''}`
  );
  const combined = `${candTitle} ${candArtist}`;
  if (!candTitle) return -1;

  const normTitle = normalizeMatchText(cleanTitle);
  const normArtist = normalizeMatchText(cleanArtist);

  // Penalize obvious unwanted versions unless user searched for them
  const queryCombined = `${normTitle} ${normArtist}`;
  const isDjOrRemixQuery = /\b(dj|remix|rmx|jedag|jedug|breakbeat|koplo|bootleg|flip)\b/.test(
    queryCombined
  );
  const unwanted = ['cover', 'karaoke', 'instrumental', 'nightcore', '8d', 'sped up', 'slowed', 'reverb', 'remix'];
  let penalty = 0;
  for (const kw of unwanted) {
    if (kw === 'remix' && isDjOrRemixQuery) continue;
    if (candTitle.includes(kw) && !normTitle.includes(kw) && !normArtist.includes(kw)) {
      penalty += 22;
    }
  }

  let score = 0;
  if (normTitle && candTitle.includes(normTitle)) {
    score += 45;
  } else {
    const titleTokens = tokenize(cleanTitle).filter((w) => !(isDjOrRemixQuery && w === 'dj'));
    if (titleTokens.length === 0) return -1;
    const hitCount = titleTokens.filter((w) => combined.includes(w)).length;
    const ratio = hitCount / titleTokens.length;
    const minRatio = isDjOrRemixQuery && titleTokens.length >= 3 ? 0.5 : 0.6;
    if (ratio < minRatio) return -1;
    score += Math.round(ratio * 40);
  }

  if (normArtist) {
    const artistTokens = tokenize(cleanArtist);
    if (combined.includes(normArtist)) {
      score += 32;
    } else if (artistTokens.length > 0) {
      const hitArtist = artistTokens.filter((w) => combined.includes(w)).length;
      score += Math.round((hitArtist / artistTokens.length) * 24);
    }
  } else {
    score += 10;
  }

  // Prefer durations close to the known full song length
  if (expectedDurSec > 45) {
    const diff = Math.abs(dur - expectedDurSec);
    if (diff <= 6) score += 28;
    else if (diff <= 20) score += 20;
    else if (diff <= 45) score += 10;
    else if (diff > 180) score -= 25;
  } else if (dur >= 90 && dur <= 420) {
    score += 12;
  }

  return score - penalty;
}

export function getAudiusStreamCandidates(trackId: string, directStreamUrl?: string): string[] {
  const safeId = encodeURIComponent(trackId);
  const urls: string[] = [];
  for (const host of AUDIUS_HOSTS) {
    urls.push(`${host}/v1/tracks/${safeId}/stream?app_name=${AUDIUS_APP_NAME}`);
  }
  if (directStreamUrl && /^https?:\/\//i.test(directStreamUrl)) {
    urls.push(directStreamUrl);
  }
  return Array.from(new Set(urls));
}

export function pickBestAudiusTrack(
  items: AudiusRawTrack[],
  cleanTitle: string,
  cleanArtist: string,
  expectedDurSec = 0
): AudiusResolvedTrack | null {
  let best: { track: AudiusRawTrack; score: number } | null = null;
  for (const item of items) {
    const score = scoreAudiusCandidate(item, cleanTitle, cleanArtist, expectedDurSec);
    if (score >= 42 && (!best || score > best.score)) {
      best = { track: item, score };
    }
  }
  if (!best || best.track.id === undefined) return null;
  const id = String(best.track.id);
  const candidateUrls = getAudiusStreamCandidates(id, best.track.stream?.url);
  return {
    id,
    streamUrl: candidateUrls[0],
    candidateUrls,
    duration: Math.max(45, Math.round(Number(best.track.duration) || expectedDurSec || 180)),
    source: 'audius',
    isHls: false,
    cover: best.track.artwork?.['480x480'] || best.track.artwork?.['1000x1000'] || best.track.artwork?.['150x150'],
  };
}

function withTimeout(ms: number): AbortSignal | undefined {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  return undefined;
}

export async function resolveFullAudioFromAudius(
  title: string,
  artist: string,
  expectedDurSec = 0,
  excludeUrls?: Set<string>
): Promise<AudiusResolvedTrack | null> {
  const cleanTitle = cleanTrackLookupPart(title) || title.trim();
  const cleanArtist = cleanArtistLookupPart(artist);
  if (!cleanTitle) return null;

  const strippedDjTitle = cleanTitle
    .replace(/^dj\s*[-–:]?\s*/i, '')
    .replace(/\b(?:full bass|viral tiktok|terbaru\s*\d*|remix|slowed|jedag jedug)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  const queries = Array.from(
    new Set(
      [
        [cleanTitle, cleanArtist].filter(Boolean).join(' '),
        cleanTitle,
        strippedDjTitle && strippedDjTitle !== cleanTitle ? strippedDjTitle : '',
      ].filter(Boolean)
    )
  );

  for (const query of queries) {
    for (const host of AUDIUS_HOSTS) {
      try {
        const searchUrl = `${host}/v1/tracks/search?query=${encodeURIComponent(
          query
        )}&app_name=${AUDIUS_APP_NAME}&limit=18`;
        const res = await fetch(searchUrl, { signal: withTimeout(7000) });
        if (!res.ok) continue;
        const json = (await res.json()) as { data?: AudiusRawTrack[] };
        const items = Array.isArray(json.data) ? json.data : [];
        if (items.length === 0) continue;

        const filtered = excludeUrls?.size
          ? items.filter((item) => {
              if (item.id === undefined) return false;
              const urls = getAudiusStreamCandidates(String(item.id), item.stream?.url);
              return !urls.every((u) => excludeUrls.has(u));
            })
          : items;

        const picked = pickBestAudiusTrack(
          filtered,
          cleanTitle,
          cleanArtist,
          expectedDurSec > 40 ? expectedDurSec : 0
        );
        if (picked) {
          const usableUrl = excludeUrls?.size
            ? picked.candidateUrls.find((u) => !excludeUrls.has(u)) || picked.streamUrl
            : picked.streamUrl;
          return {
            ...picked,
            streamUrl: usableUrl,
          };
        }
      } catch {
        // try next host / query
      }
    }
  }

  return null;
}
