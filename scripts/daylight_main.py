# SPDX-License-Identifier: MPL-2.0
"""Rehearse the first Daylight no-offer tree without updating any ref."""

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

from isolated_feed import HOLD, check_commit
from verify_channel_publication import TARGETS

ORIGIN = "https://updates.floorp.app"
PATHS = tuple(sorted(f"browser/daylight/{t}/update.xml" for t in TARGETS))


def verify_delta(before, after, hold_oid):
    expected = dict(before)
    for path in PATHS:
        stable = path.replace("/daylight/", "/stable/")
        if not before.get(stable, "").startswith("100644 blob "):
            raise ValueError("missing or invalid Stable feed")
        expected[path] = f"100644 blob {hold_oid}"
    for path in before:
        if path.casefold().startswith("browser/daylight/") and (
            path not in PATHS or before[path] != expected[path]
        ):
            raise ValueError("Daylight already in use or ambiguous")
    if after != expected:
        raise ValueError("unexpected shared tree delta")


def rehearse(repo, base):
    check_commit(base)
    with tempfile.TemporaryDirectory() as tmp:
        env = os.environ.copy()

        def git(*args, data=None):
            return subprocess.check_output(["git", "-C", repo, *args], input=data, env=env)

        def tree(oid):
            result = {}
            for row in git("ls-tree", "-rz", oid).split(b"\0"):
                if row:
                    meta, path = row.split(b"\t", 1)
                    result[path.decode()] = meta.decode()
            return result

        objects = git("rev-parse", "--path-format=absolute", "--git-path", "objects")
        env.update(GIT_INDEX_FILE=str(Path(tmp) / "index"),
                   GIT_OBJECT_DIRECTORY=tmp,
                   GIT_ALTERNATE_OBJECT_DIRECTORIES=objects.decode().strip())
        if git("cat-file", "-t", base).strip() != b"commit":
            raise ValueError("expected main commit")
        before = tree(base)
        git("read-tree", base)
        hold = git("hash-object", "-w", "--stdin", data=HOLD).decode().strip()
        for path in PATHS:
            git("update-index", "--add", "--cacheinfo", f"100644,{hold},{path}")
        candidate = git("write-tree").decode().strip()
        verify_delta(before, tree(candidate), hold)
        return {"base": base, "tree": candidate, "hold_blob": hold,
                "urls": [f"{ORIGIN}/{path}" for path in PATHS],
                "unchanged_entries": len(before), "published": False}


if __name__ == "__main__":
    print(json.dumps(rehearse(*sys.argv[1:]), indent=2))
