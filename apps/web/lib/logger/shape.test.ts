import { describe, it, expect } from 'vitest';
import { crumbRoute, logPath } from './shape';

const TOKEN = 'Ab3_dE-fGh1jK2lMn3oPq4rSt5uVw6xYz7AbCdEfGhI';
const CODE = 'Zx9-yW8_vU7tS6rQ5pO4nM3lK2jI1hGf';

describe('crumbRoute', () => {
  it('keeps the id of an entity page', () => {
    expect(crumbRoute('/album/MPREb_abc123')).toEqual({ route: '/album/:id', id: 'MPREb_abc123' });
    expect(crumbRoute('/artist/UCabc')).toEqual({ route: '/artist/:id', id: 'UCabc' });
    expect(crumbRoute('/track/youtube%3Aabc')).toEqual({ route: '/track/:id', id: 'youtube:abc' });
    expect(crumbRoute('/playlist/p1')).toEqual({ route: '/playlist/:id', id: 'p1' });
    expect(crumbRoute('/mix/daily-1')).toEqual({ route: '/mix/:id', id: 'daily-1' });
    expect(crumbRoute('/chart/top-50')).toEqual({ route: '/chart/:id', id: 'top-50' });
  });

  it('drops a QR sign-in token, an invite code and a session id', () => {
    expect(crumbRoute(`/link/${TOKEN}`)).toEqual({ route: '/link/:id' });
    expect(crumbRoute(`/playlist/join/${CODE}`)).toEqual({ route: '/playlist/join/:id' });
    expect(crumbRoute(`/session/join/${CODE}`)).toEqual({ route: '/session/join/:id' });
    expect(crumbRoute('/session/s1')).toEqual({ route: '/session/:id' });
  });

  it('keeps fixed pages as they are and drops a query', () => {
    expect(crumbRoute('/library')).toEqual({ route: '/library' });
    expect(crumbRoute('/')).toEqual({ route: '/' });
    expect(crumbRoute('/search?q=secret')).toEqual({ route: '/search' });
  });
});

describe('logPath', () => {
  it('keeps the keys of a query and drops every value', () => {
    expect(logPath('/search?q=hello%20world&stream=1')).toBe('/search?q=&stream=');
    expect(logPath('/playlists/p1?page=2&perPage=50')).toBe('/playlists/p1?page=&perPage=');
  });

  it('leaves a path with no query alone', () => {
    expect(logPath('/playlists/p1')).toBe('/playlists/p1');
    expect(logPath('/search?')).toBe('/search');
  });
});
