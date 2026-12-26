import os
import re
import sys
import json
import time
import shutil
import atexit
import tempfile
import argparse
import io
import traceback
import contextlib
import concurrent.futures
from pathlib import Path
from ytmusicapi import YTMusic
from ffmpeg_path import ffmpeg_exe

# yt_dlp (about half a second to import), loudness and requests are imported
# inside the commands that use them, so a search or an album page does not
# pay for yt-dlp. `player.yt_dlp` (and the other two) still resolve, for the
# tests that patch them.
_LAZY_MODULES = ("yt_dlp", "loudness", "requests")


def __getattr__(name):
    if name in _LAZY_MODULES:
        import importlib
        return importlib.import_module(name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")

# ============= CONFIG =============
# MUSIC_DIR resolves relative to this script (not cwd) so the web app can
# spawn it from any working directory. Override with the MUSIC_DIR env var.
MUSIC_DIR = Path(os.environ.get("MUSIC_DIR", Path(__file__).parent / "my_music"))
MUSIC_DIR.mkdir(parents=True, exist_ok=True)

yt = YTMusic()  # Works anonymously. For better results, use OAuth later.


# ytmusicapi fetches music.youtube.com's home page ONCE per process to learn
# an anonymous "visitor id" before its first request. Every helper run is a
# fresh process, so every search / recommended / lyrics call paid that extra
# round trip (about a second). The id is long-lived and not tied to a person,
# so a run keeps it in a small file and the next run starts with it. A file
# that is missing, unreadable or older than the TTL just means the normal
# fetch happens, and its answer is saved for the next run.
VISITOR_ID_TTL_SEC = 12 * 3600
VISITOR_ID_FILE = MUSIC_DIR / ".ytm-visitor.json"
_visitor_seeded = False


def _load_visitor_id(path=None, now=None):
    """The saved visitor id, or None when absent, stale or unreadable."""
    try:
        data = json.loads((path or VISITOR_ID_FILE).read_text())
        vid = data.get("visitorId")
        at = float(data.get("savedAt", 0))
        if isinstance(vid, str) and vid and (now if now is not None else time.time()) - at < VISITOR_ID_TTL_SEC:
            return vid
    except Exception:
        pass
    return None


def _save_visitor_id(vid, path=None, now=None):
    target = path or VISITOR_ID_FILE
    try:
        fd, tmp = tempfile.mkstemp(dir=target.parent, prefix=".ytm-visitor-", suffix=".tmp")
        with os.fdopen(fd, "w") as out:
            json.dump({"visitorId": vid, "savedAt": now if now is not None else time.time()}, out)
        os.replace(tmp, target)
    except Exception as e:
        print(f"[visitor] could not save the visitor id ({e})", file=sys.stderr)


def seed_visitor_id(client, path=None, now=None):
    """Hand `client` the saved visitor id so its first request skips the
    home-page fetch. Returns True when it was seeded. On a miss, remembers to
    save whatever the client fetches itself (see _save_fetched_visitor_id)."""
    global _visitor_seeded
    try:
        vid = _load_visitor_id(path, now)
        if not vid:
            return False
        from ytmusicapi.helpers import initialize_headers
        headers = initialize_headers()
        headers["X-Goog-Visitor-Id"] = vid
        client.__dict__["base_headers"] = headers  # a cached_property, so this IS its value
        _visitor_seeded = True
        return True
    except Exception as e:
        print(f"[visitor] not seeded ({e})", file=sys.stderr)
        return False


def _save_fetched_visitor_id(client, path=None, now=None):
    """After a run that fetched its own visitor id, keep it for the next."""
    global _visitor_seeded
    if _visitor_seeded:
        return
    try:
        vid = client.__dict__.get("base_headers", {}).get("X-Goog-Visitor-Id")
        if isinstance(vid, str) and vid:
            _save_visitor_id(vid, path, now)
            _visitor_seeded = True  # saved once; a long-lived `serve` need not save it again
    except Exception:
        pass


seed_visitor_id(yt)
atexit.register(lambda: _save_fetched_visitor_id(yt))


def _cookie_opts():
    """yt-dlp cookie config to get past YouTube's intermittent "Sign in to
    confirm you're not a bot" 403s on info/stream/download. Set ONE of these
    env vars on the host (a logged-in YouTube session helps most):
      YTDLP_COOKIE_FILE=/path/to/cookies.txt        (Netscape format, LF newlines)
      YTDLP_COOKIES_FROM_BROWSER=firefox            (or chrome/chromium/brave/edge/
                                                     safari; "firefox:profile" to
                                                     pick a profile)
    Returns a dict to splat into ydl_opts; empty when neither is set, so the
    anonymous path is unchanged by default."""
    cookie_file = os.environ.get("YTDLP_COOKIE_FILE", "").strip()
    if cookie_file:
        return {"cookiefile": _cookie_copy(cookie_file)}
    browser = os.environ.get("YTDLP_COOKIES_FROM_BROWSER", "").strip()
    if browser:
        name, _, profile = browser.partition(":")
        return {"cookiesfrombrowser": (name, profile or None, None, None)}
    return {}


# yt-dlp saves its cookie jar back to the cookie file when a run ends, by
# truncating the file and writing it again. Several player.py runs share the
# file at once, so a run that loaded it mid-save read it empty and then saved
# that empty jar back, and the session was gone for good. Each run hands
# yt-dlp its own copy instead (yt-dlp writes back to the copy), removed when
# the run ends. A run killed outright (the web server's timeout) cannot
# remove its copy, so each run first sweeps the copies of runs that are gone.
# Beside the cookie file by default (None), not in a shared /tmp.
# A run that ends well hands the cookies YouTube rotated back to the
# original (_save_cookie_copy), so the session stays as fresh as before.
COOKIE_COPY_DIR: Path | None = None
_cookie_copy_path: str | None = None
# (the original, resolved; the bytes this run's copy started from)
_cookie_copy_source: tuple[Path, bytes] | None = None


def _cookie_copy(cookie_file: str) -> str:
    """This run's private copy of the cookie file. The original when no copy
    can be made (yt-dlp then reports an unreadable file itself)."""
    global _cookie_copy_path, _cookie_copy_source
    if _cookie_copy_path:
        return _cookie_copy_path
    folder = COOKIE_COPY_DIR or Path(cookie_file).resolve().parent / ".ember-cookies"
    try:
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        _sweep_cookie_copies(folder)
        fd, copy = tempfile.mkstemp(dir=folder, prefix=f"{os.getpid()}-", suffix=".txt")
    except OSError as e:
        print(f"[cookies] no private copy ({e}); using {cookie_file} itself", file=sys.stderr)
        return cookie_file
    try:
        with os.fdopen(fd, "wb") as out, open(cookie_file, "rb") as src:
            started_from = src.read()
            out.write(started_from)
    except OSError:
        _remove_quietly(copy)
        return cookie_file
    _cookie_copy_path = copy
    _cookie_copy_source = (Path(cookie_file).resolve(), started_from)
    return copy


def _drop_cookie_copy():
    """Remove this run's copy and forget it, so the next run (the next
    request of `player.py serve`) starts from the original again."""
    global _cookie_copy_path, _cookie_copy_source
    if _cookie_copy_path:
        _remove_quietly(_cookie_copy_path)
    _cookie_copy_path = None
    _cookie_copy_source = None


atexit.register(_drop_cookie_copy)


def _looks_like_cookie_jar(data: bytes) -> bool:
    """A Netscape cookie file with at least one cookie in it: the header
    line yt-dlp writes, then a line of seven tab-separated fields (a
    "#HttpOnly_" prefix is still a cookie)."""
    try:
        lines = data.decode("utf-8").splitlines()
    except UnicodeDecodeError:
        return False
    if not lines or not re.match(r"#\s*(Netscape )?HTTP Cookie File", lines[0]):
        return False
    return any(
        len(line.split("\t")) == 7
        for line in lines[1:]
        if line and (not line.startswith("#") or line.startswith("#HttpOnly_"))
    )


def _save_cookie_copy():
    """After a run that ended well: the cookies yt-dlp saved into this run's
    copy (YouTube rotates some on every visit) replace the original, so the
    session does not age out. Only a changed copy that is still a real jar,
    and only while the original is still what this run started from (the
    owner may have exported a new file, or another run saved first). Under
    a lock, written beside the original and renamed over it, 0600."""
    if not _cookie_copy_path or not _cookie_copy_source:
        return
    original, started_from = _cookie_copy_source
    try:
        data = Path(_cookie_copy_path).read_bytes()
    except OSError:
        return
    if data == started_from or not _looks_like_cookie_jar(data):
        return
    try:
        import fcntl
    except ImportError:
        return  # No lock to take here (Windows): keep the original as it is.
    tmp = None
    try:
        with open(Path(_cookie_copy_path).parent / "save.lock", "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if original.read_bytes() != started_from:
                return
            fd, tmp = tempfile.mkstemp(dir=original.parent, prefix=f".{original.name}-", suffix=".tmp")
            with os.fdopen(fd, "wb") as out:
                out.write(data)
                out.flush()
                os.fsync(out.fileno())
            os.chmod(tmp, 0o600)
            os.replace(tmp, original)
            tmp = None
    except OSError as e:
        print(f"[cookies] could not save the refreshed cookies ({e})", file=sys.stderr)
    finally:
        if tmp:
            _remove_quietly(tmp)


def _sweep_cookie_copies(folder: Path):
    """Remove the copies of runs whose process is gone."""
    for p in folder.glob("*-*.txt"):
        pid = p.name.split("-", 1)[0]
        if not pid.isdigit():
            continue
        try:
            os.kill(int(pid), 0)
        except ProcessLookupError:
            _remove_quietly(p)
        except OSError:
            pass  # alive, someone else's


def _remove_quietly(path):
    with contextlib.suppress(OSError):
        os.unlink(path)


def _ffmpeg_opts():
    """Point yt-dlp at Ember's own ffmpeg (ffmpeg_path.py: the imageio-ffmpeg
    binary, else the one on PATH), so a host needs no system install. Empty
    when there is none: yt-dlp then does what it can without it."""
    exe = ffmpeg_exe()
    return {"ffmpeg_location": exe} if exe else {}


def _js_runtime_opts():
    """yt-dlp needs a JS runtime to solve YouTube's signature/n-parameter
    challenges on some player clients; only `deno` is enabled by default,
    and most hosts don't have it installed. Without any runtime, yt-dlp
    warns and falls back to formats/clients that intermittently 403 on the
    actual media fetch (confirmed locally: same video 403'd with no runtime,
    succeeded once `node` was enabled). `node` is commonly present already
    (it runs Ember's own API server), so enable it opportunistically when
    it's on PATH. Empty when it isn't: no behavior change on a host without
    Node either, yt-dlp just keeps doing what it does today."""
    return {"js_runtimes": {"node": {}}} if shutil.which("node") else {}


CACHE_EXTS = ('m4a', 'webm', 'opus', 'mp3', 'mp4')

# The audio yt-dlp picks per quality. 'default' is the full copy (m4a AAC
# first: browsers decode it cleanly without WebM/Opus quirks). 'low' is the
# listener's Data saver: YouTube's ~70 kbps Opus (itag 250), about half the
# size, falling back to the full copy's choices when a video lacks it.
QUALITY_FORMATS = {
    'default': 'bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio',
    'low': '250/bestaudio[acodec=opus][abr<=96]/bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio',
}


def _quality(quality) -> str:
    return quality if quality in QUALITY_FORMATS else 'default'


def _stem(video_id: str, quality: str = 'default') -> str:
    """The file name without its extension: the Data saver copy lives
    beside the full one as <videoId>.low.<ext>."""
    return f"{video_id}.low" if _quality(quality) == 'low' else video_id


def find_cached(video_id: str, quality: str = 'default') -> Path | None:
    """Return the cached file for this videoId (and quality) regardless of
    container, or None."""
    for ext in CACHE_EXTS:
        p = MUSIC_DIR / f"{_stem(video_id, quality)}.{ext}"
        if p.exists():
            return p
    return None

def parse_length(s):
    """'3:22' -> 202. '1:02:33' -> 3753. Anything else -> None."""
    if not s or not isinstance(s, str):
        return None
    try:
        nums = [int(p) for p in s.split(":")]
    except ValueError:
        return None
    if len(nums) == 2:
        return nums[0] * 60 + nums[1]
    if len(nums) == 3:
        return nums[0] * 3600 + nums[1] * 60 + nums[2]
    return None


def to_track_json(t):
    """Normalize a ytmusicapi result into a flat JSON record.
    Handles both the search shape (duration_seconds, thumbnails) and the
    watch_playlist / artist shape (length 'M:SS', thumbnail)."""
    artists = t.get("artists") or []
    artist = artists[0].get("name") if artists else "Unknown"
    artist_id = artists[0].get("id") if artists else None
    album_obj = t.get("album") or {}
    album = album_obj.get("name") if isinstance(album_obj, dict) else None
    album_id = album_obj.get("id") if isinstance(album_obj, dict) else None
    thumbs = t.get("thumbnails") or t.get("thumbnail") or []
    artwork = thumbs[-1].get("url") if thumbs else None
    duration = t.get("duration_seconds") or parse_length(t.get("length")) or 0
    return {
        "videoId": t.get("videoId"),
        "title": t.get("title"),
        "artist": artist,
        "artistId": artist_id,
        "album": album,
        "albumId": album_id,
        "durationSec": duration,
        "artworkUrl": artwork,
    }


def to_track_json_from_ytdlp(entry):
    """Same shape as to_track_json, but built from a yt-dlp entry returned by
    `ytsearchN:query`. Music-aware fields (artistId, album, albumId) are null
    because plain YouTube search exposes only video-level metadata. The
    `artist` falls back to the uploader / channel name."""
    thumbs = entry.get("thumbnails") or []
    artwork = thumbs[-1].get("url") if thumbs else None
    return {
        "videoId": entry.get("id"),
        "title": entry.get("title"),
        "artist": entry.get("uploader") or entry.get("channel") or "Unknown",
        "artistId": None,
        "album": None,
        "albumId": None,
        "durationSec": int(entry.get("duration") or 0),
        "artworkUrl": artwork,
    }


def _ytdlp_usable(entry):
    """yt-dlp's ytsearch results can include playlists / channels alongside
    videos. Skip anything without an id or a duration, those aren't
    playable tracks."""
    return bool(entry and entry.get("id")) and entry.get("duration") is not None


def ytdlp_search(query: str, limit: int):
    """Plain YouTube search via yt-dlp, fallback for queries that crash
    ytmusicapi. extract_flat='in_playlist' returns one batched listing
    (~1 HTTP request) instead of fetching each video page individually."""
    ydl_opts = {
        'extract_flat': 'in_playlist',
        'skip_download': True,
        'quiet': True,
        'no_warnings': True,
        **_cookie_opts(),
        **_ffmpeg_opts(),
    }
    import yt_dlp
    with contextlib.redirect_stdout(sys.stderr):
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(f"ytsearch{limit}:{query}", download=False)
    return (info or {}).get("entries") or []


def _clean_partials(base: Path):
    """Remove leftover .part (and .ytdl) files for `base` (an output path
    without its final extension, e.g. MUSIC_DIR/<videoId> or a human-named
    file stem) so a retry starts the download fresh instead of resuming a
    truncated, possibly now-invalid partial."""
    for pattern in (f"{base.name}*.part", f"{base.name}*.ytdl"):
        for p in base.parent.glob(pattern):
            try:
                p.unlink()
            except OSError:
                pass


def _is_403(exc) -> bool:
    return "403" in str(exc)


def _download_with_403_retry(run, cleanup):
    """Run `run()` (a zero-arg callable performing the yt-dlp download).
    YouTube's signed media URLs intermittently 403 on the very first fetch
    (observed locally: no JS runtime available made this reliably
    reproducible, but the URLs are also short-lived and can expire between
    extraction and fetch even with one). A fresh `extract_info`/`download`
    call gets newly-signed URLs, so one retry after cleaning up any partial
    file usually succeeds. Only a DownloadError whose message shows a 403 is
    retried, and only once: any other error, or a second 403, propagates."""
    import yt_dlp
    try:
        return run()
    except yt_dlp.utils.DownloadError as e:
        if not _is_403(e):
            raise
        print("[download] HTTP 403, cleaning partials and retrying once", file=sys.stderr)
        cleanup()
        return run()


class TooLargeError(Exception):
    """The video is over an opted-in length or size cap, or is a live stream
    (which never finishes, so it can never be "downloaded"). Its message
    starts with "too long" / "too large", which the Node side
    (lib/mediaLimits.ts) recognises and answers with a 413 instead of
    retrying or streaming live."""


def media_limits():
    """(max seconds, max bytes) for one download, or 0 for either when it is
    unlimited (the default: these are trusted friends, not the public).
    EMBER_MAX_TRACK_MINUTES / EMBER_MAX_DOWNLOAD_MB opt back into a cap when
    set to a positive number (security audit 2026-09-25, M2; cap removed
    2026-09-26, the owner does not want one for a friends-only host)."""
    def opt_in(name):
        try:
            value = float(os.environ.get(name, "") or 0)
        except ValueError:
            value = 0
        return value if value > 0 else 0
    return (int(opt_in("EMBER_MAX_TRACK_MINUTES") * 60),
            int(opt_in("EMBER_MAX_DOWNLOAD_MB") * 1024 * 1024))


def check_media_limits(info, max_sec, max_bytes):
    """Raise TooLargeError for a live stream (it has no end, so proxying or
    downloading it could never finish, regardless of any cap) or, only when
    max_sec/max_bytes are set (opt-in), for a video yt-dlp's facts (before or
    after format selection) say is over them. 0 means no cap. Unknown facts
    pass; a set size cap still holds on the download itself via max_filesize."""
    if info.get("is_live") or info.get("live_status") in ("is_live", "is_upcoming"):
        raise TooLargeError("too long: live streams cannot be played")
    duration = info.get("duration")
    if max_sec and duration and duration > max_sec:
        raise TooLargeError(
            f"too long: {int(-(-duration // 60))} min is over the {max_sec // 60} min limit")
    size = info.get("filesize") or info.get("filesize_approx")
    if max_bytes and size and size > max_bytes:
        raise TooLargeError(
            f"too large: {int(-(-size // 1048576))} MB is over the {max_bytes // 1048576} MB limit")


def download_by_id(video_id: str, quality: str = 'default') -> Path:
    """API mode: download YouTube's native audio (no transcode) so the first
    frames aren't clipped by mp3 encoder priming. Files are saved as
    <videoId>.<m4a|webm|opus> depending on what YT serves, the Data saver
    copy (quality 'low') as <videoId>.low.<ext>."""
    quality = _quality(quality)
    cached = find_cached(video_id, quality)
    if cached:
        return cached

    base = MUSIC_DIR / _stem(video_id, quality)
    outtmpl = str(MUSIC_DIR / f"{_stem(video_id, quality)}.%(ext)s")
    max_sec, max_bytes = media_limits()

    def _limits(info, *, incomplete=False):
        # Called before format selection (duration, live status) and again
        # with the chosen format (its size). Raising stops the download.
        check_media_limits(info, max_sec, max_bytes)
        return None

    ydl_opts = {
        'format': QUALITY_FORMATS[quality],
        'outtmpl': outtmpl,
        'quiet': True,
        'no_warnings': True,
        'match_filter': _limits,
        # A size the format did not declare is still capped while it
        # downloads, but only when EMBER_MAX_DOWNLOAD_MB opts into a cap.
        'max_filesize': max_bytes or None,
        **_cookie_opts(),
        **_ffmpeg_opts(),
        **_js_runtime_opts(),
    }
    url = f"https://www.youtube.com/watch?v={video_id}"

    # Belt-and-suspenders: redirect any stray prints from yt-dlp/postprocessors
    # to stderr so stdout stays pure JSON for the Node parent to read.
    def _attempt():
        import yt_dlp
        with contextlib.redirect_stdout(sys.stderr):
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                info = ydl.extract_info(url)
                path = Path(ydl.prepare_filename(info))
        # yt-dlp skips a download over max_filesize with a note, not an
        # error, which would hand back a path with nothing at it. Only
        # reachable when EMBER_MAX_DOWNLOAD_MB opted into a cap.
        if not path.exists():
            _clean_partials(base)
            if max_bytes:
                raise TooLargeError(f"too large: over the {max_bytes // 1048576} MB limit")
            raise RuntimeError("download produced no file")
        return path

    return _download_with_403_retry(_attempt, lambda: _clean_partials(base))

# ============= CLI HANDLERS =============
# What a ytmusicapi parser crash raises (its nav() on a response shape it
# doesn't know). Deterministic: asking again gives the same crash.
PARSER_ERRORS = (KeyError, IndexError, TypeError, AttributeError)


def _search_songs(query, limit):
    return yt.search(query, filter="songs", limit=limit)


def _search_videos(query, limit):
    return yt.search(query, filter="videos", limit=limit)


# How many artists the streamed search hands back: the app shows up to 3.
ARTIST_LIMIT = 5


def _search_artists(query, limit):
    return yt.search(query, filter="artists", limit=limit)


# How many albums the streamed search hands back: the search page shows 4,
# then the rest behind "Show all".
ALBUM_LIMIT = 12


def _search_albums(query, limit):
    return yt.search(query, filter="albums", limit=limit)


def _bigger_thumb(url, size=240):
    """Search answers artist pictures at 60 or 120 px; ask Google's image
    server for a size that stays sharp in a round 56 px avatar on a 3x
    screen (or `size` px, for an album cover in a grid). Other hosts are
    left alone."""
    if not url or "googleusercontent.com" not in url:
        return url
    return re.sub(r"=w\d+-h\d+", f"=w{size}-h{size}", url)


def to_artist_json(a):
    """One ytmusicapi artist search hit as {id, name, artworkUrl}, or None
    when it has no channel id or no name (nothing to open)."""
    artist_id = a.get("browseId")
    name = a.get("artist") or a.get("title")
    if not artist_id or not name:
        return None
    thumbs = a.get("thumbnails") or []
    artwork = thumbs[-1].get("url") if thumbs else None
    return {"id": artist_id, "name": name, "artworkUrl": _bigger_thumb(artwork)}


# Words YouTube Music puts before an album's artists ("Album • Eminem").
# ytmusicapi skips them, but an unlinked one is never an artist.
_ALBUM_KINDS = {"album", "single", "ep"}


def to_album_json(a):
    """One ytmusicapi album search hit as {id, title, artist, artistId,
    year, artworkUrl}, or None when it has no browse id or no title (nothing
    to open). `id` is the browse id the album page (/album/<id>) opens."""
    album_id = a.get("browseId")
    title = a.get("title")
    if not album_id or not title:
        return None
    artists = [
        x for x in (a.get("artists") or [])
        if isinstance(x, dict) and x.get("name")
        and (x.get("id") or x["name"].strip().lower() not in _ALBUM_KINDS)
    ]
    year = a.get("year")
    year = int(year) if isinstance(year, (int, str)) and str(year).isdigit() else None
    thumbs = a.get("thumbnails") or []
    artwork = thumbs[-1].get("url") if thumbs else None
    return {
        "id": album_id,
        "title": title,
        "artist": ", ".join(x["name"] for x in artists),
        "artistId": artists[0].get("id") if artists else None,
        "year": year,
        "artworkUrl": _bigger_thumb(artwork, 544),
    }


def _emit(part):
    """One NDJSON line, flushed at once so the web app can show it now."""
    sys.stdout.write(json.dumps(part) + "\n")
    sys.stdout.flush()


def cmd_search_stream(args):
    """`search --stream`: songs, videos, artists and albums searched in
    parallel, each printed as its own JSON line the moment it is ready:

        {"part": "songs", "tracks": [...]}
        {"part": "videos", "tracks": [...]}
        {"part": "artists", "artists": [...]}
        {"part": "albums", "albums": [...]}
        {"part": "fallback", "tracks": [...]}   (only when songs and videos found nothing)

    Lines come in whatever order the lookups finish; the web app puts them
    in display order. Same failure rule as the one-shot search: when no
    track was found and songs or videos could not be asked, it fails
    (exit 1) instead of answering "no results". Artists and albums are
    extra, so they never decide that: a failed one is an empty line."""
    lookups = {
        "songs": _search_songs,
        "videos": _search_videos,
        "artists": _search_artists,
        "albums": _search_albums,
    }
    limits = {"artists": ARTIST_LIMIT, "albums": ALBUM_LIMIT}
    found_tracks = False
    unreachable = False
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(lookups)) as ex:
        futures = {
            ex.submit(fn, args.query, limits.get(kind, args.limit)): kind
            for kind, fn in lookups.items()
        }
        for fut in concurrent.futures.as_completed(futures):
            kind = futures[fut]
            try:
                items = fut.result() or []
            except Exception as e:
                if kind not in limits:
                    unreachable = unreachable or not isinstance(e, PARSER_ERRORS)
                print(
                    f"[search] ytmusicapi {kind} failed for query={args.query!r}: {type(e).__name__}: {e}",
                    file=sys.stderr,
                )
                items = []
            if kind == "artists":
                artists = [a for a in (to_artist_json(i) for i in items) if a][:ARTIST_LIMIT]
                _emit({"part": "artists", "artists": artists})
                continue
            if kind == "albums":
                albums = [a for a in (to_album_json(i) for i in items) if a][:ALBUM_LIMIT]
                _emit({"part": "albums", "albums": albums})
                continue
            seen = set()
            tracks = []
            for t in items:
                vid = t.get("videoId")
                if not vid or vid in seen:
                    continue
                seen.add(vid)
                tracks.append(to_track_json(t))
            found_tracks = found_tracks or bool(tracks)
            _emit({"part": kind, "tracks": tracks[: args.limit]})

    if found_tracks:
        return

    print(f"[search] falling back to yt-dlp for query={args.query!r}", file=sys.stderr)
    entries = []
    try:
        entries = ytdlp_search(args.query, args.limit)
    except Exception as e:
        unreachable = True
        print(
            f"[search] yt-dlp fallback failed for query={args.query!r}: {type(e).__name__}: {e}",
            file=sys.stderr,
        )
    tracks = [to_track_json_from_ytdlp(e) for e in entries if _ytdlp_usable(e)]
    if not tracks and unreachable:
        print("ERROR: search is unavailable right now, try again shortly", file=sys.stderr)
        sys.exit(1)
    _emit({"part": "fallback", "tracks": tracks})


def cmd_search(args):
    if getattr(args, "stream", False):
        cmd_search_stream(args)
        return
    # Run songs + videos in parallel. Songs come first in the merged list
    # (music-aware metadata). Videos backfill rare tracks that aren't in
    # YouTube Music's songs catalog (niche / doujin / fan-uploaded).
    songs, videos = [], []
    # A backend that could not be asked (network, busy) as opposed to one
    # that crashed parsing this query. If nothing is found and any backend
    # could not be asked, the search fails: "no results" would be cached.
    unreachable = False
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as ex:
        songs_future = ex.submit(_search_songs, args.query, args.limit)
        videos_future = ex.submit(_search_videos, args.query, args.limit)
        try:
            songs = songs_future.result() or []
        except Exception as e:
            unreachable = unreachable or not isinstance(e, PARSER_ERRORS)
            print(
                f"[search] ytmusicapi songs failed for query={args.query!r}: {type(e).__name__}: {e}",
                file=sys.stderr,
            )
        try:
            videos = videos_future.result() or []
        except Exception as e:
            unreachable = unreachable or not isinstance(e, PARSER_ERRORS)
            print(
                f"[search] ytmusicapi videos failed for query={args.query!r}: {type(e).__name__}: {e}",
                file=sys.stderr,
            )

    # Reserve slots for videos so a niche track (e.g., DJ Sharpnel's
    # "Back to the Gate" which isn't in YT Music's songs catalog but is
    # the top video hit) still surfaces even when songs returns a full
    # page of unrelated results. Songs get ~2/3 of slots, videos ~1/3.
    # Either tier backfills the other if it returns fewer items.
    video_floor = max(5, args.limit // 3)
    song_cap = max(1, args.limit - video_floor)

    seen = set()
    merged = []

    def _add(items, cap):
        for t in items:
            if len(merged) >= cap:
                return
            vid = t.get("videoId")
            if not vid or vid in seen:
                continue
            seen.add(vid)
            merged.append(to_track_json(t))

    _add(songs, song_cap)
    _add(videos, args.limit)
    # Backfill leftover slots with any remaining songs/videos we skipped.
    _add(songs, args.limit)
    _add(videos, args.limit)

    if merged:
        json.dump(merged, sys.stdout)
        return

    # Neither backend produced anything, fall back to yt-dlp.
    print(f"[search] falling back to yt-dlp for query={args.query!r}", file=sys.stderr)
    entries = []
    try:
        entries = ytdlp_search(args.query, args.limit)
    except Exception as e:
        unreachable = True
        print(
            f"[search] yt-dlp fallback failed for query={args.query!r}: {type(e).__name__}: {e}",
            file=sys.stderr,
        )

    tracks = [to_track_json_from_ytdlp(e) for e in entries if _ytdlp_usable(e)]
    print(
        f"[search] yt-dlp fallback returned {len(tracks)} entries for query={args.query!r}",
        file=sys.stderr,
    )
    if not tracks and unreachable:
        print("ERROR: search is unavailable right now, try again shortly", file=sys.stderr)
        sys.exit(1)
    json.dump(tracks, sys.stdout)

def cmd_download(args):
    if not args.video_id:
        print("[download] called without a video_id", file=sys.stderr)
        json.dump({"error": "video_id required"}, sys.stdout)
        return
    try:
        file_path = download_by_id(args.video_id, getattr(args, 'quality', 'default'))
    except TooLargeError as e:
        # One ERROR line, which is what the Node side reads.
        print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(1)
    json.dump({"filePath": str(file_path.resolve())}, sys.stdout)

def cmd_info(args):
    """Resolve a videoId to a direct streamable URL (no download).
    Used by the API's stream-proxy mode so songs aren't saved to disk."""
    if not args.video_id:
        print("[info] called without a video_id", file=sys.stderr)
        json.dump({"error": "video_id required"}, sys.stdout)
        return
    url = f"https://www.youtube.com/watch?v={args.video_id}"
    ydl_opts = {
        'format': QUALITY_FORMATS[_quality(getattr(args, 'quality', 'default'))],
        'quiet': True,
        'no_warnings': True,
        'skip_download': True,
        **_cookie_opts(),
        **_ffmpeg_opts(),
        **_js_runtime_opts(),
    }
    import yt_dlp
    with contextlib.redirect_stdout(sys.stderr):
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=False)
    json.dump({
        "url": info.get("url"),
        "ext": info.get("ext"),
        "filesize": info.get("filesize") or info.get("filesize_approx"),
        "durationSec": info.get("duration"),
        "isLive": bool(info.get("is_live") or info.get("live_status") in ("is_live", "is_upcoming")),
        "title": info.get("title"),
        # The headers yt-dlp used to fetch this format (notably User-Agent).
        # googlevideo URLs are signed for the client that resolved them, so the
        # proxy MUST replay these when fetching, a mismatched UA gets a 403.
        "httpHeaders": info.get("http_headers") or {},
    }, sys.stdout)

def _fold_name(s):
    """Case and diacritics folded, spaces squeezed, for comparing artist names."""
    import unicodedata
    d = unicodedata.normalize("NFKD", s or "")
    d = "".join(c for c in d if not unicodedata.combining(c))
    return " ".join(d.casefold().split())


def cmd_artist_id(args):
    """`artist-id <name>`: the YT Music artist channel id whose name matches
    (case/diacritics-insensitive), for tracks stored without an artistId.
    Prints {"id": "UC..."} or {"id": null}; never fails the caller."""
    want = _fold_name(args.name)
    found = None
    try:
        for r in yt.search(args.name, filter="artists", limit=5) or []:
            bid = r.get("browseId")
            if bid and want and _fold_name(r.get("artist") or r.get("title")) == want:
                found = bid
                break
    except Exception as e:
        print(f"[artist-id] search failed for {args.name!r}: {type(e).__name__}: {e}", file=sys.stderr)
    json.dump({"id": found}, sys.stdout)


def cmd_track(args):
    """Resolve a single videoId to track metadata via ytmusicapi get_song.
    Works for any public YouTube video, not just YT Music-classified songs.
    Used by the shareable /track/<videoId> page for ids nobody has played
    yet (PB rows take priority on the Node side). Note: author/channelId
    are video-level (the uploader), same compromise as the videos search
    tier, PB-cached tracks keep their proper music metadata."""
    try:
        song = yt.get_song(args.video_id)
    except (KeyError, TypeError, AttributeError) as e:
        print(f"[track] get_song failed for {args.video_id!r}: {type(e).__name__}: {e}", file=sys.stderr)
        json.dump({"error": "not found"}, sys.stdout)
        return
    details = (song or {}).get("videoDetails") or {}
    if not details.get("videoId"):
        json.dump({"error": "not found"}, sys.stdout)
        return
    thumbs = ((details.get("thumbnail") or {}).get("thumbnails")) or []
    artwork = thumbs[-1].get("url") if thumbs else None
    json.dump({
        "videoId": details.get("videoId"),
        "title": details.get("title"),
        "artist": details.get("author"),
        "artistId": details.get("channelId"),
        "album": None,
        "albumId": None,
        "durationSec": int(details.get("lengthSeconds") or 0),
        "artworkUrl": artwork,
    }, sys.stdout)

def cmd_recommended(args):
    """Songs related to a seed videoId, uses YT Music's 'watch playlist'
    (the up-next radio for that song). Falls back to the daily chart when the
    seed is missing or the lookup fails."""
    items = []
    if args.seed:
        try:
            wp = yt.get_watch_playlist(videoId=args.seed, limit=args.limit)
            items = (wp or {}).get('tracks', []) or []
            # First item is often the seed track itself; drop it so the user
            # sees actual recommendations, not a self-reference.
            items = [t for t in items if t.get('videoId') != args.seed]
        except Exception as e:
            print(f"recommended: watch_playlist failed ({e})", file=sys.stderr)

    if not items:
        try:
            json.dump(chart_tracks(args.country)["tracks"][:args.limit], sys.stdout)
        except Exception as e:
            print(f"recommended: chart fallback failed ({e})", file=sys.stderr)
            json.dump([], sys.stdout)
        return

    tracks = [to_track_json(t) for t in items if t.get('videoId')]
    json.dump(tracks, sys.stdout)

# What YouTube Music answers for an album or artist id that doesn't exist: a
# response with no page at all, so ytmusicapi fails on the very first key.
# A layout change fails deeper in the path and stays a plain failure.
BROWSE_MISSING_RE = re.compile(r"Unable to find 'contents' using path \['contents',|HTTP 404")


def _browse_error(kind, e):
    """A short {error, reason} for an album/artist lookup that raised. The
    exception itself (ytmusicapi dumps the whole response into it) only goes
    to stderr, never to the browser."""
    if BROWSE_MISSING_RE.search(str(e)):
        return {"error": f"{kind.capitalize()} not found", "reason": "not-found"}
    return {"error": f"Couldn't load this {kind} from YouTube Music right now", "reason": "failed"}


def _text_of(node):
    """Plain text of a YT Music {runs:[{text}]} / {simpleText} node."""
    if not isinstance(node, dict):
        return ""
    if "simpleText" in node:
        return node["simpleText"] or ""
    return "".join(r.get("text", "") for r in node.get("runs") or [])


def _find_key(obj, key):
    """First value stored under `key` anywhere in a nested dict/list."""
    if isinstance(obj, dict):
        if key in obj:
            return obj[key]
        for v in obj.values():
            found = _find_key(v, key)
            if found is not None:
                return found
    elif isinstance(obj, list):
        for v in obj:
            found = _find_key(v, key)
            if found is not None:
                return found
    return None


def _thumbs_of(node):
    """Thumbnail list from any of the wrappers YT Music uses around one."""
    if not isinstance(node, dict):
        return []
    for wrap in ("musicThumbnailRenderer", "croppedSquareThumbnailRenderer"):
        if wrap in node:
            return _thumbs_of(node[wrap])
    inner = node.get("thumbnail")
    if isinstance(inner, dict):
        return inner.get("thumbnails") or []
    return node.get("thumbnails") or []


# Header fields that carry the artist picture, best (square avatar) first.
_HEADER_THUMB_KEYS = ("foregroundThumbnail", "thumbnail", "croppedSquareThumbnail")


def artist_from_browse(response):
    """Parse an artist page from the raw browse response, whichever header
    renderer YouTube used (musicImmersiveHeaderRenderer for most artists,
    musicVisualHeaderRenderer for channel-style pages, musicResponsiveHeaderRenderer
    and others). Returns a get_artist-shaped dict, or None with no usable name."""
    header_wrap = (response or {}).get("header") or {}
    header = next((v for k, v in header_wrap.items()
                   if k.endswith("Renderer") and isinstance(v, dict)), None)
    if header is None:
        return None
    name = _text_of(header.get("title")).strip()
    if not name:
        return None

    thumbs = []
    for key in _HEADER_THUMB_KEYS:
        thumbs = _thumbs_of(header.get(key))
        if thumbs:
            break

    description = _text_of(header.get("description")).strip() or None
    if not description:
        shelf = _find_key(response.get("contents"), "musicDescriptionShelfRenderer")
        if isinstance(shelf, dict):
            description = _text_of(shelf.get("description")).strip() or None

    info = {"name": name, "description": description, "thumbnails": thumbs,
            "songs": {}, "albums": {}, "singles": {}}

    # Sections (songs / albums / singles). Best effort: an unparsable layout
    # just leaves them empty, the name/picture/search songs still show. The
    # songs shelf and the albums/singles are parsed apart, so one odd row in
    # the songs does not throw away albums that would have parsed.
    contents = response.get("contents") or {}
    sections = _find_key(contents, "sectionListRenderer")
    sections = (sections.get("contents") if isinstance(sections, dict) else None) or []
    first = sections[0] if sections and isinstance(sections[0], dict) else {}
    try:
        if "musicShelfRenderer" in first:
            from ytmusicapi.parsers.playlists import parse_playlist_items
            info["songs"] = {"results": parse_playlist_items(first["musicShelfRenderer"]["contents"])}
    except Exception as e:
        print(f"artist: songs shelf parse skipped: {type(e).__name__}: {e}", file=sys.stderr)
    try:
        info.update({k: v for k, v in yt.parser.parse_channel_contents(sections).items()
                     if k in ("albums", "singles")})
    except Exception as e:
        print(f"artist: section parse skipped: {type(e).__name__}: {e}", file=sys.stderr)
    return info


def _artist_fallback(channel_id):
    """get_artist blew up on a layout it doesn't know. Try the raw browse
    response first; if no header parses, take the page title from its
    microformat and look that name up in an artists search for the picture."""
    name, micro_thumbs = None, []
    try:
        response = yt._send_request("browse", {"browseId": channel_id})
        info = artist_from_browse(response)
        if info:
            return info
        micro = response.get("microformat")
        name = (_find_key(micro, "title") or "").split(" - ")[0].strip()
        micro_thumbs = _thumbs_of({"thumbnail": _find_key(micro, "thumbnail")})
    except Exception as e:
        print(f"artist: raw browse fallback failed: {type(e).__name__}: {e}", file=sys.stderr)
    if not name:
        return None
    try:
        for r in yt.search(name, filter="artists", limit=10) or []:
            if r.get("browseId") == channel_id:
                return {"name": r.get("artist") or name, "description": None,
                        "thumbnails": r.get("thumbnails") or micro_thumbs}
        return {"name": name, "description": None, "thumbnails": micro_thumbs}
    except Exception as e:
        print(f"artist: search fallback failed: {type(e).__name__}: {e}", file=sys.stderr)
    return {"name": name, "description": None, "thumbnails": micro_thumbs}


def release_json(item, default_type=None):
    """One album, single or EP of an artist page. Without `default_type` it is
    the artist page's own shape (thumbnails passed through). With it, the
    new-releases shape: `type` is the item's own type (singles carry Single or
    EP, albums carry none) or the shelf's default, and the cover is one url.
    The year is passed through untouched: YouTube gives a year string and no
    finer date, and deciding what counts as new is the server's job."""
    if default_type is None:
        return {
            "browseId": item.get("browseId"),
            "title": item.get("title"),
            "year": item.get("year"),
            "thumbnails": item.get("thumbnails"),
        }
    thumbs = item.get("thumbnails") or []
    return {
        "browseId": item.get("browseId"),
        "title": item.get("title"),
        "year": item.get("year"),
        "type": item.get("type") or default_type,
        "artworkUrl": thumbs[-1].get("url") if thumbs else None,
    }


def cmd_artist(args):
    """Resolve a YT Music artist channelId to the artist profile + their
    top songs. The user clicks an artist name in a track row, which routes
    to /artist/<channelId>; this fills that page."""
    try:
        info = yt.get_artist(channelId=args.channel_id)
    except Exception as e:
        print(f"artist failed: {type(e).__name__}: {e}", file=sys.stderr)
        # A missing page stays a 404; only a layout ytmusicapi can't parse
        # (e.g. KeyError 'musicImmersiveHeaderRenderer') gets the fallback.
        info = None if BROWSE_MISSING_RE.search(str(e)) else _artist_fallback(args.channel_id)
        if not info:
            json.dump(_browse_error("artist", e), sys.stdout)
            return

    # Pull top tracks from search rather than yt.get_artist()['songs']: the
    # latter returns no duration_seconds OR length, while search returns
    # both. Search ranking ≈ artist top songs for the same artist anyway.
    songs = []
    artist_name = (info.get("name") or "").strip()
    if artist_name:
        try:
            results = yt.search(artist_name, filter="songs", limit=30)
            for e in results or []:
                if not e.get("videoId"):
                    continue
                # Only include results attributed to THIS artist's channelId.
                # Matching by name mixed up same-named artists (two "Noah"s
                # shared one page); search entries carry the artist id, so
                # match on that. Entries without ids are dropped, the
                # get_artist() fallback below covers an over-strict filter.
                if not any(a.get("id") == args.channel_id
                           for a in (e.get("artists") or [])):
                    continue
                songs.append(e)
        except Exception as e:
            print(f"artist: search failed: {e}", file=sys.stderr)

    # Fallback: if the search returned nothing (rare, search down, or the
    # artist name is too generic to match cleanly), surface whatever
    # get_artist() gave us so the page isn't blank. Those rows won't have
    # durations, but the page works.
    if not songs:
        songs = (info.get("songs") or {}).get("results") or []

    albums = (info.get("albums") or {}).get("results") or []
    # Standalone singles/EPs are a separate get_artist() category from albums;
    # without this they never reach the artist page (e.g. "Shadow of Intent -
    # The Migrant"). Same shape as albums, each is an album-type browseId.
    singles = (info.get("singles") or {}).get("results") or []

    out = {
        "name": info.get("name"),
        "description": info.get("description"),
        "thumbnails": info.get("thumbnails") or [],
        "tracks": [to_track_json(t) for t in songs if t.get("videoId")],
        "albums": [release_json(a) for a in albums if a.get("browseId")],
        "singles": [release_json(a) for a in singles if a.get("browseId")],
    }
    json.dump(out, sys.stdout)

def cmd_album(args):
    """Resolve an album browseId to title/artist/year/cover + tracks.
    Used by the album page to render a Spotify-style album view."""
    try:
        info = yt.get_album(browseId=args.browse_id)
    except Exception as e:
        print(f"album failed: {type(e).__name__}: {e}", file=sys.stderr)
        json.dump(_browse_error("album", e), sys.stdout)
        return

    artists = info.get("artists") or []
    primary = artists[0] if artists else {}
    tracks_raw = info.get("tracks") or []
    covers = info.get("thumbnails") or []
    cover = covers[-1].get("url") if covers else None
    tracks = []
    for t in tracks_raw:
        if not t.get("videoId"):
            continue
        track = to_track_json(t)
        # get_album hands each song the album only as a title string and no
        # art of its own: fill both from the album, or a song played from
        # here has no cover and no album link (bughunt V4).
        track["album"] = track["album"] or info.get("title")
        track["albumId"] = track["albumId"] or args.browse_id
        track["artworkUrl"] = track["artworkUrl"] or cover
        tracks.append(track)

    out = {
        "title": info.get("title"),
        "artist": primary.get("name"),
        "artistId": primary.get("id"),
        "year": int(info.get("year")) if str(info.get("year") or "").isdigit() else None,
        "thumbnails": info.get("thumbnails") or [],
        "trackCount": info.get("trackCount") or len(tracks),
        "totalDurationSec": info.get("duration_seconds") or sum((t.get("durationSec") or 0) for t in tracks),
        "tracks": tracks,
    }
    json.dump(out, sys.stdout)

def _strip_genius_preamble(text):
    """Drop the "<N> Contributors[...]<Title> Lyrics" line Genius puts above
    lyrics that have no [Verse]/[Chorus] headers to anchor on."""
    return re.sub(r'^\d+\s*Contributors?.*?Lyrics', '', text, count=1, flags=re.S).strip()


def cmd_lyrics(args):
    """Fetch lyrics from Genius by direct search + page scrape, no API
    token required. Hits Genius's public /api/search/multi endpoint
    (the same one their own frontend uses), picks the best song hit,
    then parses the song page's data-lyrics-container divs.

    Returns {"lyrics", "source": "genius", "url"} on hit,
    {"lyrics": null, "source": "none"} on no match, {"error"} on
    failure."""
    from urllib.request import Request, urlopen
    from urllib.parse import quote
    from html.parser import HTMLParser
    import json as _json

    UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36"

    def _fetch(url, accept="text/html,application/json"):
        req = Request(url, headers={"User-Agent": UA, "Accept": accept})
        with urlopen(req, timeout=15) as resp:
            return resp.read().decode("utf-8", errors="replace")

    def _search(title, artist):
        q = quote(f"{title} {artist}".strip())
        url = f"https://genius.com/api/search/multi?per_page=5&q={q}"
        data = _json.loads(_fetch(url, accept="application/json"))
        sections = (data.get("response") or {}).get("sections") or []
        # Prefer the song-typed section, fall back to whatever has a URL.
        for s in sections:
            if s.get("type") == "song":
                for h in (s.get("hits") or []):
                    r = h.get("result") or {}
                    if r.get("url"):
                        return r
        for s in sections:
            for h in (s.get("hits") or []):
                r = h.get("result") or {}
                if r.get("url"):
                    return r
        return None

    class _LyricsParser(HTMLParser):
        """Pulls out every data-lyrics-container div from the page,
        tracking nested div depth so we get the WHOLE container (Genius
        wraps verses in inner divs, which a non-greedy regex would
        truncate). Inserts \\n on <br> and \\n\\n between containers."""

        def __init__(self):
            super().__init__()
            self.parts = []
            self._in = False
            self._depth = 0
            self._buf = []

        def handle_starttag(self, tag, attrs):
            attrs_d = dict(attrs)
            if tag == 'div' and attrs_d.get('data-lyrics-container') == 'true':
                self._in = True
                self._depth = 1
                self._buf = []
                return
            if not self._in:
                return
            if tag == 'div':
                self._depth += 1
            elif tag == 'br':
                self._buf.append('\n')

        def handle_endtag(self, tag):
            if not self._in or tag != 'div':
                return
            self._depth -= 1
            if self._depth == 0:
                chunk = ''.join(self._buf).strip()
                if chunk:
                    self.parts.append(chunk)
                self._in = False
                self._buf = []

        def handle_data(self, data):
            if self._in:
                self._buf.append(data)

        def handle_entityref(self, name):
            # html.parser doesn't auto-decode entities into handle_data
            # in convert_charrefs=False mode; default is True so this is
            # a no-op on modern Python but kept for older 3.x.
            pass

    def _extract(html_text):
        p = _LyricsParser()
        p.feed(html_text)
        if not p.parts:
            return None
        out = '\n\n'.join(p.parts).strip()
        out = re.sub(r'\n{3,}', '\n\n', out)
        # Strip the "<N> Contributors / Translations…" preamble Genius
        # injects above the lyrics. Use the first canonical section
        # header to anchor the start of the real content.
        m = re.search(
            r'\[(Verse|Chorus|Pre-?Chorus|Post-?Chorus|Bridge|Hook|Intro|Outro|Refrain|Interlude|Drop|Break)',
            out,
        )
        if m:
            out = out[m.start():].strip()
        out = _strip_genius_preamble(out)
        # Strip the "<N>Embed" footer Genius appends.
        out = re.sub(r'\d*Embed\s*$', '', out).strip()
        return out or None

    def _candidates(title, artist):
        """Every song hit (title, artist, url) so the caller can score them
        instead of trusting the first."""
        q = quote(f"{title} {artist}".strip())
        url = f"https://genius.com/api/search/multi?per_page=5&q={q}"
        data = _json.loads(_fetch(url, accept="application/json"))
        out = []
        for s in (data.get("response") or {}).get("sections") or []:
            if s.get("type") != "song":
                continue
            for h in (s.get("hits") or []):
                r = h.get("result") or {}
                if not r.get("url"):
                    continue
                out.append({
                    "title": r.get("title") or "",
                    "artist": (r.get("primary_artist") or {}).get("name") or r.get("artist_names") or "",
                    "url": r["url"],
                })
        return out

    try:
        if getattr(args, "candidates", False):
            json.dump({"candidates": _candidates(args.title, args.artist)}, sys.stdout)
            return
        page_url = getattr(args, "url", None)
        if page_url:
            if not page_url.startswith("https://genius.com/"):
                json.dump({"error": "bad lyrics url"}, sys.stdout)
                return
            lyrics = _extract(_fetch(page_url))
            if not lyrics:
                json.dump({"lyrics": None, "source": "none"}, sys.stdout)
                return
            json.dump({"lyrics": lyrics, "source": "genius", "url": page_url}, sys.stdout)
            return
        song = _search(args.title, args.artist)
        if not song or not song.get("url"):
            json.dump({"lyrics": None, "source": "none"}, sys.stdout)
            return
        page = _fetch(song["url"])
        lyrics = _extract(page)
        if not lyrics:
            json.dump({"lyrics": None, "source": "none"}, sys.stdout)
            return
        json.dump({"lyrics": lyrics, "source": "genius", "url": song["url"]}, sys.stdout)
    except Exception as e:
        json.dump({"error": str(e)}, sys.stdout)

# Chart playlists as ytmusicapi's get_charts lists them under "videos", in
# order of preference. Titles carry the country ("... - Global", "... Germany").
CHART_TITLE_PREFERENCE = ("Daily Top Music Videos", "Trending 20", "Top 100")
# "Daily Top Music Videos - Global": used when get_charts itself fails.
GLOBAL_DAILY_CHART_ID = "PL4fGSI1pDJn6t3TXLGiiJdD-sZbrG3tG0"


def pick_chart_playlist(charts):
    """Pick the chart playlist from a get_charts() result, or None.

    ytmusicapi 1.12 returns `videos` as a plain list of chart playlists
    ({title, playlistId, thumbnails}). Older versions wrapped lists in
    {"items": [...]}; both are accepted so a shape change fails loudly in the
    unit test rather than silently returning nothing."""
    if not isinstance(charts, dict):
        return None
    lists = charts.get("videos")
    if isinstance(lists, dict):
        lists = lists.get("items")
    lists = [p for p in (lists or []) if isinstance(p, dict) and p.get("playlistId")]
    for prefix in CHART_TITLE_PREFERENCE:
        for p in lists:
            if (p.get("title") or "").startswith(prefix):
                return p
    return lists[0] if lists else None


def chart_playlist_tracks(playlist):
    """Map a get_playlist() result to track JSON, keeping chart order and
    dropping entries with no videoId or marked unavailable."""
    raw = (playlist or {}).get("tracks") or []
    return [
        to_track_json(t)
        for t in raw
        if t.get("videoId") and t.get("isAvailable") is not False
    ]


def ytdlp_playlist(playlist_id):
    """Flat listing of a YouTube playlist via yt-dlp: the fallback parser for
    the same chart when ytmusicapi's get_playlist fails."""
    ydl_opts = {
        'extract_flat': 'in_playlist',
        'skip_download': True,
        'quiet': True,
        'no_warnings': True,
        **_cookie_opts(),
        **_ffmpeg_opts(),
    }
    url = f"https://www.youtube.com/playlist?list={playlist_id}"
    import yt_dlp
    with contextlib.redirect_stdout(sys.stderr):
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=False)
    entries = (info or {}).get("entries") or []
    return [to_track_json_from_ytdlp(e) for e in entries if e and e.get("id")]


