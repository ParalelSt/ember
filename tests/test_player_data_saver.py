"""player.py's Data saver download: `download --quality low` asks yt-dlp for
YouTube's ~70 kbps Opus (itag 250) and saves it beside the full copy as
<videoId>.low.<ext>; a plain `download` is exactly what it was. No network:
yt_dlp.YoutubeDL is replaced before player.py is imported.

    .venv/bin/python -m unittest tests/test_player_data_saver.py
"""
import io
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent

os.environ["MUSIC_DIR"] = tempfile.mkdtemp(prefix="ember-saver-test-")
sys.path.insert(0, str(ROOT))
with mock.patch("ytmusicapi.YTMusic"):
    import player  # noqa: E402

VIDEO = "saverVid001"
DEFAULT_FORMAT = 'bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio'


class FakeYDL:
    """Writes the file the outtmpl names, with the extension yt-dlp would
    pick for the requested format."""

    opts = []

    def __init__(self, opts):
        FakeYDL.opts.append(opts)
        self.o = opts

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def _path(self):
        ext = "webm" if self.o["format"].startswith("250") else "m4a"
        return self.o["outtmpl"].replace("%(ext)s", ext)

    def extract_info(self, url, download=True):
        if download:
            Path(self._path()).write_bytes(b"audio")
        return {"id": VIDEO, "ext": "webm", "url": "https://example.test/a"}

    def prepare_filename(self, info):
        return self._path()


class DataSaverTest(unittest.TestCase):
    def setUp(self):
        for p in player.MUSIC_DIR.glob(f"{VIDEO}*"):
            p.unlink()
        FakeYDL.opts = []
        patch = mock.patch.object(player.yt_dlp, "YoutubeDL", FakeYDL)
        patch.start()
        self.addCleanup(patch.stop)

    def test_the_default_download_is_unchanged(self):
        path = player.download_by_id(VIDEO)
        self.assertEqual(path.name, f"{VIDEO}.m4a")
        self.assertEqual(FakeYDL.opts[0]["format"], DEFAULT_FORMAT)
        self.assertTrue(FakeYDL.opts[0]["outtmpl"].endswith(f"{VIDEO}.%(ext)s"))

    def test_data_saver_asks_for_opus_250_and_saves_beside_the_full_copy(self):
        full = player.download_by_id(VIDEO)
        low = player.download_by_id(VIDEO, "low")
        self.assertEqual(low.name, f"{VIDEO}.low.webm")
        self.assertTrue(FakeYDL.opts[1]["format"].startswith("250/"))
        self.assertTrue(full.exists() and low.exists())
        # Each quality finds its own copy on disk, not the other one.
        self.assertEqual(player.find_cached(VIDEO), full)
        self.assertEqual(player.find_cached(VIDEO, "low"), low)
        self.assertEqual(player.download_by_id(VIDEO, "low"), low)
        self.assertEqual(len(FakeYDL.opts), 2)

    def test_an_unknown_quality_is_the_default(self):
        self.assertEqual(player.download_by_id(VIDEO, "huge").name, f"{VIDEO}.m4a")

    def test_cmd_download_passes_the_quality(self):
        out = io.StringIO()
        with redirect_stdout(out), redirect_stderr(io.StringIO()):
            player.cmd_download(SimpleNamespace(video_id=VIDEO, quality="low"))
        self.assertIn(f"{VIDEO}.low.webm", out.getvalue())

    def test_cmd_info_uses_the_quality_format(self):
        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            player.cmd_info(SimpleNamespace(video_id=VIDEO))
            player.cmd_info(SimpleNamespace(video_id=VIDEO, quality="low"))
        self.assertEqual(FakeYDL.opts[0]["format"], DEFAULT_FORMAT)
        self.assertTrue(FakeYDL.opts[1]["format"].startswith("250/"))


if __name__ == "__main__":
    unittest.main()
