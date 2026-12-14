# SPDX-License-Identifier: MPL-2.0

"""Bootstrap and reconcile empty, dedicated test feeds without touching Pages.

The only writable targets are two orphan qualification refs. The complete Git
object is the durable intent. Its parent, content, timestamp and writer pin fix
the SHA before a push. A lost response is reconciled by reading that exact ref.
"""

import argparse
import hashlib
import json
import os
import re
import subprocess
import tempfile
from datetime import UTC, datetime
from pathlib import Path

from channel_public_https import https_public_reader
from verify_channel_publication import (
    TARGETS,
    DeploymentObservation,
    PublicationPlan,
    verify_channel_publication,
)

PROJECT = "Floorp-Projects/Floorp-Updates"
REMOTE = f"https://github.com/{PROJECT}.git"
ORIGIN = "https://raw.githubusercontent.com"
HOLD = b'<?xml version="1.0" encoding="UTF-8"?>\n<updates />\n'
OID = re.compile(r"(?!0{40})[a-f0-9]{40}")
CLOCK = "%Y-%m-%dT%H:%M:%SZ"


class FeedError(ValueError):
    pass


def scope(channel):
    if channel not in ("daylight", "starlight"):
        raise FeedError("expected an isolated qualification channel")
    return f"refs/heads/qualification-{channel}"


def check_commit(value):
    if not isinstance(value, str) or not OID.fullmatch(value):
        raise FeedError("expected an exact, nonzero Git commit")
    return value