def chart_tracks(country, allow_global_fallback=True):
    """The daily chart for a country (ZZ = global), in rank order.

    get_charts -> pick the chart playlist by title -> get_playlist, then
    yt-dlp on the same playlist id. Raises when every source fails, so the
    server keeps serving its last good list instead of something that only
    looks like a chart.

    When `allow_global_fallback` is False, a country whose own chart can't
    be found raises instead of silently substituting the global chart: a
    blend of several countries must not count the same global chart twice
    under two different countries' names."""
    picked = None
    try:
        picked = pick_chart_playlist(yt.get_charts(country=country))
    except Exception as e:
        print(f"trending: get_charts failed ({e})", file=sys.stderr)
    if not picked:
        if not allow_global_fallback:
            raise RuntimeError(f"trending: no chart playlist found for {country}")
        print("trending: no chart playlist found, using the global daily chart", file=sys.stderr)
        picked = {"playlistId": GLOBAL_DAILY_CHART_ID, "title": "Daily Top Music Videos - Global"}
    playlist_id = picked["playlistId"]
    title = picked.get("title")

    try:
        tracks = chart_playlist_tracks(yt.get_playlist(playlist_id, limit=None))
        if tracks:
            return {"title": title, "playlistId": playlist_id, "source": "ytmusicapi", "tracks": tracks}
        print("trending: get_playlist returned no tracks", file=sys.stderr)
    except Exception as e:
        print(f"trending: get_playlist failed ({e})", file=sys.stderr)

    tracks = ytdlp_playlist(playlist_id)
    if not tracks:
        raise RuntimeError("trending: no chart source returned tracks")
    return {"title": title, "playlistId": playlist_id, "source": "yt-dlp", "tracks": tracks}


