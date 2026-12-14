# SPDX-License-Identifier: MPL-2.0

"""Exercise isolated delivery on a real, disposable Git remote."""

import json
import subprocess
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

from isolated_feed import HOLD, ORIGIN, TARGETS, Feed, FeedError, scope
from verify_channel_publication import PublicResponse, VerificationError

STAMP = "2026-12-14T14:54:00Z"
WRITER = "a" * 40


def git(path, *args):
    return subprocess.check_output(["git", "-C", path, *args], text=True).strip()


class FeedTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.repository = Path(temp.name) / "worker"
        self.remote = Path(temp.name) / "remote.git"
        for directory in (self.repository, self.remote):
            directory.mkdir()
            git(directory, "init", "--quiet", "--bare", "--initial-branch=main")
        self.feed = Feed(self.repository, "daylight", remote=self.remote)
        self.other = Feed(self.repository, "starlight", remote=self.remote)

    @contextmanager
    def reader(self, url):
        head = self.feed.tip()
        prefix = self.feed.prefix
        self.assertTrue(url.startswith(prefix))
        data = self.feed.read(head, url[len(prefix) :])
        yield PublicResponse(200, [data[:3], data[3:]])

    def test_invalid_scopes_cannot_target_shared_delivery(self):
        for channel in (
            "stable",
            "beta",
            "main",
            "daylight/../../main",
            "",
            "Starlight",
        ):
            with self.subTest(channel=channel), self.assertRaises(FeedError):
                scope(channel)
        with self.assertRaises(FeedError):
            Feed(self.repository, "daylight", remote="https://example.com/fork.git")

    def test_rejects_invalid_request_without_writing(self):
        for pin, stamp in (
            ("0" * 40, STAMP),
            ("not-a-commit", STAMP),
            (WRITER, "yesterday"),
        ):
            with self.assertRaises(ValueError):
                self.feed.prepare_hold(None, pin, stamp)
        self.assertIsNone(self.feed.tip())

    def test_rejects_commit_with_unapproved_tree_or_parentage(self):
        first = self.feed.prepare_hold(None, WRITER, STAMP)
        tree = git(self.repository, "rev-parse", first + "^{tree}")
        forged = git(
            self.repository,
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=suite@example.invalid",
            "commit-tree",
            tree,
            "-p",
            first,
            "-m",
            "Unapproved parent",
        )
        with self.assertRaises(FeedError):
            self.feed.push(first, forged)
        with self.assertRaises(FeedError):
            self.feed.push(first, first)
        self.assertIsNone(self.feed.tip())

    def test_bootstrap_is_deterministic_and_uses_an_orphan_tree(self):
        for feed in (self.feed, self.other):
            with self.subTest(channel=feed.channel):
                plan = feed.prepare_hold(None, WRITER, STAMP)
                self.assertEqual(feed.prepare_hold(None, WRITER, STAMP), plan)
                self.assertIsNone(feed.tip())
                self.assertEqual(
                    git(self.repository, "show", "-s", "--format=%P", plan), ""
                )
                paths = set(
                    git(
                        self.repository, "ls-tree", "-r", "--name-only", plan
                    ).splitlines()
                )
                expected = {
                    f"browser/{feed.channel}/{target}/update.xml" for target in TARGETS
                }
                self.assertEqual(paths, expected | {feed.notice, "delivery.json"})
                for path in expected:
                    self.assertEqual(feed.read(plan, path), HOLD)
                notice = json.loads(feed.read(plan, feed.notice))
                self.assertEqual(notice["channel"], feed.channel)
                self.assertEqual(notice["notifications"], [])
                self.assertEqual(feed.apply_hold(None, WRITER, STAMP, plan), "pushed")
                self.assertEqual(feed.tip(), plan)
        self.assertEqual(
            set(git(self.remote, "for-each-ref", "--format=%(refname)").splitlines()),
            {self.feed.ref, self.other.ref},
        )
        self.assertNotEqual(self.feed.tip(), self.other.tip())

    def test_lost_response_recovers_without_a_second_push_even_in_a_new_process(self):
        planned = self.feed.prepare_hold(None, WRITER, STAMP)
        original = self.feed.push

        def lose_response(*args):
            original(*args)
            raise OSError("response lost")

        with (
            patch.object(self.feed, "push", side_effect=lose_response),
            self.assertRaises(OSError),
        ):
            self.feed.apply_hold(None, WRITER, STAMP, planned)
        fresh = Feed(self.repository, "daylight", remote=self.remote)
        with patch.object(fresh, "push", side_effect=AssertionError("duplicate write")):
            self.assertEqual(
                fresh.apply_hold(None, WRITER, STAMP, planned), "reconciled"
            )

    def test_rejects_stale_parent_wrong_channel_and_changed_request(self):
        initial = self.feed.prepare_hold(None, WRITER, STAMP)
        self.feed.apply_hold(None, WRITER, STAMP, initial)
        for expected in (
            self.other.prepare_hold(None, WRITER, STAMP),
            "0" * 40,
            self.feed.prepare_hold(None, "b" * 40, STAMP),
        ):
            with self.assertRaises(FeedError):
                self.feed.apply_hold(None, WRITER, STAMP, expected)
        stale = self.feed.prepare_hold(None, "b" * 40, STAMP)
        with self.assertRaises(FeedError):
            self.feed.apply_hold(None, "b" * 40, STAMP, stale)
        self.assertEqual(self.feed.tip(), initial)

    def test_compare_and_swap_survives_two_writers(self):
        a = self.feed.prepare_hold(None, WRITER, STAMP)
        b = self.feed.prepare_hold(None, "b" * 40, STAMP)
        self.feed.apply_hold(None, WRITER, STAMP, a)
        with self.assertRaises(FeedError):
            self.feed.push(None, b)
        self.assertEqual(self.feed.tip(), a)
        after = self.feed.prepare_hold(a, "c" * 40, STAMP)
        self.assertEqual(git(self.repository, "show", "-s", "--format=%P", after), a)
        self.feed.apply_hold(a, "c" * 40, STAMP, after)
        self.assertEqual(
            json.loads(self.feed.read(after, "delivery.json"))["revision"], 2
        )

    def test_readback_requires_exact_marker_and_five_xml_without_release_credit(self):
        planned = self.feed.prepare_hold(None, WRITER, STAMP)
        self.feed.apply_hold(None, WRITER, STAMP, planned)
        receipt = self.feed.verify_hold(planned, self.reader)
        self.assertIsNone(receipt["stateEvidence"])
        self.assertTrue(receipt["report"]["hold"])
        self.assertEqual(len(receipt["report"]["endpointSha256"]), 5)
        self.assertEqual(receipt["report"]["updatesCommit"], planned)
        self.assertEqual(
            receipt["prefix"],
            f"{ORIGIN}/Floorp-Projects/Floorp-Updates/refs/heads/qualification-daylight/",
        )
        with self.assertRaises(FeedError):
            self.other.verify_hold(planned, self.reader)

    def test_rejects_stale_or_partial_content(self):
        planned = self.feed.prepare_hold(None, WRITER, STAMP)
        self.feed.apply_hold(None, WRITER, STAMP, planned)
        for path in (
            "delivery.json",
            self.feed.notice,
            "browser/daylight/Darwin/aarch64/update.xml",
        ):

            @contextmanager
            def reader(url, suffix=path):
                if url.endswith("/" + suffix):
                    yield PublicResponse(200, [b"stale"])
                else:
                    with self.reader(url) as response:
                        yield response

            with (
                self.subTest(path=path),
                self.assertRaises((VerificationError, FeedError)),
            ):
                self.feed.verify_hold(planned, reader)

    def test_ref_change_during_readback_has_no_receipt(self):
        planned = self.feed.prepare_hold(None, WRITER, STAMP)
        self.feed.apply_hold(None, WRITER, STAMP, planned)
        other = self.feed.prepare_hold(planned, WRITER, STAMP)

        @contextmanager
        def change(url):
            with self.reader(url) as response:
                yield response
            if self.feed.tip() == planned:
                self.feed.apply_hold(planned, WRITER, STAMP, other)

        with self.assertRaises((VerificationError, FeedError)):
            self.feed.verify_hold(planned, change)


if __name__ == "__main__":
    unittest.main()
