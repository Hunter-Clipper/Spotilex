// Copyright (c) 2026 Hunter Clipper. Licensed under the MIT License; see the LICENSE file.
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, relative, posix, resolve, sep } from 'node:path';
import type { Config } from './config.js';
import { requireSettings } from './config.js';
import type { FullTrack, Store } from './db.js';
import { DownloaderClient, DownloaderError, type AudioProvider, type DownloaderLike } from './downloader.js';
import { destinationFor, extensionOf, moveInto } from './importer.js';
import type { Logger } from './logger.js';
import { PlexIndex } from './matcher.js';
import { realMedia, type MediaLike } from './media.js';
import { PlexClient } from './plex.js';
import type { PlexTrack } from './types.js';
import { RateLimiter, sleep } from './util.js';

/** What the pipeline needs from Plex (the real client is wrapped by `plexAdapter`). */
export interface PlexLike {
  scan(localFolder: string): Promise<void>;
  search(title: string): Promise<PlexTrack[]>;
  tracksByArtist(artist: string): Promise<PlexTrack[]>;
  recentTracks(): Promise<PlexTrack[]>;
}

export interface PipelineOptions {
  format: string;
  bitrate: string;
  toleranceSec: number;
  maxAttempts: number;
  /** Attempts for a track the downloader says it can't find; retrying those rarely helps. */
  notFoundMaxAttempts: number;
  cooldownDays: number;
  concurrency: number;
  ratePerMin: number;
  minConfidence: number;
  musicDir: string;
  stagingDir: string;
  pollMs: number;
  jobTimeoutMs: number;
  busyBackoffMs: number;
  plexWaitMs: number;
  plexPollMs: number;
  maxVerifyTries: number;
  /** Stop the run after this many downloader job failures in a row with no success in between. */
  breakerThreshold: number;
}

export interface DownloadSummary {
  dryRun: boolean;
  candidates: number;
  completed: number;
  failed: number;
  deferred: number;
  stopped: number;
  fatal?: string;
  /** Set when the run was cut short because the downloader kept failing every job. */
  breaker?: string;
  /** Why tracks failed or were deferred this run, as normalized reason -> count. */
  reasons: Record<string, number>;
}

export const emptySummary = (dryRun = false): DownloadSummary => ({
  dryRun, candidates: 0, completed: 0, failed: 0, deferred: 0, stopped: 0, reasons: {},
});

/** The downloader accepted the job but could not produce a file (e.g. spotdl crashed). */
class JobFailed extends Error {}
/** The track itself could not be found: says nothing about whether the downloader is healthy. */
const NOT_FOUND = /LookupError: No results found|returned no usable results|SongError: Track no longer exists/i;
/**
 * yt-dlp could not fetch the matched video. Usually that one video (unavailable, age-gated, blocked), and spotdl
 * picks the same one every time, but a run of them can also mean yt-dlp itself is broken or YouTube is blocking us.
 */
const YTDLP_FAILED = /AudioProviderError: YT-DLP download error/i;
/**
 * Where to search for a track's audio. YouTube Music gives the best-tagged audio, so it goes first; once an attempt has
 * failed, plain YouTube is tried because it has far more uploads. Keyed on the attempt count, which only rises when a
 * download attempt really failed (Plex slowness and downloader outages do not count).
 */
export const providerFor = (attempts: number): AudioProvider => (attempts > 0 ? 'youtube' : 'youtube-music');
export type FailureKind = 'not-found' | 'ytdlp' | 'other';
/** Classify a downloader failure message once; everything that treats failures differently branches on this. */
export function failureKind(message: string): FailureKind {
  if (NOT_FOUND.test(message)) return 'not-found';
  return YTDLP_FAILED.test(message) ? 'ytdlp' : 'other';
}
export const isTrackSpecific = (message: string): boolean => failureKind(message) === 'not-found';

/**
 * Collapse a failure message into a stable key so identical errors can be counted together.
 * Downloader errors carry spotdl's raw output after "[spotdl output: ...]", where the useful part is
 * the last "SomethingError: ..." line, not the first characters (usually a harmless warning).
 */
