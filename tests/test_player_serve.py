"""player.py `serve`: one long-lived helper answering NDJSON requests, so the
web app does not start a Python process per YouTube call. No network.

    .venv/bin/python -m pytest tests/test_player_serve.py
"""
import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
os.environ.setdefault("MUSIC_DIR", tempfile.mkdtemp(prefix="ember-serve-test-"))
sys.path.insert(0, str(ROOT))
with mock.patch("ytmusicapi.YTMusic"):
    import player  # noqa: E402


def ask(request, **patches):
    line = request if isinstance(request, str) else json.dumps(request)
    log = io.StringIO()
    with mock.patch.multiple(player, **patches) if patches else contextlib.nullcontext():
        return player.serve_one(line, log), log.getvalue()


class ServeOne(unittest.TestCase):
    def test_a_request_gets_its_answer_with_the_same_id(self):
        def fake(args):
            print(f"[artist-id] looking up {args.name}", file=sys.stderr)
            json.dump({"id": "UC123", "name": args.name}, sys.stdout)

        answer, log = ask({"id": 41, "args": ["artist-id", "--", "Peki"]}, cmd_artist_id=fake)
        self.assertEqual(answer["id"], 41)
        self.assertEqual(answer["code"], 0)
        self.assertEqual(json.loads(answer["stdout"]), {"id": "UC123", "name": "Peki"})
        # The request's own log comes back in the answer AND is logged live.
        self.assertIn("looking up Peki", answer["stderr"])
        self.assertIn("looking up Peki", log)

    def test_a_streamed_request_sends_each_line_before_the_answer(self):
        def parts(args):
            player._emit({"part": "songs", "tracks": []})
            player._emit({"part": "videos", "tracks": []})

        sent = []
        with mock.patch.object(player, "cmd_search", parts):
            answer = player.serve_one(
                json.dumps({"id": 9, "stream": True, "args": ["search", "--stream", "--", "q"]}),
                io.StringIO(), sent.append,
            )
        self.assertEqual([m["id"] for m in sent], [9, 9])
        self.assertEqual([json.loads(m["line"])["part"] for m in sent], ["songs", "videos"])
        self.assertEqual((answer["code"], answer["stdout"]), (0, ""))

    def test_a_line_that_is_not_json_is_answered_not_fatal(self):
        answer, _ = ask("this is not json")
        self.assertEqual(answer, {"id": None, "error": "bad request: not JSON"})

    def test_args_that_are_not_a_list_of_strings(self):
        for bad in ({"id": 1}, {"id": 1, "args": "search x"}, {"id": 1, "args": []}, {"id": 1, "args": [3]}):
            answer, _ = ask(bad)
            self.assertEqual(answer["id"], 1)
            self.assertIn("bad request", answer["error"])
        answer, _ = ask([1, 2])
        self.assertEqual(answer["id"], None)

    def test_an_unknown_command_exits_2_like_a_one_shot_run(self):
        answer, _ = ask({"id": "a", "args": ["bogus"]})
        self.assertEqual(answer["id"], "a")
        self.assertEqual(answer["code"], 2)
        self.assertEqual(answer["stdout"], "")
        self.assertIn("invalid choice: 'bogus'", answer["stderr"])

    def test_serve_inside_serve_is_refused(self):
        answer, _ = ask({"id": 2, "args": ["serve"]})
        self.assertIn("already serving", answer["error"])

    def test_a_command_that_crashes_answers_code_1_with_its_traceback(self):
        def boom(args):
            raise KeyError("contents")

        answer, _ = ask({"id": 3, "args": ["album", "--", "MPREb_x"]}, cmd_album=boom)
        self.assertEqual(answer["code"], 1)
        self.assertIn("KeyError: 'contents'", answer["stderr"])

    def test_sys_exit_keeps_its_code(self):
        def leave(args):
            json.dump({"error": "nope"}, sys.stdout)
            sys.exit(3)

        answer, _ = ask({"id": 4, "args": ["track", "abc"]}, cmd_track=leave)
        self.assertEqual((answer["code"], json.loads(answer["stdout"])), (3, {"error": "nope"}))

    def test_each_request_starts_from_a_fresh_cookie_copy(self):
        folder = Path(tempfile.mkdtemp(prefix="ember-serve-cookies-"))
        original = folder / "cookies.txt"
        original.write_text("# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tsecret\n")
        copies = []

        def uses_cookies(args):
            copies.append(player._cookie_opts()["cookiefile"])
            json.dump({}, sys.stdout)

        with mock.patch.dict(os.environ, {"YTDLP_COOKIE_FILE": str(original)}), \
                mock.patch.object(player, "COOKIE_COPY_DIR", folder / "copies"):
            ask({"id": 5, "args": ["track", "abc"]}, cmd_track=uses_cookies)
            ask({"id": 6, "args": ["track", "abc"]}, cmd_track=uses_cookies)
        self.assertEqual(len(copies), 2)
        self.assertNotEqual(copies[0], copies[1])
        self.assertFalse(any(Path(c).exists() for c in copies))
        self.assertIsNone(player._cookie_copy_path)


class ServeLoop(unittest.TestCase):
    def test_the_real_loop_answers_each_line_and_keeps_stdout_clean(self):
        """A real `player.py serve`, lines that need no network: stdout
        carries answers only (one per line, in order), logs go to stderr,
        and end of input ends the process cleanly."""
        lines = [
            "garbage",
            json.dumps({"id": 1, "args": ["bogus"]}),
            "",
            json.dumps({"id": 2, "args": ["download"]}),
        ]
        env = {**os.environ, "MUSIC_DIR": tempfile.mkdtemp(prefix="ember-serve-loop-")}
        proc = subprocess.run(
            [sys.executable, str(ROOT / "player.py"), "serve"],
            input="\n".join(lines) + "\n", capture_output=True, text=True, timeout=60, env=env,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        answers = [json.loads(line) for line in proc.stdout.splitlines()]
        self.assertEqual([a.get("id") for a in answers], [None, 1, 2])
        self.assertIn("error", answers[0])
        self.assertEqual(answers[1]["code"], 2)
        self.assertEqual(answers[2]["code"], 0)
        self.assertEqual(json.loads(answers[2]["stdout"]), {"error": "video_id required"})
        self.assertIn("[serve] ready", proc.stderr)


class LazyImports(unittest.TestCase):
    def test_yt_dlp_is_not_imported_until_a_command_needs_it(self):
        code = (
            "import sys; sys.path.insert(0, %r)\n"
            "import player\n"
            "print('yt_dlp' in sys.modules, 'loudness' in sys.modules)\n"
            "player.yt_dlp\n"
            "print('yt_dlp' in sys.modules)\n"
        ) % str(ROOT)
        env = {**os.environ, "MUSIC_DIR": tempfile.mkdtemp(prefix="ember-lazy-")}
        proc = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=60, env=env)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout.split(), ["False", "False", "True"])


if __name__ == "__main__":
    unittest.main()
