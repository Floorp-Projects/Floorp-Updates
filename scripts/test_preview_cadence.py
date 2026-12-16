# SPDX-License-Identifier: MPL-2.0
import unittest
from datetime import date

from preview_cadence import review


class PreviewTests(unittest.TestCase):
    def check_plan(self, channel="daylight", today="2026-12-15", last="2026-12-01",
                   change="daylight-change", **kwargs):
        quota = dict(remaining_mb=1596, remaining_signatures=148,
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
                         ["daylight-severity-review"])

    def test_reserve_and_invalid_inputs(self):
        for values in (dict(remaining_mb=1297), dict(remaining_signatures=123),
                       dict(size_mb=597), dict(signatures=49)):
            self.assertEqual(self.check_plan(**values)["decision"], "hold")
        for values in (dict(channel="stable"), dict(reserve_mb=0), dict(reserve_signatures=-1),
                       dict(last="2027-01-01")):
            with self.assertRaises(ValueError):
                self.check_plan(**values)

    def test_security_is_channel_specific(self):
        self.assertEqual(self.check_plan("starlight", last=None, change="security")["reasons"],
                         ["starlight-next-routine-update"])
        for channel, change in (("daylight", "daylight-change"), ("starlight", "featurehost-ready")):
            for flag, reason in (("stable_emergency", "stable-emergency-first"),
                                 ("exploited_unpatched", "pause-and-warn-review")):
                result = self.check_plan(channel, last=None, change=change, **{flag: True})
                self.assertEqual(result["decision"], "hold")
                self.assertIn(reason, result["reasons"])
            result = self.check_plan(channel, change="security", stable_emergency=True,
                                     exploited_unpatched=True, remaining_mb=0)
            self.assertIn("pause-and-warn-review", result["reasons"])
            self.assertIn("stable-emergency-first", result["reasons"])
            self.assertIn("protect-stable-volume", result["reasons"])

    def test_one_slot_goes_to_daylight(self):
        for quota in (dict(remaining_mb=1298), dict(remaining_signatures=124)):
            self.assertEqual(self.check_plan(**quota)["decision"], "review")
            self.assertEqual(self.check_plan("starlight", last=None, change="featurehost-ready",
                                             **quota)["decision"], "hold")
        for override in (dict(daylight_mb=299), dict(daylight_signatures=25)):
            self.assertEqual(self.check_plan("starlight", last=None, change="featurehost-ready",
                                             **override)["decision"], "hold")
        with self.assertRaises(ValueError):
            self.check_plan("starlight", daylight_mb=0)
