"""Seeded random runs of `aira agents` with kills, failed observations, owner edits and a copied install.

Rules checked after every command:
  closed    an output that says the address is down, or that changes were undone or removed, is true;
  stranger  nothing that a home did not make ever changes, whoever runs the command;
  owner     what the owner wrote stays;
  removed   a successful `remove` leaves nothing of this home's behind;
  faults    on a disk that stays full, after a sign-out timeout or with the marker lost, the connector is stopped or
            the output says that the address may be open, and a later `remove` without faults ends clean.
"""
import errno
import json
import os
import random
import re
import shutil
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from deploy.cli import agents_setup, compose, install

from agents_fakes import FakeHost, killed_at, make_install, run, write

SEEDS = range(160)
FUNNEL = ("agents", "setup", "--address", "funnel", "--yes")
STATUS = ("agents", "status")
REMOVE = ("agents", "remove", "--yes")
PROJECT = "aira-fixture-agents"
SERVING = re.compile(r"(?m)^agents:\n(?:(?:[ \t#].*)?\n)*?  enabled: 'on'")


class Broken(Exception):
    def __init__(self, rule, detail):
        super().__init__(f"{rule}: {detail}")
        self.rule = rule


class World:
    def __init__(self, seed, folder):
        self.random = random.Random(seed)
        self.root = Path(folder).resolve()
        self.home = make_install(self.root)
        self.hermes = self.root / "install-hermes"
        self.host = FakeHost(self.home)
        self.copy = None
        self.marks = []  # (file, line) the owner added.
        self.theirs = {}  # file -> bytes of files that no command made.
        self.trace = []
        self.faulted = False  # One of the faults that a last clean removal must get over.
        self.keep(self.hermes / "hermes-agent/notes.py", "# theirs\n")
        self.keep(self.home / ".config.yml.20261231", "backup\n")

    def keep(self, path, text):
        write(path, text)
        self.theirs[path] = path.read_bytes()

    def mine(self):
        """Everything of the original install: its files, its Hermes checkout and its containers."""
        found = {str(p): p.read_bytes() for base in (self.home, self.hermes) for p in sorted(base.rglob("*"))
                 if p.is_file() and p.name not in ("deploy.lock", ".aira-attach.lock")}
        return found, json.dumps(self.host.projects, sort_keys=True)

    # Events between commands ------------------------------------------------------------------------------
    def owner_edits(self):
        path = self.random.choice([self.home / "config.yml", self.home / "compose.yml",
                                   self.home / "agents/compose.yml"])
        if path.is_file():
            line = f"# mine {len(self.marks)}\n"
            path.write_text(path.read_text() + line)
            self.marks.append((path, line))
            if path in self.theirs:
                self.theirs[path] = path.read_bytes()
        self.trace.append(f"owner edits {path.name}")

    def owner_adds_files(self):
        directory = self.home / "agents"
        if not directory.exists():
            self.keep(directory / "compose.yml", "services:\n  connector: {}\n")
        self.keep(directory / f"notes-{len(self.theirs)}.txt", "mine\n")
        self.trace.append("owner adds files")

    def copies(self):
        if self.copy is None:
            self.copy = self.root / "copy"
            shutil.copytree(self.home, self.copy)
            self.trace.append("copy the home")

    def loses_journal(self):
        (self.home / "agents/journal.json").unlink(missing_ok=True)
        self.trace.append("journal lost")

    def loses_marker(self):
        marker = self.hermes / "aira-agents-transport.json"
        if marker.exists():
            marker.unlink()
            self.faulted = True
        self.trace.append("marker lost")

    # One command, with at most one fault ------------------------------------------------------------------
    def fault(self):
        kind = self.random.choice(["none"] * 6 + ["listing", "listing", "health", "status", "logout", "ready", "kill",
                                                  "kill", "kill", "full", "full", "full", "timeout", "timeout"])
        return kind

    def command(self, home, argv):
        kind = self.fault()
        self.trace.append(f"{'copy ' if home == self.copy else ''}{argv[1]} [{kind}]")
        if kind == "kill":
            killed_at(self.host, home, self.random.randint(1, 70), argv)
            return None
        docker, health = self.host.docker, self.host.core_health
        left = [1]

        def once(match, answer, real):
            def wrapped(*args, **kwargs):
                if left[0] and match(args):
                    left[0] -= 1
                    return answer
                return real(*args, **kwargs)
            return wrapped

        if kind == "listing":
            self.host.docker = once(lambda a: a[0][:2] == ["compose", "ls"], (1, ""), docker)
        elif kind == "status":
            self.host.docker = once(lambda a: "status" in a[0], (1, ""), docker)
        elif kind == "health":
            self.host.core_health = once(lambda a: True, None, health)
        self.host.logout_fails = kind == "logout"
        real_write = agents_setup.write_journal

        def write_journal(at, journal):
            if kind == "ready" and journal["state"] == "ready" and left[0]:
                left[0] -= 1
                raise OSError("synthetic")
            real_write(at, journal)

        fired, writes, real = [False], [self.random.randint(1, 30)], install.atomic_write_text

        def write_text(*args, **kwargs):
            if kind == "full":
                writes[0] -= 1
                if writes[0] <= 0:
                    fired[0] = True
                    raise OSError(errno.ENOSPC, "No space left on device")
            return real(*args, **kwargs)

        if kind == "timeout":
            verb, inner = self.random.choice(["logout", "status"]), self.host.docker

            def timed_out(args, timeout_s=60):
                if verb in args:
                    fired[0] = True
                    raise compose.RunError("timeout")
                return inner(args, timeout_s)

            self.host.docker = timed_out
        try:
            with patch.object(agents_setup, "write_journal", write_journal), \
                    patch.object(install, "atomic_write_text", write_text):
                result, _ = run(self.host, home, *argv)
        finally:
            self.host.docker, self.host.core_health = docker, health
            self.host.logout_fails = False
        if fired[0]:
            self.faulted = True
            self.check_fault(argv, result)
        return result

    # Rules ------------------------------------------------------------------------------------------------
    def open(self):
        return self.host.projects.get(PROJECT, {}).get("running", False)

    def check_fault(self, argv, result):
        error = result.get("error") or {}
        if argv == STATUS or (argv != REMOVE and result["outcome"] == "ok") or not self.open():
            return
        said = " ".join([error.get("message", ""), error.get("recovery", ""), *result["warnings"]])
        refused = error.get("code") in ("agents_not_owned", "agents_already_set_up", "agents_removal_unfinished")
        if not refused and "public address" not in said and "may be open" not in said:
            raise Broken("faults", f"an open address after {error.get('code') or result['outcome']}")

    def ends_clean(self):
        """A removal with no fault left takes everything of this home away, on the second try at the latest."""
        for _ in range(2):
            result, _ = run(self.host, self.home, *REMOVE)
            if result["outcome"] == "ok":
                break
        if result["outcome"] != "ok":
            raise Broken("faults", f"a clean removal fails: {result['error']['message']}")
        self.check(REMOVE, result)
        left = [p.name for p in self.hermes.rglob("aira*") if p.name != ".aira-attach.lock"]
        adapter = (self.hermes / "hermes-agent/gateway/platforms/whatsapp.py").read_bytes()
        if left or adapter.endswith(b"# agents\n"):
            raise Broken("faults", f"a clean removal leaves {left or 'the patch'}")

    def step(self):
        roll = self.random.random()
        if roll < 0.08:
            return self.owner_edits()
        if roll < 0.14:
            return self.owner_adds_files()
        if roll < 0.20:
            return self.copies()
        if roll < 0.24:
            return self.loses_journal()
        if roll < 0.28:
            return self.loses_marker()
        if roll < 0.40 and self.copy is not None:
            before = self.mine()
            self.command(self.copy, self.random.choice([STATUS, REMOVE, REMOVE]))
            if self.mine() != before:
                raise Broken("stranger", "a copy changed the original")
            if self.host.stray:
                raise Broken("stranger", "a copy restarted the original's core")
            return None
        argv = self.random.choice([FUNNEL, FUNNEL, FUNNEL, STATUS, STATUS, REMOVE, REMOVE])
        result = self.command(self.home, argv)
        if result is not None:
            self.check(argv, result)
        self.intact()

    def check(self, argv, result):
        ok = result["outcome"] == "ok"
        agents = result.get("agents") or {}
        if argv == STATUS and ok:
            down = any("is down" in w for w in result["warnings"])
            if (down or agents.get("connector") in ("absent", "stopped")) and self.open():
                raise Broken("closed", f"status says {agents.get('connector')} of a running address")
        if not ok and "were undone" in result["error"]["message"]:
            config = self.host.applied["aira-fixture"]
            if self.open() or SERVING.search(config) or "AIRA_AGENTS" in (self.home / "compose.yml").read_text():
                raise Broken("closed", "setup says undone and it is not")
        if argv == REMOVE and ok:
            ours = str(self.home / "agents/compose.yml")
            left = [name for name, p in self.host.projects.items() if p["file"] == ours]
            marker = (self.hermes / "aira-agents-transport.json").exists()
            if left or marker or SERVING.search(self.host.applied["aira-fixture"]):
                raise Broken("removed", f"left {left} marker={marker}")

    def intact(self):
        for path, body in self.theirs.items():
            if not path.is_file() or path.read_bytes() != body:
                raise Broken("stranger", f"{path.name} was changed or deleted")
        for path, line in self.marks:
            if not path.is_file() or line not in path.read_text():
                raise Broken("owner", f"the edit of {path.name} is gone")


def play(seed, steps=9):
    """None, or (broken rule, trace)."""
    with TemporaryDirectory() as folder, patch.object(os, "fsync"):
        world = World(seed, folder)
        try:
            for _ in range(steps):
                world.step()
            if world.faulted:
                world.ends_clean()
        except Broken as broken:
            return broken.rule, f"seed {seed}: {broken}; after {world.trace}"
    return None


class RandomTests(unittest.TestCase):
    def test_the_rules_hold_over_random_runs(self):
        for seed in SEEDS:
            found = play(seed)
            self.assertIsNone(found, found and found[1])


if __name__ == "__main__":
    unittest.main()
