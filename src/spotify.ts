// Copyright (c) 2026 Hunter Clipper. Licensed under the MIT License; see the LICENSE file.
import type { Config } from './config.js';
import { registerSecret, type Logger } from './logger.js';
import { normalizeArtist, normalizeTitle } from './normalize.js';
import { sleep } from './util.js';
import type { CollectionRec, LibrarySnapshot, TrackRec } from './types.js';

const API = 'https://api.spotify.com/v1';
const TOKEN_URL = 'https://accounts.spotify.com/api/token';

interface SpArtist { name: string }
interface SpTrack {
  id: string | null;
  name: string;
  type?: string;
  is_local?: boolean;
  duration_ms: number;
  track_number?: number;
  artists: SpArtist[];
  album?: { name: string };
  external_ids?: { isrc?: string };
}
interface Page<T> { items: T[]; next: string | null }

/** Remembers album contents between syncs so a steady-state sync only re-reads what is new. */
export interface AlbumCache {
  getAlbum(id: string): { name: string; tracks: TrackRec[] } | undefined;
  putAlbum(id: string, name: string, tracks: TrackRec[]): void;
}

export function parseSpotifyUrl(url: string): { type: 'playlist' | 'album'; id: string } | null {
  const m = url.match(/(?:open\.spotify\.com\/(?:intl-[a-z]+\/)?|spotify:)(playlist|album)[/:]([A-Za-z0-9]{22})/);
  return m ? { type: m[1] as 'playlist' | 'album', id: m[2]! } : null;
}

export class SpotifyClient {
  private cached?: { value: string; expiresAt: number };
  readonly mode: 'full' | 'public';

  constructor(private cfg: Config, private log: Logger, private albumCache?: AlbumCache) {
    this.mode = cfg.SPOTIFY_REFRESH_TOKEN ? 'full' : 'public';
  }

