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

# The real tool, except that the chosen call exits with the chosen status.
FAIL_ONE = r"""#!/bin/bash
if [[ "$FAIL_TOOL" == "${0##*/}" && "$*" == $FAIL_ARGS ]]; then
  echo hit >> "$HITS"
  if (($(wc -l < "$HITS") == FAIL_NTH)); then exit "$FAIL_STATUS"; fi
fi
"""

# Real git, but main can move right after a fetch.
FAKE_GIT = FAIL_ONE + r"""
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
        real = {name: shutil.which(name) for name in ("git", "jq", "date")}
        for name, text in (
            ("git", FAKE_GIT),
            ("jq", FAIL_ONE + 'exec "$REAL_JQ" "$@"\n'),
            ("date", FAIL_ONE + 'exec "$REAL_DATE" "$@"\n'),
        ):
            (self.root / "bin" / name).write_text(text)
            (self.root / "bin" / name).chmod(0o700)
        self.env = {
            "REAL_GIT": real["git"],
            "REAL_JQ": real["jq"],
            "REAL_DATE": real["date"],
            "FAIL_TOOL": "",
            "FAIL_ARGS": "",
            "FAIL_STATUS": "128",
            "FAIL_NTH": "1",
            "HITS": str(self.root / "hits"),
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
        self.create()

    def create(self):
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

    def tearDownRepository(self):
        """A fresh remote and checkout for the next case."""
        for name in ("origin.git", "work", "other"):
            shutil.rmtree(self.root / name, ignore_errors=True)
        (self.root / "hits").write_text("")
        self.create()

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
        self.assertIn(f"{self.built}. Behind main: 3 h 0 min.", summary)
        self.assertNotIn("::warning::", result.stdout)

    def test_unchanged_day_generates_nothing(self):
        head = self.graph(self.built)
        result, calls, output, summary = self.batch()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((calls, output), ([], ""))
        self.assertEqual(self.git("rev-parse", "HEAD"), head)
        self.assertIn(f"{self.built}. Behind main: none.", summary)

    def test_rebuild_that_only_moves_the_stamp_opens_nothing(self):
        self.graph(self.built)
        self.commit("a.txt", "2", NOW - 30 * HOUR)
        result, calls, output, summary = self.batch()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((len(calls), output), (1, ""))
        self.assertIn(f"Graph source commit: {self.built}.", summary)
        self.assertIn("Behind main: none.", summary)

    def test_unknown_built_commit_rebuilds(self):
        unrelated = self.git("commit-tree", "-m", "side", f"{self.built}^{{tree}}")
        tree = self.git("rev-parse", f"{self.built}^{{tree}}")
        for built in (None, "f" * 40, unrelated, "HEAD", tree, self.built[:12]):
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
        self.assertIn("25 h 0 min.", summary)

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

    def test_missing_graph_rebuilds(self):
        self.commit("b.txt", "2", NOW - HOUR)
        result, calls, output, _ = self.batch()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((len(calls), output), (1, "changed=true\n"))

    def test_new_graphify_pin_after_a_move_stops_the_job(self):
        self.graph(self.built)
        self.commit("b.txt", "2", NOW - HOUR)
        result, calls, output, _ = self.batch(moves=1, MOVE_PATH="scripts/ci/graphify-requirement.txt")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertEqual((len(calls), output), (1, ""))
        self.assertIn("graphify-requirement.txt changed", result.stdout)

    def test_failed_history_read_is_not_reported_as_up_to_date(self):
        self.graph(self.built)
        self.commit("b.txt", "2", NOW - HOUR)
        result, _, _, summary = self.batch(FAIL_TOOL="git", FAIL_ARGS="log --first-parent*")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertNotIn("none", summary)
        self.assertIn("::error::", result.stdout)

    def test_every_failed_question_stops_the_job(self):
        """Each command of the batch whose answer matters, failing on its own."""
        skip = "diff --quiet * HEAD -- *"
        product = {"product": True}
        stamp_only = {"product": "a.txt"}
        nothing = {"product": False}
        cases = [
            # (tool, arguments, which matching call, repository, batch options)
            ("git", "rev-parse HEAD", 1, product, {}),
            ("git", "ls-tree HEAD *", 1, product, {}),
            ("git", "cat-file blob HEAD:*", 1, product, {}),
            ("jq", "-r .built_at_commit*", 1, product, {}),
            ("git", "rev-parse --verify --quiet *", 1, product, {}),
            ("git", "merge-base --is-ancestor *", 1, product, {}),
            ("git", skip, 1, stamp_only, {}),
            ("git", skip, 1, nothing, {}),
            # The second comparison is the first one of the report, commit by commit.
            ("git", "diff --quiet --no-renames *", 2, product, {}),
            ("git", "log --first-parent*", 1, product, {}),
            ("date", "+%s", 1, product, {"GRAPH_NOW": ""}),
            ("jq", "-es *length == 1*", 1, product, {}),
            ("git", "ls-tree HEAD *", 2, product, {}),
            ("git", "show HEAD:*", 1, product, {}),
            ("jq", "-es map(del*", 1, product, {}),
            ("jq", "-es map(del*", 1, stamp_only, {}),
            ("git", "add -- *", 1, product, {}),
            ("git", "*commit -m *", 1, product, {}),
            ("git", "ls-remote *", 1, product, {}),
            ("git", "ls-remote *", 1, nothing, {}),
            ("git", "fetch *", 1, product, {"moves": 1}),
            ("git", "diff --quiet *graphify-requirement.txt", 1, product, {"moves": 1}),
            ("git", "checkout --force *", 1, product, {"moves": 1}),
            ("git", "clean *", 1, product, {"moves": 1}),
        ]
        for tool, args, nth, repository, options in cases:
            with self.subTest(tool=tool, args=args, nth=nth, repository=repository):
                self.tearDownRepository()
                self.graph(self.built)
                if repository["product"]:
                    path = "b.txt" if repository["product"] is True else repository["product"]
                    self.commit(path, "2", NOW - HOUR)
                status = "5" if tool == "jq" else "128"
                result, _, output, _ = self.batch(
                    FAIL_TOOL=tool, FAIL_ARGS=args, FAIL_NTH=str(nth), FAIL_STATUS=status, **options
                )
                self.assertGreaterEqual(len((self.root / "hits").read_text().split()), nth, "the call never ran")
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertNotIn("changed=true", output)
                self.assertIn("::error::", result.stdout)

    def test_a_remote_answer_that_is_no_commit_stops_the_job(self):
        self.graph(self.built)
        (self.root / "bin/git").write_text('#!/bin/sh\n[ "$1" = ls-remote ] && exit 0\nexec "$REAL_GIT" "$@"\n')
        result, _, output, _ = self.batch(push=False)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertNotIn("main moved", result.stdout)
        self.assertEqual(output, "")

    def test_a_change_that_was_undone_is_not_unprocessed(self):
        self.graph(self.built)
        self.commit("b.txt", "2", NOW - 30 * HOUR)
        self.git("revert", "--no-edit", "HEAD")
        result, calls, _, summary = self.batch()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls, [])
        self.assertIn(f"{self.built}. Behind main: none.", summary)
        self.assertNotIn("::warning::", result.stdout)

    def test_other_refs_that_end_like_main_are_ignored(self):
        self.graph(self.built)
        head = self.commit("b.txt", "2", NOW - HOUR)
        for ref in ("refs/heads/x/refs/heads/main", "refs/heads/main\u2028/refs/heads/main"):
            self.git("push", "-q", "origin", f"{self.built}:{ref}")
        result, calls, output, _ = self.batch()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual((calls, output), ([head], "changed=true\n"))

    def test_age_restarts_when_main_matched_the_graph_again(self):
        self.graph(self.built)
        self.commit("b.txt", "2", NOW - 30 * HOUR)
        self.git("rm", "-q", "b.txt")
        date = f"@{NOW - 28 * HOUR} +0000"
        self.git("commit", "-qm", "undo", GIT_AUTHOR_DATE=date, GIT_COMMITTER_DATE=date)
        self.commit("c.txt", "3", NOW - HOUR)
        result, _, _, summary = self.batch()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f"{self.built}. Behind main: 1 h 0 min.", summary)
        self.assertNotIn("::warning::", result.stdout)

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
        self.assertIn("1 h 0 min.", summary)


if __name__ == "__main__":
    unittest.main()
