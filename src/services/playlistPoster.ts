import { formatTime } from '../data';
import { Playlist, Track } from '../types';
import { computePlaylistSummary, sanitizeFilename } from './playlistTools';

export type PosterThemeId = 'obsidian' | 'aurora' | 'senja';

interface PosterTheme {
  id: PosterThemeId;
  label: string;
  bgTop: string;
  bgMid: string;
  bgBottom: string;
  glowA: string;
  glowB: string;
  accent: string;
  accentSoft: string;
  cardFill: string;
  cardBorder: string;
  swatch: string;
}

export const POSTER_THEMES: PosterTheme[] = [
  {
    id: 'obsidian',
    label: 'Obsidian',
    bgTop: '#0d261b',
    bgMid: '#090c0e',
    bgBottom: '#050608',
    glowA: 'rgba(30, 215, 96, 0.34)',
    glowB: 'rgba(16, 185, 129, 0.16)',
    accent: '#1ed760',
    accentSoft: 'rgba(30, 215, 96, 0.16)',
    cardFill: 'rgba(14, 18, 20, 0.78)',
    cardBorder: 'rgba(255, 255, 255, 0.13)',
    swatch: '#1ed760',
  },
  {
    id: 'aurora',
    label: 'Aurora',
    bgTop: '#0f223d',
    bgMid: '#0a0f1c',
    bgBottom: '#05070d',
    glowA: 'rgba(56, 189, 248, 0.34)',
    glowB: 'rgba(129, 140, 248, 0.2)',
    accent: '#38bdf8',
    accentSoft: 'rgba(56, 189, 248, 0.18)',
    cardFill: 'rgba(12, 18, 30, 0.8)',
    cardBorder: 'rgba(255, 255, 255, 0.14)',
    swatch: '#38bdf8',
  },
  {
    id: 'senja',
    label: 'Senja',
    bgTop: '#33151e',
    bgMid: '#130c14',
    bgBottom: '#070609',
    glowA: 'rgba(255, 107, 53, 0.34)',
    glowB: 'rgba(244, 114, 182, 0.18)',
    accent: '#ff7847',
    accentSoft: 'rgba(255, 120, 71, 0.18)',
    cardFill: 'rgba(24, 14, 20, 0.8)',
    cardBorder: 'rgba(255, 255, 255, 0.14)',
    swatch: '#ff7847',
  },
];

function wrapLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number
): string[] {
  const words = text.trim().split(/\s+/);
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (ctx.measureText(candidate).width > maxWidth && current) {
      lines.push(current);
      current = word;
      if (lines.length === maxLines - 1) break;
    } else {
      current = candidate;
    }
  }
  if (current) lines.push(current);

  if (lines.length > maxLines) {
    lines.length = maxLines;
  }
  if (lines.length === maxLines && words.join(' ') !== lines.join(' ')) {
    let last = lines[maxLines - 1];
    while (last.length > 1 && ctx.measureText(`${last}…`).width > maxWidth) {
      last = last.slice(0, -1);
    }
    lines[maxLines - 1] = `${last.trimEnd()}…`;
  }
  return lines;
}

function truncateText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let out = text;
  while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) {
    out = out.slice(0, -1);
  }
  return `${out.trimEnd()}…`;
}

async function loadImageSafe(src: string | undefined): Promise<HTMLImageElement | null> {
  if (!src) return null;
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.referrerPolicy = 'no-referrer';
    const timer = window.setTimeout(() => resolve(null), 3000);
    img.onload = () => {
      window.clearTimeout(timer);
      resolve(img);
    };
    img.onerror = () => {
      window.clearTimeout(timer);
      resolve(null);
    };
    img.src = src;
  });
}

function drawCoverImage(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  x: number,
  y: number,
  w: number,
  h: number
) {
  const ratio = Math.max(w / img.naturalWidth, h / img.naturalHeight);
  const sw = w / ratio;
  const sh = h / ratio;
  const sx = (img.naturalWidth - sw) / 2;
  const sy = (img.naturalHeight - sh) / 2;
  ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
}

