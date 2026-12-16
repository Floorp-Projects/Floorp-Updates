# SPDX-License-Identifier: MPL-2.0
import unittest
from datetime import date

from preview_cadence import review


class PreviewTests(unittest.TestCase):
    def check_plan(self, channel="daylight", today="2026-12-15", last="2026-12-01",
                   change="daylight-change", **kwargs):
        quota = dict(remaining_mb=1298, remaining_signatures=124,
                     reserve_mb=1000, reserve_signatures=100)
        return review(channel, date.fromisoformat(today), date.fromisoformat(last) if last else None,
                      change, **(quota | kwargs))

    def test_daylight(self):
        self.assertEqual(self.check_plan()["decision"], "review")
        self.assertEqual(self.check_plan(today="2026-12-14")["reasons"], ["too-early"])
        self.assertEqual(self.check_plan(change="firefox-major")["decision"], "review")
        for change in ("firefox-minor", "none", "featurehost-ready"):
            self.assertEqual(self.check_plan(change=change)["decision"], "hold")

    def test_starlight(self):
        for today, expected in (("2028-02-28", "hold"), ("2028-02-29", "review")):
            self.assertEqual(self.check_plan("starlight", today, "2028-01-31",
                                             "featurehost-ready")["decision"], expected)
        self.assertEqual(self.check_plan("starlight", "2027-01-01")["decision"], "hold")
        self.assertEqual(self.check_plan("starlight", "2027-01-01",
                                         change="featurehost-ready")["decision"], "review")

    def test_first_and_emergency(self):
        self.assertEqual(self.check_plan(last=None)["decision"], "review")
        self.assertEqual(self.check_plan("starlight", last=None)["decision"], "hold")
        self.assertEqual(self.check_plan(today="2026-12-02", change="security")["reasons"],
                         ["urgent-manual-review"])

    def test_reserve_and_invalid_inputs(self):
        for values in (dict(remaining_mb=1297), dict(remaining_signatures=123),
                       dict(size_mb=299), dict(signatures=25)):
            self.assertEqual(self.check_plan(**values)["decision"], "hold")
        for values in (dict(channel="stable"), dict(reserve_mb=0), dict(reserve_signatures=-1),
                       dict(last="2027-01-01")):
            with self.assertRaises(ValueError):
                self.check_plan(**values)
