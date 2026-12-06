// Copyright (c) 2026 Hunter Clipper. Licensed under the MIT License; see the LICENSE file.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Store } from '../src/db.js';
import type { LibrarySnapshot, TrackRec } from '../src/types.js';

const track = (id: string): TrackRec => ({
  id, title: `T${id}`, artists: ['A'], album: 'Al', durationMs: 1000, isrc: null, trackNo: 1,
});
const snap = (ids: string[], collId = 'c1', failed: string[] = []): LibrarySnapshot => ({
  mode: 'full',
  tracks: new Map(ids.map((i) => [i, track(i)])),
  collections: [{ id: collId, name: 'List', kind: 'playlist-own', trackIds: ids }],
  failedCollectionIds: failed,
});

let dir: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ass-'));
  store = new Store(dir);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('Store', () => {
  it('saves a snapshot and reports counts', () => {
    store.saveSnapshot(snap(['1', '2']));
    expect(store.counts()).toEqual({ discovered: 2 });
    expect(store.collectionCount()).toBe(1);
  });

  it('applies matches and lists by status', () => {
    store.saveSnapshot(snap(['1', '2']));
    store.applyMatches([
      { id: '1', status: 'matched', confidence: 1, plexKey: 'k' },
      { id: '2', status: 'missing', confidence: 0.1, plexKey: null },
    ]);
    expect(store.list('missing', 10).map((r) => r.id)).toEqual(['2']);
  });

  it('does not re-check tracks past the Plex stage', () => {
    store.saveSnapshot(snap(['1']));
    store.applyMatches([{ id: '1', status: 'missing', confidence: 0, plexKey: null }]);
    expect(store.tracksToMatch()).toHaveLength(1);
  });

  it('preserves status when a track is re-synced', () => {
    store.saveSnapshot(snap(['1']));
    store.applyMatches([{ id: '1', status: 'matched', confidence: 1, plexKey: 'k' }]);
    store.saveSnapshot(snap(['1']));
    expect(store.counts()).toEqual({ matched: 1 });
  });

  it('drops vanished collections but keeps ones that failed to fetch', () => {
    store.saveSnapshot(snap(['1'], 'old'));
    store.saveSnapshot(snap(['1'], 'new', ['old']));
    expect(store.collectionCount()).toBe(2);
    store.saveSnapshot(snap(['1'], 'new'));
    expect(store.collectionCount()).toBe(1);
  });
});

describe('re-checking parked tracks', () => {
  it('un-parks a failed track only when Plex now has it', () => {
    store.saveSnapshot(snap(['f']));
    store.patch('f', { status: 'failed', attempts: 3, lastError: 'boom', nextAttemptAt: '9999-01-01T00:00:00.000Z' });
    expect(store.tracksToMatch().map((t) => t.id)).toEqual(['f']);
    store.applyMatches([{ id: 'f', status: 'missing', confidence: 0, plexKey: null }]);
    expect(store.getTrack('f')!.status).toBe('failed');
    store.applyMatches([{ id: 'f', status: 'matched', confidence: 0.95, plexKey: 'k' }]);
    const t = store.getTrack('f')!;
    expect([t.status, t.plexKey, t.lastError]).toEqual(['matched', 'k', null]);
  });
});

describe('saveSnapshot with an unreadable listing', () => {
  it('keeps every stored collection under a failed prefix, and drops others that vanished', () => {
    store.saveSnapshot({ ...snap(['1'], 'artist:x'), collections: [
      { id: 'artist:x', name: 'X', kind: 'artist', trackIds: ['1'] },
      { id: 'playlist:p', name: 'P', kind: 'playlist-own', trackIds: ['1'] },
    ] });
    store.saveSnapshot({ ...snap(['1'], 'liked'), failedCollectionPrefixes: ['artist:'] });
    expect(store.collectionCount()).toBe(2); // artist:x kept, liked added, playlist:p dropped
  });
});

describe('unchanged syncs', () => {
  const stamp = (id: string) => (store as unknown as { db: import('node:sqlite').DatabaseSync }).db
    .prepare('SELECT updated_at FROM tracks WHERE id = ?').get(id) as { updated_at: string };

  it('does not rewrite tracks or links that did not change, but does notice real changes', () => {
    store.saveSnapshot(snap(['1', '2']));
    const db = (store as unknown as { db: import('node:sqlite').DatabaseSync }).db;
    db.prepare("UPDATE tracks SET updated_at='2000-01-01 00:00:00'").run();
    store.saveSnapshot(snap(['1', '2']));
    expect(stamp('1').updated_at).toBe('2000-01-01 00:00:00');
    const changed = snap(['1', '2']);
    changed.tracks.set('1', { ...track('1'), title: 'Renamed' });
    store.saveSnapshot(changed);
    expect(stamp('1').updated_at).not.toBe('2000-01-01 00:00:00');
    expect(stamp('2').updated_at).toBe('2000-01-01 00:00:00');
    // reordered collection is stored in the new order
    store.saveSnapshot(snap(['2', '1']));
    expect(store.plexKeysFor('c1')).toEqual([]);
    const order = db.prepare('SELECT track_id FROM collection_tracks ORDER BY position').all() as { track_id: string }[];
    expect(order.map((r) => r.track_id)).toEqual(['2', '1']);
  });

  it('applyMatches leaves a row alone when status, confidence and key are unchanged', () => {
    store.saveSnapshot(snap(['1']));
    store.applyMatches([{ id: '1', status: 'matched', confidence: 0.9, plexKey: 'k' }]);
    const db = (store as unknown as { db: import('node:sqlite').DatabaseSync }).db;
    db.prepare("UPDATE tracks SET updated_at='2000-01-01 00:00:00'").run();
    store.applyMatches([{ id: '1', status: 'matched', confidence: 0.9, plexKey: 'k' }]);
    expect(stamp('1').updated_at).toBe('2000-01-01 00:00:00');
    store.applyMatches([{ id: '1', status: 'matched', confidence: 0.95, plexKey: 'k' }]);
    expect(stamp('1').updated_at).not.toBe('2000-01-01 00:00:00');
  });
});

describe('album cache', () => {
  it('round-trips an album and expires old entries', () => {
    store.putAlbum('al1', 'Record', [track('1')]);
    expect(store.getAlbum('al1')).toEqual({ name: 'Record', tracks: [track('1')] });
    (store as unknown as { db: import('node:sqlite').DatabaseSync }).db
      .prepare("UPDATE album_cache SET fetched_at = datetime('now','-31 days')").run();
    expect(store.getAlbum('al1')).toBeUndefined();
  });
});