export async function renderPlaylistPosterCanvas(
  playlist: Playlist,
  tracks: Track[],
  themeId: PosterThemeId = 'obsidian'
): Promise<HTMLCanvasElement> {
  const theme = POSTER_THEMES.find((t) => t.id === themeId) || POSTER_THEMES[0];
  const summary = computePlaylistSummary(playlist, tracks, 6);

  const W = 1080;
  const H = 1350;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D tidak tersedia');

  // Background gradient
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, theme.bgTop);
  bg.addColorStop(0.5, theme.bgMid);
  bg.addColorStop(1, theme.bgBottom);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // Ambient lighting orbs
  const orb1 = ctx.createRadialGradient(220, 210, 20, 220, 210, 560);
  orb1.addColorStop(0, theme.glowA);
  orb1.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = orb1;
  ctx.fillRect(0, 0, W, H);

  const orb2 = ctx.createRadialGradient(W - 140, H - 220, 20, W - 140, H - 220, 520);
  orb2.addColorStop(0, theme.glowB);
  orb2.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = orb2;
  ctx.fillRect(0, 0, W, H);

  // Subtle decorative horizontal studio lines
  ctx.strokeStyle = 'rgba(255,255,255,0.035)';
  ctx.lineWidth = 2;
  for (let gy = 140; gy < H; gy += 120) {
    ctx.beginPath();
    ctx.moveTo(0, gy);
    ctx.lineTo(W, gy);
    ctx.stroke();
  }

  // Main poster frame card
  const padX = 72;
  const padY = 74;
  const cardW = W - padX * 2;
  const cardH = H - padY * 2;

  ctx.save();
  ctx.fillStyle = theme.cardFill;
  ctx.strokeStyle = theme.cardBorder;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.roundRect(padX, padY, cardW, cardH, 48);
  ctx.fill();
  ctx.stroke();
  ctx.restore();

  const innerX = padX + 58;
  const innerW = cardW - 116;

  // Top brand header
  ctx.fillStyle = theme.accent;
  ctx.font = '800 22px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.fillText('ZYNOVA STUDIO', innerX, padY + 66);

  ctx.fillStyle = 'rgba(255,255,255,0.48)';
  ctx.font = '600 20px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  const dateLabel = new Date().toLocaleDateString('id-ID', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
  const dateW = ctx.measureText(dateLabel).width;
  ctx.fillText(dateLabel, innerX + innerW - dateW, padY + 66);

  // Artwork block (cover or 2x2 collage)
  const artSize = 276;
  const artX = innerX;
  const artY = padY + 110;

  const mainCoverImg = await loadImageSafe(playlist.cover);
  const collageImgs = mainCoverImg
    ? []
    : await Promise.all(summary.previewTracks.slice(0, 4).map((t) => loadImageSafe(t.cover)));

  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.48)';
  ctx.shadowBlur = 42;
  ctx.shadowOffsetY = 18;
  ctx.fillStyle = '#121518';
  ctx.beginPath();
  ctx.roundRect(artX, artY, artSize, artSize, 30);
  ctx.fill();
  ctx.restore();

  ctx.save();
  ctx.beginPath();
  ctx.roundRect(artX, artY, artSize, artSize, 30);
  ctx.clip();

  if (mainCoverImg) {
    drawCoverImage(ctx, mainCoverImg, artX, artY, artSize, artSize);
  } else if (collageImgs.some(Boolean)) {
    const half = artSize / 2;
    for (let i = 0; i < 4; i++) {
      const cx = artX + (i % 2) * half;
      const cy = artY + Math.floor(i / 2) * half;
      const img = collageImgs[i];
      if (img) {
        drawCoverImage(ctx, img, cx, cy, half, half);
      } else {
        const g = ctx.createLinearGradient(cx, cy, cx + half, cy + half);
        g.addColorStop(0, tracks[i]?.c1 || theme.accent);
        g.addColorStop(1, '#101418');
        ctx.fillStyle = g;
        ctx.fillRect(cx, cy, half, half);
      }
    }
  } else {
    const fallbackGrad = ctx.createLinearGradient(artX, artY, artX + artSize, artY + artSize);
    fallbackGrad.addColorStop(0, theme.accent);
    fallbackGrad.addColorStop(1, '#0d141a');
    ctx.fillStyle = fallbackGrad;
    ctx.fillRect(artX, artY, artSize, artSize);
    ctx.fillStyle = 'rgba(255,255,255,0.92)';
    ctx.font = '900 106px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    const initial = summary.name.charAt(0).toUpperCase() || 'Z';
    const iw = ctx.measureText(initial).width;
    ctx.fillText(initial, artX + (artSize - iw) / 2, artY + artSize / 2 + 36);
  }
  ctx.restore();

  // Artwork rim border
  ctx.strokeStyle = 'rgba(255,255,255,0.18)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.roundRect(artX, artY, artSize, artSize, 30);
  ctx.stroke();

  // Playlist title & metadata next to artwork
  const metaX = artX + artSize + 44;
  const metaW = innerX + innerW - metaX;

  ctx.fillStyle = theme.accentSoft;
  ctx.beginPath();
  ctx.roundRect(metaX, artY + 14, 152, 36, 18);
  ctx.fill();
  ctx.fillStyle = theme.accent;
  ctx.font = '700 18px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.fillText('PLAYLIST', metaX + 34, artY + 38);

  ctx.fillStyle = '#ffffff';
  ctx.font = '800 48px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  const titleLines = wrapLines(ctx, summary.name, metaW, 3);
  let titleY = artY + 110;
  for (const line of titleLines) {
    ctx.fillText(line, metaX, titleY);
    titleY += 56;
  }

  ctx.fillStyle = 'rgba(255,255,255,0.62)';
  ctx.font = '500 24px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.fillText(truncateText(ctx, `Oleh ${summary.author}`, metaW), metaX, Math.min(titleY + 12, artY + artSize - 10));

  // Stats strip
  const statsY = artY + artSize + 52;
  const statsH = 96;
  ctx.fillStyle = 'rgba(255,255,255,0.045)';
  ctx.strokeStyle = 'rgba(255,255,255,0.09)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.roundRect(innerX, statsY, innerW, statsH, 22);
  ctx.fill();
  ctx.stroke();

  const stats = [
    { value: String(summary.trackCount), label: 'LAGU' },
    { value: summary.totalDurationLabel, label: 'DURASI TOTAL' },
    { value: String(summary.uniqueArtistCount), label: 'ARTIS' },
  ];
  const colW = innerW / stats.length;
  stats.forEach((st, idx) => {
    const cx = innerX + colW * idx + colW / 2;
    if (idx > 0) {
      ctx.strokeStyle = 'rgba(255,255,255,0.08)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(innerX + colW * idx, statsY + 20);
      ctx.lineTo(innerX + colW * idx, statsY + statsH - 20);
      ctx.stroke();
    }
    ctx.fillStyle = '#ffffff';
    ctx.font = '800 30px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    const vw = ctx.measureText(st.value).width;
    ctx.fillText(st.value, cx - vw / 2, statsY + 46);

    ctx.fillStyle = 'rgba(255,255,255,0.48)';
    ctx.font = '700 15px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    const lw = ctx.measureText(st.label).width;
    ctx.fillText(st.label, cx - lw / 2, statsY + 74);
  });

  // Tracklist header
  const listHeaderY = statsY + statsH + 54;
  ctx.fillStyle = 'rgba(255,255,255,0.5)';
  ctx.font = '700 18px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.fillText('CUPLIKAN DAFTAR LAGU', innerX, listHeaderY);

  // Track rows
  const rowY = listHeaderY + 22;
  const rowH = 68;
  if (summary.previewTracks.length === 0) {
    ctx.fillStyle = 'rgba(255,255,255,0.45)';
    ctx.font = '500 24px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillText('Belum ada lagu di playlist ini.', innerX, rowY + 42);
  } else {
    summary.previewTracks.forEach((track, i) => {
      const yTop = rowY + i * rowH;
      if (i > 0) {
        ctx.strokeStyle = 'rgba(255,255,255,0.065)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(innerX, yTop);
        ctx.lineTo(innerX + innerW, yTop);
        ctx.stroke();
      }

      // Track number
      ctx.fillStyle = theme.accent;
      ctx.font = '800 22px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.fillText(String(i + 1).padStart(2, '0'), innerX, yTop + 42);

      // Duration right aligned
      const durText = formatTime(track.duration);
      ctx.fillStyle = 'rgba(255,255,255,0.46)';
      ctx.font = '600 21px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      const dw = ctx.measureText(durText).width;
      ctx.fillText(durText, innerX + innerW - dw, yTop + 42);

      const textMaxW = innerW - 60 - dw - 24;
      ctx.fillStyle = '#ffffff';
      ctx.font = '700 25px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.fillText(truncateText(ctx, track.title, textMaxW), innerX + 54, yTop + 31);

      ctx.fillStyle = 'rgba(255,255,255,0.56)';
      ctx.font = '500 20px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.fillText(truncateText(ctx, track.artist, textMaxW), innerX + 54, yTop + 56);
    });

    if (summary.extraCount > 0) {
      const extraY = rowY + summary.previewTracks.length * rowH + 30;
      ctx.fillStyle = theme.accent;
      ctx.font = '700 21px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.fillText(`+ ${summary.extraCount} lagu lainnya di playlist ini`, innerX, extraY);
    }
  }

  // Footer hairline & summary
  const footerLineY = padY + cardH - 96;
  ctx.strokeStyle = 'rgba(255,255,255,0.09)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(innerX, footerLineY);
  ctx.lineTo(innerX + innerW, footerLineY);
  ctx.stroke();

  const artistsSummary =
    summary.topArtists.length > 0 ? `Artis: ${summary.topArtists.join(', ')}` : 'Zynova Music Studio';
  ctx.fillStyle = 'rgba(255,255,255,0.68)';
  ctx.font = '600 21px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.fillText(truncateText(ctx, artistsSummary, innerW - 210), innerX, footerLineY + 50);

  // Accent audio wave mark on footer right
  const barHeights = [14, 26, 36, 20, 30, 14];
  const waveStartX = innerX + innerW - (barHeights.length * 14);
  ctx.fillStyle = theme.accent;
  barHeights.forEach((bh, idx) => {
    ctx.beginPath();
    ctx.roundRect(waveStartX + idx * 14, footerLineY + 44 - bh / 2, 7, bh, 4);
    ctx.fill();
  });

  return canvas;
}

