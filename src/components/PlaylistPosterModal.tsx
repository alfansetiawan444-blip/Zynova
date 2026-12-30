import { useEffect, useState } from 'react';
import { Download, Loader2, Share2, X } from 'lucide-react';
import { Playlist, Track } from '../types';
import {
  downloadPlaylistPosterPng,
  POSTER_THEMES,
  PosterThemeId,
  renderPlaylistPosterCanvas,
  sharePlaylistPosterPng,
} from '../services/playlistPoster';

interface PlaylistPosterModalProps {
  open: boolean;
  playlist: Playlist | null;
  tracks: Track[];
  onClose: () => void;
  onToast: (msg: string) => void;
}

export function PlaylistPosterModal({
  open,
  playlist,
  tracks,
  onClose,
  onToast,
}: PlaylistPosterModalProps) {
  const [themeId, setThemeId] = useState<PosterThemeId>('obsidian');
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [rendering, setRendering] = useState(false);
  const [busyAction, setBusyAction] = useState<'download' | 'share' | null>(null);

  useEffect(() => {
    if (!open || !playlist) return;
    let cancelled = false;
    setRendering(true);
    renderPlaylistPosterCanvas(playlist, tracks, themeId)
      .then((canvas) => {
        if (cancelled) return;
        setPreviewUrl(canvas.toDataURL('image/png'));
      })
      .catch(() => {
        if (!cancelled) {
          setPreviewUrl(null);
          onToast('Gagal membuat pratinjau poster playlist');
        }
      })
      .finally(() => {
        if (!cancelled) setRendering(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, playlist, tracks, themeId, onToast]);

  if (!open || !playlist) return null;

  const handleDownload = async () => {
    if (busyAction) return;
    setBusyAction('download');
    try {
      const ok = await downloadPlaylistPosterPng(playlist, tracks, themeId);
      onToast(ok ? 'Poster playlist PNG berhasil diunduh!' : 'Gagal mengunduh poster playlist');
    } finally {
      setBusyAction(null);
    }
  };

  const handleShare = async () => {
    if (busyAction) return;
    setBusyAction('share');
    try {
      const result = await sharePlaylistPosterPng(playlist, tracks, themeId);
      if (result === 'shared') {
        onToast('Poster playlist siap dibagikan!');
      } else if (result === 'downloaded') {
        onToast('Poster diunduh & ringkasan disalin untuk dibagikan!');
      } else {
        onToast('Gagal membagikan poster playlist');
      }
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/80 backdrop-blur-md p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Poster playlist ${playlist.name}`}
      onClick={onClose}
    >
      <div
        className="page-enter w-full max-w-[390px] max-h-[92vh] overflow-y-auto no-scrollbar rounded-[28px] bg-[#101215] border border-white/12 p-4 space-y-3.5 shadow-[0_28px_80px_rgba(0,0,0,0.75)]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h3 className="text-[16px] font-extrabold text-white truncate">
              Poster Playlist
            </h3>
            <p className="text-[11.5px] text-white/55 truncate">
              {playlist.name} · siap diunduh atau dibagikan
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup poster playlist"
            className="tap-press w-9 h-9 rounded-full bg-white/10 text-white flex items-center justify-center shrink-0 cursor-pointer hover:bg-white/15"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Poster Preview Frame */}
        <div className="relative aspect-[4/5] w-full rounded-[20px] overflow-hidden bg-[#07080a] border border-white/10 flex items-center justify-center">
          {previewUrl ? (
            <img
              src={previewUrl}
              alt={`Ringkasan poster playlist ${playlist.name}`}
              data-testid="playlist-poster-preview"
              className={`w-full h-full object-contain transition-opacity duration-200 ${
                rendering ? 'opacity-50' : 'opacity-100'
              }`}
            />
          ) : (
            <div className="flex flex-col items-center gap-2 text-white/60 text-xs">
              <Loader2 className="w-6 h-6 animate-spin text-[#1ed760]" />
              <span>Menyiapkan poster...</span>
            </div>
          )}
          {rendering && previewUrl && (
            <div className="absolute inset-0 flex items-center justify-center bg-black/25">
              <Loader2 className="w-6 h-6 animate-spin text-white" />
            </div>
          )}
        </div>

        {/* Theme Picker */}
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-bold uppercase tracking-[0.06em] text-white/50 whitespace-nowrap shrink-0">
            Tema
          </span>
          <div className="flex items-center gap-1.5">
            {POSTER_THEMES.map((t) => {
              const active = themeId === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setThemeId(t.id)}
                  aria-pressed={active}
                  className={`tap-press inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-full text-[11px] font-bold border cursor-pointer transition-colors ${
                    active
                      ? 'bg-white text-[#0a0a0c] border-white'
                      : 'bg-white/[0.06] text-white/75 border-white/10 hover:bg-white/10'
                  }`}
                >
                  <span
                    className="w-2.5 h-2.5 rounded-full shrink-0"
                    style={{ backgroundColor: t.swatch }}
                  />
                  <span>{t.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Actions */}
        <div className="grid grid-cols-2 gap-2.5 pt-0.5">
          <button
            type="button"
            disabled={rendering || busyAction !== null}
            onClick={handleDownload}
            className="tap-press inline-flex items-center justify-center gap-1.5 py-3 rounded-full bg-[#1ed760] text-[#051b0c] text-xs font-extrabold cursor-pointer disabled:opacity-55 shadow-[0_8px_22px_rgba(30,215,96,0.28)]"
          >
            {busyAction === 'download' ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Download className="w-4 h-4" />
            )}
            <span>Unduh PNG</span>
          </button>
          <button
            type="button"
            disabled={rendering || busyAction !== null}
            onClick={handleShare}
            className="tap-press inline-flex items-center justify-center gap-1.5 py-3 rounded-full bg-white/10 hover:bg-white/15 border border-white/12 text-white text-xs font-bold cursor-pointer disabled:opacity-55"
          >
            {busyAction === 'share' ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Share2 className="w-4 h-4" />
            )}
            <span>Bagikan</span>
          </button>
        </div>
      </div>
    </div>
  );
}
