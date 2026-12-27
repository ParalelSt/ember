'use client';

import { toast } from 'sonner';
import { useAuth } from '@/components/providers/AuthProvider';
import { useCanSaveAs, useSaveTarget } from '@/hooks/useSaveTarget';
import { isLiveTrack } from '@/lib/radio/station';
import { saveLabel, saveSongFile, saveSongFileAs, type SaveOutcome } from '@/lib/saveFile';
import { canSaveSongFile } from '@/lib/saveFile/fileName';
import type { Track } from '@/types/track';

export interface SaveItem {
  key: 'download-file' | 'save-file';
  label: string;
  onSelect: () => void;
}

/** The song file items of a menu, with their toasts: "Download file" in a
 *  browser; in an app "Download file" (to a place the user picks) and "Save
 *  song file" (kept by Ember), each only where that app has it. Members only
 *  (the host builds the file for a member), and only songs the host has a
 *  file for. */
export function useSaveSongFile(track: Track | null | undefined): SaveItem[] {
  const { user } = useAuth();
  const target = useSaveTarget();
  const saveAs = useCanSaveAs();
  if (!track || !user || isLiveTrack(track) || !canSaveSongFile(track)) return [];

  // The host may have to build the file first: say so now.
  const preparing = () => toast(`Preparing "${track.title}" for download`);
  const failed = (e: unknown) => toast.error(e instanceof Error ? e.message : "Couldn't save the song.");

  const save = () => {
    const done = (o: SaveOutcome) => {
      if (o.kind === 'saving') toast.success(`Saving "${track.title}" to Music/Ember`);
      else if (o.kind === 'saved') toast.success(`Saved "${track.title}" to ${o.location}`);
      else if (o.kind === 'already') toast(`"${track.title}" is already saved in ${o.location}`);
      else toast(`Downloading "${track.title}" as a file`);
    };
    if (target === 'browser') preparing();
    void saveSongFile(track).then(done, failed);
  };

  const download = () => {
    preparing();
    void saveSongFileAs(track).then((o) => {
      // Closing the Save window is an answer, not a failure: nothing to say.
      if (o === 'saved') toast.success(`Saved "${track.title}"`);
    }, failed);
  };

  const items: SaveItem[] = [];
  if (saveAs) items.push({ key: 'download-file', label: 'Download file', onSelect: download });
  if (target !== 'none') items.push({ key: 'save-file', label: saveLabel(target), onSelect: save });
  return items;
}