  private async token(): Promise<string> {
    if (this.cached && this.cached.expiresAt > Date.now() + 30_000) return this.cached.value;
    const basic = Buffer.from(`${this.cfg.SPOTIFY_CLIENT_ID}:${this.cfg.SPOTIFY_CLIENT_SECRET}`).toString('base64');
    const body = this.cfg.SPOTIFY_REFRESH_TOKEN
      ? new URLSearchParams({ grant_type: 'refresh_token', refresh_token: this.cfg.SPOTIFY_REFRESH_TOKEN })
      : new URLSearchParams({ grant_type: 'client_credentials' });
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 200);
      if (detail.includes('invalid_grant')) {
        throw new Error(
          'Spotify refresh token is expired or revoked (they last about 6 months). Generate a new SPOTIFY_REFRESH_TOKEN.',
        );
      }
      throw new Error(`Spotify token request failed: HTTP ${res.status} ${detail}`);
    }
    const json = (await res.json()) as { access_token: string; expires_in: number };
    registerSecret(json.access_token);
    this.cached = { value: json.access_token, expiresAt: Date.now() + json.expires_in * 1000 };
    return json.access_token;
  }

  private async request<T>(pathOrUrl: string, tries = { rate: 0, auth: 0 }): Promise<T> {
    const url = pathOrUrl.startsWith('http') ? pathOrUrl : API + pathOrUrl;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${await this.token()}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 429 && tries.rate < 5) {
      const given = Number(res.headers.get('retry-after') ?? '2');
      const wait = Number.isFinite(given) ? given : 2; // Retry-After may also be an HTTP date
      this.log.warn('Spotify rate limited, waiting', { seconds: wait });
      await sleep((wait + 1) * 1000);
      return this.request<T>(pathOrUrl, { ...tries, rate: tries.rate + 1 });
    }
    if (res.status === 401 && tries.auth < 1) {
      this.cached = undefined;
      return this.request<T>(pathOrUrl, { ...tries, auth: tries.auth + 1 });
    }
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 200);
      throw new Error(`Spotify HTTP ${res.status} for ${url.replace(API, '')}: ${detail}`);
    }
    return (await res.json()) as T;
  }

  private async *pages<T>(first: string): AsyncGenerator<T> {
    let next: string | null = first;
    while (next) {
      const page: Page<T> = await this.request<Page<T>>(next);
      yield* page.items;
      next = page.next;
    }
  }

  private toTrack(t: SpTrack | null | undefined, albumName?: string): TrackRec | null {
    if (!t || !t.id || t.is_local || (t.type && t.type !== 'track')) return null;
    return {
      id: t.id,
      title: t.name,
      artists: t.artists.map((a) => a.name),
      album: t.album?.name ?? albumName ?? '',
      durationMs: t.duration_ms,
      isrc: t.external_ids?.isrc ?? null,
      trackNo: t.track_number ?? null,
    };
  }

  /**
   * Playlist entries. Spotify's Feb 2026 API change moved this to /items (entries under `item`)
   * and removed /tracks. We try /items first and fall back to /tracks for older behavior.
   * In development mode Spotify only returns contents for playlists the user owns or collaborates on.
   */
  private async playlistTracks(id: string): Promise<TrackRec[]> {
    const collect = async (suffix: string) => {
      const out: TrackRec[] = [];
      for await (const it of this.pages<{ item?: SpTrack | null; track?: SpTrack | null }>(
        `/playlists/${id}/${suffix}?limit=50`,
      )) {
        const t = this.toTrack(it.item ?? it.track);
        if (t) out.push(t);
      }
      return out;
    };
    try {
      return await collect('items');
    } catch (err) {
      if (!String(err).includes('HTTP 404')) throw err;
      return await collect('tracks');
    }
  }

  /** Tracks of an album. `known` is an album object the API already returned (e.g. from /me/albums), which saves a request. */
  private async albumTracks(
    id: string,
    known?: { name: string; tracks?: Page<SpTrack> },
  ): Promise<{ name: string; tracks: TrackRec[] }> {
    if (!known?.tracks) {
      const cached = this.albumCache?.getAlbum(id);
      if (cached) return cached;
    }
    const album = known?.tracks ? { name: known.name, tracks: known.tracks } : await this.request<{ name: string; tracks: Page<SpTrack> }>(`/albums/${id}`);
    const tracks: TrackRec[] = [];
    const add = (t: SpTrack) => {
      const rec = this.toTrack(t, album.name);
      if (rec) tracks.push(rec);
    };
    album.tracks.items.forEach(add);
    if (album.tracks.next) for await (const it of this.pages<SpTrack>(album.tracks.next)) add(it);
    if (!known?.tracks) this.albumCache?.putAlbum(id, album.name, tracks);
    return { name: album.name, tracks };
  }

  async fetchLibrary(): Promise<LibrarySnapshot> {
    const snap: LibrarySnapshot = { mode: this.mode, tracks: new Map(), collections: [], failedCollectionIds: [] };
    const addCollection = (id: string, name: string, kind: CollectionRec['kind'], tracks: TrackRec[]) => {
      for (const t of tracks) if (!snap.tracks.has(t.id)) snap.tracks.set(t.id, t);
      snap.collections.push({ id, name, kind, trackIds: tracks.map((t) => t.id) });
    };
    const attempt = async (id: string, label: string, fn: () => Promise<void>) => {
      try {
        await fn();
        this.log.info('Fetched', { collection: label });
      } catch (err) {
        snap.failedCollectionIds.push(id);
        const hint = String(err).includes('HTTP 403')
          ? 'Spotify only returns playlist contents for playlists you own or collaborate on'
          : undefined;
        this.log.warn('Skipping collection (fetch failed)', { collection: label, error: err, hint });
      }
    };

    if (this.mode === 'public') {
      const urls = (this.cfg.SPOTIFY_PLAYLIST_URLS ?? '').split(',').map((u) => u.trim()).filter(Boolean);
      if (urls.length === 0) {
        throw new Error(
          'No SPOTIFY_REFRESH_TOKEN is set. To sync your whole library, run the `auth` command once and set the token it prints. (Public-only mode instead needs SPOTIFY_PLAYLIST_URLS with at least one album URL.)',
        );
      }
      this.log.warn(
        'Public-only mode cannot read playlist contents (Spotify requires a user token); albums work, playlists will be skipped',
      );
      for (const url of urls) {
        const ref = parseSpotifyUrl(url);
        if (!ref) {
          this.log.warn('Ignoring unrecognized Spotify URL', { url });
          continue;
        }
        const id = `${ref.type}:${ref.id}`;
        await attempt(id, id, async () => {
          if (ref.type === 'playlist') {
            const meta = await this.request<{ name: string }>(`/playlists/${ref.id}?fields=name`);
            addCollection(id, meta.name, 'public-playlist', await this.playlistTracks(ref.id));
          } else {
            const a = await this.albumTracks(ref.id);
            addCollection(id, a.name, 'album', a.tracks);
          }
        });
      }
      return snap;
    }

    const me = await this.request<{ id: string }>('/me');
    for await (const pl of this.pages<{ id: string; name: string; owner: { id: string } }>('/me/playlists?limit=50')) {
      const kind = pl.owner.id === me.id ? 'playlist-own' : 'playlist-followed';
      await attempt(`playlist:${pl.id}`, pl.name, async () => {
        addCollection(`playlist:${pl.id}`, pl.name, kind, await this.playlistTracks(pl.id));
      });
    }
    await attempt('liked', 'Liked Songs', async () => {
      const tracks: TrackRec[] = [];
      for await (const it of this.pages<{ track: SpTrack }>('/me/tracks?limit=50')) {
        const t = this.toTrack(it.track);
        if (t) tracks.push(t);
      }
      addCollection('liked', 'Liked Songs', 'liked', tracks);
    });
    for await (const it of this.pages<{ album: { id: string; name: string; tracks?: Page<SpTrack> } }>('/me/albums?limit=50')) {
      await attempt(`album:${it.album.id}`, it.album.name, async () => {
        const a = await this.albumTracks(it.album.id, it.album);
        addCollection(`album:${it.album.id}`, a.name, 'album', a.tracks);
      });
    }
    if (this.cfg.SYNC_FOLLOWED_ARTISTS) await this.addFollowedArtists(snap, addCollection, attempt);
    return snap;
  }

  /** Artists the user follows, via cursor pagination (/me/following needs the user-follow-read scope). */
  private async *followedArtists(): AsyncGenerator<{ id: string; name: string }> {
    let next: string | null = '/me/following?type=artist&limit=50';
    while (next) {
      const page: { artists: Page<{ id: string; name: string }> } = await this.request(next);
      yield* page.artists.items;
      next = page.artists.next;
    }
  }

  /**
   * One collection per followed artist holding their albums and singles. Deluxe editions, re-releases and
   * singles repeat the same songs under different Spotify IDs, so a song is kept once per artist (and skipped
   * when the library already has it) or it would be downloaded several times.
   */
  private async addFollowedArtists(
    snap: LibrarySnapshot,
    addCollection: (id: string, name: string, kind: CollectionRec['kind'], tracks: TrackRec[]) => void,
    attempt: (id: string, label: string, fn: () => Promise<void>) => Promise<void>,
  ): Promise<void> {
    // Same title and artist AND about the same length: separate songs that share a name ("Intro", "Interlude")
    // stay apart, while a deluxe or remastered edition of one song (a second or two off) collapses.
    const SAME_LENGTH_MS = 4000;
    type Seen = Map<string, number[]>;
    const songKey = (t: TrackRec) => `${normalizeTitle(t.title)}|${normalizeArtist(t.artists[0] ?? '')}`;
    const has = (m: Seen, key: string, ms: number) => (m.get(key) ?? []).some((d) => Math.abs(d - ms) <= SAME_LENGTH_MS);
    const add = (m: Seen, key: string, ms: number) => {
      const list = m.get(key);
      if (list) list.push(ms);
      else m.set(key, [ms]);
    };
    const known: Seen = new Map();
    for (const t of snap.tracks.values()) add(known, songKey(t), t.durationMs);
    let artists: { id: string; name: string }[] = [];
    try {
      for await (const a of this.followedArtists()) artists.push(a);
    } catch (err) {
      const hint = String(err).includes('HTTP 403')
        ? 'Re-run `spotilex auth` and update SPOTIFY_REFRESH_TOKEN: the token needs the user-follow-read scope'
        : undefined;
      this.log.warn('Skipping followed artists (fetch failed)', { error: err, hint });
      artists = [];
      // The list is unknown, not empty: do not let the save step delete the stored discographies.
      (snap.failedCollectionPrefixes ??= []).push('artist:');
    }
    this.log.info('Followed artists', { count: artists.length });
    for (const artist of artists) {
      await attempt(`artist:${artist.id}`, `${artist.name} (discography)`, async () => {
        const albums: { id: string; name: string; album_type: string }[] = [];
        for await (const al of this.pages<{ id: string; name: string; album_type: string }>(
          `/artists/${artist.id}/albums?include_groups=album,single&limit=50`,
        )) albums.push(al);
        // Full albums before singles, so a song lives on its album rather than its single.
        albums.sort((a, b) => Number(b.album_type === 'album') - Number(a.album_type === 'album'));
        const tracks: { t: TrackRec; key: string }[] = [];
        // Only merged into `known` once the whole artist succeeded, so a failure part-way does not hide songs
        // from later artists that never got saved.
        const claimed: Seen = new Map();
        for (const al of albums) {
          for (const t of (await this.albumTracks(al.id)).tracks) {
            const key = songKey(t);
            if (has(known, key, t.durationMs) || has(claimed, key, t.durationMs)) continue;
            add(claimed, key, t.durationMs);
            tracks.push({ t, key });
          }
        }
        for (const { t, key } of tracks) add(known, key, t.durationMs);
        addCollection(`artist:${artist.id}`, `${artist.name} (discography)`, 'artist', tracks.map((x) => x.t));
      });
    }
  }
}
