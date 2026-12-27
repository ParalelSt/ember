import unittest

import player


class GeniusPreambleTest(unittest.TestCase):
    def test_strips_contributors_line(self):
        raw = "14 ContributorsYou Are My Destiny Lyrics(Destiny...)\nYou are my destiny"
        self.assertEqual(player._strip_genius_preamble(raw), "(Destiny...)\nYou are my destiny")

    def test_strips_with_translations(self):
        raw = "3 ContributorsTranslationsEspañolSong Lyrics\nFirst line"
        self.assertEqual(player._strip_genius_preamble(raw), "First line")

    def test_leaves_plain_lyrics_alone(self):
        raw = "[Verse 1]\nI sing Lyrics all day"
        self.assertEqual(player._strip_genius_preamble(raw), raw)


if __name__ == "__main__":
    unittest.main()