# Pause between two live get_charts/get_playlist calls for different
# countries: a rapid second call has answered HTTP 503 (see docs/trending.md).
CHART_FETCH_PACING_SEC = 3


def normalize_song_key(title, artist):
    """A loose identity for cross-country dedupe: same song, different
    videoId per country. Strips everything but letters and digits so casing,
    punctuation and spacing differences do not create duplicate entries."""
    def clean(s):
        return re.sub(r'[^a-z0-9]+', '', (s or '').lower())
    return f"{clean(title)}|{clean(artist)}"


def fetch_country_charts(countries, allow_global_fallback=True):
    """Each country's daily chart, sequentially with pacing between live
    calls. Returns (successes, failures): successes is [(country, tracks)],
    failures is the list of countries whose chart could not be fetched.

    `allow_global_fallback` should be False whenever more than one country
    is being blended: otherwise a country with no chart of its own silently
    gets the global chart under its name, and the blend double-counts the
    global chart as if it were two countries agreeing."""
    successes, failures = [], []
    for i, country in enumerate(countries):
        if i > 0:
            time.sleep(CHART_FETCH_PACING_SEC)
        try:
            tracks = chart_tracks(country, allow_global_fallback=allow_global_fallback)["tracks"]
            successes.append((country, tracks))
        except Exception as e:
            print(f"trending: {country} chart failed ({e})", file=sys.stderr)
            failures.append(country)
    return successes, failures


