import { describe, expect, it, vi } from 'vitest';
import type { Track } from '@/types/track';
import { createDesktopSaved, toSavedSong } from './tauri';

const track = {
  id: 'youtube:abcdefghijk', source: 'youtube', sourceId: 'abcdefghijk', title: 'T', artist: 'A',
  artistId: null, album: null, albumId: null, durationSec: 1, artworkUrl: null, streamUrl: '/s',
} as Track;

const raw = {
  trackId: track.id, title: 'T', artist: 'A', fileName: 'A - T.m4a', path: '/Users/me/Music/Ember/A - T.m4a',
  folder: '/Users/me/Music/Ember', bytes: 1234, savedAtMs: 99, track,
};

describe('toSavedSong', () => {
  it('reads what saved.rs answers', () => {
    expect(toSavedSong(raw)).toEqual({
      id: track.id, title: 'T', artist: 'A', fileName: 'A - T.m4a', location: '/Users/me/Music/Ember',
      path: '/Users/me/Music/Ember/A - T.m4a', bytes: 1234, state: 'saved', reason: null, savedAt: 99, track,
    });
  });

  it('drops what it cannot read', () => {
    expect(toSavedSong(null)).toBeNull();
    expect(toSavedSong({ trackId: 1 })).toBeNull();
    expect(toSavedSong({ trackId: 'x' })).toBeNull();
    expect(toSavedSong({ ...raw, track: 'nope', bytes: -1 })).toMatchObject({ track: null, bytes: 0 });
  });
});

describe('createDesktopSaved', () => {
  it('saved_save gets the absolute file URL, the name stem, the song and the cookie', async () => {
    const invoke = vi.fn(async () => raw);
    document.cookie = 'pb_auth=tok';
    const song = await createDesktopSaved(invoke as never).save({ ...track, title: 'T', artist: 'A' });
    expect(song.path).toBe(raw.path);
    const [cmd, args] = invoke.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(cmd).toBe('saved_save');
    expect(args.trackId).toBe(track.id);
    expect(String(args.url)).toMatch(/^https?:\/\/[^/]+\/api\/tracks\/youtube%3Aabcdefghijk\/file\?title=T&artist=A$/);
    expect(args.stem).toBe('A - T');
    expect(args.track).toMatchObject({ id: track.id });
    expect(args.cookie).toBe('pb_auth=tok');
  });

  it('list keeps only readable songs; remove and the folder go to their commands', async () => {
    const invoke = vi.fn(async (cmd: string) => (cmd === 'saved_list' ? [raw, { bad: true }] : null));
    const d = createDesktopSaved(invoke as never);
    expect(await d.list()).toHaveLength(1);
    await d.remove(track.id, true);
    expect(invoke).toHaveBeenCalledWith('saved_remove', { trackId: track.id, deleteFile: true });
    await d.showFolder();
    expect(invoke).toHaveBeenCalledWith('saved_show_folder');
  });

  it('save_as gets the absolute file URL, the name stem, the type and the cookie, never a path', async () => {
    const invoke = vi.fn(async (cmd: string) => (cmd === 'can_save_as' ? true : { cancelled: false, name: 'A - T.mp3' }));
    document.cookie = 'pb_auth=tok';
    const d = createDesktopSaved(invoke as never);
    expect(await d.canSaveAs()).toBe(true);
    expect(await d.saveAs(track, 'audio/mpeg')).toEqual({ cancelled: false, name: 'A - T.mp3' });
    expect(invoke).toHaveBeenLastCalledWith('save_as', {
      url: expect.stringMatching(/^https?:\/\/[^/]+\/api\/tracks\/youtube%3Aabcdefghijk\/file\?title=T&artist=A$/),
      stem: 'A - T',
      mime: 'audio/mpeg',
      cookie: 'pb_auth=tok',
    });
  });

  it('a shell that never answers the list counts as none', async () => {
    vi.useFakeTimers();
    const d = createDesktopSaved((() => new Promise(() => {})) as never);
    const p = d.list();
    vi.advanceTimersByTime(3500);
    await expect(p).rejects.toThrow(/did not answer/);
    vi.useRealTimers();
  });
});
