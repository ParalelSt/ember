'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Popup } from '@/components/ui/popup';
import { formatBytes } from '@/lib/format';
import { removeSavedSong, retrySavedSong, saveTarget, showSavedFolder } from '@/lib/saveFile';
import type { SavedSong } from '@/lib/saveFile/types';
import { useOfflineStore } from '@/stores/useOfflineStore';
import { SettingsGroup, SettingsRow } from './desktop/rows';

/* Settings > Downloads: the songs saved as files ("Save song file",
 * lib/saveFile), in a list of their own. Only there once something is
 * saved: the feature is not advertised. Never cleared by "Clear cached
 * songs" or "Clear all downloads"; Remove here is the only way out. */

const FAILED_TEXT: Record<string, string> = {
  auth: 'Sign in again',
  storage: 'Not enough storage',
  space: 'Not enough storage',
  http: 'Download error',
};

/** The grey line under a saved song: "Artist · Music/Ember · 4.1 MB". */
export function savedSongLine(s: SavedSong): string {
  if (s.state === 'saving') return `${s.artist ? `${s.artist} · ` : ''}Saving…`;
  if (s.state === 'failed') return `Couldn't save${s.reason && FAILED_TEXT[s.reason] ? ` (${FAILED_TEXT[s.reason]})` : ''}`;
  const parts = [s.artist, s.reason === 'old-android' ? 'Kept in Ember only (Music needs Android 10)' : s.location, s.bytes > 0 ? formatBytes(s.bytes) : ''];
  return parts.filter(Boolean).join(' · ');
}

/** The saved songs, newest first. */
function useSavedSongs(): SavedSong[] {
  const saved = useOfflineStore((s) => s.saved);
  return [...saved].sort((a, b) => b.savedAt - a.savedAt);
}

/** "Remove saved song?", with the choice to delete the file too. */
export function RemoveSavedDialog({ song, onClose }: { song: SavedSong | null; onClose: () => void }) {
  const [deleteFile, setDeleteFile] = useState(false);
  const [busy, setBusy] = useState(false);
  const where = song?.location || 'Music/Ember';
  const confirm = async () => {
    if (!song || busy) return;
    setBusy(true);
    try {
      await removeSavedSong(song.id, deleteFile);
      toast.success(deleteFile ? `Removed "${song.title}" and deleted its file` : `Removed "${song.title}"`);
      setDeleteFile(false);
      onClose();
    } catch (e) {
      toast.error(`Couldn't remove: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Popup
      open={!!song}
      onOpenChange={(open) => {
        if (!open) {
          setDeleteFile(false);
          onClose();
        }
      }}
      className="sm:max-w-sm"
      risky
      title="Remove saved song?"
      description="Ember stops keeping it for offline playback."
      cancelLabel="Cancel"
      actionLabel="Remove"
      busyLabel="…"
      busy={busy}
      onAction={() => void confirm()}
      actionVariant="destructive"
      footerClassName="mt-cluster"
    >
      <label className="flex items-center gap-cluster text-sm">
        <input
          type="checkbox"
          checked={deleteFile}
          onChange={(e) => setDeleteFile(e.target.checked)}
          data-testid="saved-delete-file"
        />
        Also delete the file in {where}
      </label>
    </Popup>
  );
}

function RowButtons({ song, onRemove }: { song: SavedSong; onRemove: () => void }) {
  return (
    <>
      {song.state === 'failed' && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => void retrySavedSong(song).catch((e: Error) => toast.error(`Couldn't retry: ${e.message}`))}
        >
          Retry
        </Button>
      )}
      <Button variant="outline" size="sm" onClick={onRemove} disabled={song.state === 'saving'}>
        Remove
      </Button>
    </>
  );
}

/** The phone page's list (app/(app)/settings/downloads). */
export function SavedSongsList() {
  const songs = useSavedSongs();
  const [removing, setRemoving] = useState<SavedSong | null>(null);
  if (songs.length === 0) return null;
  return (
    <div className="flex flex-col gap-cluster" data-testid="saved-songs">
      <h2 className="text-eyebrow font-semibold">Saved songs</h2>
      <ul className="space-y-cluster">
        {songs.map((s) => (
          <li key={s.id} className="flex items-center justify-between gap-row rounded-md bg-card px-block py-row">
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold">{s.title || s.fileName}</div>
              <div className="truncate text-xs text-muted-foreground tabular-nums">{savedSongLine(s)}</div>
            </div>
            <div className="flex shrink-0 gap-cluster">
              <RowButtons song={s} onRemove={() => setRemoving(s)} />
            </div>
          </li>
        ))}
      </ul>
      {/* Mounted only while asking: nothing of the dialog in a closed list. */}
      {removing && <RemoveSavedDialog song={removing} onClose={() => setRemoving(null)} />}
    </div>
  );
}

/** Desktop Settings > Downloads as rows, with "Show in folder". */
export function SavedSongsRows() {
  const songs = useSavedSongs();
  const [removing, setRemoving] = useState<SavedSong | null>(null);
  if (songs.length === 0) return null;
  const desktop = saveTarget() === 'desktop';
  return (
    <SettingsGroup
      title="Saved songs"
      testId="saved-songs"
      aside={
        desktop ? (
          <Button variant="ghost" size="sm" onClick={() => void showSavedFolder().catch(() => toast.error("Couldn't open the folder"))}>
            Show in folder
          </Button>
        ) : undefined
      }
    >
      {songs.map((s) => (
        <SettingsRow
          key={s.id}
          title={s.title || s.fileName}
          description={<span className="tabular-nums">{savedSongLine(s)}</span>}
          control={<RowButtons song={s} onRemove={() => setRemoving(s)} />}
        />
      ))}
      {/* Mounted only while asking: nothing of the dialog in a closed list. */}
      {removing && <RemoveSavedDialog song={removing} onClose={() => setRemoving(null)} />}
    </SettingsGroup>
  );
}