def blend_charts(country_tracks, cap=100):
    """Merge several countries' daily charts into one ranked list.

    Borda-style score: a song's points are the sum, over every country chart
    it appears in, of (N - rank + 1) where N is that chart's length. Ties
    break on the best (lowest) single rank. Songs are grouped by videoId AND
    by normalized title+artist, since the same song often has a different
    videoId per country. Returns tracks in blended rank order, capped."""
    groups = {}
    videoid_to_group = {}
    key_to_group = {}
    next_id = 0
    for _country, tracks in country_tracks:
        n = len(tracks)
        for idx, t in enumerate(tracks):
            rank = idx + 1
            points = n - rank + 1
            vid = t.get("videoId")
            key = normalize_song_key(t.get("title"), t.get("artist"))
            gid = videoid_to_group.get(vid) if vid else None
            if gid is None:
                gid = key_to_group.get(key)
            if gid is None:
                gid = next_id
                next_id += 1
                groups[gid] = {"score": 0, "best_rank": rank, "track": t}
            g = groups[gid]
            g["score"] += points
            if rank < g["best_rank"]:
                g["best_rank"] = rank
                g["track"] = t
            if vid:
                videoid_to_group[vid] = gid
            key_to_group[key] = gid
    ordered = sorted(groups.values(), key=lambda g: (-g["score"], g["best_rank"]))
    return [g["track"] for g in ordered[:cap]]


