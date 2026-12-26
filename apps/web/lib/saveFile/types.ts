import type { Track } from '@/types/track';

/** One song kept as a plain audio file on this device ("Save song file").
 *  The Android app reports these in its offline status (`saved`), the
 *  desktop app answers them from `saved_list`. Never evicted, never counted
 *  in the cache, removed only from Settings > Downloads. */
export interface SavedSong {
  /** The Ember track id. */
  id: string;
  title: string;
  artist: string;
  /** The file's own name, `Artist - Title.m4a` (Android may add " (1)" when
   *  the folder already has one). */
  fileName: string;
  /** Where the file is, for people: `Music/Ember`, or the folder on a
   *  computer. */
  location: string;
  /** The file's absolute path, where Ember plays it from (desktop only). */
  path?: string | null;
  bytes: number;
  state: 'saving' | 'saved' | 'failed';
  /** Why it failed ('auth', 'storage', 'space', 'http'), or a note on a
   *  saved one ('old-android': kept for Ember, no copy in Music). */
  reason?: string | null;
  savedAt: number;
  /** The song as it was saved, to play it with no connection. */
  track?: Track | null;
}
