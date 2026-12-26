'use client';
import Link from 'next/link';
import { toast } from 'sonner';
import { AddToPlaylistMenu, useAddMenuSlot } from './AddToPlaylistMenu';
import { canShare, shareTrack } from '../ShareButton';
import { ArtistIcon, BlockIcon, CloseIcon, DownloadIcon, MusicIcon, QueueIcon, RadioIcon, RefreshIcon, ShareIcon, TrashIcon } from '@/components/icons';
import { useAuth } from '@/components/providers/AuthProvider';
import { useBlockedTracks } from '@/hooks/useBlockedTracks';
import { ActionSheetItem, type MenuAction } from '@/components/ui/action-sheet';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { usePlayer } from '@/components/player/PlayerProvider';
import { addToQueue } from '@/lib/playback/addToQueue';
import { isLiveTrack } from '@/lib/radio/station';
import { isUnavailable } from '@/lib/playback/queueNav';
import { artistPageHref, songPageHref } from '@/lib/songPage';
import { useSaveSongFile } from '@/hooks/useSaveSongFile';
import { usePlayerStore } from '@/stores/usePlayerStore';
import type { Track } from '@/types/track';

/** Row actions share one More menu, including imported-track re-matching:
 *  a dropdown on desktop, a sheet from the bottom on a phone.
 *
 *  "Go to song" opens the song's own page (YouTube songs; an upload has
 *  none) and "Go to artist" the artist's, when its id is known. They are
 *  links, so a desktop middle click opens them in a new tab. */
/** How a row's own Remove sits in the menu (recent searches; /dizajn R1-R4):
 *  R1 last action, plain with an X; R2 last action, red with a bin; R3 first
 *  action, plain with an X; R4 apart at the very end, red with a bin. */
export type RemoveStyle = 'R1' | 'R2' | 'R3' | 'R4';
export const DEFAULT_REMOVE_STYLE: RemoveStyle = 'R1';

interface TrackMenuProps {
  track: Track;
  onRematch?: () => void;
  onRemove?: () => void;
  removeLabel?: string;
  removeStyle?: RemoveStyle;
  /** The More button's look, where it is not a row's (the song page). */
  triggerClassName?: string;
}

/** A row's menu. Everything expensive about it (the player, auth and
 *  blocked-tracks subscriptions, the playlists query, the two add
 *  mutations) mounts only while the menu is open: a closed row renders
 *  just the light More button AddToPlaylistMenu owns. The row's own
 *  actions need those subscriptions to build, so they are handed over as
 *  a component and AddToPlaylistMenu mounts it into the open menu. */
export function TrackMenu({
  track,
  onRematch,
  onRemove,
  removeLabel = 'Remove',
  removeStyle = DEFAULT_REMOVE_STYLE,
  triggerClassName,
}: TrackMenuProps) {
  const red = removeStyle === 'R2' || removeStyle === 'R4';
  const remove: MenuAction | null = onRemove
    ? { key: 'remove', label: removeLabel, icon: red ? TrashIcon : CloseIcon, onSelect: onRemove, destructive: red }
    : null;
  return (
    <AddToPlaylistMenu
      track={track}
      allowAdd={!isUnavailable(track)}
      footer={remove && removeStyle === 'R4' ? remove : undefined}
      triggerClassName={triggerClassName}
      rowActions={<TrackMenuRowActions track={track} onRematch={onRematch} remove={remove} removeStyle={removeStyle} />}
    />
  );
}

/** The row's own menu items. Mounts only while the menu is open (see
 *  TrackMenu); renders them as sheet rows or dropdown items, whichever the
 *  open menu is. */