def cmd_trending(args):
    """Today's chart, blended across one or more countries, as
    {title, countries, tracks}. `countries` lists the codes that actually
    made it into the blend (a country whose chart failed is skipped, not
    fatal). Exits non-zero only when every country failed; the server then
    serves its cached list."""
    countries = [c.strip().upper() for c in (args.countries or "").split(",") if c.strip()] or [args.country]
    successes, failures = fetch_country_charts(countries, allow_global_fallback=len(countries) == 1)
    if not successes:
        print("ERROR: trending: every country's chart failed", file=sys.stderr)
        sys.exit(1)
    if failures:
        print(f"trending: blended without {', '.join(failures)}", file=sys.stderr)
    used = [c for c, _ in successes]
    tracks = blend_charts(successes, cap=100)
    title = "Trending blend" if len(used) > 1 else None
    json.dump({"title": title, "countries": used, "tracks": tracks}, sys.stdout)


# Genre charts (docs/mixes.md, "Charts by genre"). YouTube Music only lists
# genre charts for the US: get_charts('US')['genres'] is a list of
# "Top 50 <genre> Music Videos United States" playlists. Each gets a stable
# slug the web app keys its tiles and pages on; a genre YouTube adds later
# gets a slug made from its name.
GENRE_CHART_SLUGS = {
    "hard rock & metal": "hard-rock-metal",
    "rock": "rock",
    "jazz": "jazz",
    "country & americana": "country",
    "pop": "pop",
    "hip hop": "hip-hop",
    "latin": "latin",
    "dance & electronic": "dance-electronic",
}
GENRE_CHART_TITLE_RE = re.compile(r"^Top\s+\d+\s+(.+?)\s+Music Videos\b", re.IGNORECASE)
# The regional chart the Balkan family gets: Serbia's daily chart.
REGIONAL_CHARTS = (("balkan", "Balkan", "RS"),)