export async function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, 'image/png')
  );
  if (!blob) throw new Error('Gagal membuat file gambar PNG');
  return blob;
}

export async function downloadPlaylistPosterPng(
  playlist: Playlist,
  tracks: Track[],
  themeId: PosterThemeId
): Promise<boolean> {
  try {
    const canvas = await renderPlaylistPosterCanvas(playlist, tracks, themeId);
    const blob = await canvasToPngBlob(canvas);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `zynova-poster-${sanitizeFilename(playlist.name)}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
    return true;
  } catch {
    return false;
  }
}

export async function sharePlaylistPosterPng(
  playlist: Playlist,
  tracks: Track[],
  themeId: PosterThemeId
): Promise<'shared' | 'downloaded' | 'failed'> {
  try {
    const canvas = await renderPlaylistPosterCanvas(playlist, tracks, themeId);
    const blob = await canvasToPngBlob(canvas);
    const fileName = `zynova-poster-${sanitizeFilename(playlist.name)}.png`;
    const file = new File([blob], fileName, { type: 'image/png' });
    const summary = computePlaylistSummary(playlist, tracks);
    const text = `Playlist "${summary.name}" — ${summary.trackCount} lagu (${summary.totalDurationLabel}) di Zynova Studio`;

    if (
      typeof navigator !== 'undefined' &&
      navigator.share &&
      (!navigator.canShare || navigator.canShare({ files: [file] }))
    ) {
      await navigator.share({
        title: summary.name,
        text,
        files: [file],
      });
      return 'shared';
    }

    // Fallback: download PNG and copy summary text
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
    navigator.clipboard?.writeText(text).catch(() => {});
    return 'downloaded';
  } catch {
    return 'failed';
  }
}
