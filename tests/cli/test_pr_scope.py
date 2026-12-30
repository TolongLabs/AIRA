"""The graph refresh exception: scripts/ci/pr_scope.py against temporary repositories and a fake rebuild."""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[2] / "scripts/ci/pr_scope.py"
GRAPH = "graphify-out/graph.json"
REQUIREMENT = "scripts/ci/graphify-requirement.txt"
BOT = "tolonglabs-release[bot]"
REPOSITORY = "example/aira"

# Stands in for `pipx run`: records its arguments and writes the graph the test chose.
FAKE_PIPX = """#!/bin/sh
printf '%s\\n' "$*" >> "$CALLS"
[ -z "$SLEEP" ] || sleep "$SLEEP"
[ -z "$FAIL" ] || exit 1
cp "$REBUILT" graphify-out/graph.json
"""


def graph(stamp, *ids):
    nodes = [{"id": name} for name in ids or ("a", "curated")]
    return json.dumps({"nodes": nodes, "links": [], "built_at_commit": stamp})


class PrScopeTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.work = self.root / "work"
        self.work.mkdir()
        (self.root / "bin").mkdir()
        fake = self.root / "bin/pipx"
        fake.write_text(FAKE_PIPX)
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
        }
        self.git("init", "-q", "-b", "main")
        self.write(GRAPH, graph("old", "a"))
        self.write(REQUIREMENT, "graphifyy[sql]==9.9.9\n")
        for path in ("README.md", "prompts/agents.md", "AGENTS.md", "docs/trd/system.md"):
            self.write(path, "base\n")
        self.base = self.commit()
        self.git("update-ref", "refs/remotes/origin/main", self.base)
        (self.root / "rebuilt.json").write_text(graph(self.base))

    def git(self, *args):
        result = subprocess.run(["git", *args], cwd=self.work, env=self.env, capture_output=True, text=True, check=True)
        return result.stdout.strip()

    def write(self, path, text):
        target = self.work / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(text if isinstance(text, bytes) else text.encode())

    def commit(self):
        self.git("add", "-A")
        self.git("commit", "-qm", "change")
        return self.git("rev-parse", "HEAD")

    def refresh(self, content=None):
        self.write(GRAPH, graph("new") if content is None else content)
        return self.commit()

    def scope(self, head, timeout=30, **overrides):
        output = self.root / "output"
        calls = self.root / "calls"
        output.write_text("")
        calls.write_text("")
        self.git("checkout", "-q", "--force", "--detach", overrides.pop("checkout", self.base))
        env = {
            **self.env,
            "EVENT_NAME": "pull_request",
            "BASE_SHA": self.base,
            "HEAD_SHA": head,
            "BASE_REF": "main",
            "HEAD_REF": "automation/graph",
            "HEAD_REPOSITORY": REPOSITORY,
            "REPOSITORY": REPOSITORY,
            "PR_AUTHOR": BOT,
            "GITHUB_OUTPUT": str(output),
            "CALLS": str(calls),
            "REBUILT": str(self.root / "rebuilt.json"),
            "SLEEP": "",
            "GITHUB_WORKSPACE": str(self.work),
            "FAIL": "",
            **overrides,
        }
        result = subprocess.run(
            [sys.executable, "-I", str(SCRIPT), "--rebuild-timeout", str(timeout)],
            cwd=self.work,
            env=env,
            capture_output=True,
            text=True,
            timeout=60,
        )
        decision = json.loads(result.stdout)
        allowed = bool(decision["maySkip"])
        if calls.read_text():
            self.assertEqual(self.git("status", "--porcelain", "--ignored"), "")
        self.assertEqual(output.read_text(), f"graph_only={str(allowed).lower()}\n")
        self.assertEqual((decision["ruleVersion"], decision["head"]), (1, head))
        return result.returncode, allowed, decision, calls.read_text()

    def assert_full_qa(self, head, **overrides):
        """Not a lone graph change: full QA, no failure and no rebuild."""
        status, allowed, decision, calls = self.scope(head, **overrides)
        self.assertEqual((status, allowed, calls), (0, False, ""), decision)

    def assert_refused(self, head, reason, **overrides):
        status, allowed, decision, _ = self.scope(head, **overrides)
        self.assertEqual((status, allowed), (1, False), decision)
        self.assertIn(reason, decision["reason"])

    def test_verified_graph_change_is_allowed(self):
        head = self.refresh()
        status, allowed, decision, calls = self.scope(head)
        self.assertEqual((status, allowed), (0, True), decision)
        self.assertEqual(decision["maySkip"], ["qa-install", "qa-attachments", "qa-rollback"])
        self.assertEqual(calls, "run --spec graphifyy[sql]==9.9.9 graphify update .\n")

    def test_rebuild_only_in_the_workspace_of_the_graph_workflow(self):
        head = self.refresh()
        for workspace in ("", str(self.root)):
            self.assert_refused(head, "path of the graph workflow", GITHUB_WORKSPACE=workspace)
        self.assertEqual((self.root / "calls").read_text(), "")

    def test_rebuild_needs_a_clean_base_checkout(self):
        head = self.refresh()
        self.assert_refused(head, "not at the base commit", checkout=head)
        self.write("graphify-out/cache/entry.json", "{}")
        self.assert_refused(head, "not clean")
        self.assertEqual((self.root / "calls").read_text(), "")

    def test_identity(self):
        head = self.refresh()
        self.assert_refused(head, "author", PR_AUTHOR="someone")
        self.assert_refused(head, "author", PR_AUTHOR="")
        self.assert_refused(head, "repository", HEAD_REPOSITORY="fork/aira")
        self.assert_refused(head, "branch", HEAD_REF="automation/other")

    def test_stale_base(self):
        head = self.refresh()
        self.git("update-ref", "refs/remotes/origin/main", head)
        self.assert_refused(head, "no longer the head")

    def test_stale_parent(self):
        head = self.refresh()
        self.git("checkout", "-q", "--detach", self.base)
        self.write("README.md", "moved\n")
        self.base = self.commit()
        self.git("update-ref", "refs/remotes/origin/main", self.base)
        # The trees now differ in more than the graph, so this is full QA.
        self.assert_full_qa(head)
        same_tree = self.git("commit-tree", "-p", f"{head}^", "-m", "old parent", f"{head}^{{tree}}")
        self.base = self.git("commit-tree", "-p", f"{head}^", "-m", "new base", f"{head}^^{{tree}}")
        self.git("update-ref", "refs/remotes/origin/main", self.base)
        self.assert_refused(same_tree, "one commit on the current base")

    def test_two_commits(self):
        self.refresh(graph("first"))
        self.assert_refused(self.refresh(), "one commit on the current base")

    def test_rebuild_differs_fails_or_times_out(self):
        head = self.refresh(graph("new", "a"))
        self.assert_refused(head, "same graph")
        self.assert_refused(head, "failed", FAIL="1")
        self.assert_refused(head, "timed out", SLEEP="30", timeout=0.5)

    def test_binary_or_ambiguous_content(self):
        for content in (b"\0\1\2\xff", '{"nodes": [], "nodes": [{"id": "a"}, {"id": "curated"}], "links": []}'):
            with self.subTest(content=content):
                self.git("checkout", "-q", "--detach", self.base)
                status, allowed, decision, _ = self.scope(self.refresh(content))
                self.assertEqual((status, allowed), (1, False), decision)

    def test_other_files_are_full_qa(self):
        for path in ("README.md", "prompts/agents.md", "AGENTS.md", "docs/trd/system.md"):
            for with_graph in (False, True):
                with self.subTest(path=path, with_graph=with_graph):
                    self.git("checkout", "-q", "--detach", self.base)
                    self.write(path, "changed\n")
                    if with_graph:
                        self.write(GRAPH, graph("new"))
                    self.assert_full_qa(self.commit())

    def test_other_shapes_are_full_qa(self):
        def rename():
            self.git("mv", GRAPH, "graphify-out/other.json")

        def add():
            self.write("graphify-out/extra.json", "{}")
            self.write(GRAPH, graph("new"))

        def delete():
            self.git("rm", "-q", GRAPH)

        def symlink():
            (self.work / GRAPH).unlink()
            (self.work / GRAPH).symlink_to("../README.md")

        def mode():
            self.write(GRAPH, graph("new"))
            (self.work / GRAPH).chmod(0o755)

        for change in (rename, add, delete, symlink, mode):
            with self.subTest(change=change.__name__):
                self.git("checkout", "-q", "--force", "--detach", self.base)
                change()
                self.assert_full_qa(self.commit())

    def test_missing_objects_and_values(self):
        head = self.refresh()
        self.assert_full_qa("f" * 40)
        self.assert_full_qa(head, BASE_SHA="e" * 40)
        self.assert_full_qa("--help")
        self.assert_refused(head, "git failed", BASE_REF="gone")
        blob = self.git("rev-parse", f"{head}:{GRAPH}")
        (self.work / ".git/objects" / blob[:2] / blob[2:]).unlink()
        self.assert_refused(head, "git failed")

    def test_push_is_never_allowed(self):
        self.assert_full_qa(self.refresh(), EVENT_NAME="push")


if __name__ == "__main__":
    unittest.main()