def genre_chart_name(title):
    """'Top 50 Hard Rock & Metal Music Videos United States' -> 'Hard Rock & Metal'."""
    m = GENRE_CHART_TITLE_RE.match((title or "").strip())
    return m.group(1).strip() if m else (title or "").strip()


def genre_chart_slug(name):
    known = GENRE_CHART_SLUGS.get(name.lower())
    if known:
        return known
    return re.sub(r"[^a-z0-9]+", "-", name.lower().replace("&", " ")).strip("-") or None


def pick_genre_charts(charts):
    """The genre chart playlists in a get_charts() result, as
    [{slug, title, playlistId}] in YouTube's order. Unknown shapes give []."""
    if not isinstance(charts, dict):
        return []
    lists = charts.get("genres")
    if isinstance(lists, dict):
        lists = lists.get("items")
    out, seen = [], set()
    for p in lists or []:
        if not isinstance(p, dict) or not p.get("playlistId"):
            continue
        name = genre_chart_name(p.get("title"))
        slug = genre_chart_slug(name)
        if not slug or slug in seen:
            continue
        seen.add(slug)
        out.append({"slug": slug, "title": name, "playlistId": p["playlistId"]})
    return out


def fetch_genre_charts(country="US", regional=REGIONAL_CHARTS):
    """Every genre chart plus the regional ones, sequentially, CHART_FETCH_PACING_SEC
    apart (a quick second call has answered HTTP 503). A chart that fails is
    skipped and named in `failed`, the rest still come back."""
    charts, failed = [], []
    calls = 0

    def pace():
        nonlocal calls
        if calls > 0:
            time.sleep(CHART_FETCH_PACING_SEC)
        calls += 1

    picked = []
    try:
        pace()
        picked = pick_genre_charts(yt.get_charts(country=country))
        if not picked:
            print(f"genre-charts: get_charts({country}) listed no genre charts", file=sys.stderr)
    except Exception as e:
        print(f"genre-charts: get_charts({country}) failed ({e})", file=sys.stderr)
        failed.append("genres")

    for g in picked:
        pace()
        try:
            tracks = chart_playlist_tracks(yt.get_playlist(g["playlistId"], limit=None))
            if not tracks:
                raise RuntimeError("no tracks")
            charts.append({**g, "tracks": tracks})
        except Exception as e:
            print(f"genre-charts: {g['slug']} failed ({e})", file=sys.stderr)
            failed.append(g["slug"])

    for slug, title, code in regional:
        pace()
        try:
            got = chart_tracks(code, allow_global_fallback=False)
            charts.append({"slug": slug, "title": title, "playlistId": got.get("playlistId"), "tracks": got["tracks"]})
        except Exception as e:
            print(f"genre-charts: {slug} ({code}) failed ({e})", file=sys.stderr)
            failed.append(slug)
    return charts, failed


def cmd_genre_charts(args):
    """{charts: [{slug, title, playlistId, tracks}], failed: [slug]}. Exits
    non-zero only when no chart at all came back; the server then keeps
    serving its cached charts."""
    charts, failed = fetch_genre_charts(country=args.country)
    if not charts:
        print("ERROR: genre-charts: every chart failed", file=sys.stderr)
        sys.exit(1)
    json.dump({"charts": charts, "failed": failed}, sys.stdout)


def fetch_new_releases(artist_ids, explore=False):
    """(artists, explore_items, failed) for the new-releases scan. One paced
    live call per artist (get_artist only, never the 30 result song search the
    artist page adds) plus one for the explore shelf when asked, CHART_FETCH_PACING_SEC
    apart and none before the first. A layout ytmusicapi cannot parse takes one
    raw browse instead, counted and paced like any call; a missing page is
    simply failed. `explore_items` is None when the shelf was not asked for or
    failed (then "explore" is in `failed` too, only if it was asked for)."""
    artists, failed, explore_items = [], [], None
    calls = 0

    def pace():
        nonlocal calls
        if calls > 0:
            time.sleep(CHART_FETCH_PACING_SEC)
        calls += 1

    if explore:
        pace()
        try:
            shelf = (yt.get_explore() or {}).get("new_releases") or []
            explore_items = []
            for it in shelf:
                if not it.get("browseId"):
                    continue
                credit = (it.get("artists") or [{}])[0]
                thumbs = it.get("thumbnails") or []
                explore_items.append({
                    "browseId": it.get("browseId"),
                    "title": it.get("title"),
                    "type": it.get("type") or "Album",
                    "artist": credit.get("name"),
                    "artistId": credit.get("id"),
                    "artworkUrl": thumbs[-1].get("url") if thumbs else None,
                })
        except Exception as e:
            print(f"new-releases: explore failed ({type(e).__name__}: {e})", file=sys.stderr)
            explore_items = None
            failed.append("explore")

    for artist_id in artist_ids:
        pace()
        try:
            try:
                info = yt.get_artist(channelId=artist_id)
            except Exception as e:
                if BROWSE_MISSING_RE.search(str(e)):
                    raise
                # A layout get_artist cannot parse: one raw browse, never the
                # search half of _artist_fallback.
                pace()
                info = artist_from_browse(yt._send_request("browse", {"browseId": artist_id}))
                if not info:
                    raise
            albums = (info.get("albums") or {}).get("results") or []
            singles = (info.get("singles") or {}).get("results") or []
            artists.append({
                "id": artist_id,
                "name": info.get("name"),
                "releases": [release_json(a, "Album") for a in albums if a.get("browseId")]
                            + [release_json(a, "Single") for a in singles if a.get("browseId")],
            })
        except Exception as e:
            print(f"new-releases: {artist_id} failed ({type(e).__name__}: {e})", file=sys.stderr)
            failed.append(artist_id)
    return artists, explore_items, failed