def encode(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode()


def digest(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


class Feed:
    def __init__(self, repository, channel, *, remote=REMOTE):
        self.ref = scope(channel)
        self.channel = channel
        self.prefix = f"{ORIGIN}/{PROJECT}/{self.ref}/"
        self.notice = f"notifications/v2/{channel}/notifications.json"
        self.paths = tuple(
            f"browser/{channel}/{target}/update.xml" for target in sorted(TARGETS)
        )
        if remote != REMOTE and not (
            isinstance(remote, Path) and remote.is_absolute() and remote.is_dir()
        ):
            raise FeedError("unapproved remote")
        self.remote = str(remote)
        self.repository = Path(repository).resolve()

    def git(self, *args, data=None, env=None):
        process = subprocess.run(
            [
                "git",
                "-C",
                self.repository,
                "--no-replace-objects",
                "-c",
                "credential.interactive=false",
                *args,
            ],
            input=data,
            capture_output=True,
            check=False,
            env={
                **os.environ,
                "GIT_TERMINAL_PROMPT": "0",
                "GCM_INTERACTIVE": "Never",
                **(env or {}),
            },
        )
        if process.returncode:
            raise FeedError(
                f"Git {args[0]} failed. Reconcile the remote ref before retrying."
            )
        return process.stdout

    def oid(self, *args, **kwargs):
        return check_commit(self.git(*args, **kwargs).decode().strip())

    def tip(self):
        lines = (
            self.git("ls-remote", "--heads", self.remote, self.ref)
            .decode()
            .splitlines()
        )
        if not lines:
            return None
        if len(lines) != 1 or not lines[0].endswith("\t" + self.ref):
            raise FeedError("ambiguous remote ref")
        return check_commit(lines[0].split("\t")[0])

    def fetch(self, expected):
        if self.tip() != check_commit(expected):
            raise FeedError("unexpected remote commit")
        self.git(
            "fetch",
            "--no-tags",
            "--no-write-fetch-head",
            "--no-recurse-submodules",
            self.remote,
            self.ref,
        )
        if (
            self.oid("rev-parse", expected + "^{commit}") != expected
            or self.tip() != expected
        ):
            raise FeedError("branch moved during fetch")

    def read(self, commit, path):
        if path not in (*self.paths, self.notice, "delivery.json"):
            raise FeedError("unknown qualification path")
        return self.git("cat-file", "blob", f"{check_commit(commit)}:{path}")

    def _marker(self, commit):
        marker = json.loads(self.read(commit, "delivery.json"))
        if (
            not isinstance(marker, dict)
            or marker.get("channel") != self.channel
            or marker.get("schemaVersion") != 1
            or marker.get("hold") is not True
            or type(marker.get("revision")) is not int
            or not 1 <= marker["revision"] <= 2**53 - 1
        ):
            raise FeedError("unrecognized qualification head")
        return marker

    def prepare_hold(self, base, writer, stamp):
        check_commit(writer)
        if datetime.strptime(stamp, CLOCK).replace(tzinfo=UTC).strftime(CLOCK) != stamp:
            raise FeedError("expected a canonical UTC timestamp")
        revision = 1
        parents = []
        if base is not None:
            old = self._marker(check_commit(base))
            if old["stamp"] > stamp or old["revision"] >= 2**53 - 1:
                raise FeedError("stale clock or exhausted revision")
            revision = old["revision"] + 1
            parents = ["-p", base]
        files = {path: HOLD for path in self.paths}
        files[self.notice] = encode(
            {
                "channel": self.channel,
                "schemaVersion": 2,
                "generatedAt": stamp,
                "notifications": [],
            }
        )
        files["delivery.json"] = encode(
            {
                "schemaVersion": 1,
                "channel": self.channel,
                "writer": writer,
                "stamp": stamp,
                "parent": base,
                "revision": revision,
                "hold": True,
                "files": {path: digest(blob) for path, blob in files.items()},
            }
        )
        with tempfile.TemporaryDirectory() as directory:
            env = {"GIT_INDEX_FILE": str(Path(directory) / "index")}
            self.git("read-tree", "--empty", env=env)
            entries = []
            for path, payload in sorted(files.items()):
                blob = self.oid("hash-object", "-w", "--stdin", data=payload)
                entries.append(f"100644 blob {blob}\t{path}\0".encode())
            self.git(
                "update-index", "-z", "--index-info", data=b"".join(entries), env=env
            )
            tree = self.oid("write-tree", env=env)
        identity = {}
        for role in ("AUTHOR", "COMMITTER"):
            identity[f"GIT_{role}_NAME"] = "Floorp channel qualification"
            identity[f"GIT_{role}_EMAIL"] = (
                "floorp-qualification@users.noreply.github.com"
            )
            identity[f"GIT_{role}_DATE"] = stamp
        return self.oid(
            "commit-tree",
            tree,
            *parents,
            "-m",
            f"Keep {self.channel} qualification on hold at revision {revision}",
            env=identity,
        )

    def validate(self, planned):
        marker = self._marker(planned)
        rebuilt = self.prepare_hold(marker["parent"], marker["writer"], marker["stamp"])
        if rebuilt != planned:
            raise FeedError("tree, parent or commit differs from the exact hold")
        return marker

    def push(self, base, planned):
        # Restrict the lease to a verified single-parent child or initial orphan.
        if self.validate(planned)["parent"] != base or self.ref != scope(self.channel):
            raise FeedError("inconsistent hold parent or destination")
        self.git(
            "push",
            "--atomic",
            "--recurse-submodules=no",
            f"--force-with-lease={self.ref}:{base or ''}",
            self.remote,
            f"{planned}:{self.ref}",
        )

    def apply_hold(self, base, writer, stamp, approved):
        planned = self.prepare_hold(base, writer, stamp)
        if approved != planned:
            raise FeedError("request differs from planned commit")
        head = self.tip()
        if head == planned:
            return "reconciled"
        if head != base:
            raise FeedError("ref has changed since planning")
        if head is not None:
            self.validate(head)
        self.push(base, planned)
        if self.tip() != planned:
            raise FeedError("remote commit not confirmed")
        return "pushed"

    def verify_hold(self, planned, reader):
        def observe():
            if self.tip() != planned:
                raise FeedError("remote moved during verification")
            return DeploymentObservation(ORIGIN, planned, planned, self.ref, "complete")

        observe()
        marker = self.validate(planned)
        for path in ("delivery.json", self.notice):
            expected = self.read(planned, path)
            with reader(self.prefix + path) as response:
                if response.status != 200:
                    raise FeedError("missing public marker or notification feed")
                body = bytearray()
                for chunk in response.chunks:
                    if len(body) + len(chunk) > len(expected):
                        raise FeedError("oversized public response")
                    body.extend(chunk)
                if body != expected:
                    raise FeedError("stale marker or notification feed")

        def open_xml(url):
            path = url.removeprefix(ORIGIN + "/")
            if path not in self.paths:
                raise FeedError("unapproved public read")
            return reader(self.prefix + path)

        plan = PublicationPlan(
            self.channel,
            marker["revision"],
            planned,
            planned,
            self.ref,
            ORIGIN,
            tuple(sorted(TARGETS)),
            {p: digest(HOLD) for p in self.paths},
            {},
            hold=True,
        )
        result = verify_channel_publication(plan, observe, open_xml)
        return {
            **result,
            "prefix": self.prefix,
            "marker": marker,
            "markerDigest": digest(encode(marker)),
            "releaseGeneration": None,
        }


def checked_writer(feed):
    writer = feed.oid("rev-parse", "HEAD")
    for name in (
        "isolated_feed.py",
        "channel_public_https.py",
        "verify_channel_publication.py",
    ):
        code = Path(__file__).with_name(name).read_bytes()
        if code.replace(b"\r\n", b"\n") != feed.git("show", f"{writer}:scripts/{name}"):
            raise FeedError(f"uncommitted writer component: {name}")
    return writer


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("plan", "apply", "verify"))
    parser.add_argument("channel", choices=("daylight", "starlight"))
    parser.add_argument(
        "--base", type=check_commit, help="prior full commit. Omit only for bootstrap"
    )
    parser.add_argument(
        "--stamp", help="UTC request timestamp, e.g. 2026-12-14T14:54:00Z"
    )
    parser.add_argument(
        "--commit", type=check_commit, help="full commit returned by plan"
    )
    args = parser.parse_args()
    feed = Feed(Path(__file__).resolve().parents[1], args.channel)
    writer = checked_writer(feed)
    current = feed.tip()
    if args.action == "verify":
        if not args.commit or args.stamp or args.base:
            parser.error("verify requires only --commit")
        feed.fetch(args.commit)
        result = feed.verify_hold(args.commit, https_public_reader({ORIGIN}))
        result["verifier"] = writer
        result["evidenceKind"] = "qualification-ref-and-public-bytes"
    else:
        if not args.stamp or (args.action == "apply") != bool(args.commit):
            parser.error("plan and apply require --stamp. Only apply takes --commit.")
        if current != args.base and not (
            args.action == "apply" and current == args.commit
        ):
            raise FeedError(
                "the observed ref is not the requested base or exact planned commit"
            )
        if current is not None:
            feed.fetch(current)
            feed.validate(current)
        planned = feed.prepare_hold(args.base, writer, args.stamp)
        result = {
            "writer": writer,
            "channel": args.channel,
            "ref": feed.ref,
            "base": args.base,
            "stamp": args.stamp,
            "commit": planned,
        }
        result["outcome"] = (
            feed.apply_hold(args.base, writer, args.stamp, args.commit)
            if args.action == "apply"
            else "planned"
        )
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
