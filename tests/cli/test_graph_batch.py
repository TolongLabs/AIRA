"""The daily graph batch: scripts/ci/graph-batch.sh against temporary repositories and a fake Graphify."""

import json
import os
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
if len(Path(os.environ["CALLS"]).read_text().split()) <= int(os.environ.get("MOVES", "0")):
    other = os.environ["OTHER"]
    Path(other, "moved-%d" % len(Path(os.environ["CALLS"]).read_text().split())).write_text("x")
    git("pull", "-q", cwd=other)
    git("add", "-A", cwd=other)
    git("commit", "-qm", "moved", cwd=other)
    git("push", "-q", "origin", "main", cwd=other)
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
        self.env = {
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

    def batch(self, moves=0):
        self.git("push", "-q", "origin", "main")
        self.git("clone", "-q", str(self.root / "origin.git"), str(self.root / "other"), cwd=self.root)
        for name in ("calls", "output", "summary"):
            (self.root / name).write_text("")
        result = subprocess.run(
            ["bash", str(SCRIPT)],
            cwd=self.work,
            env={**self.env, "MOVES": str(moves), "GRAPH_NOW": str(NOW)},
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
                subprocess.run(["rm", "-rf", str(self.root / "other")], check=True)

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
        self.assertIn("moved during the rebuild twice", result.stdout)
        self.assertIn("25 h 0 min old.", summary)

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
