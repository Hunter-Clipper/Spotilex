// Copyright (c) 2026 Hunter Clipper. Licensed under the MIT License; see the LICENSE file.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { SpotifyClient } from '../src/spotify.js';

const tr = (id: string, name: string, artist = 'Band') => ({
  id, name, type: 'track', duration_ms: 1000, track_number: 1, artists: [{ name: artist }],
});
const album = (id: string, name: string, tracks: ReturnType<typeof tr>[]) => ({
  id, name, album_type: 'album', tracks: { items: tracks, next: null },
});
const empty = { items: [], next: null };

function routes(extra: Record<string, unknown>) {
  const table: Record<string, unknown> = {
    '/api/token': { access_token: 'tok', expires_in: 3600 },
    '/v1/me': { id: 'me' },
    '/v1/me/playlists': empty,
    '/v1/me/tracks': empty,
    '/v1/me/albums': empty,
    ...extra,
  };
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (input: string) => {
    const u = new URL(input);
    calls.push(u.pathname);
    const body = table[u.pathname] ?? (u.pathname.startsWith('/v1/albums/') ? table[u.pathname] : undefined);
    if (body === undefined) return new Response('nope', { status: 404 });
    if (body instanceof Response) return body;
    return Response.json(body);
  });
  return calls;
}

const cfg = (flag: string) => loadConfig({
  SPOTIFY_CLIENT_ID: 'id', SPOTIFY_CLIENT_SECRET: 'secret', SPOTIFY_REFRESH_TOKEN: 'rt', SYNC_FOLLOWED_ARTISTS: flag,
});
const log = createLogger('error');

afterEach(() => vi.unstubAllGlobals());

describe('followed artists', () => {
  const artistRoutes = {
    '/v1/me/following': { artists: { items: [{ id: 'ar1', name: 'Band' }], next: null } },
    '/v1/artists/ar1/albums': { items: [
      { id: 'single1', name: 'Hit', album_type: 'single' },
      { id: 'deluxe', name: 'Record (Deluxe Edition)', album_type: 'album' },
      { id: 'std', name: 'Record', album_type: 'album' },
    ], next: null },
    '/v1/albums/single1': album('single1', 'Hit', [tr('s1', 'Hit')]),
    '/v1/albums/deluxe': album('deluxe', 'Record (Deluxe Edition)', [tr('d1', 'Hit'), tr('d2', 'Bonus')]),
    '/v1/albums/std': album('std', 'Record', [tr('r1', 'Hit'), tr('r2', 'Deep Cut')]),
  };

  it('does nothing unless SYNC_FOLLOWED_ARTISTS is on', async () => {
    const calls = routes(artistRoutes);
    const snap = await new SpotifyClient(cfg('false'), log).fetchLibrary();
    expect(snap.collections.map((c) => c.kind)).toEqual(['liked']);
    expect(calls).not.toContain('/v1/me/following');
  });

  it('syncs a discography once per song across editions and singles', async () => {
    routes(artistRoutes);
    const snap = await new SpotifyClient(cfg('true'), log).fetchLibrary();
    const c = snap.collections.find((x) => x.id === 'artist:ar1')!;
    expect(c.kind).toBe('artist');
    // Albums come in API order, so the deluxe edition is read first. "Hit" is kept once (from it), the
    // standard edition only adds its extra song, and the single adds nothing.
    expect([...c.trackIds].sort()).toEqual(['d1', 'd2', 'r2']);
    expect(snap.failedCollectionIds).toEqual([]);
  });

  it('survives a missing follow scope without failing the sync', async () => {
    routes({ ...artistRoutes, '/v1/me/following': new Response('forbidden', { status: 403 }) });
    const snap = await new SpotifyClient(cfg('true'), log).fetchLibrary();
    expect(snap.collections.map((c) => c.kind)).toEqual(['liked']);
  });

  it('keeps different songs that share a title, and collapses re-releases of one song', async () => {
    const long = (id: string, name: string, ms: number) => ({ ...tr(id, name), duration_ms: ms });
    routes({
      ...artistRoutes,
      '/v1/artists/ar1/albums': { items: [
        { id: 'a1', name: 'One', album_type: 'album' },
        { id: 'a2', name: 'Two', album_type: 'album' },
        { id: 'a3', name: 'One (Remastered)', album_type: 'album' },
      ], next: null },
      '/v1/albums/a1': album('a1', 'One', [long('i1', 'Intro', 30_000), long('s1', 'Song', 200_000)]),
      '/v1/albums/a2': album('a2', 'Two', [long('i2', 'Intro', 95_000)]),
      '/v1/albums/a3': album('a3', 'One (Remastered)', [long('i3', 'Intro', 31_000), long('s3', 'Song', 201_500)]),
    });
    const snap = await new SpotifyClient(cfg('true'), log).fetchLibrary();
    expect([...snap.collections.find((x) => x.id === 'artist:ar1')!.trackIds].sort()).toEqual(['i1', 'i2', 's1']);
  });

  it('keeps stored discographies when the followed-artist list cannot be fetched', async () => {
    routes({ ...artistRoutes, '/v1/me/following': new Response('boom', { status: 500 }) });
    const snap = await new SpotifyClient(cfg('true'), log).fetchLibrary();
    expect(snap.failedCollectionPrefixes).toEqual(['artist:']);
  });

  it('reuses cached album contents on the next sync instead of asking Spotify again', async () => {
    const calls = routes(artistRoutes);
    const store = new Map<string, { name: string; tracks: never[] }>();
    const cache = {
      getAlbum: (id: string) => store.get(id),
      putAlbum: (id: string, name: string, tracks: never[]) => void store.set(id, { name, tracks }),
    };
    const first = await new SpotifyClient(cfg('true'), log, cache).fetchLibrary();
    const albumCalls = () => calls.filter((c) => c.startsWith('/v1/albums/')).length;
    expect(albumCalls()).toBe(3);
    const second = await new SpotifyClient(cfg('true'), log, cache).fetchLibrary();
    expect(albumCalls()).toBe(3); // nothing new was fetched
    expect(second.collections).toEqual(first.collections);
  });

  it('uses the track list /me/albums already returns instead of a second request', async () => {
    const calls = routes({
      '/v1/me/albums': { items: [{ album: album('sa1', 'Saved', [tr('t1', 'One'), tr('t2', 'Two')]) }], next: null },
    });
    const snap = await new SpotifyClient(cfg('false'), log).fetchLibrary();
    expect(snap.collections.find((c) => c.id === 'album:sa1')!.trackIds).toEqual(['t1', 't2']);
    expect(calls.filter((c) => c.startsWith('/v1/albums/'))).toHaveLength(0);
  });

  it('skips songs the library already has', async () => {
    routes({ ...artistRoutes, '/v1/me/tracks': { items: [{ track: tr('liked1', 'Hit') }], next: null } });
    const snap = await new SpotifyClient(cfg('true'), log).fetchLibrary();
    expect([...snap.collections.find((x) => x.id === 'artist:ar1')!.trackIds].sort()).toEqual(['d2', 'r2']);
  });
});