function TrackMenuRowActions({
  track,
  onRematch,
  remove,
  removeStyle = DEFAULT_REMOVE_STYLE,
}: {
  track: Track;
  onRematch?: () => void;
  remove: MenuAction | null;
  removeStyle?: RemoveStyle;
}) {
  const { playTrack, startRadio } = usePlayer();
  const { user } = useAuth();
  const { isBlocked, block, unblock } = useBlockedTracks();
  const { shape, run } = useAddMenuSlot();
  const blocked = isBlocked(track);
  const saveFile = useSaveSongFile(track);

  // Blocked: never in radio, mixes or recommendations again (owner request
  // 2026-10-22). The song still plays when picked by hand.
  const toggleBlock = () => {
    const unblockFailed = () => toast.error(`Couldn't unblock "${track.title}", please try again.`);
    if (blocked) {
      void unblock(track).then(() => toast.success(`Unblocked "${track.title}"`), unblockFailed);
      return;
    }
    void block(track).then(
      () =>
        toast.success(`Blocked "${track.title}". It won't come up in radio, mixes or suggestions.`, {
          action: { label: 'Undo', onClick: () => void unblock(track).catch(unblockFailed) },
        }),
      () => toast.error(`Couldn't block "${track.title}", please try again.`),
    );
  };

  const queue = () => {
    const next = addToQueue(usePlayerStore.getState(), track);
    // Nothing loaded: there is no queue to add to, so the song just plays.
    if (!next) return playTrack(track, [track]);
    usePlayerStore.setState(next);
    toast.success(`Added "${track.title}" to the queue`);
  };

  const radio = () => {
    startRadio(track);
    toast.success(`Started radio from "${track.title}"`);
  };

  const songHref = songPageHref(track);
  const artistHref = artistPageHref(track);
  // Following the link is the action; the sheet closes on the way.
  const go = () => {};
  const actions: MenuAction[] = [
    ...(remove && removeStyle === 'R3' ? [remove] : []),
    ...(!isUnavailable(track) ? [{ key: 'queue', label: 'Add to queue', icon: QueueIcon, onSelect: queue }] : []),
    ...(!isUnavailable(track) && !isLiveTrack(track) ? [{ key: 'radio', label: 'Start radio', icon: RadioIcon, onSelect: radio }] : []),
    ...(songHref ? [{ key: 'song', label: 'Go to song', icon: MusicIcon, onSelect: go, href: songHref }] : []),
    ...(artistHref ? [{ key: 'artist', label: 'Go to artist', icon: ArtistIcon, onSelect: go, href: artistHref }] : []),
    ...(canShare(track) ? [{ key: 'share', label: 'Share', icon: ShareIcon, onSelect: () => void shareTrack(track) }] : []),
    ...(saveFile.canSave ? [{ key: 'save-file', label: saveFile.label, icon: DownloadIcon, onSelect: saveFile.save }] : []),
    ...(onRematch ? [{ key: 'rematch', label: 'Wrong song? Re-match', icon: RefreshIcon, onSelect: onRematch }] : []),
    ...(user ? [{ key: 'block', label: blocked ? 'Unblock song' : 'Block song', icon: BlockIcon, onSelect: toggleBlock }] : []),
    ...(remove && (removeStyle === 'R1' || removeStyle === 'R2') ? [remove] : []),
  ];

  if (shape === 'sheet') {
    return (
      <>
        {actions.map((a) => (
          <ActionSheetItem
            key={a.key}
            icon={a.icon}
            href={a.href}
            onSelect={run(a.onSelect)}
            tone={a.destructive ? 'destructive' : undefined}
          >
            {a.label}
          </ActionSheetItem>
        ))}
      </>
    );
  }
  return (
    <>
      {actions.map((a) => (
        <DropdownMenuItem
          key={a.key}
          onClick={a.onSelect}
          render={a.href ? <Link href={a.href} /> : undefined}
          variant={a.destructive ? 'destructive' : undefined}
        >
          <a.icon className="h-3.5 w-3.5" /> {a.label}
        </DropdownMenuItem>
      ))}
    </>
  );
}

/** Ready-made `trailing` callback, so each page spells it once. */
export const renderTrackMenu = (track: Track) => <TrackMenu track={track} />;