def cmd_new_releases(args):
    """{artists: [{id, name, releases}], explore: [...] | null, failed: [...]}.
    Exits non-zero only when nothing at all came back; the server then keeps
    the releases it already holds."""
    ids = []
    for a in (args.artists or "").split(","):
        a = a.strip()
        if a and a not in ids:
            ids.append(a)
    if not ids and not args.explore:
        json.dump({"artists": [], "explore": None, "failed": []}, sys.stdout)
        return
    artists, explore_items, failed = fetch_new_releases(ids, explore=args.explore)
    if not artists and explore_items is None:
        print("ERROR: new-releases: nothing came back", file=sys.stderr)
        sys.exit(1)
    json.dump({"artists": artists, "explore": explore_items, "failed": failed}, sys.stdout)


def radio_batch(seeds, limit=30):
    """The up-next radio of each seed, CHART_FETCH_PACING_SEC apart, as
    ([{seed, tracks}], failed_seeds). The seed itself is left out of its
    radio. A seed whose lookup fails is skipped, not fatal."""
    radios, failed = [], []
    for i, seed in enumerate(seeds):
        if i > 0:
            time.sleep(CHART_FETCH_PACING_SEC)
        try:
            wp = yt.get_watch_playlist(videoId=seed, limit=limit)
            items = [t for t in ((wp or {}).get("tracks") or []) if t.get("videoId") and t.get("videoId") != seed]
            radios.append({"seed": seed, "tracks": [to_track_json(t) for t in items][:limit]})
        except Exception as e:
            print(f"radio-batch: {seed} failed ({e})", file=sys.stderr)
            failed.append(seed)
    return radios, failed


def cmd_radio_batch(args):
    """{radios: [{seed, tracks}], failed: [seed]} for a comma list of seed
    videoIds. Exits non-zero only when every seed failed."""
    seeds = []
    for s in (args.seeds or "").split(","):
        s = s.strip()
        if s and s not in seeds:
            seeds.append(s)
    if not seeds:
        json.dump({"radios": [], "failed": []}, sys.stdout)
        return
    radios, failed = radio_batch(seeds, limit=args.limit)
    if not radios:
        print("ERROR: radio-batch: every seed failed", file=sys.stderr)
        sys.exit(1)
    json.dump({"radios": radios, "failed": failed}, sys.stdout)

def _ytdlp_playlist(playlist_id):
    """Fallback reader for a public playlist when ytmusicapi fails: the same
    listing `yt-dlp --flat-playlist -J` prints. Also reads plain YouTube
    playlists. Entries carry video-level metadata only, so `artist` is the
    channel name (without YouTube's " - Topic" suffix)."""
    ydl_opts = {
        'extract_flat': 'in_playlist',
        'skip_download': True,
        'quiet': True,
        'no_warnings': True,
        **_cookie_opts(),
        **_ffmpeg_opts(),
    }
    import yt_dlp
    with contextlib.redirect_stdout(sys.stderr):
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(
                f"https://www.youtube.com/playlist?list={playlist_id}", download=False)
    tracks = []
    for e in (info or {}).get("entries") or []:
        if not e or not e.get("id") or e.get("duration") is None:
            continue
        t = to_track_json_from_ytdlp(e)
        t["artist"] = re.sub(r"\s*-\s*Topic$", "", t["artist"] or "") or "Unknown"
        tracks.append(t)
    return {"title": (info or {}).get("title") or "Imported playlist", "tracks": tracks}


def _playlist_error_reason(message):
    """Sort a playlist read failure into what the user can do about it."""
    m = (message or "").lower()
    if "private" in m or "sign in" in m or "members" in m:
        return "private"
    if "does not exist" in m or "not found" in m or "404" in m or "400" in m or "unavailable" in m:
        return "not-found"
    return "failed"


def cmd_ytplaylist(args):
    """Fetch a public YouTube Music playlist (no auth) -> {title, tracks}.
    Used by the playlist-import feature. ytmusicapi first; when it errors,
    yt-dlp's flat playlist listing. A failure of both prints a clean JSON
    error with a `reason` (private, not-found, failed) the API maps to a
    friendly message."""
    try:
        pl = yt.get_playlist(args.playlist_id, limit=None)
        raw = pl.get("tracks") or []
        out = {
            "title": pl.get("title") or "Imported playlist",
            "tracks": [to_track_json(t) for t in raw if t.get("videoId")],
        }
        json.dump(out, sys.stdout)
        return
    except Exception as e:
        print(f"ytplaylist: ytmusicapi failed ({e}); trying yt-dlp", file=sys.stderr)
    try:
        json.dump(_ytdlp_playlist(args.playlist_id), sys.stdout)
    except Exception as e:
        print(f"ytplaylist: yt-dlp failed: {e}", file=sys.stderr)
        json.dump({"error": str(e), "reason": _playlist_error_reason(str(e))}, sys.stdout)


MATCH_CANDIDATES = 5


def to_candidate_json(h):
    """A search hit as a match candidate: the track fields plus what the
    scorer (apps/web/lib/import/score.ts) needs. No scoring happens here."""
    out = to_track_json(h)
    out["artists"] = [a.get("name") for a in (h.get("artists") or []) if a.get("name")]
    vt = h.get("videoType") or ""
    out["videoType"] = vt.replace("MUSIC_VIDEO_TYPE_", "") or None
    explicit = h.get("isExplicit")
    out["isExplicit"] = explicit if isinstance(explicit, bool) else None
    return out


def cmd_match(args):
    """Search candidates for source playlist tracks. Each query arg is
    "title<TAB>artist"; prints {results: [[candidate, ...], ...]} in input
    order, up to 5 raw candidates each (search order, unscored: the web app
    scores them). With --title-only the search is the title alone with
    ignore_spelling, the second try for a track the first search missed.
    One YTMusic init serves the whole batch (callers keep batches at about 8)."""
    results = []
    # Indexes whose search raised (503s, timeouts): an empty list there means
    # "could not ask", not "nothing found", and the caller retries the batch.
    failed = []
    for q in args.queries:
        title, _, artist = q.partition("\t")
        title = title.strip()
        artist = artist.strip()
        if not title:
            results.append([])
            continue
        try:
            if args.title_only:
                hits = yt.search(title, filter="songs", limit=MATCH_CANDIDATES, ignore_spelling=True) or []
            else:
                hits = yt.search(f"{title} {artist}".strip(), filter="songs", limit=MATCH_CANDIDATES) or []
            hits = [h for h in hits if h.get("videoId")][:MATCH_CANDIDATES]
            cands = [to_candidate_json(h) for h in hits]
        except Exception as e:
            print(f"match: search failed for {title!r}: {type(e).__name__}: {e}", file=sys.stderr)
            # Only a failure worth retrying is "failed": a parser crash on a
            # result shape ytmusicapi doesn't know repeats on every retry and
            # would stall the import, so it counts as nothing found.
            if _search_retryable(e):
                failed.append(len(results))
            results.append([])
            continue
        results.append(cands)
    json.dump({"results": results, "failed": failed}, sys.stdout)


def _search_retryable(e):
    """YouTube Music busy or the network failing, as opposed to a bug.
    Parser crashes are ruled out first: ytmusicapi's message dumps the whole
    response, where a "503" or "544" is just a number."""
    if isinstance(e, PARSER_ERRORS):
        return False
    import requests
    if isinstance(e, (requests.exceptions.RequestException, json.JSONDecodeError)):
        return True
    return bool(BUSY_RE.search(str(e)) or re.search(r"HTTP 5\d\d|timed out|connection", str(e), re.I))

# YouTube Music's own word on what a video is. Anything else (no type, an
# unplayable video, a podcast episode) is not a song Ember brings over.
MUSIC_VIDEO_TYPES = {
    "MUSIC_VIDEO_TYPE_ATV": "ATV",  # official audio, from a "Topic" channel
    "MUSIC_VIDEO_TYPE_OMV": "OMV",  # official music video
    "MUSIC_VIDEO_TYPE_UGC": "UGC",  # someone's upload: may or may not be a song
}
CLASSIFY_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
# YouTube Music telling Ember to slow down, as opposed to one video failing.
BUSY_RE = re.compile(r"\b(429|503)\b|too many requests|service unavailable|rate.?limit", re.I)


def cmd_classify(args):
    """What YouTube Music calls each liked video, for the Google likes
    transfer: prints {results: {videoId: "ATV"|"OMV"|"UGC"|null}, failed:
    [videoId, ...], busy: bool}. One anonymous get_song per id (callers keep
    batches at about 8). A video whose lookup raised is null and listed in
    `failed`; a lookup refused for going too fast, or a network/5xx error
    that says nothing about the video itself, sets `busy` and stops the
    batch there, so the caller backs off and repeats it instead of the like
    being counted as not music."""
    results = {}
    failed = []
    busy = False
    for vid in args.video_ids:
        if not CLASSIFY_ID_RE.match(vid):
            results[vid] = None
            failed.append(vid)
            continue
        try:
            song = yt.get_song(vid) or {}
        except Exception as e:
            print(f"classify: get_song failed for {vid!r}: {type(e).__name__}: {e}", file=sys.stderr)
            if _search_retryable(e):
                busy = True
                break
            results[vid] = None
            failed.append(vid)
            continue
        details = song.get("videoDetails") or {}
        results[vid] = MUSIC_VIDEO_TYPES.get(details.get("musicVideoType") or "")
    json.dump({"results": results, "failed": failed, "busy": busy}, sys.stdout)


