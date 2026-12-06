// Copyright (c) 2026 Hunter Clipper. Licensed under the MIT License; see the LICENSE file.
export interface TrackRec {
  id: string; // Spotify track ID
  title: string;
  artists: string[];
  album: string;
  durationMs: number;
  isrc: string | null;
  trackNo: number | null;
}

export type CollectionKind = 'playlist-own' | 'playlist-followed' | 'public-playlist' | 'liked' | 'album' | 'artist';

export interface CollectionRec {
  id: string;
  name: string;
  kind: CollectionKind;
  trackIds: string[];
}

export interface LibrarySnapshot {
  mode: 'full' | 'public';
  tracks: Map<string, TrackRec>;
  collections: CollectionRec[];
  /** Collections that failed to fetch this run: keep their stored rows untouched. */
  failedCollectionIds: string[];
  /** Id prefixes (e.g. "artist:") whose whole listing failed to fetch: keep every stored collection with that prefix. */
  failedCollectionPrefixes?: string[];
}

export interface PlexTrack {
  key: string;
  title: string;
  artist: string; // grandparentTitle (album artist)
  trackArtist: string | null; // originalTitle, when Plex has a per-track artist
  album: string;
  /** File paths Plex has for this track (Media[].Part[].file), as Plex sees them. */
  files?: string[];
}

export type MatchStatus = 'matched' | 'review' | 'missing';
