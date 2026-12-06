'use client';

import { createContext, useContext, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { CreatePlaylistDialog } from '@/components/track/menus/CreatePlaylistDialog';
import { CheckIcon, ChevronRightIcon, ListPlusIcon, MoreIcon, MusicIcon, PlusIcon, RefreshIcon } from '@/components/icons';
import { ActionSheet, ActionSheetItem, type MenuAction } from '@/components/ui/action-sheet';
import { BackButton } from '@/components/ui/back-button';
import { Artwork } from '@/components/primitives/Artwork';
import { useIsDesktop } from '@/hooks/useIsDesktop';
import { useAuth } from '@/components/providers/AuthProvider';
import { addTracks, createdToast } from '@/hooks/useCreatePlaylistFlow';
import {
  useExecuteAddToPlaylist,
  useExecuteCreatePlaylist,
  useQueryPlaylists,
  useQueryPlaylistsContaining,
} from '@/hooks/useLibrary';
import { isAlreadyInPlaylist } from '@/lib/playlistAdd';
import type { Track } from '@/types/track';
import { cn } from '@/lib/utils';

/** Where a menu's deferred actions render, and how: the shape decides
 *  sheet rows (a phone) or dropdown items (a desktop window), and `run`
 *  closes the menu before acting (the sheet's rule). Provided by the open
 *  menu around its content, so a deferred actions component
 *  (TrackMenu's) can render its items in place. */
export interface AddMenuSlot {
  shape: 'sheet' | 'dropdown';
  run: (fn: () => void) => () => void;
}

const AddMenuSlotContext = createContext<AddMenuSlot | null>(null);

/** Rendered outside an open menu (unit tests list the actions bare), the
 *  dropdown shape stands in: items render as plain list entries and
 *  `onSelect` runs as it is. */
const FALLBACK_SLOT: AddMenuSlot = { shape: 'dropdown', run: (fn) => fn };

export function useAddMenuSlot(): AddMenuSlot {
  return useContext(AddMenuSlotContext) ?? FALLBACK_SLOT;
}

/** `onRematch`: the track came from an import, so on phones (where the row
 *  has no room for a separate More button) this menu also offers "Wrong
 *  song? Re-match". `open`/`onOpenChange` let a parent open the menu from
 *  elsewhere; with `hiddenTrigger` the + button is only an invisible anchor
 *  for it (the full-screen player's More sheet opens it, just under its ⋯).
 *
 *  `more`: menu items for a caller with no room for its own buttons (the
 *  desktop player bar on a narrow window, bughunt V1), ending in their own
 *  separator. They go above the playlists, under an "Add to playlist"
 *  label, and the trigger becomes a "More" (...) button.
 *
 *  `actions`: the same idea as data (QueueRowMenu's Play next, Remove),
 *  so on a phone the whole menu can be an ActionSheet (owner's popups1
 *  pick): the song on top, big rows, and Add to playlist opening its own
 *  list. Desktop keeps the dropdown.
 *
 *  `rowActions`: the same items as a component instead of data, for a
 *  caller whose items need hooks of their own (TrackMenu's queue, radio
 *  and block need the player, auth and the blocked list). It mounts only
 *  while the menu is open, so a row whose menu is closed runs none of
 *  that; it renders its items through useAddMenuSlot. */
export function AddToPlaylistMenu({
  track,
  onRematch,
  open: openProp,
  onOpenChange,
  hiddenTrigger,
  more,
  actions,
  rowActions,
  triggerClassName,
  allowAdd = true,
  footer,
}: {
  track: Track;
  onRematch?: () => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  hiddenTrigger?: boolean;
  more?: ReactNode;
  actions?: MenuAction[];
  rowActions?: ReactNode;
  triggerClassName?: string;
  allowAdd?: boolean;
  /** One action set apart at the very end, after a divider (recent
   *  searches' Remove, /dizajn option R4). */
  footer?: MenuAction;
}) {
  const { user } = useAuth();
  const [openState, setOpenState] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const open = openProp ?? openState;
  const setOpen = (next: boolean) => {
    setOpenState(next);
    onOpenChange?.(next);
  };
  const isDesktop = useIsDesktop();

  const hasMenu = !!more || !!actions?.length || !!rowActions;
  if (!user && !hasMenu) return null;
  const canAdd = !!user && allowAdd;

  // A phone gets the sheet; `more` is dropdown items (the desktop player
  // bar's), so it keeps the dropdown wherever it is.
  if (!isDesktop && !more) {
    const firstView = actions?.length || onRematch || rowActions ? 'main' : 'add';
    return (
      <>
        {!hiddenTrigger && (
          <button
            type="button"
            className={cn(
              'inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors',
              triggerClassName,
            )}
            onClick={(e) => {
              e.stopPropagation();
              setOpen(true);
            }}
            aria-label={hasMenu ? 'More' : 'Add to playlist'}
            aria-haspopup="dialog"
          >
            {hasMenu ? <MoreIcon className="h-4 w-4" /> : <PlusIcon className="h-4 w-4" />}
          </button>
        )}
        {(open || createOpen) && (
          <AddToPlaylistMenuBody
            phone
            track={track}
            actions={actions}
            rowActions={rowActions}
            footer={footer}
            canAdd={canAdd}
            firstView={firstView}
            open={open}
            setOpen={setOpen}
            createOpen={createOpen}
            setCreateOpen={setCreateOpen}
          />
        )}
      </>
    );
  }

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger
        className={cn(
          'inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors',
          hiddenTrigger && 'pointer-events-none opacity-0',
          triggerClassName,
        )}
        onClick={(e) => e.stopPropagation()}
        aria-label={hasMenu ? 'More' : 'Add to playlist'}
        title={hasMenu ? 'More' : undefined}
        aria-hidden={hiddenTrigger || undefined}
        tabIndex={hiddenTrigger ? -1 : undefined}
      >
        {hasMenu ? <MoreIcon className="h-4 w-4" /> : <PlusIcon className="h-4 w-4" />}
      </DropdownMenuTrigger>
      {(open || createOpen) && (
        <AddToPlaylistMenuBody
          track={track}
          actions={actions}
          rowActions={rowActions}
          footer={footer}
          more={more}
          onRematch={onRematch}
          canAdd={canAdd}
          open={open}
          setOpen={setOpen}
          createOpen={createOpen}
          setCreateOpen={setCreateOpen}
        />
      )}
    </DropdownMenu>
  );
}