def main(argv=None):
    parser = argparse.ArgumentParser(description="Ember music player / YouTube Music helper.")
    sub = parser.add_subparsers(dest="cmd")

    p_search = sub.add_parser("search", help="Search YT Music. Prints JSON to stdout.")
    p_search.add_argument("query")
    p_search.add_argument("--limit", type=int, default=30)
    p_search.add_argument("--stream", action="store_true",
                          help="Print songs, videos, artists and albums as separate JSON lines as each lookup finishes")

    p_download = sub.add_parser("download", help="Download by videoId. Prints {filePath} JSON.")
    # nargs='?' so a missing id degrades to a clean JSON error in the handler
    # instead of an argparse hard-crash (exit 2 + stderr) that surfaces as an
    # ugly 502 in the API logs.
    p_download.add_argument("video_id", nargs="?")
    p_download.add_argument("--quality", choices=sorted(QUALITY_FORMATS), default="default",
                            help="'low' saves the Data saver copy (Opus ~70 kbps) as <videoId>.low.<ext>")

    p_trending = sub.add_parser("trending", help="Daily chart playlist, blended across countries, in rank order. Prints JSON.")
    p_trending.add_argument("--country", default="ZZ", help="2-letter country code, ZZ=global (ignored if --countries is given)")
    p_trending.add_argument("--countries", help="Comma list of 2-letter country codes to blend, e.g. US,GB,DE,RS")

    p_genre = sub.add_parser("genre-charts", help="Every YT Music genre chart plus the Balkan (RS daily) chart. Prints JSON.")
    p_genre.add_argument("--country", default="US", help="Country whose genre charts to read (YouTube only has them for US)")

    p_new = sub.add_parser("new-releases", help="Newest albums and singles of several artists, plus the explore shelf. Prints JSON.")
    # --artists=<a,b,c> so a hyphen-leading channel id is not read as an option.
    p_new.add_argument("--artists", default="", help="Comma list of artist channel ids")
    p_new.add_argument("--explore", action="store_true", help="Also read YouTube's New albums & singles shelf")

    p_radio_batch = sub.add_parser("radio-batch", help="Up-next radio for several seed videoIds. Prints JSON.")
    # Pass as --seeds=<a,b,c> so a hyphen-leading id is not read as an option.
    p_radio_batch.add_argument("--seeds", default="", help="Comma list of seed videoIds")
    p_radio_batch.add_argument("--limit", type=int, default=30)

    p_info = sub.add_parser("info", help="Resolve a videoId to a direct stream URL. Prints JSON.")
    p_info.add_argument("video_id", nargs="?")
    p_info.add_argument("--quality", choices=sorted(QUALITY_FORMATS), default="default")

    p_rec = sub.add_parser("recommended", help="Up-next radio for a seed videoId. Prints JSON.")
    p_rec.add_argument("--seed", help="Seed videoId; missing falls back to the daily chart")
    p_rec.add_argument("--limit", type=int, default=30)
    p_rec.add_argument("--country", default="ZZ")

    p_artist = sub.add_parser("artist", help="Artist profile + top songs by channelId. Prints JSON.")
    p_artist.add_argument("channel_id")

    p_album = sub.add_parser("album", help="Album detail by browseId. Prints JSON.")
    p_album.add_argument("browse_id")

    p_lyrics = sub.add_parser("lyrics", help="Genius lyrics for title + artist. Prints JSON.")
    p_lyrics.add_argument("--candidates", action="store_true", help="List song hits (title, artist, url) without fetching a page.")
    p_lyrics.add_argument("--url", default=None, help="Fetch the lyrics of this genius.com page.")
    p_lyrics.add_argument("title")
    p_lyrics.add_argument("artist")

    p_track = sub.add_parser("track", help="Resolve one videoId to track metadata. Prints JSON.")
    p_track.add_argument("video_id")

    p_aid = sub.add_parser("artist-id", help="YT Music artist channel id for an exact artist name. Prints JSON.")
    p_aid.add_argument("name")

    p_ytpl = sub.add_parser("ytplaylist", help="Public YT Music playlist → {title, tracks}. Prints JSON.")
    p_ytpl.add_argument("playlist_id")

    p_match = sub.add_parser("match", help='Top 5 YT Music candidates per "title<TAB>artist" query. Prints JSON.')
    p_match.add_argument("--title-only", action="store_true", help="Search the title alone, ignore_spelling on")
    p_match.add_argument("queries", nargs="+")

    p_loud = sub.add_parser("loudness", help="Measure a downloaded song's loudness, write its gain sidecar. Prints JSON.")
    p_loud.add_argument("video_id", nargs="?")

    p_classify = sub.add_parser("classify", help="YouTube Music's type (ATV, OMV, UGC or null) per videoId. Prints JSON.")
    p_classify.add_argument("video_ids", nargs="+")

    sub.add_parser("serve", help="Stay running: one JSON request per stdin line, one JSON answer per stdout line.")

    args = parser.parse_args(argv)

    if args.cmd == "search":
        cmd_search(args)
    elif args.cmd == "download":
        cmd_download(args)
    elif args.cmd == "trending":
        cmd_trending(args)
    elif args.cmd == "genre-charts":
        cmd_genre_charts(args)
    elif args.cmd == "new-releases":
        cmd_new_releases(args)
    elif args.cmd == "radio-batch":
        cmd_radio_batch(args)
    elif args.cmd == "info":
        cmd_info(args)
    elif args.cmd == "recommended":
        cmd_recommended(args)
    elif args.cmd == "artist":
        cmd_artist(args)
    elif args.cmd == "album":
        cmd_album(args)
    elif args.cmd == "lyrics":
        cmd_lyrics(args)
    elif args.cmd == "track":
        cmd_track(args)
    elif args.cmd == "artist-id":
        cmd_artist_id(args)
    elif args.cmd == "ytplaylist":
        cmd_ytplaylist(args)
    elif args.cmd == "match":
        cmd_match(args)
    elif args.cmd == "classify":
        cmd_classify(args)
    elif args.cmd == "loudness":
        import loudness
        sys.exit(loudness.main([args.video_id] if args.video_id else []))
    elif args.cmd == "serve":
        serve()
    else:
        parser.print_help()


# ============= SERVE =============
# `player.py serve` keeps one helper running for the web app
# (apps/web/lib/sources/pythonWorker.ts), so a search does not pay for a new
# interpreter, the imports and a YTMusic client every time. The protocol is
# NDJSON both ways, one request at a time:
#
#   in:  {"id": 7, "args": ["search", "--limit", "30", "--", "query"]}
#   out: {"id": 7, "code": 0, "stdout": "<what the command printed>", "stderr": "<its log tail>"}
#
# `args` are exactly a one-shot run's command line, and `code`, `stdout` and
# `stderr` are what that run would have exited with and printed, so the web
# app reads an answer the way it reads a finished process. With
# "stream": true (the streamed search), each line the command prints is sent
# at once as {"id": 7, "line": "<the line>"}, and the final answer's stdout
# holds only what followed the last newline. A line it cannot read gets
# {"id": <id or null>, "error": "..."} and the loop goes on. Logs still go to
# the real stderr as they happen. End of stdin ends the loop.

SERVE_STDERR_TAIL = 16_000


class _Tee(io.TextIOBase):
    """Writes to every stream it was given: a request's stderr is both kept
    for its answer and logged live."""

    encoding = "utf-8"

    def __init__(self, *streams):
        super().__init__()
        self._streams = streams

    def writable(self):
        return True

    def write(self, text):
        for stream in self._streams:
            stream.write(text)
        return len(text)

    def flush(self):
        for stream in self._streams:
            with contextlib.suppress(Exception):
                stream.flush()


class _LineStream(io.TextIOBase):
    """A request's stdout in stream mode: each finished line goes to `send`
    right away; the unfinished tail is kept for the final answer."""

    encoding = "utf-8"

    def __init__(self, send):
        super().__init__()
        self._send = send
        self.tail = ""

    def writable(self):
        return True

    def write(self, text):
        self.tail += text
        *lines, self.tail = self.tail.split("\n")
        for line in lines:
            self._send(line)
        return len(text)


def _exit_code(code):
    """The process exit code `sys.exit(code)` would have given."""
    if code is None:
        return 0
    if isinstance(code, int):
        return code
    print(code, file=sys.stderr)
    return 1


def serve_one(line, log=None, send=None):
    """Answer one request line of `serve` (see above). Never raises for a
    command that fails: the failure is the answer. `send` delivers a
    message before the answer (a streamed line)."""
    log = log or sys.stderr
    try:
        req = json.loads(line)
    except ValueError:
        return {"id": None, "error": "bad request: not JSON"}
    if not isinstance(req, dict):
        return {"id": None, "error": "bad request: not an object"}
    rid = req.get("id")
    args = req.get("args")
    if not isinstance(args, list) or not args or not all(isinstance(a, str) for a in args):
        return {"id": rid, "error": "bad request: args must be a list of strings"}
    if args[0] == "serve":
        return {"id": rid, "error": "bad request: already serving"}
    if req.get("stream") and send:
        out = _LineStream(lambda text: send({"id": rid, "line": text}))
    else:
        out = io.StringIO()
    err = io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(_Tee(err, log)):
        try:
            main(args)
            code = 0
        except SystemExit as e:
            code = _exit_code(e.code)
        except Exception:
            traceback.print_exc()
            code = 1
        # What a one-shot run does on its way out (run() and atexit): keep
        # rotated cookies after a run that ended well, then start the next
        # request from a fresh copy; keep a fetched visitor id.
        if code == 0:
            _save_cookie_copy()
        _drop_cookie_copy()
        _save_fetched_visitor_id(yt)
    stdout = out.tail if isinstance(out, _LineStream) else out.getvalue()
    return {"id": rid, "code": code, "stdout": stdout, "stderr": err.getvalue()[-SERVE_STDERR_TAIL:]}


def serve(stdin=None):
    """The request loop. The answers get a private copy of stdout, and fd 1
    itself is pointed at stderr, so nothing else (a library, a child
    process) can ever write into the protocol."""
    if stdin is None:
        sys.stdin.reconfigure(encoding="utf-8")
        stdin = sys.stdin
    sys.stdout.flush()
    proto = os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8")
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())

    def send(message):
        proto.write(json.dumps(message) + "\n")
        proto.flush()

    print(f"[serve] ready (pid {os.getpid()})", file=sys.stderr, flush=True)
    while True:
        line = stdin.readline()
        if not line:
            break
        if not line.strip():
            continue
        send(serve_one(line, send=send))


def run():
    """main, then the cookie save only a run that ended well makes (a
    command that fails exits non-zero, and its jar is not trusted)."""
    try:
        main()
    except SystemExit as e:
        if e.code in (None, 0):
            _save_cookie_copy()
        raise
    _save_cookie_copy()


if __name__ == "__main__":
    run()
