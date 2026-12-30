import { Playlist, Track } from '../types';

export interface PlaylistExportPayload {
  app: 'Zynova';
  type: 'zynova-playlist';
  version: 1;
  exportedAt: string;
  playlist: {
    id: string;
    name: string;
    author?: string;
    subtitle?: string;
    cover?: string;
    spotifyUrl?: string;
    spotifyType?: Playlist['spotifyType'];
    trackIds: string[];
  };
  tracks: Track[];
}

export interface PlaylistSummary {
  name: string;
  author: string;
  trackCount: number;
  uniqueArtistCount: number;
  totalDurationSec: number;
  totalDurationLabel: string;
  topArtists: string[];
  previewTracks: Track[];
  extraCount: number;
}

export function sanitizeFilename(name: string, fallback = 'playlist'): string {
  const cleaned = (name || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return cleaned || fallback;
}

export function formatTotalDuration(totalSeconds: number): string {
  const sec = Math.max(0, Math.round(totalSeconds || 0));
  if (sec < 60) return `${sec} dtk`;
  const totalMinutes = Math.round(sec / 60);
  if (totalMinutes < 60) return `${totalMinutes} mnt`;
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return mins > 0 ? `${hours} jam ${mins} mnt` : `${hours} jam`;
}

export function computePlaylistSummary(
  playlist: Pick<Playlist, 'name' | 'author'>,
  tracks: Track[],
  previewLimit = 6
): PlaylistSummary {
  const artistCounts = new Map<string, number>();
  let totalDurationSec = 0;

  for (const t of tracks) {
    totalDurationSec += Math.max(0, Number(t.duration) || 0);
    const artist = (t.artist || '').trim();
    if (artist) {
      artistCounts.set(artist, (artistCounts.get(artist) || 0) + 1);
    }
  }

  const topArtists = Array.from(artistCounts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([artist]) => artist);

  const previewTracks = tracks.slice(0, Math.max(0, previewLimit));
  const extraCount = Math.max(0, tracks.length - previewTracks.length);

  const rawAuthor = (playlist.author || '').trim().replace(/^oleh\s+/i, '').trim();

  return {
    name: playlist.name.trim() || 'Playlist Tanpa Nama',
    author: rawAuthor || 'Zynova Studio',
    trackCount: tracks.length,
    uniqueArtistCount: artistCounts.size,
    totalDurationSec,
    totalDurationLabel: formatTotalDuration(totalDurationSec),
    topArtists,
    previewTracks,
    extraCount,
  };
}

export function buildPlaylistExportPayload(
  playlist: Playlist,
  tracks: Track[],
  exportedAt = new Date().toISOString()
): PlaylistExportPayload {
  const seen = new Set<string>();
  const cleanTracks: Track[] = [];
  for (const t of tracks) {
    if (!t || !t.id || seen.has(t.id)) continue;
    seen.add(t.id);
    cleanTracks.push({
      ...t,
      audioUrl: t.audioUrl && t.audioUrl.startsWith('blob:') ? undefined : t.audioUrl,
      videoUrl: t.videoUrl && t.videoUrl.startsWith('blob:') ? undefined : t.videoUrl,
    });
  }

  return {
    app: 'Zynova',
    type: 'zynova-playlist',
    version: 1,
    exportedAt,
    playlist: {
      id: playlist.id,
      name: playlist.name,
      ...(playlist.author ? { author: playlist.author } : {}),
      ...(playlist.subtitle ? { subtitle: playlist.subtitle } : {}),
      ...(playlist.cover && !playlist.cover.startsWith('blob:') ? { cover: playlist.cover } : {}),
      ...(playlist.spotifyUrl ? { spotifyUrl: playlist.spotifyUrl } : {}),
      ...(playlist.spotifyType ? { spotifyType: playlist.spotifyType } : {}),
      trackIds: cleanTracks.map((t) => t.id),
    },
    tracks: cleanTracks,
  };
}

export function parsePlaylistImportPayload(
  raw: unknown
): { playlist: Playlist; tracks: Track[] } | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<PlaylistExportPayload>;
  if (obj.type !== 'zynova-playlist' || !obj.playlist || !Array.isArray(obj.tracks)) {
    return null;
  }
  const name = typeof obj.playlist.name === 'string' ? obj.playlist.name.trim() : '';
  if (!name) return null;

  const validTracks = obj.tracks.filter(
    (t): t is Track => Boolean(t && typeof t.id === 'string' && typeof t.title === 'string')
  );
  const trackIds = validTracks.map((t) => t.id);

  const importedPlaylist: Playlist = {
    id: `pl-import-${Date.now()}`,
    name,
    pinned: false,
    countDisplay: trackIds.length,
    trackIds,
    ...(obj.playlist.author ? { author: obj.playlist.author } : {}),
    ...(obj.playlist.subtitle ? { subtitle: obj.playlist.subtitle } : {}),
    ...(obj.playlist.cover ? { cover: obj.playlist.cover } : {}),
    ...(obj.playlist.spotifyUrl ? { spotifyUrl: obj.playlist.spotifyUrl } : {}),
    ...(obj.playlist.spotifyType ? { spotifyType: obj.playlist.spotifyType } : {}),
  };

  return { playlist: importedPlaylist, tracks: validTracks };
}

export function getBatchDownloadQueue(
  playlistTracks: Track[],
  offlineIds: ReadonlySet<string>
): Track[] {
  const seen = new Set<string>();
  const queue: Track[] = [];
  for (const track of playlistTracks) {
    if (!track || !track.id) continue;
    if (seen.has(track.id) || offlineIds.has(track.id)) continue;
    seen.add(track.id);
    queue.push(track);
  }
  return queue;
}