/** The menu's own data and content: the playlists query, the two add
 *  mutations and the "which playlists have this song" query all live here,
 *  so they mount with the menu and not with every row that carries one.
 *  It stays mounted while the new-playlist dialog is up even though the
 *  menu itself has closed (the dialog is the menu's next step), and the
 *  dialog is rendered here for the same reason. */
function AddToPlaylistMenuBody({
  phone = false,
  track,
  actions,
  rowActions,
  footer,
  more,
  onRematch,
  canAdd,
  firstView = 'main',
  open,
  setOpen,
  createOpen,
  setCreateOpen,
}: {
  /** A phone renders the sheet; a desktop window the dropdown. */
  phone?: boolean;
  track: Track;
  actions?: MenuAction[];
  rowActions?: ReactNode;
  footer?: MenuAction;
  more?: ReactNode;
  onRematch?: () => void;
  canAdd: boolean;
  /** Where a fresh menu starts on a phone: the song's actions when there
   *  are any, straight to the playlist list when there are none. */
  firstView?: 'main' | 'add';
  open: boolean;
  setOpen: (open: boolean) => void;
  createOpen: boolean;
  setCreateOpen: (open: boolean) => void;
}) {
  const { data: playlists = [] } = useQueryPlaylists();
  const addToPlaylist = useExecuteAddToPlaylist();
  const createPlaylist = useExecuteCreatePlaylist();
  // The playlists that already have this song: marked "Added" and not
  // offered again. Asked for while the menu is open.
  const { data: containingIds } = useQueryPlaylistsContaining(track.id, open);
  const containing = new Set(containingIds ?? []);
  // On the phone sheet: the menu itself, or the list of playlists.
  const [view, setView] = useState<'main' | 'add'>(firstView);

  const hasMenu = !!more || !!actions?.length || !!rowActions;
  // With nothing but playlists to show, the list is the menu (this also
  // covers a sheet opened from outside, which never passes showSheet).
  const shown = firstView === 'add' ? 'add' : view;

  const add = async (id: string, playlistName: string) => {
    setOpen(false);
    try {
      await addToPlaylist.mutateAsync({ id, track });
      toast.success(`Added "${track.title}" to ${playlistName}`);
    } catch (e) {
      // Already there (the server's 409) is an answer, not a failure;
      // every other failure is real.
      if (isAlreadyInPlaylist(e)) toast.message(`Already in ${playlistName}`);
      else toast.error(`Couldn't add "${track.title}", please try again.`);
    }
  };

  const openCreate = () => {
    setOpen(false);     // close the menu so the dialog sits cleanly on top
    setCreateOpen(true);
  };

  // Dialog already has the current track pre-selected via initialTracks below,
  // so handleCreate just iterates over whatever the dialog returns.
  const handleCreate = async (name: string, tracks: Track[]) => {
    let playlist;
    try {
      playlist = await createPlaylist.mutateAsync(name);
    } catch (e) {
      toast.error(`Couldn't create the playlist, please try again.`);
      // The dialog stays open with what was typed (CreatePlaylistDialog).
      throw e;
    }
    // Made: a song that then fails must not read as "not created".
    createdToast(playlist.name, tracks.length, await addTracks(playlist.id, tracks, (v) => addToPlaylist.mutateAsync(v)));
  };

  const showSheet = (next: boolean) => {
    if (next) setView(firstView);
    setOpen(next);
  };
  const run = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };
  const slot: AddMenuSlot = { shape: phone ? 'sheet' : 'dropdown', run };

  const createDialog = (
    <CreatePlaylistDialog
      open={createOpen}
      onOpenChange={setCreateOpen}
      onCreate={handleCreate}
      initialTracks={[track]}
    />
  );

  if (phone) {
    const header = (
      <div className="flex min-w-0 items-center gap-row text-left">
        {shown === 'add' && firstView === 'main' && (
          <BackButton onClick={() => setView('main')} />
        )}
        {shown === 'add' ? (
          <div className="text-base font-semibold">Add to playlist</div>
        ) : (
          <>
            <Artwork src={track.artworkUrl} className="size-12 shrink-0 rounded-md bg-art">
              <div className="grid h-full w-full place-items-center text-foreground/30">
                <MusicIcon className="h-5 w-5" />
              </div>
            </Artwork>
            <div className="min-w-0">
              <div className="truncate text-base font-semibold">{track.title}</div>
              <div className="truncate text-sm text-muted-foreground">{track.artist}</div>
            </div>
          </>
        )}
      </div>
    );
    return (
      <AddMenuSlotContext.Provider value={slot}>
        <ActionSheet
          open={open}
          onOpenChange={showSheet}
          title={shown === 'add' ? 'Add to playlist' : `${track.title} options`}
          header={header}
        >
          {shown === 'main' ? (
            <>
              {canAdd && (
                <ActionSheetItem
                  icon={ListPlusIcon}
                  onSelect={() => setView('add')}
                  trailing={<ChevronRightIcon className="h-4 w-4 text-muted-foreground" />}
                  testId="sheet-add-to-playlist"
                >
                  Add to playlist
                </ActionSheetItem>
              )}
              {actions?.map((a) => (
                <ActionSheetItem key={a.key} icon={a.icon} href={a.href} onSelect={run(a.onSelect)} tone={a.destructive ? 'destructive' : undefined}>
                  {a.label}
                </ActionSheetItem>
              ))}
              {rowActions}
              {footer && (
                <>
                  <div role="separator" className="mx-row my-cluster h-px bg-border" />
                  <ActionSheetItem icon={footer.icon} onSelect={run(footer.onSelect)} tone={footer.destructive ? 'destructive' : undefined}>
                    {footer.label}
                  </ActionSheetItem>
                </>
              )}
            </>
          ) : (
            <>
              <ActionSheetItem icon={PlusIcon} tone="ember" onSelect={openCreate}>
                New playlist
              </ActionSheetItem>
              {playlists.map((p) => {
                const has = containing.has(p.id);
                return (
                  <ActionSheetItem
                    key={p.id}
                    icon={ListPlusIcon}
                    onSelect={has ? undefined : () => add(p.id, p.name)}
                    disabled={has}
                    trailing={
                      has ? (
                        <span className="flex shrink-0 items-center gap-inset text-xs text-muted-foreground">
                          <CheckIcon className="h-3.5 w-3.5" aria-hidden /> Added
                        </span>
                      ) : undefined
                    }
                  >
                    {p.name}
                  </ActionSheetItem>
                );
              })}
            </>
          )}
        </ActionSheet>
        {createDialog}
      </AddMenuSlotContext.Provider>
    );
  }

  return (
    <AddMenuSlotContext.Provider value={slot}>
      {open && (
        <DropdownMenuContent align="end" className="min-w-56" onClick={(e) => e.stopPropagation()}>
          {hasMenu && (
            <>
              {more}
              {actions?.map((a) => (
                <DropdownMenuItem
                  key={a.key}
                  onClick={a.onSelect}
                  render={a.href ? <Link href={a.href} /> : undefined}
                  variant={a.destructive ? 'destructive' : undefined}
                >
                  <a.icon className="h-3.5 w-3.5" /> {a.label}
                </DropdownMenuItem>
              ))}
              {rowActions}
              {actions?.length || rowActions ? <DropdownMenuSeparator /> : null}
              {canAdd && <DropdownMenuGroup>
                <DropdownMenuLabel>Add to playlist</DropdownMenuLabel>
              </DropdownMenuGroup>}
            </>
          )}
          {onRematch && (
            <DropdownMenuItem
              onClick={() => {
                setOpen(false);
                onRematch();
              }}
              className="md:hidden"
            >
              <RefreshIcon className="h-3.5 w-3.5" /> Wrong song? Re-match
            </DropdownMenuItem>
          )}
          {onRematch && <DropdownMenuSeparator className="md:hidden" />}
          {canAdd && <>
          <DropdownMenuItem onClick={openCreate} className="text-ember font-semibold">
            <PlusIcon className="h-3.5 w-3.5" /> New playlist
          </DropdownMenuItem>
          {playlists.length > 0 && <DropdownMenuSeparator />}
          {playlists.map((p) => {
            const has = containing.has(p.id);
            return (
              <DropdownMenuItem
                key={p.id}
                onClick={has ? undefined : () => add(p.id, p.name)}
                disabled={has}
                className="truncate"
              >
                <span className="truncate">{p.name}</span>
                {has && (
                  <span className="ml-auto flex shrink-0 items-center gap-inset text-xs text-muted-foreground">
                    <CheckIcon className="h-3.5 w-3.5" aria-hidden /> Added
                  </span>
                )}
              </DropdownMenuItem>
            );
          })}
          </>}
          {footer && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={footer.onSelect} variant={footer.destructive ? 'destructive' : undefined}>
                <footer.icon className="h-3.5 w-3.5" /> {footer.label}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      )}
      {createDialog}
    </AddMenuSlotContext.Provider>
  );
}
