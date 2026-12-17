import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { Track } from '@/types/track';

// Keep more than the shelf displays so evictions leave room for older pins.
export const useRecentSongs = create<{ songs: Track[]; heard: (song: Track) => void }>()(
  persist((set) => ({
    songs: [],
    heard: song => set(({ songs }) => ({
      songs: [song, ...songs.filter(t => t.id !== song.id)].slice(0, 500),
    })),
  }), { name: 'ember.recentSongs' }),
);
