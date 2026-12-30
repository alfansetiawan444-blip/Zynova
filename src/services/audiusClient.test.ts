import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cleanArtistLookupPart,
  cleanTrackLookupPart,
  getAudiusStreamCandidates,
  isPreviewOnlyAudioUrl,
  pickBestAudiusTrack,
  scoreAudiusCandidate,
} from './audiusClient';
import { isFullAudioUrl } from './apiConfig';

test('cleanTrackLookupPart strips official video and feat annotations', () => {
  assert.equal(cleanTrackLookupPart('Komang (Official Music Video)'), 'Komang');
  assert.equal(
    cleanTrackLookupPart('Hati-Hati di Jalan [Lyrics Video] (feat. Someone)'),
    'Hati-Hati di Jalan'
  );
  assert.equal(cleanArtistLookupPart('Tulus feat. Yura Yunita'), 'Tulus');
  assert.equal(cleanArtistLookupPart('Raim Laode, Budi'), 'Raim Laode');
});

test('isPreviewOnlyAudioUrl distinguishes iTunes 30s previews from full streams', () => {
  assert.equal(
    isPreviewOnlyAudioUrl(
      'https://audio-ssl.itunes.apple.com/itunes-assets/AudioPreview211/v4/49/a4/63/mzaf_123.plus.aac.p.m4a'
    ),
    true
  );
  assert.equal(
    isPreviewOnlyAudioUrl('https://discoveryprovider.audius.co/v1/tracks/31m60yB/stream?app_name=Zynova'),
    false
  );
  assert.equal(isPreviewOnlyAudioUrl('/api/full-audio/hls/123/playlist.m3u8'), false);
});

test('isFullAudioUrl recognizes blob, backend full audio, and Audius streams', () => {
  assert.equal(isFullAudioUrl('blob:https://localhost/abc-123'), true);
  assert.equal(isFullAudioUrl('/api/full-audio/hls/1446394558/playlist.m3u8'), true);
  assert.equal(
    isFullAudioUrl('https://discoveryprovider.audius.co/v1/tracks/31m60yB/stream?app_name=Zynova'),
    true
  );
  assert.equal(
    isFullAudioUrl(
      'https://audio-ssl.itunes.apple.com/itunes-assets/AudioPreview211/v4/49/a4/63/mzaf_123.plus.aac.p.m4a'
    ),
    false
  );
});

test('scoreAudiusCandidate rejects short previews under 45 seconds and unavailable tracks', () => {
  assert.equal(
    scoreAudiusCandidate(
      { id: 'short1', title: 'Komang', duration: 30, is_streamable: true, user: { name: 'Raim Laode' } },
      'Komang',
      'Raim Laode',
      223
    ),
    -1
  );
  assert.equal(
    scoreAudiusCandidate(
      { id: 'off1', title: 'Komang', duration: 222, is_streamable: false, user: { name: 'Raim Laode' } },
      'Komang',
      'Raim Laode',
      223
    ),
    -1
  );
});

test('pickBestAudiusTrack prefers matching full-length original over slowed/remix/cover', () => {
  const picked = pickBestAudiusTrack(
    [
      {
        id: 'remix1',
        title: 'Komang (Slowed + Reverb Remix)',
        duration: 280,
        is_streamable: true,
        user: { name: 'DJ Random' },
      },
      {
        id: 'orig1',
        title: 'Komang - Raim Laode',
        duration: 222,
        is_streamable: true,
        user: { name: 'Arif Project', handle: 'rifprojectgw' },
      },
    ],
    'Komang',
    'Raim Laode',
    223
  );
  assert.ok(picked);
  assert.equal(picked.id, 'orig1');
  assert.equal(picked.duration, 222);
  assert.equal(picked.source, 'audius');
  assert.equal(picked.isHls, false);
  assert.ok(picked.candidateUrls.length >= 2);
});

test('getAudiusStreamCandidates deduplicates hosts and appends direct stream URL', () => {
  const urls = getAudiusStreamCandidates('31m60yB', 'https://v.monophonic.digital/tracks/cidstream/abc');
  assert.equal(urls[0], 'https://discoveryprovider.audius.co/v1/tracks/31m60yB/stream?app_name=Zynova');
  assert.equal(urls[1], 'https://api.audius.co/v1/tracks/31m60yB/stream?app_name=Zynova');
  assert.equal(urls[2], 'https://v.monophonic.digital/tracks/cidstream/abc');
});

test('scoreAudiusCandidate does not penalize remix for DJ or remix queries', () => {
  const remixScore = scoreAudiusCandidate(
    {
      id: 'dj1',
      title: 'DJ Segalanya Full Bass Remix',
      duration: 245,
      is_streamable: true,
      user: { name: 'DJ Nusantara' },
    },
    'DJ Segalanya',
    'DJ Nusantara',
    244
  );
  assert.ok(remixScore >= 70, `expected high score for matching DJ remix, got ${remixScore}`);
});

test('pickBestAudiusTrack matches Indonesian DJ title with relaxed prefix handling', () => {
  const picked = pickBestAudiusTrack(
    [
      {
        id: 'dj2',
        title: 'Sebab Kau Terlalu Indah (Remix)',
        duration: 260,
        is_streamable: true,
        user: { name: 'Bass Indo' },
      },
    ],
    'DJ - Sebab Kau Terlalu Indah',
    'Bass Indo',
    258
  );
  assert.ok(picked);
  assert.equal(picked.id, 'dj2');
});

