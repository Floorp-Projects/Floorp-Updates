# SPDX-License-Identifier: MPL-2.0
import unittest

from daylight_main import PATHS, verify_delta


class SharedMainTests(unittest.TestCase):
    def setUp(self):
        self.base = {p.replace("/daylight/", "/stable/"): "100644 blob stable" for p in PATHS}
        self.base["browser/latest.json"] = "100644 blob latest"
        self.after = self.base | dict.fromkeys(PATHS, "100644 blob hold")

    def test_bootstrap_and_replay(self):
        self.assertEqual(len(PATHS), 5)
        verify_delta(self.base, self.after, "hold")
        verify_delta(self.after, self.after, "hold")

    def test_preserve_every_other_entry(self):
        for path in [*self.base, "browser/beta/update.xml", ".github/workflows/upload-cfp.yml"]:
            with self.subTest(path=path), self.assertRaises(ValueError):
                verify_delta(self.base, self.after | {path: "100644 blob changed"}, "hold")

    def test_refuse_existing_offers_or_aliases(self):
        for path in [PATHS[0], PATHS[0].upper()]:
            with self.subTest(path=path), self.assertRaises(ValueError):
                verify_delta(self.base | {path: "100644 blob live"}, self.after, "hold")

    def test_no_missing_or_symlinked_feeds(self):
        for path in PATHS:
            broken = self.after.copy()
            del broken[path]
            with self.assertRaises(ValueError):
                verify_delta(self.base, broken, "hold")
            with self.assertRaises(ValueError):
                verify_delta(self.base, broken | {path: "120000 blob hold"}, "hold")