export function reasonKey(message: string): string {
  if (isTrackSpecific(message)) return 'Not found on YouTube Music';
  const text = message.replace(/^downloader failed: /, '').replace(/https?:\/\/\S+/g, '<url>').replace(/\s+/g, ' ').trim();
  const at = text.indexOf(' [spotdl output:');
  const head = at >= 0 ? text.slice(0, at) : text;
  if (at >= 0) {
    const errs = [...text.slice(at).matchAll(/\b[A-Za-z]+(?:Error|Exception): [^|\]]+/g)];
    const last = errs.at(-1);
    if (last) return `${head.replace(/\s*Files in job dir:.*$/, '')} (${last[0].trim()})`.slice(0, 160);
  }
  return head.slice(0, 120);
}

/** Retry later without burning an attempt (downloader busy/unreachable, Plex slow to index). */
class Transient extends Error {}
/** Stop the whole run (e.g. bad API key): retrying other tracks would be pointless. */
class Fatal extends Error {}

type Outcome = 'complete' | 'failed' | 'deferred' | 'stopped';

export class Pipeline {
  private limiter: RateLimiter;
  private fatal?: Fatal;
  private tripped?: string;
  private jobFailStreak = 0;
  private ytdlpFailStreak = 0;
  private reasons: Record<string, number> = {};

  constructor(
    private o: PipelineOptions,
    private store: Store,
    private log: Logger,
    private downloader: DownloaderLike,
    private plex: PlexLike,
    private media: MediaLike,
    private signal?: AbortSignal,
  ) {
    this.limiter = new RateLimiter(o.ratePerMin);
  }

