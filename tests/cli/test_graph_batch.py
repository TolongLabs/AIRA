"""The daily graph batch: scripts/ci/graph-batch.sh against temporary repositories and a fake Graphify."""

import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[2] / "scripts/ci/graph-batch.sh"
GRAPH = "graphify-out/graph.json"
NOW = 1_800_000_000
HOUR = 3600

# Builds one node for each tracked file. MOVES pushes to main while it runs, that many times.
FAKE_GRAPHIFY = r"""#!/usr/bin/env python3
import json, os, subprocess
from pathlib import Path

def git(*args, cwd=None):
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True).stdout

with open(os.environ["CALLS"], "a") as calls:
    calls.write(git("rev-parse", "HEAD"))
files = [name for name in git("ls-files").split() if name != "graphify-out/graph.json"]
Path("graphify-out").mkdir(exist_ok=True)
Path("graphify-out/graph.json").write_text(json.dumps({
    "directed": False, "multigraph": False, "graph": {},
    "nodes": [{"id": name} for name in files], "links": [],
    "built_at_commit": git("rev-parse", "HEAD").strip(),
}))
count = len(Path(os.environ["CALLS"]).read_text().split())
if count <= int(os.environ.get("MOVES", "0")):
    other = os.environ["OTHER"]
    path = os.environ.get("MOVE_PATH") or "moved-%d" % count
    content = "x"
    if path == "graphify-out/graph.json":
        content = json.dumps({"built_at_commit": git("rev-parse", "HEAD").strip()})
    Path(other, path).parent.mkdir(parents=True, exist_ok=True)
    Path(other, path).write_text(content)
    git("pull", "-q", cwd=other)
    git("add", "-A", cwd=other)
    git("commit", "-qm", "moved", cwd=other)
    git("push", "-q", "origin", "main", cwd=other)
"""

# Real git, but `log` can fail and main can move right after a fetch.
FAKE_GIT = r"""#!/bin/bash
if [[ -n "$FAIL_LOG" && "$1" == log ]]; then exit 128; fi
"$REAL_GIT" "$@" || exit
if [[ -n "$MOVE_ON_FETCH" && "$1" == fetch ]]; then
  echo x > "$OTHER/later"
  "$REAL_GIT" -C "$OTHER" add -A
  "$REAL_GIT" -C "$OTHER" commit -qm later
  "$REAL_GIT" -C "$OTHER" push -q origin main
fi
"""


class GraphBatchTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        (self.root / "bin").mkdir()
        fake = self.root / "bin/graphify"
        fake.write_text(FAKE_GRAPHIFY)
        fake.chmod(0o700)
        real_git = shutil.which("git")
        (self.root / "bin/git").write_text(FAKE_GIT)
        (self.root / "bin/git").chmod(0o700)
        self.env = {
            "REAL_GIT": real_git,
            "FAIL_LOG": "",
            "MOVE_ON_FETCH": "",
            "PATH": f"{self.root / 'bin'}:{os.environ['PATH']}",
            "HOME": str(self.root),
            "GIT_CONFIG_GLOBAL": "/dev/null",
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_AUTHOR_NAME": "t",
            "GIT_AUTHOR_EMAIL": "t@example.invalid",
            "GIT_COMMITTER_NAME": "t",
            "GIT_COMMITTER_EMAIL": "t@example.invalid",
            "CALLS": str(self.root / "calls"),
            "OTHER": str(self.root / "other"),
            "RUNNER_TEMP": str(self.root),
            "GITHUB_OUTPUT": str(self.root / "output"),
            "GITHUB_STEP_SUMMARY": str(self.root / "summary"),
            "GRAPH_TITLE": "chore(graph): refresh the repository graph",
        }
        self.work = self.root / "work"
        self.git("init", "-q", "--bare", "-b", "main", str(self.root / "origin.git"), cwd=self.root)
        self.git("clone", "-q", str(self.root / "origin.git"), str(self.work), cwd=self.root)
        self.built = self.commit("a.txt", "1", NOW - 100 * HOUR)

    def git(self, *args, cwd=None, **env):
        result = subprocess.run(
            ["git", *args], cwd=cwd or self.work, env={**self.env, **env}, capture_output=True, text=True, check=True
        )
        return result.stdout.strip()

    def commit(self, path, text, when):
        target = self.work / path
        target.parent.mkdir(exist_ok=True)
        target.write_text(text)
        self.git("add", "-A")
        date = f"@{when} +0000"
        self.git("commit", "-qm", path, GIT_AUTHOR_DATE=date, GIT_COMMITTER_DATE=date)
        return self.git("rev-parse", "HEAD")

    def graph(self, built, when=NOW - 99 * HOUR):
        value = {"directed": False, "multigraph": False, "graph": {}, "nodes": [{"id": "a.txt"}], "links": []}
        if built is not None:
            value["built_at_commit"] = built
        return self.commit(GRAPH, json.dumps(value), when)

    def other(self):
        """A second clone, through which main moves."""
        self.git("push", "-q", "origin", "main")
        if not (self.root / "other").exists():
            self.git("clone", "-q", str(self.root / "origin.git"), str(self.root / "other"), cwd=self.root)
        return self.root / "other"

    def move_main(self, path, text="x"):
        other = self.other()
        (other / path).parent.mkdir(parents=True, exist_ok=True)
        (other / path).write_text(text)
        self.git("add", "-A", cwd=other)
        self.git("commit", "-qm", path, cwd=other)
        self.git("push", "-q", "origin", "main", cwd=other)
        return self.git("rev-parse", "HEAD", cwd=other)

    def batch(self, moves=0, push=True, **env):
        if push:
            self.other()
        for name in ("calls", "output", "summary"):
            (self.root / name).write_text("")
        result = subprocess.run(
            ["bash", str(SCRIPT)],
            cwd=self.work,
            env={**self.env, "MOVES": str(moves), "GRAPH_NOW": str(NOW), **env},
            capture_output=True,
            text=True,
            timeout=60,
        )
        calls, output, summary = ((self.root / name).read_text() for name in ("calls", "output", "summary"))
        return result, calls.split(), output, summary

    def test_several_changes_give_one_refresh(self):
        self.graph(self.built)
        self.commit("b.txt", "2", NOW - 3 * HOUR)
        head = self.commit("c.txt", "3", NOW - HOUR)
        result, calls, output, summary = self.batch()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls, [head])
        self.assertEqual(output, "changed=true\n")
        self.assertEqual(self.git("rev-parse", "HEAD^"), head)
        self.assertEqual(self.git("diff", "--name-only", "HEAD^", "HEAD"), GRAPH)
        self.assertIn(f"{self.built}. Oldest unprocessed change: 3 h 0 min old.", summary)
        self.assertNotIn("::warning::", result.stdout)

    def test_unchanged_day_generates_nothing(self):
        head = self.graph(self.built)
        result, calls, output, summary = self.batch()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((calls, output), ([], ""))
        self.assertEqual(self.git("rev-parse", "HEAD"), head)
        self.assertIn(f"{self.built}. Oldest unprocessed change: none.", summary)

    def test_rebuild_that_only_moves_the_stamp_opens_nothing(self):
        self.graph(self.built)
        self.commit("a.txt", "2", NOW - 30 * HOUR)
        result, calls, output, summary = self.batch()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((len(calls), output), (1, ""))
        self.assertIn("Oldest unprocessed change: none.", summary)

    def test_unknown_built_commit_rebuilds(self):
        unrelated = self.git("commit-tree", "-m", "side", f"{self.built}^{{tree}}")
        for built in (None, "f" * 40, unrelated, "HEAD"):
            with self.subTest(built=built):
                self.graph(built)
                result, calls, _, summary = self.batch()
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(len(calls), 1)
                self.assertTrue(summary)
                shutil.rmtree(self.root / "other")

    def test_main_moving_once_restarts_from_the_new_head(self):
        self.graph(self.built)
        self.commit("b.txt", "2", NOW - HOUR)
        result, calls, output, _ = self.batch(moves=1)
        self.assertEqual(result.returncode, 0, result.stderr)
        latest = self.git("rev-parse", "main", cwd=self.root / "origin.git")
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[1], latest)
        self.assertEqual(self.git("rev-parse", "HEAD^"), latest)
        self.assertEqual(output, "changed=true\n")

    def test_main_moving_twice_fails_and_still_reports(self):
        self.graph(self.built)
        self.commit("b.txt", "2", NOW - 25 * HOUR)
        result, calls, output, summary = self.batch(moves=2)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual((len(calls), output), (2, ""))
        self.assertIn("main moved twice", result.stdout)
        self.assertIn("25 h 0 min old.", summary)

    def test_nothing_to_generate_still_sees_a_moved_main(self):
        self.graph(self.built)
        latest = self.move_main("b.txt")
        result, calls, output, _ = self.batch(push=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((calls, output), ([latest], "changed=true\n"))
        self.assertEqual(self.git("rev-parse", "HEAD^"), latest)

    def test_second_move_while_a_graph_merge_is_fetched(self):
        self.graph(self.built)
        self.commit("b.txt", "2", NOW - HOUR)
        result, calls, output, _ = self.batch(moves=1, MOVE_PATH=GRAPH, MOVE_ON_FETCH="1")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertEqual((len(calls), output), (1, ""))
        self.assertIn("main moved twice", result.stdout)

    def test_new_graphify_pin_after_a_move_stops_the_job(self):
        self.graph(self.built)
        self.commit("b.txt", "2", NOW - HOUR)
        result, calls, output, _ = self.batch(moves=1, MOVE_PATH="scripts/ci/graphify-requirement.txt")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertEqual((len(calls), output), (1, ""))
        self.assertIn("graphify-requirement.txt changed", result.stdout)

    def test_failed_history_read_is_not_reported_as_up_to_date(self):
        self.graph(self.built)
        result, _, _, summary = self.batch(FAIL_LOG="1")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertNotIn("none", summary)
        self.assertIn("::error::", result.stdout)

    def test_commits_exactly_the_rebuilt_bytes(self):
        self.graph(self.built)
        self.commit("b.txt", "2", NOW - HOUR)
        result, _, _, _ = self.batch()
        self.assertEqual(result.returncode, 0, result.stderr)
        committed = self.git("rev-parse", f"HEAD:{GRAPH}")
        self.assertEqual(committed, self.git("hash-object", "--no-filters", GRAPH))

    def test_warns_only_over_24_hours(self):
        self.graph(self.built)
        self.commit("b.txt", "2", NOW - 24 * HOUR - 1)
        result, _, _, _ = self.batch()
        self.assertIn("::warning::", result.stdout)

    def test_does_not_warn_at_24_hours(self):
        self.graph(self.built)
        self.commit("b.txt", "2", NOW - 24 * HOUR)
        result, _, _, _ = self.batch()
        self.assertNotIn("::warning::", result.stdout)

    def test_failed_rebuild_fails_and_reports(self):
        self.graph(self.built)
        self.commit("b.txt", "2", NOW - HOUR)
        (self.root / "bin/graphify").write_text("#!/bin/sh\nexit 3\n")
        result, _, output, summary = self.batch()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(output, "")
        self.assertIn("1 h 0 min old.", summary)


if __name__ == "__main__":
    unittest.main()
