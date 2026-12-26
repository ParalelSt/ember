"""player.py `search --stream`: albums ride along as their own line.

The album hit below is ytmusicapi 1.12's search shape (filter="albums").
No network: YTMusic is replaced.

    .venv/bin/python -m unittest tests/test_player_search_albums.py
"""
import argparse
import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent

os.environ["MUSIC_DIR"] = tempfile.mkdtemp(prefix="ember-search-albums-test-")
sys.path.insert(0, str(ROOT))
with mock.patch("ytmusicapi.YTMusic"):
    import player  # noqa: E402

ALBUM_HIT = {
    "category": "Albums",
    "resultType": "album",
    "title": "Revival",
    "type": "Album",
    "playlistId": "OLAK5uy_x",
    "duration": None,
    "year": "2017",
    "artists": [{"name": "Eminem", "id": "UCedvOgsKFzcK3hA5taf3KoQ"}],
    "browseId": "MPREb_4pL8gzRtw1p",
    "isExplicit": True,
    "thumbnails": [
        {"url": "https://lh3.googleusercontent.com/c=w60-h60", "width": 60, "height": 60},
        {"url": "https://lh3.googleusercontent.com/c=w120-h120", "width": 120, "height": 120},
    ],
}

SONG_HIT = {
    "videoId": "aaaaaaaaaaa",
    "title": "Walk on Water",
    "artists": [{"name": "Eminem", "id": "UCedvOgsKFzcK3hA5taf3KoQ"}],
    "album": {"name": "Revival", "id": "MPREb_4pL8gzRtw1p"},
    "duration_seconds": 303,
    "thumbnails": [{"url": "https://x/a.jpg"}],
}


def run_stream(search):
    """Runs the streamed search with yt.search replaced; returns its lines."""
    args = argparse.Namespace(query="revival", limit=30, stream=True)
    out = io.StringIO()
    with mock.patch.object(player, "yt") as yt, redirect_stdout(out), redirect_stderr(io.StringIO()):
        yt.search.side_effect = search
        player.cmd_search_stream(args)
    return [json.loads(line) for line in out.getvalue().splitlines() if line.strip()]


class ToAlbumJson(unittest.TestCase):
    def test_maps_a_search_hit(self):
        self.assertEqual(
            player.to_album_json(ALBUM_HIT),
            {
                "id": "MPREb_4pL8gzRtw1p",
                "title": "Revival",
                "artist": "Eminem",
                "artistId": "UCedvOgsKFzcK3hA5taf3KoQ",
                "year": 2017,
                "artworkUrl": "https://lh3.googleusercontent.com/c=w544-h544",
            },
        )

    def test_skips_hits_with_nothing_to_open(self):
        self.assertIsNone(player.to_album_json({**ALBUM_HIT, "browseId": None}))
        self.assertIsNone(player.to_album_json({**ALBUM_HIT, "title": ""}))

    def test_an_unlinked_kind_word_is_not_an_artist_and_missing_fields_are_null(self):
        hit = {**ALBUM_HIT, "artists": [{"name": "Single", "id": None}, {"name": "Band", "id": None}],
               "year": None, "thumbnails": None}
        got = player.to_album_json(hit)
        self.assertEqual(got["artist"], "Band")
        self.assertIsNone(got["artistId"])
        self.assertIsNone(got["year"])
        self.assertIsNone(got["artworkUrl"])


class StreamedSearchAlbums(unittest.TestCase):
    def test_albums_line_next_to_the_others(self):
        def search(query, filter, limit):
            return {"songs": [SONG_HIT], "videos": [], "artists": [], "albums": [ALBUM_HIT, {"title": "x"}]}[filter]

        lines = run_stream(search)
        albums = [l for l in lines if l["part"] == "albums"]
        self.assertEqual(len(albums), 1)
        self.assertEqual([a["id"] for a in albums[0]["albums"]], ["MPREb_4pL8gzRtw1p"])
        self.assertIn("songs", {l["part"] for l in lines})

    def test_asks_for_albums_with_the_album_limit(self):
        calls = {}

        def search(query, filter, limit):
            calls[filter] = limit
            return [SONG_HIT] if filter == "songs" else []

        run_stream(search)
        self.assertEqual(calls["albums"], player.ALBUM_LIMIT)
        self.assertEqual(calls["songs"], 30)

    def test_a_failed_album_search_is_an_empty_line_and_songs_still_come(self):
        def search(query, filter, limit):
            if filter == "albums":
                raise ConnectionError("boom")
            return [SONG_HIT] if filter == "songs" else []

        lines = run_stream(search)
        self.assertIn({"part": "albums", "albums": []}, lines)
        songs = next(l for l in lines if l["part"] == "songs")
        self.assertEqual([t["videoId"] for t in songs["tracks"]], ["aaaaaaaaaaa"])


if __name__ == "__main__":
    unittest.main()