  async run(tracks: FullTrack[]): Promise<DownloadSummary> {
    const summary = emptySummary();
    summary.candidates = tracks.length;
    await mkdir(this.o.stagingDir, { recursive: true, mode: 0o775 });
    const queue = [...tracks];
    this.tripped = undefined;
    this.jobFailStreak = 0;
    this.ytdlpFailStreak = 0;
    this.reasons = {};
    const worker = async () => {
      for (;;) {
        if (this.fatal || this.tripped || this.signal?.aborted) return;
        const t = queue.shift();
        if (!t) return;
        const outcome = await this.advance(t);
        if (outcome === 'complete') summary.completed++;
        else if (outcome === 'failed') summary.failed++;
        else if (outcome === 'deferred') summary.deferred++;
        else summary.stopped++;
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.o.concurrency, tracks.length) }, worker));
    summary.stopped += queue.length;
    if (this.fatal) summary.fatal = this.fatal.message;
    if (this.tripped) summary.breaker = this.tripped;
    summary.reasons = this.reasons;
    return summary;
  }

  /** The track's latest stored state (the copy we hold may be stale), or our copy if it is gone. */
  private current(t: FullTrack): FullTrack {
    return this.store.getTrack(t.id) ?? t;
  }

  private label(t: FullTrack): string {
    return `${t.artists[0] ?? '?'} - ${t.title}`;
  }

  /** Fields shared by every per-track log line, so a line can be traced to the DB row and downloader job. */
  private ctx(t: FullTrack): Record<string, unknown> {
    const cur = this.current(t);
    return { track: this.label(t), id: t.id, status: cur.status, ...(cur.jobId ? { job: cur.jobId } : {}) };
  }

  /** Drive one track as far as it will go. Every step persists, so a restart resumes here. */
  private async advance(start: FullTrack): Promise<Outcome> {
    let t = start;
    let resubmits = 0;
    const began = Date.now();
    try {
      for (;;) {
        if (this.signal?.aborted) return 'stopped';
        switch (t.status) {
          case 'missing':
            t = await this.submit(t);
            break;
          case 'downloading': {
            const next = await this.waitAndFetch(t);
            if (next.status === 'missing' && ++resubmits > 3) throw new Error('downloader kept losing the job');
            t = next;
            break;
          }
          case 'downloaded':
            t = await this.importTrack(t);
            break;
          case 'imported':
            t = await this.verifyInPlex(t);
            break;
          case 'complete':
            this.log.info('Complete', { track: this.label(t), id: t.id, ms: Date.now() - began });
            return 'complete';
          default:
            return 'failed';
        }
      }
    } catch (err) {
      if (err instanceof Fatal) {
        this.fatal = err;
        this.log.error(err.message);
        return 'deferred';
      }
      if (err instanceof JobFailed && this.noteJobFailure(err.message)) {
        return this.deferBroken(t, err.message);
      }
      if (err instanceof Transient || (err instanceof DownloaderError && err.transient)) {
        return this.defer(t, err.message);
      }
      return this.fail(t, err instanceof Error ? err.message : String(err));
    }
  }

  private note(reason: string): void {
    const key = reasonKey(reason);
    this.reasons[key] = (this.reasons[key] ?? 0) + 1;
  }

  /** Count a downloader job failure; true once the streak says the downloader itself is broken. */
  private noteJobFailure(reason: string): boolean {
    if (this.tripped) return true;
    const kind = failureKind(reason);
    // A track that simply isn't on YouTube Music says nothing about the downloader's health.
    if (kind === 'not-found') return false;
    // Per-video yt-dlp failures are common, so they get a looser, separate limit before we call the downloader broken.
    if (kind === 'ytdlp') {
      if (++this.ytdlpFailStreak < this.o.breakerThreshold * 3) return false;
      this.jobFailStreak = this.ytdlpFailStreak;
    } else if (++this.jobFailStreak < this.o.breakerThreshold) return false;
    this.tripped = `downloader failed ${this.jobFailStreak} jobs in a row (latest: ${reasonKey(reason)}); stopping so tracks don't burn retries`;
    this.log.error('Downloader looks broken, stopping this run', { streak: this.jobFailStreak, reason: reasonKey(reason) });
    return true;
  }

  /** Back off a track without counting an attempt: the downloader is at fault, not the track. */
  private async deferBroken(t: FullTrack, reason: string): Promise<Outcome> {
    this.note(reason);
    const where = this.ctx(t);
    const cur = this.current(t);
    if (cur.jobId) await this.downloader.deleteJob(cur.jobId).catch(() => undefined);
    const retryAt = new Date(Date.now() + 30 * 60_000).toISOString();
    this.store.patch(t.id, { status: 'missing', jobId: null, lastError: reason, nextAttemptAt: retryAt });
    this.log.warn('Deferred (downloader broken)', { ...where, retryAt, reason });
    return 'deferred';
  }

  private defer(t: FullTrack, reason: string): Outcome {
    this.note(reason);
    this.log.warn('Deferred', { ...this.ctx(t), reason });
    const cur = this.current(t);
    // Nothing started yet: wait before trying again. Otherwise stay where we are and resume next run.
    if (cur.status === 'missing') {
      this.store.patch(t.id, { nextAttemptAt: new Date(Date.now() + 10 * 60_000).toISOString(), lastError: reason });
    } else {
      this.store.patch(t.id, { lastError: reason });
    }
    return 'deferred';
  }

  private async fail(t: FullTrack, reason: string): Promise<Outcome> {
    this.note(reason);
    const where = this.ctx(t); // before the patch below clears the job and status
    const cur = this.current(t);
    if (cur.jobId) await this.downloader.deleteJob(cur.jobId).catch(() => undefined);
    if (cur.stagedPath) await rm(cur.stagedPath, { force: true });
    const attempts = cur.attempts + 1;
    const limit = isTrackSpecific(reason) ? Math.min(this.o.maxAttempts, this.o.notFoundMaxAttempts) : this.o.maxAttempts;
    const parked = attempts >= limit || cur.status === 'imported';
    const now = Date.now();
    const retryAt = new Date(now + (parked ? this.o.cooldownDays * 86_400_000 : 5 * 60_000 * 2 ** (attempts - 1))).toISOString();
    this.store.patch(t.id, {
      status: parked ? 'failed' : 'missing',
      attempts,
      jobId: null,
      stagedPath: null,
      lastError: reason,
      nextAttemptAt: retryAt,
    });
    this.log.warn(parked ? 'Failed (parked)' : 'Attempt failed, will retry', {
      ...where, attempt: attempts, of: limit, retryAt, reason,
    });
    return parked ? 'failed' : 'deferred';
  }

  private fresh(id: string): FullTrack {
    const t = this.store.getTrack(id);
    if (!t) throw new Error(`track ${id} vanished`);
    return t;
  }

  private async submit(t: FullTrack): Promise<FullTrack> {
    if (!(await this.limiter.take(this.signal))) return t; // shutting down: do not start a new job
    for (let i = 0; ; i++) {
      try {
        const provider = providerFor(this.current(t).attempts);
        const job = await this.downloader.createJob(t.id, this.o.format, this.o.bitrate, provider);
        this.store.patch(t.id, { status: 'downloading', jobId: job.job_id, lastError: null });
        this.log.info('Download started', { track: this.label(t), id: t.id, job: job.job_id, provider });
        return this.fresh(t.id);
      } catch (err) {
        if (err instanceof DownloaderError && err.kind === 'auth') throw new Fatal(err.message);
        if (err instanceof DownloaderError && err.kind === 'busy' && i < 4 && !this.signal?.aborted) {
          this.log.warn('Downloader busy, backing off', { attempt: i + 1 });
          await sleep(this.o.busyBackoffMs * (i + 1), this.signal);
          if (!(await this.limiter.take(this.signal))) return t;
          continue;
        }
        throw err;
      }
    }
  }

  private async waitAndFetch(t: FullTrack): Promise<FullTrack> {
    const jobId = t.jobId;
    if (!jobId) {
      this.store.patch(t.id, { status: 'missing' });
      return this.fresh(t.id);
    }
    const deadline = Date.now() + this.o.jobTimeoutMs;
    for (;;) {
      let job;
      try {
        job = await this.downloader.getJob(jobId);
      } catch (err) {
        if (err instanceof DownloaderError && err.kind === 'notfound') {
          this.log.warn('Downloader lost the job (restart?), resubmitting', { track: this.label(t) });
          this.store.patch(t.id, { status: 'missing', jobId: null });
          return this.fresh(t.id);
        }
        if (err instanceof DownloaderError && err.kind === 'auth') throw new Fatal(err.message);
        throw err;
      }
      if (job.status === 'done') {
        const ext = extensionOf(job.filename ?? '');
        if (!ext || ext === '.zip') throw new Error(`unexpected download "${job.filename}"`);
        const dest = join(this.o.stagingDir, `${t.id}${ext}`);
        await this.downloader.fetchFile(jobId, dest);
        await this.downloader.deleteJob(jobId).catch(() => undefined);
        this.jobFailStreak = 0;
        this.ytdlpFailStreak = 0;
        this.store.patch(t.id, { status: 'downloaded', stagedPath: dest, jobId: null });
        return this.fresh(t.id);
      }
      if (job.status === 'failed') throw new JobFailed(`downloader failed: ${job.error ?? 'unknown error'}`);
      if (Date.now() > deadline) throw new Error('timed out waiting for the downloader');
      if (this.signal?.aborted) return t;
      await sleep(this.o.pollMs, this.signal);
    }
  }

  private async importTrack(t: FullTrack): Promise<FullTrack> {
    const staged = t.stagedPath;
    if (!staged || !(await stat(staged).then(() => true, () => false))) {
      this.store.patch(t.id, { status: 'missing', stagedPath: null });
      return this.fresh(t.id);
    }
    const ext = extensionOf(staged);
    const check = await this.media.check(staged, t, this.o.toleranceSec, ext !== '.mp3');
    if (!check.ok) {
      const q = join(this.o.stagingDir, 'quarantine', `${t.id}${ext}`);
      await mkdir(dirname(q), { recursive: true });
      await rename(staged, q).catch(() => undefined);
      throw new Error(`file check failed: ${check.reason} (kept in quarantine)`);
    }
    if (ext === '.mp3') await this.media.writeTags(staged, t);
    const { file } = destinationFor(this.o.musicDir, t, ext);
    const result = await moveInto(staged, file);
    this.log.info(result === 'moved' ? 'Imported' : 'Already in library, skipped copy', { file });
    this.store.patch(t.id, { status: 'imported', finalPath: file, stagedPath: null, verifyTries: 0 });
    return this.fresh(t.id);
  }

  private async verifyInPlex(t: FullTrack): Promise<FullTrack> {
    if (!t.finalPath) {
      this.store.patch(t.id, { status: 'missing' });
      return this.fresh(t.id);
    }
    const tries = t.verifyTries + 1;
    this.store.patch(t.id, { verifyTries: tries });
    // A Plex outage says nothing about the imported file, so retry later instead of parking the track.
    await this.plex.scan(dirname(t.finalPath)).catch((err: unknown) => {
      throw new Transient(`Plex scan failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    const deadline = Date.now() + this.o.plexWaitMs;
    const matchOpts = { minConfidence: this.o.minConfidence, strictAlbum: false };
    // Library-relative path of the file we imported, e.g. "Artist/Album/03 - Title.mp3".
    const suffix = relative(resolve(this.o.musicDir), resolve(t.finalPath)).split(sep).join('/').normalize('NFC');
    const byPath = (pool: PlexTrack[]) =>
      pool.find((p) => (p.files ?? []).some((f) => f.normalize('NFC') === suffix || f.normalize('NFC').endsWith(`/${suffix}`)));
    const done = (key: string) => {
      this.store.patch(t.id, { status: 'complete', plexKey: key, lastError: null, nextAttemptAt: null });
      return this.fresh(t.id);
    };
    let recent: PlexTrack[] = [];
    let byTitle: PlexTrack[] = [];
    let byArtist: PlexTrack[] = [];
    for (let poll = 0; ; poll++) {
      // 1. Exact: does Plex list a track whose file is the one we just imported?
      recent = await this.plex.recentTracks().catch((err: unknown) => {
        this.log.debug('Plex recent-tracks lookup failed', { error: err });
        return [] as PlexTrack[];
      });
      const hit = byPath(recent);
      if (hit) return done(hit.key);

      // The recently-added list is the cheap, usual hit. The title and artist searches are heavier (the artist one can
      // pull a whole discography), so they only run on every third poll.
      if (poll % 3 !== 0) {
        if (Date.now() > deadline || this.signal?.aborted) break;
        await sleep(this.o.plexPollMs, this.signal);
        continue;
      }
      byTitle = await this.plex.search(t.title).catch((err: unknown) => {
        this.log.debug('Plex title search failed', { error: err });
        return [] as PlexTrack[];
      });
      const titleHit = byPath(byTitle);
      if (titleHit) return done(titleHit.key);
      byArtist = await this.plex.tracksByArtist(t.artists[0] ?? '').catch((err: unknown) => {
        this.log.debug('Plex artist lookup failed', { error: err });
        return [] as PlexTrack[];
      });
      const artistHit = byPath(byArtist);
      if (artistHit) return done(artistHit.key);

      // 2. Fallback only when Plex returned no file paths at all (older servers): compare title/artist.
      const pool = [...recent, ...byTitle, ...byArtist];
      if (!pool.some((p) => (p.files ?? []).length > 0)) {
        for (const candidates of [byTitle, byArtist]) {
          const found = new PlexIndex(candidates).match(t, matchOpts);
          if (found.status === 'matched') return done(found.plexKey!);
        }
      }
      if (Date.now() > deadline || this.signal?.aborted) break;
      await sleep(this.o.plexPollMs, this.signal);
    }
    const sample = [...byTitle, ...byArtist].slice(0, 5).map((p) => `${p.artist} - ${p.title}`);
    this.log.warn('Plex does not list the imported track yet', {
      track: this.label(t),
      wanted: { title: t.title, artists: t.artists, album: t.album },
      recentTrackCount: recent.length,
      titleSearchHits: byTitle.length,
      artistTrackCount: byArtist.length,
      expectedPathEnd: suffix,
      plexFilesSeen: [...recent, ...byTitle, ...byArtist].flatMap((p) => p.files ?? []).slice(0, 3),
      sample,
      file: t.finalPath,
    });
    if (tries >= this.o.maxVerifyTries) throw new Error(`imported to ${t.finalPath} but Plex never listed it`);
    throw new Transient('imported, waiting for Plex to index it');
  }
}

export function optionsFromConfig(cfg: Config): PipelineOptions {
  return {
    format: cfg.DOWNLOAD_FORMAT,
    bitrate: cfg.DOWNLOAD_BITRATE,
    toleranceSec: cfg.DURATION_TOLERANCE_SEC,
    maxAttempts: cfg.RETRY_MAX_ATTEMPTS,
    notFoundMaxAttempts: cfg.NOT_FOUND_MAX_ATTEMPTS,
    cooldownDays: cfg.RETRY_COOLDOWN_DAYS,
    concurrency: cfg.DOWNLOAD_CONCURRENCY,
    ratePerMin: cfg.DOWNLOAD_RATE_PER_MIN,
    minConfidence: cfg.MATCH_MIN_CONFIDENCE,
    musicDir: cfg.MUSIC_DIR,
    stagingDir: cfg.STAGING_DIR ?? join(cfg.CONFIG_DIR, 'staging'),
    pollMs: 3000,
    jobTimeoutMs: 15 * 60_000,
    busyBackoffMs: 30_000,
    plexWaitMs: 90_000,
    plexPollMs: 6000,
    maxVerifyTries: 3,
    breakerThreshold: 5,
  };
}

/** Stage 4-5: submit missing tracks to the downloader, import, verify. Honors DRY_RUN and AUTO_DOWNLOAD. */
export async function runDownloads(cfg: Config, store: Store, log: Logger, signal?: AbortSignal): Promise<DownloadSummary> {
  if (!cfg.AUTO_DOWNLOAD) {
    log.info('Auto-download is off (AUTO_DOWNLOAD=false); skipping downloads');
    return emptySummary();
  }
  if (!cfg.DRY_RUN) store.reviveFailed(); // a dry run must not change any track's state
  const resumable = store.resumable();
  const eligible = store.eligibleMissing(cfg.MAX_DOWNLOADS_PER_RUN);

  if (cfg.DRY_RUN) {
    log.info('[dry-run] downloads that would run', { resume: resumable.length, new: eligible.length });
    for (const t of eligible.slice(0, 50)) log.info(`[dry-run] would download: ${t.artists[0]} - ${t.title}`);
    if (eligible.length > 50) log.info(`[dry-run] ...and ${eligible.length - 50} more`);
    return { ...emptySummary(true), candidates: resumable.length + eligible.length };
  }

  requireSettings(cfg, ['DOWNLOADER_URL', 'DOWNLOADER_API_KEY', 'PLEX_URL', 'PLEX_TOKEN']);
  const opts = optionsFromConfig(cfg);
  const plexClient = new PlexClient(cfg.PLEX_URL, cfg.PLEX_TOKEN, log);
  const library = await plexClient.resolveLibrary(cfg.PLEX_MUSIC_LIBRARY);
  const plexRoot = PlexClient.rootOf(library);
  const plex: PlexLike = {
    search: (title) => plexClient.searchTracks(library, title),
    tracksByArtist: (artist) => plexClient.tracksByArtist(library, artist),
    recentTracks: () => plexClient.recentTracks(library),
    scan: async (localFolder) => {
      if (!plexRoot) return plexClient.scan(library);
      const rel = relative(resolve(opts.musicDir), resolve(localFolder)).split(/[\\/]/).join('/');
      return plexClient.scan(library, posix.join(plexRoot, rel));
    },
  };
  const pipeline = new Pipeline(
    opts, store, log, new DownloaderClient(cfg.DOWNLOADER_URL, cfg.DOWNLOADER_API_KEY), plex, realMedia, signal,
  );
  log.info('Running downloads', { resume: resumable.length, new: eligible.length });
  const summary = await pipeline.run([...resumable, ...eligible]);
  log.info('Downloads finished', { ...summary });
  return summary;
}
