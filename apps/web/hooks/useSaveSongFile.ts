'use client';

import { toast } from 'sonner';
import { useAuth } from '@/components/providers/AuthProvider';
import { useSaveTarget } from '@/hooks/useSaveTarget';
import { isLiveTrack } from '@/lib/radio/station';
import { saveLabel, saveSongFile, type SaveOutcome } from '@/lib/saveFile';
import { canSaveSongFile } from '@/lib/saveFile/fileName';
import type { Track } from '@/types/track';

/** "Save song file" for a menu: whether to offer it, what to call it, and the
 *  save with its toasts. Members only (the host builds the file for a member),
 *  and only songs the host has a file for. */
export function useSaveSongFile(track: Track | null | undefined) {
  const { user } = useAuth();
  const target = useSaveTarget();
  const canSave = !!track && !!user && target !== 'none' && !isLiveTrack(track) && canSaveSongFile(track);

  const save = () => {
    if (!track) return;
    const done = (o: SaveOutcome) => {
      if (o.kind === 'saving') toast.success(`Saving "${track.title}" to Music/Ember`);
      else if (o.kind === 'saved') toast.success(`Saved "${track.title}" to ${o.location}`);
      else if (o.kind === 'already') toast(`"${track.title}" is already saved in ${o.location}`);
      else toast(`Downloading "${track.title}" as a file`);
    };
    // A browser waits for the host to build the file first: say so now.
    if (target === 'browser') toast(`Preparing "${track.title}" for download`);
    void saveSongFile(track).then(done, (e: unknown) => toast.error(e instanceof Error ? e.message : "Couldn't save the song."));
  };

  return { canSave, label: canSave ? saveLabel(target) : '', save };
}
