import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPlaylistExportPayload,
  computePlaylistSummary,
  formatTotalDuration,
  getBatchDownloadQueue,
  parsePlaylistImportPayload,
  sanitizeFilename,
} from './playlistTools';
import { Playlist, Track } from '../types';

function makeTrack(overrides: Partial<Track> & { id: string; title: string }): Track {
  return {
    artist: 'Artis Demo',
    mood: 'Santai',
    duration: 180,
    c1: '#1ed760',
    c2: '#141416',
    shape: 'wave',
    cover: '',
    tag: 'akrab',
    synth: { bpm: 120, root: 261.63, scale: [261.63, 329.63, 392.0], wave: 'sine' },
    lyrics: [],
    ...overrides,
  };
}

test('sanitizeFilename normalizes symbols, accents, and spaces', () => {
  assert.equal(sanitizeFilename('Lagu Malam — Café #1!'), 'lagu-malam-cafe-1');
  assert.equal(sanitizeFilename('   ***   ', 'fallback'), 'fallback');
});

test('formatTotalDuration formats seconds, minutes, and hours in Indonesian', () => {
  assert.equal(formatTotalDuration(42), '42 dtk');
  assert.equal(formatTotalDuration(600), '10 mnt');
  assert.equal(formatTotalDuration(3600), '1 jam');
  assert.equal(formatTotalDuration(4500), '1 jam 15 mnt');
});

test('computePlaylistSummary counts tracks, unique artists, duration, and overflow', () => {
  const tracks: Track[] = [
    makeTrack({ id: 't1', title: 'Satu', artist: 'A', duration: 200 }),
    makeTrack({ id: 't2', title: 'Dua', artist: 'B', duration: 180 }),
    makeTrack({ id: 't3', title: 'Tiga', artist: 'A', duration: 220 }),
    makeTrack({ id: 't4', title: 'Empat', artist: 'C', duration: 150 }),
  ];
  const summary = computePlaylistSummary({ name: 'Malam Santai', author: 'Oleh Alfan' }, tracks, 2);
  assert.equal(summary.name, 'Malam Santai');
  assert.equal(summary.author, 'Alfan');
  assert.equal(summary.trackCount, 4);
  assert.equal(summary.uniqueArtistCount, 3);
  assert.equal(summary.totalDurationSec, 750);
  assert.equal(summary.totalDurationLabel, '13 mnt');
  assert.equal(summary.topArtists[0], 'A');
  assert.equal(summary.previewTracks.length, 2);
  assert.equal(summary.extraCount, 2);
});

test('buildPlaylistExportPayload strips ephemeral blob URLs and deduplicates tracks', () => {
  const pl: Playlist = {
    id: 'pl-1',
    name: 'Roadtrip',
    author: 'Tester',
    pinned: true,
    cover: 'blob:http://localhost/cover-1',
    trackIds: ['t1', 't1', 't2'],
  };
  const tracks: Track[] = [
    makeTrack({
      id: 't1',
      title: 'Intro',
      audioUrl: 'blob:http://localhost/audio-1',
    }),
    makeTrack({
      id: 't1',
      title: 'Intro Duplicate',
    }),
    makeTrack({
      id: 't2',
      title: 'Highway',
      audioUrl: 'https://example.com/highway.mp3',
    }),
  ];

  const payload = buildPlaylistExportPayload(pl, tracks, '2026-12-29T00:00:00.000Z');
  assert.equal(payload.type, 'zynova-playlist');
  assert.equal(payload.playlist.cover, undefined);
  assert.deepEqual(payload.playlist.trackIds, ['t1', 't2']);
  assert.equal(payload.tracks.length, 2);
  assert.equal(payload.tracks[0].audioUrl, undefined);
  assert.equal(payload.tracks[1].audioUrl, 'https://example.com/highway.mp3');

  const parsed = parsePlaylistImportPayload(payload);
  assert.ok(parsed);
  assert.equal(parsed.playlist.name, 'Roadtrip');
  assert.deepEqual(parsed.playlist.trackIds, ['t1', 't2']);
  assert.equal(parsed.tracks.length, 2);
});

test('parsePlaylistImportPayload rejects invalid or full-backup payloads', () => {
  assert.equal(parsePlaylistImportPayload({ app: 'Zynova', tracks: [] }), null);
  assert.equal(parsePlaylistImportPayload(null), null);
  assert.equal(
    parsePlaylistImportPayload({ type: 'zynova-playlist', playlist: { name: '   ' }, tracks: [] }),
    null
  );
});

test('getBatchDownloadQueue skips already offline and duplicate tracks', () => {
  const tracks: Track[] = [
    makeTrack({ id: 't1', title: 'Satu' }),
    makeTrack({ id: 't2', title: 'Dua' }),
    makeTrack({ id: 't2', title: 'Dua Duplikat' }),
    makeTrack({ id: 't3', title: 'Tiga' }),
  ];
  const queue = getBatchDownloadQueue(tracks, new Set(['t2']));
  assert.deepEqual(
    queue.map((t) => t.id),
    ['t1', 't3']
  );
});
