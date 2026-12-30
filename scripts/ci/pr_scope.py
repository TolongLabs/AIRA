#!/usr/bin/env python3
"""Decides whether a pull request is a reproduced graph refresh (docs/trd/deployment.md#reproduced-graph-refresh).

Run the base commit's copy from a clean, full-history checkout of the base commit at GITHUB_WORKSPACE, the path
graph.yml builds at: Graphify puts the checkout path into some node ids. The event's values arrive in the environment.
It writes `graph_only`, `graph_refused` and the decision. A refused lone graph change, or one that cannot be
read, still exits 0, so that full native QA runs; the `image` job fails on `graph_refused`.
"""

import argparse
import json
import os
import re
import signal
import subprocess
import sys
from pathlib import Path

RULE_VERSION = 1
GRAPH = "graphify-out/graph.json"
REQUIREMENT = "scripts/ci/graphify-requirement.txt"
RELEASE_AUTHOR = "tolonglabs-release[bot]"
GRAPH_BRANCH = "automation/graph"
SKIPPABLE = ["qa-install", "qa-attachments", "qa-rollback"]
GIT_TIMEOUT = 60


class Refused(Exception):
    pass


def run(args, cwd=None, timeout=GIT_TIMEOUT, capture=True):
    """Run one command without a shell, and kill its whole process group when it runs out of time."""
    process = subprocess.Popen(
        args,
        cwd=cwd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE if capture else sys.stderr,
        start_new_session=True,
    )
    try:
        output, _ = process.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        os.killpg(process.pid, signal.SIGKILL)
        process.communicate()
        raise Refused(f"{args[0]} timed out") from None
    if process.returncode != 0:
        raise Refused(f"{args[0]} failed with exit status {process.returncode}")
    return output


def only_graph_changed(base, head):
    """Whether the trees differ in one modified regular file, the graph, with raw modes and no rename detection."""
    raw = run(["git", "diff-tree", "-r", "-z", "--no-renames", "--raw", "--no-abbrev", base, head])
    fields = raw.split(b"\0")
    if len(fields) != 3 or fields[1] != GRAPH.encode() or fields[2]:
        return False
    meta = fields[0].split()
    return len(meta) == 5 and meta[0] == b":100644" and meta[1] == b"100644" and meta[4] == b"M"


def check_identity(env):
    if env.get("PR_AUTHOR") != RELEASE_AUTHOR:
        raise Refused("the author is not the release App")
    if not env.get("REPOSITORY") or env.get("HEAD_REPOSITORY") != env.get("REPOSITORY"):
        raise Refused("the head is not in this repository")
    if env.get("HEAD_REF") != GRAPH_BRANCH:
        raise Refused(f"the head branch is not {GRAPH_BRANCH}")


def check_parent(env, base, head):
    tip = run(["git", "rev-parse", "--verify", f"refs/remotes/origin/{env.get('BASE_REF', '')}^{{commit}}"])
    if tip.decode().strip() != base:
        raise Refused("the base is no longer the head of its branch")
    if run(["git", "rev-list", "--parents", "-n", "1", head]).decode().split() != [head, base]:
        raise Refused("the head is not one commit on the current base")


def check_remote_tip(env, base):
    """The base branch may have moved while the graph was rebuilt, so ask the remote and not the checkout."""
    ref = f"refs/heads/{env.get('BASE_REF', '')}"
    # Git also lists refs that only end like this one, and a ref name may hold a Unicode line break. So split the
    # bytes on the newline alone and compare whole names.
    records = run(["git", "ls-remote", "--exit-code", "--refs", "origin", ref]).split(b"\n")
    tips = [sha for sha, _, name in (record.partition(b"\t") for record in records) if name == ref.encode()]
    if tips != [base.encode()]:
        raise Refused("the base is no longer the head of its branch on the remote")


def check_workspace(env, base):
    """The checkout must be a clean base commit at the path graph.yml would use."""
    top = Path(run(["git", "rev-parse", "--show-toplevel"]).decode().rstrip("\n"))
    workspace = env.get("GITHUB_WORKSPACE", "")
    if not workspace or top.resolve() != Path(workspace).resolve():
        raise Refused("the checkout is not at the path of the graph workflow")
    if run(["git", "rev-parse", "HEAD"]).decode().strip() != base:
        raise Refused("the checkout is not at the base commit")
    # Ignored files too: a leftover Graphify cache could shape the rebuild.
    if run(["git", "status", "--porcelain", "--ignored", "--untracked-files=all"], cwd=top):
        raise Refused("the checkout is not clean")
    return top


def check_rebuild(env, base, head, timeout):
    top = check_workspace(env, base)
    requirement = (top / REQUIREMENT).read_text(encoding="utf-8").strip()
    try:
        run(
            ["pipx", "run", "--spec", requirement, "graphify", "update", "."],
            cwd=top,
            timeout=timeout,
            capture=False,
        )
        rebuilt = top / GRAPH
        if rebuilt.is_symlink() or not rebuilt.is_file():
            raise Refused("the rebuild left no regular graph file")
        content = rebuilt.read_bytes()
    finally:
        run(["git", "checkout", "--quiet", "HEAD", "--", "graphify-out"], cwd=top)
        run(["git", "clean", "-fdxq", "--", "graphify-out"], cwd=top)
    proposed = run(["git", "cat-file", "blob", f"{head}:{GRAPH}"])
    # Byte for byte, build stamp included: both are built from the base, and any parsing can lose a difference.
    if content != proposed:
        raise Refused("the rebuild does not give the same graph")


def decide(env, timeout):
    """Return (may skip, reason, refused)."""
    if env.get("EVENT_NAME") != "pull_request":
        return False, "not a pull request", False
    base, head = env.get("BASE_SHA", ""), env.get("HEAD_SHA", "")
    # Until the comparison is read, the change may be a lone graph: an unread one must not pass as ordinary.
    lone = True
    try:
        if not all(re.fullmatch(r"[0-9a-f]{40}", sha) for sha in (base, head)):
            raise Refused("the base or head is not a commit id")
        lone = only_graph_changed(base, head)
        if not lone:
            return False, "more than the graph file changed", False
        check_identity(env)
        check_parent(env, base, head)
        check_rebuild(env, base, head, timeout)
        check_remote_tip(env, base)
    except Exception as error:  # Any missing answer or unexpected value refuses the exception.
        return False, str(error) or type(error).__name__, lone
    return True, "reproduced graph refresh", False


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rebuild-timeout", type=float, default=600)
    args = parser.parse_args()
    allowed, reason, refused = decide(os.environ, args.rebuild_timeout)
    decision = json.dumps(
        {
            "ruleVersion": RULE_VERSION,
            "base": os.environ.get("BASE_SHA", ""),
            "head": os.environ.get("HEAD_SHA", ""),
            "reason": reason,
            "maySkip": SKIPPABLE if allowed else [],
        }
    )
    print(decision)
    for variable, line in (
        ("GITHUB_OUTPUT", f"graph_only={str(allowed).lower()}\ngraph_refused={str(refused).lower()}"),
        ("GITHUB_STEP_SUMMARY", f"```json\n{decision}\n```"),
    ):
        if os.environ.get(variable):
            with open(os.environ[variable], "a", encoding="utf-8") as file:
                file.write(line + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
