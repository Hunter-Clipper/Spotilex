<p align="center"><img src="assets/icon.png" width="128" alt="Two arrows chasing each other around an equalizer"></p>

# Spotilex

> The ultimate tool to sync Spotify to Plex: find what's missing, auto-download it, and keep your playlists in sync.

*Formerly AutoSpotifySync.* Existing installs: change the container image to `ghcr.io/hunter-clipper/spotilex:latest`; your `/config` data and settings carry over unchanged.

Sync your Spotify library into a local SQLite database, cross-reference it with your Plex
music library, and report what is missing. It can also download the missing tracks (via a
companion [spotify-downloader](https://github.com/Hunter-Clipper/spotify-downloader) API),
tag and import them, verify them in Plex, and mirror your playlists into Plex. See
[PLAN.md](PLAN.md) for the design.

**Status:** 0.1.x, in daily use on Unraid. Expect rough edges and please report them.

## How it works
1. **Sync** your Spotify library (playlists, Liked Songs, saved albums, and optionally followed artists' discographies) into SQLite.
2. **Match** every track against your Plex library (fuzzy artist and title; any release of a
   song counts). Low-confidence matches go to a `review` list.
3. **Download** (opt-in) each missing track via the downloader API, one job per track,
   rate-limited and capped per run.
4. **Check** the file (size, readable, duration within tolerance of Spotify's), **tag** it,
   and **import** it to `Artist/Album/NN - Title.ext` under `/music`.
5. **Verify**: trigger a Plex scan of just that folder and confirm Plex lists the track.
   Only then is it marked complete. Failures retry with backoff, then park for review.

6. **Playlists** (opt-in, `PLEX_SYNC_PLAYLISTS=true`): mirror each Spotify playlist and Liked
   Songs into a Plex playlist with the **same name**, containing the tracks you have, in
   Spotify's order. It fills in as downloads complete. One way only (Spotify to Plex): edits to
   the Plex copy are overwritten. Only playlists this tool created are ever changed or deleted;
   a same-named playlist you made yourself is left alone. Set `PLEX_PLAYLISTS_DRY_RUN=true` to
   preview what it would do (logged, nothing changed) while downloads stay live. Saved albums are not turned into
   playlists. Run it on demand with the `playlists` command.

## What gets synced
| From Spotify | Synced |
|---|---|
| Your own and collaborative playlists | Yes |
| Playlists you follow (made by others) | Yes, unless Spotify refuses to return them to your app (see limits below); those are skipped with a warning |
| Liked Songs | Yes |
| Saved albums | Yes |
| Followed artists' discographies (albums and singles) | Only with `SYNC_FOLLOWED_ARTISTS=true` ("Download artist discography if followed"). Needs the `user-follow-read` scope: re-run `auth` if your token is older. Each song is kept once across deluxe editions and singles. |
| Podcasts, audiobooks, local files, "appears on" and compilation releases | No |

Nothing is ever written back to Spotify. Tracks that stop being in any synced collection stop being matched or
downloaded; files already in Plex stay.

**Safe by default:** `AUTO_DOWNLOAD=false` and `DRY_RUN=true`. To go live set
`AUTO_DOWNLOAD=true` **and** `DRY_RUN=false`. A dry run logs exactly what would be downloaded.

> **Legal:** intended for personal use with music you are entitled to have. You are
> responsible for complying with the terms of the services you use and the laws that apply
> to you.

## Spotify access modes
| Mode | Needs | Sees |
|---|---|---|
| Public-only | `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`, `SPOTIFY_PLAYLIST_URLS` | Listed **albums** only (see limits) |
| Full library | Above, plus `SPOTIFY_REFRESH_TOKEN` | Your playlists, Liked Songs, saved albums, and (opt-in) followed artists |

Generate the refresh token once with the built-in command. It works from any machine: you
approve in your own browser, then paste the (failed-to-load) redirect URL back.
Register `http://127.0.0.1:8888/callback` as a redirect URI in your Spotify app first
(Spotify does not allow `localhost`; set `SPOTIFY_REDIRECT_URI` to use a different one).

```bash
docker run --rm -it -e SPOTIFY_CLIENT_ID=... -e SPOTIFY_CLIENT_SECRET=... spotilex auth
```

### Spotify API limits to know about
Per Spotify's February 2026 API changes (which apply to apps in development mode):
- Apps in development mode may only get the contents of playlists **you own or collaborate on**.
  Whether playlists you merely follow work depends on Spotify's rules for your app; a refused one is
  skipped with a warning ("Skipping collection" in the logs) and the rest of the sync continues.
- A client-credentials token (no user) cannot read playlist contents, so public-only mode
  only works for albums.
- Development-mode apps allow 5 allowlisted users, and the app owner needs Premium.
- Refresh tokens last about 6 months, then you must generate a new one.

## Settings
Set these as environment variables (the Unraid template exposes all of them). Blank means the default.

| Setting | Default | What it does |
|---|---|---|
| `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET` | required | Your Spotify app credentials |
| `SPOTIFY_REFRESH_TOKEN` | none | Enables full-library mode (generate with `auth`) |
| `SPOTIFY_REDIRECT_URI` | `http://127.0.0.1:8888/callback` | Redirect URI used by `auth` |
| `SPOTIFY_PLAYLIST_URLS` | none | Public-only mode: album URLs to sync |
| `SYNC_FOLLOWED_ARTISTS` | `false` | Also sync every album and single of artists you follow |
| `PLEX_URL`, `PLEX_TOKEN` | required | Your Plex server |
| `PLEX_MUSIC_LIBRARY` | auto-detect | Music library name (needed if you have several) |
| `PLEX_SYNC_PLAYLISTS` | `false` | Mirror Spotify playlists and Liked Songs into Plex playlists |
| `PLEX_PLAYLISTS_DRY_RUN` | `false` | Log what playlist sync would do without changing Plex |
| `PLEX_PLAYLIST_DELETE_REMOVED` | `true` | Delete the Plex copy of a playlist you removed from Spotify (only ones this tool made) |
| `DOWNLOADER_URL`, `DOWNLOADER_API_KEY` | none | The spotify-downloader API (needed for downloads) |
| `AUTO_DOWNLOAD` | `false` | Download missing tracks |
| `DRY_RUN` | `true` | Log instead of downloading or changing Plex. Must be `false` for anything to happen |
| `MAX_DOWNLOADS_PER_RUN` | `50` | Cap per run (`0` = unlimited) |
| `DOWNLOAD_CONCURRENCY` | `2` | Parallel downloads (1-5) |
| `DOWNLOAD_RATE_PER_MIN` | `8` | Job submissions per minute (1-10) |
| `DOWNLOAD_FORMAT`, `DOWNLOAD_BITRATE` | `mp3`, `320k` | Output format (`mp3`, `flac`, `wav`, `ogg`) and bitrate |
| `RETRY_MAX_ATTEMPTS` | `3` | Attempts before a track is parked as failed |
| `NOT_FOUND_MAX_ATTEMPTS` | `2` | Attempts for a track the downloader cannot find (never above the above) |
| `RETRY_COOLDOWN_DAYS` | `7` | Days a parked track waits before being retried automatically |
| `MATCH_MIN_CONFIDENCE` | `0.85` | Score at which a Plex match counts as found (below 0.70 is missing, between goes to `review`) |
| `MATCH_STRICT_ALBUM` | `false` | Require the album to match too |
| `DURATION_TOLERANCE_SEC` | `12` | Allowed difference between the download's length and Spotify's |
| `SYNC_INTERVAL` | `6h` | Daemon cycle (a positive number plus `s`, `m`, `h` or `d`) |
| `NOTIFY_URL`, `NOTIFY_ON` | none, `changes` | Discord, Slack or Gotify webhook, and whether to notify `always` or only on `changes` |
| `LOG_LEVEL`, `LOG_FORMAT` | `info`, `text` | `debug`/`info`/`warn`/`error`; `text` or `json` |
| `MUSIC_DIR` | `/music` | Where imported files go (the share Plex reads) |
| `STAGING_DIR` | `<config>/staging` | Where downloads wait before import |
| `CONFIG_DIR` | `/config` in the image | Database, logs and staging |

## When tracks fail to download
Run `spotilex failed` to see why. The common reasons:
- **"No results found" / "Not found on YouTube Music":** the first attempt searches YouTube Music; the retry searches plain
  YouTube, which has far more uploads. Tracks neither finds are parked. Obscure remixes and some game soundtracks end up here.
- **"YT-DLP download error":** the chosen video is blocked or unavailable.
- **"Track no longer exists":** Spotify removed it. This cannot be recovered.
- **"file check failed ... (kept in quarantine)":** the download was the wrong length (often a different edit).
  The file is kept in `staging/quarantine`.
- **"Plex never listed it":** the file was imported but Plex did not index it. Check the library path mapping.

Add a track to Plex by hand and the next sync notices it and clears the failure. `spotilex retry` re-queues
everything that failed.

## Run
```bash
cp .env.example .env   # fill in values; never commit .env
docker build -t spotilex .
docker run --rm --env-file .env -v /path/to/appdata/spotilex:/config spotilex sync
docker run --rm --env-file .env -v /path/to/appdata/spotilex:/config spotilex missing
```
The container runs as `99:100` (Unraid `nobody:users`); `/config` must be writable by it.

Commands: `daemon` (container default), `run` (one full pass), `sync`, `status`,
`missing`, `review`, `failed`, `retry [trackId]`, `playlists`, `auth`. Run any of them by appending the
command to the `docker run` line.
In a running container, use `docker exec <container> spotilex <command>`, e.g. `spotilex retry`.

Unraid: a template is in [`unraid/spotilex.xml`](unraid/spotilex.xml). The
container needs `/config` (appdata) and `/music` (the same share Plex reads) mounted
read-write, and runs as `99:100`.

Notifications: set `NOTIFY_URL` to a Discord, Slack or Gotify webhook.

## Develop
```bash
npm ci
npm test
npm run typecheck
npm run dev -- status
```
Requires Node 22.13+ (uses built-in `node:sqlite`); the Docker image runs Node 26.

## License
[MIT](LICENSE) © 2026 Hunter Clipper
