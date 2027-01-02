"""Host-managed updates (docs/trd/deployment.md#host-updater), with Docker, systemd, the release check and the
installer faked. The installer's own transaction is tested in tests/contract and tests/install."""

from __future__ import annotations

import fcntl
import io
import json
import os
import shlex
import shutil
import sys
import tempfile
import time
import unittest
from argparse import Namespace
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "deploy"))

from cli import auto, install, launcher, main  # noqa: E402
from cli.result import CommandError, emit, error_envelope, name_installation, ok_envelope  # noqa: E402

REAL_TREE, REAL_INSTALL = auto._tree, auto._install

OLD_IMAGE, NEW_IMAGE = "sha256:" + "1" * 64, "sha256:" + "2" * 64
OLD_DIGEST, NEW_DIGEST = "sha256:" + "a" * 64, "sha256:" + "b" * 64


def candidate(**more):
    return {"result": "candidate", "version": "1.10.0", "tag": "v1.10.0", "digest": NEW_DIGEST, "commit": "c" * 40,
            "record": '{"tag":"v1.10.0"}', "recordUrl": "http://releases.invalid/record", "follows": True,
            "manual": [], "afterwards": [], "held": {}, "records": {}, **more}


class Host:
    """The one container, the answers of the release check and what the installer does."""

    def __init__(self, test):
        self.home = Path(tempfile.mkdtemp()).resolve() / "aira"
        self.home.mkdir(mode=0o700)
        test.addCleanup(shutil.rmtree, self.home.parent, True)
        for name in ("compose.yml", ".env", "config.yml"):
            install.atomic_write_text(self.home / name, "x\n")
        self.core = {"imageId": OLD_IMAGE, "ref": auto.IMAGE + ":v1.9.0", "running": True}
        self.answers = [candidate()]
        self.asked, self.installs, self.systemctl, self.docker = [], [], [], []
        self.lingering, self.selftest, self.refusal = True, True, None
        self.tag_fails = False
        # What the next installer runs do: (outcome action, reason, image that then runs, journal left).
        self.plan = [("deployed", None, NEW_IMAGE, False)]
        self.units = self.home.parent / "units"
        install.ensure_private_dir(auto.folder(self.home))
        old = auto.folder(self.home) / "trees" / "v1.9.0"
        old.mkdir(parents=True, mode=0o700)
        old.parent.chmod(0o700)
        auto._point(self.home, old)
        state = auto.load(self.home)
        state["verifier"] = {"imageId": OLD_IMAGE, "digest": OLD_DIGEST, "version": "v1.9.0"}
        auto.save(self.home, state)
        self.enrol = state
        for name, fake in (("_docker", self._docker), ("find", self._find), ("_install", self._install),
                           ("_systemctl", self._systemctl), ("_lingering", lambda: self.lingering),
                           ("_checked_image", self._checked), ("_tree", self._tree), ("_running", self._running)):
            patcher = mock.patch.object(auto, name, fake)
            patcher.start()
            test.addCleanup(patcher.stop)
        for target, name, fake in ((auto.notices, "_unit_dir", lambda: self.units),
                                   (auto.compose, "run", lambda *a, **k: (0, "", ""))):
            patcher = mock.patch.object(target, name, fake)
            patcher.start()
            test.addCleanup(patcher.stop)

    def _running(self, home):
        return self.core and dict(self.core)

    def _docker(self, args, timeout_s=30):
        self.docker.append(args)
        if "self-test" in args:
            return (0 if self.selftest else 1), ""
        if self.tag_fails and args[:2] == ["image", "tag"]:
            return 1, ""
        if "{{json .RepoDigests}}" in args:
            return 0, json.dumps([f"{auto.IMAGE}@{OLD_DIGEST}"])
        return 0, ""

    def _find(self, image_id, request):
        self.asked.append((image_id, json.loads(json.dumps(request))))
        answer = self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]
        return json.loads(json.dumps(answer))

    def _checked(self, digest, commit=None):
        return (None, self.refusal) if self.refusal else (NEW_IMAGE, None)

    def _tree(self, home, tag, image_id):
        trees = auto.folder(home) / "trees"
        trees.mkdir(exist_ok=True, mode=0o700)
        tree = Path(tempfile.mkdtemp(prefix=tag + "-", dir=trees))
        (tree / ".aira-tree").write_text(str(tree))
        (tree / ".image").write_text(image_id)
        return tree

    def _install(self, home, tree, args, lock_fd):
        os.fstat(lock_fd)
        self.installs.append((tree.name, args))
        if "--release" in args:  # The tree is pruned once the updater has moved to its own copy.
            self.record = Path(args[1]).read_text()
        action, reason, image, journal = self.plan.pop(0) if len(self.plan) > 1 else self.plan[0]
        if "--settle" in args and action == "deployed":
            action = "committed"  # Settling a journal installs no host files.
        if action:
            auto._write(home / "deploy-outcome.json", {"action": action, "reason": reason})
        if image:
            self.core["imageId"] = image
            self.core["ref"] = auto.IMAGE + (":v1.10.0" if image == NEW_IMAGE else ":v1.9.0")
        if journal:
            (home / "deploy-journal.json").write_text("{}")
        else:
            (home / "deploy-journal.json").unlink(missing_ok=True)
        return {"action": action, "reason": reason} if action else None

    def _systemctl(self, *args):
        self.systemctl.append(args)
        if args[:2] == ("start", "--no-block"):
            auto.run_once(self.home)
        return True, "active" if args[0] == "is-active" and args[1].endswith(".timer") else "inactive"

    def enrolled(self):
        auto._write_units(self.home, self.enrol)
        return self

    def state(self):
        return auto.load(self.home)

    def run(self):
        return auto.run_once(self.home)


class RunTests(unittest.TestCase):
    def setUp(self):
        self.host = Host(self).enrolled()

    def test_installs_the_next_release_and_moves_the_updater_to_it(self):
        self.assertEqual(self.host.run()["result"], "deployed")
        tree, args = self.host.installs[0]
        self.assertTrue(tree.startswith("v1.10.0-"), tree)
        self.assertEqual(args[:2][0], "--release")
        self.assertEqual(self.host.record, '{"tag":"v1.10.0"}')
        self.assertEqual(args[2:], ["--image-id", NEW_IMAGE, "--from", OLD_IMAGE,
                                    "--record-url", "http://releases.invalid/record"])
        # Asked by the stored image id of the verifier, and asked twice before anything of the release ran.
        self.assertEqual([image for image, _ in self.host.asked], [OLD_IMAGE, OLD_IMAGE])
        self.assertEqual(self.host.asked[0][1]["installed"], {"version": "1.9.0", "digests": [OLD_DIGEST]})
        state = self.host.state()
        self.assertEqual(state["verifier"]["imageId"], NEW_IMAGE)
        self.assertTrue(auto._current(self.host.home).name.startswith("v1.10.0-"))
        self.assertIsNone(state["attempt"])
        self.assertEqual(state["tries"], {})
        self.assertIn(["image", "tag", NEW_IMAGE, auto.VERIFIER_TAG + state["installId"]], self.host.docker)
        self.assertEqual(len([a for a in self.host.docker if "self-test" in a and "none" in a]), 1)

    def test_a_failed_self_test_keeps_the_old_updater_and_verifier(self):
        self.host.selftest = False
        self.assertEqual(self.host.run()["result"], "deployed")
        self.assertEqual(self.host.state()["verifier"]["imageId"], OLD_IMAGE)
        self.assertEqual(auto._current(self.host.home).name, "v1.9.0")

    def test_keeps_no_tree_that_nothing_names(self):
        self.host.selftest = False
        self.host.run()
        self.assertEqual([p.name for p in (auto.folder(self.host.home) / "trees").iterdir()], ["v1.9.0"])

    def test_nothing_of_a_release_runs_when_the_second_answer_differs(self):
        self.host.answers = [candidate(), candidate(held={NEW_DIGEST: ["withdrawn"]})]
        last = self.host.run()
        self.assertEqual((last["result"], last["reason"]), ("deferred", "release_changed"))
        self.assertEqual(self.host.installs, [])

    def test_a_seen_manual_line_holds_until_apply_also_when_the_text_is_gone(self):
        self.host.answers = [candidate(held={NEW_DIGEST: ["withdrawn"]}), candidate()]
        self.assertEqual(self.host.run()["reason"], "manual")
        self.assertEqual(self.host.run()["reason"], "manual")
        self.assertEqual(self.host.installs, [])
        self.assertEqual(auto.apply(self.host.home, "v1.10.0", False, False)["result"], "deployed")
        self.assertEqual(self.host.state()["held"], {})

    def test_signed_operator_actions_hold(self):
        self.host.answers = [candidate(manual=["move a file"])]
        self.assertEqual(self.host.run()["reason"], "manual")
        self.assertEqual(self.host.state()["hold"]["lines"], ["move a file"])

    def test_a_gap_holds_and_needs_the_flag(self):
        self.host.answers = [{"result": "hold", "reason": "gap"}]
        self.assertEqual(self.host.run()["reason"], "gap")
        self.host.answers = [candidate(follows=False)]
        self.assertEqual(auto.apply(self.host.home, "v1.10.0", False, False)["reason"], "gap")
        self.assertEqual(self.host.installs, [])
        self.assertEqual(auto.apply(self.host.home, "v1.10.0", True, True)["result"], "deployed")
        self.assertIn("--accept-photo-loss", self.host.installs[0][1])

    def test_going_backwards_rejects_the_version_that_is_left(self):
        self.host.core["ref"] = auto.IMAGE + ":v1.11.0"
        self.host.answers = [candidate(follows=False)]
        auto.apply(self.host.home, "v1.10.0", True, False)
        self.assertEqual(self.host.state()["rejected"], {"v1.11.0": "left_by_owner"})

    def test_a_label_holds_before_anything_runs(self):
        self.host.refusal = "label"
        self.assertEqual(self.host.run()["reason"], "label")
        self.assertEqual(self.host.installs, [])

    def test_a_rolled_back_release_is_tried_once(self):
        self.host.plan = [("rolled_back", "unhealthy", None, False)]
        self.assertEqual(self.host.run()["result"], "rolled_back")
        for _ in range(3):
            self.assertEqual(self.host.run()["reason"], "rejected")
        self.assertEqual(len(self.host.installs), 1)

    def test_an_attempt_without_a_recorded_outcome_is_rejected(self):
        self.host.plan = [(None, None, None, False)]
        self.assertEqual(self.host.run()["result"], "interrupted")
        self.assertEqual(self.host.state()["rejected"], {"v1.10.0": "interrupted"})

    def test_a_deferred_run_is_not_counted_and_waits_an_hour(self):
        self.host.plan = [("deferred", "busy", None, False)]
        self.assertEqual(self.host.run()["result"], "deferred")
        self.assertEqual(self.host.state()["tries"], {"v1.10.0": 0})
        self.assertEqual(self.host.run()["result"], "waiting")

    def test_three_failures_reject_the_version(self):
        self.host.plan = [("failed", "rehearsal_failed", None, False)]
        for _ in range(3):
            self.assertEqual(self.host.run()["result"], "failed")
        self.assertEqual(self.host.run()["reason"], "rejected")
        self.assertEqual(len(self.host.installs), 3)

    def test_a_lock_timeout_leaves_the_attempt_open(self):
        self.host.plan = [("failed", "locked", None, False)]
        self.assertEqual(self.host.run()["result"], "open")
        self.assertIsNotNone(self.host.state()["attempt"])

    def test_a_journal_is_recovered_first_also_while_paused_and_without_the_release_check(self):
        self.host.plan = [("rollback_failed", "unhealthy", None, True)]
        self.host.run()
        auto.off(self.host.home)
        asked = len(self.host.asked)
        self.host.plan = [(None, None, OLD_IMAGE, False)]
        self.assertEqual(self.host.run()["result"], "interrupted")
        self.assertEqual(self.host.installs[-1][1], ["--finish"])
        self.assertEqual(len(self.host.asked), asked)
        self.assertEqual(self.host.run()["result"], "paused")

    def test_unfinished_host_work_is_finished_three_times_and_then_holds(self):
        self.host.plan = [("deployed_host_files_failed", None, NEW_IMAGE, False)]
        self.assertEqual(self.host.run()["reason"], "host_work_incomplete")
        for _ in range(3):
            self.host.run()
        self.assertEqual([args for _, args in self.host.installs[1:]], [["--finish"]] * 3)
        self.assertEqual(auto.status(self.host.home)["hold"]["reason"], "host_work_incomplete")
        # A verified next release may still install.
        self.host.answers = [candidate(tag="v1.11.0", version="1.11.0")]
        self.host.plan = [("deployed", None, NEW_IMAGE, False)]
        self.assertEqual(self.host.run()["result"], "deployed")
        self.assertIsNone(self.host.state()["finish"])

    def test_a_finish_completes_the_release(self):
        self.host.plan = [("committed", None, NEW_IMAGE, False), ("deployed", None, None, False)]
        self.host.run()
        self.assertEqual(self.host.run()["result"], "deployed")
        self.assertEqual(self.host.state()["verifier"]["imageId"], NEW_IMAGE)

    def test_a_running_run_is_left_alone(self):
        lock = auto._Lock(self.host.home)
        lock.acquire()
        self.addCleanup(lock.release)
        self.assertEqual(self.host.run()["result"], "busy")
        self.assertTrue(auto.off(self.host.home))


class ReviewTests(unittest.TestCase):
    """One case for each finding of the independent review of the updater."""

    def setUp(self):
        self.host = Host(self).enrolled()
        self.trees = auto.folder(self.host.home) / "trees"

    def real_tree(self):
        """The real extraction, with `docker create` and `cp` faked."""
        self.removed = []

        def docker(args, timeout_s=30):
            if args[0] == "rm":
                self.removed.append(args)
            if args[0] == "create":
                return 0, "container"
            if args[0] == "cp":
                target = Path(args[2])
                if args[1].endswith("/."):
                    (target / "scripts").mkdir(exist_ok=True)
                    (target / "scripts" / "deploy-host.js").write_text("image bytes")
                else:
                    target.write_text("node from the image")
                return 0, ""
            return self.host._docker(args, timeout_s)

        for name, value in (("_tree", REAL_TREE), ("_docker", docker)):
            patcher = mock.patch.object(auto, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def mine(self, name):
        self.trees.mkdir(exist_ok=True)
        (self.trees / name).mkdir(mode=0o700)
        (self.trees / name / auto.MARK).write_text(str(self.trees / name))
        return self.trees / name

    def test_b1_only_folders_this_updater_made_are_removed(self):
        data = self.trees / "data"
        data.mkdir(mode=0o700)
        (data / "aira.db").write_text("keep")
        old = self.mine("v1.8.0-abc")
        self.host.run()
        self.assertTrue((data / "aira.db").exists())
        self.assertFalse(old.exists())

    def test_b1_storage_inside_the_updater_folder_holds_before_anything_is_unpacked_or_removed(self):
        old = self.mine("v1.8.0-abc")
        install.atomic_write_text(self.host.home / ".env", f"AIRA_DATA_DIR={old}/data\n")
        self.assertEqual(self.host.run()["reason"], "unsafe_storage")
        self.assertTrue(old.exists())
        self.assertEqual(self.host.installs, [])
        install.atomic_write_text(self.host.home / ".env", "x\n")
        self.host.core["mounts"] = [str(old)]
        self.assertEqual(self.host.run()["reason"], "unsafe_storage")

    def test_b2_the_installer_log_never_writes_through_a_link(self):
        target = self.host.home / "precious"
        install.atomic_write_text(target, "keep", mode=0o640)
        log = auto.folder(self.host.home) / "installer.log"
        log.symlink_to(target)
        tree = self.host.home / "tree"
        (tree / "scripts" / "updater").mkdir(parents=True)
        (tree / "scripts" / "updater" / "limit.py").write_text("print('{\"action\":\"deployed\"}')\n")
        lock = auto._Lock(self.host.home)
        lock.acquire()
        self.addCleanup(lock.release)
        self.assertEqual(REAL_INSTALL(self.host.home, tree, ["--finish"], lock.fd), {"action": "deployed"})
        self.assertEqual((target.read_text(), target.stat().st_mode & 0o777), ("keep", 0o640))
        self.assertFalse(log.is_symlink())
        self.assertEqual(log.stat().st_mode & 0o777, 0o600)

    def test_b3_a_tree_is_never_used_again(self):
        self.real_tree()
        first = auto._tree(self.host.home, "v1.10.0", NEW_IMAGE)
        (first / "scripts" / "deploy-host.js").write_text("changed on disk")
        second = auto._tree(self.host.home, "v1.10.0", NEW_IMAGE)
        self.assertEqual((second / "scripts" / "deploy-host.js").read_text(), "image bytes")

    def test_b3_recovery_runs_a_fresh_copy_of_the_verified_image(self):
        self.real_tree()
        seen = []
        self.host.plan = [("rollback_failed", "unhealthy", None, True), (None, None, OLD_IMAGE, False)]
        install_ = self.host._install

        def recording(home, tree, args, lock_fd):
            seen.append((tree / "scripts" / "deploy-host.js").read_text())
            (tree / "scripts" / "deploy-host.js").write_text("changed on disk")
            return install_(home, tree, args, lock_fd)

        with mock.patch.object(auto, "_install", recording):
            self.host.run()
            self.host.run()
        self.assertEqual(seen, ["image bytes", "image bytes"])

    def test_an_unpack_that_fails_leaves_no_folder_behind(self):
        self.real_tree()
        out = auto._out

        def failing(args, *rest):
            if args[0] == "cp" and "node" in args[1]:
                raise auto.CommandError("operational", "docker_failed", "No space left.", "update")
            return out(args, *rest)

        before = set(self.trees.iterdir())
        with mock.patch.object(auto, "_out", failing), self.assertRaises(auto.CommandError):
            auto._tree(self.host.home, "v1.10.0", NEW_IMAGE)
        self.assertEqual(set(self.trees.iterdir()), before)

    def test_b4_one_lock_timeout_does_not_stop_later_runs(self):
        self.host.plan = [("failed", "locked", None, False)]
        self.assertEqual(self.host.run()["result"], "open")
        self.assertEqual(self.host.run()["result"], "deferred")
        state = self.host.state()
        self.assertIsNone(state["attempt"])
        self.assertEqual(state["tries"], {"v1.10.0": 0})
        self.assertEqual(state["rejected"], {})

    def test_b5_a_large_cache_or_hold_never_makes_the_state_unreadable(self):
        big = {"sha256:" + str(i): {"pad": "x" * 100_000} for i in range(60)}
        held = {"sha256:" + str(i): ["y" * 100_000] * 3 for i in range(60)}
        self.host.answers = [{"result": "hold", "reason": "gap", "records": big, "held": held}]
        self.host.run()
        self.assertEqual(self.host.run()["reason"], "gap")
        self.assertLess((auto.folder(self.host.home) / "auto.json").stat().st_size, 2 * 1024 * 1024)

    def test_i1_apply_waits_for_the_run_lock_and_keeps_a_pending_request(self):
        pending = auto._request(self.host.home, "apply", "v1.10.0")
        with self.assertRaisesRegex(CommandError, "request_pending"):
            auto.apply(self.host.home, "v1.11.0", False, False)
        self.assertEqual(auto._private(auto.folder(self.host.home) / "request.json")["id"], pending["id"])
        auto._consume(self.host.home, "another")
        self.assertTrue((auto.folder(self.host.home) / "request.json").exists())
        auto._consume(self.host.home, pending["id"])
        lock = auto._Lock(self.host.home)
        lock.acquire()
        self.addCleanup(lock.release)
        before = self.host.state()
        with mock.patch.object(install.DeployLock.acquire, "__defaults__", (0,)):
            with self.assertRaisesRegex(CommandError, "deploy_locked"):
                auto.apply(self.host.home, "v1.10.0", False, False)
        self.assertEqual(self.host.state()["last"], before["last"])
        self.assertFalse((auto.folder(self.host.home) / "request.json").exists())

    def test_i2_a_request_the_attempt_already_holds_is_not_replayed(self):
        request = auto._request(self.host.home, "apply", "v1.10.0", acceptGap=True)
        state = self.host.state()
        state["attempt"] = {"version": "v1.10.0", "digest": NEW_DIGEST, "imageId": NEW_IMAGE, "from": OLD_IMAGE,
                            "tree": str(self.mine("v1.10.0-a")), "startedAt": 0, "afterwards": [],
                            "requestId": request["id"], "leaving": None}
        auto.save(self.host.home, state)
        self.host.plan = [(None, None, None, False)]
        auto.off(self.host.home)
        self.assertEqual(self.host.run()["result"], "interrupted")
        self.assertEqual(self.host.run()["result"], "paused")
        self.assertEqual((self.host.installs, self.host.asked), ([], []))
        self.assertFalse((auto.folder(self.host.home) / "request.json").exists())

    def test_i4_another_attempt_does_not_end_unfinished_host_work(self):
        self.host.plan = [("deployed_host_files_failed", None, NEW_IMAGE, False)]
        self.host.run()
        self.host.answers = [candidate(tag="v1.11.0", version="1.11.0", follows=False)]
        self.host.plan = [("deferred", "busy", None, False), ("deployed", None, None, False)]
        seen = []
        install_ = self.host._install

        def recording(home, tree, args, lock_fd):
            seen.append(auto._outcome(home))
            return install_(home, tree, args, lock_fd)

        with mock.patch.object(auto, "_install", recording):
            auto.apply(self.host.home, "v1.11.0", True, False)
            self.assertEqual(self.host.run()["result"], "deployed")
        self.assertEqual((seen[-1]["action"], seen[-1]["imageId"]), ("committed", NEW_IMAGE))

    def test_i4_unfinished_work_ends_only_when_another_image_runs(self):
        self.host.plan = [("deployed_host_files_failed", None, NEW_IMAGE, False)]
        self.host.run()
        self.host.core["imageId"] = OLD_IMAGE
        self.assertEqual(self.host.run()["result"], "superseded")
        self.assertIsNone(self.host.state()["finish"])

    def test_i5_going_backwards_rejects_at_the_commit_and_the_host_hold_stays(self):
        self.host.core["ref"] = auto.IMAGE + ":v1.11.0"
        self.host.answers = [candidate(follows=False)]
        self.host.plan = [("deployed_host_files_failed", None, NEW_IMAGE, False)]
        auto.apply(self.host.home, "v1.10.0", True, False)
        self.assertEqual(self.host.state()["rejected"], {"v1.11.0": "left_by_owner"})
        for _ in range(3):
            self.host.run()
        self.host.answers = [{"result": "up_to_date", "version": "1.10.0"}]
        self.host.run()
        self.assertEqual(auto.status(self.host.home)["hold"]["reason"], "host_work_incomplete")

    def test_i6_an_unattended_run_needs_a_candidate_that_follows(self):
        self.host.answers = [candidate(follows=False)]
        self.assertEqual(self.host.run()["reason"], "gap")
        self.assertEqual(self.host.installs, [])

    def test_i7_a_seen_hold_survives_a_pull_that_fails(self):
        self.host.answers = [candidate(held={OLD_DIGEST: ["withdrawn"]})]

        def refused(digest, commit=None):
            raise auto.operational_error("image_pull_failed", "x", "update")

        with mock.patch.object(auto, "_checked_image", refused):
            with self.assertRaises(CommandError):
                self.host.run()
        self.assertEqual(self.host.state()["held"], {OLD_DIGEST: ["withdrawn"]})

    def test_i8_verifier_containers_have_a_name_and_are_removed(self):
        self.host.selftest = False
        self.host.run()
        test = next(args for args in self.host.docker if "self-test" in args)
        name = test[test.index("--name") + 1]
        self.assertEqual(self.host.asked[0][1]["container"], name)
        removals = [args for args in self.host.docker if args[:2] == ["rm", "-f"] and args[2] == name]
        # Swept at the start of the run, and after the failed self-test.
        self.assertGreaterEqual(len(removals), 2)

    def test_i9_an_adoption_cut_short_is_completed_by_the_next_run(self):
        class Cut(Exception):
            pass

        def cut(home, tree):
            raise Cut()

        with mock.patch.object(auto, "_point", cut):
            with self.assertRaises(Cut):
                self.host.run()
        self.assertEqual(self.host.state()["verifier"]["imageId"], OLD_IMAGE)
        self.host.answers = [{"result": "up_to_date", "version": "1.10.0"}]
        self.host.run()
        self.assertEqual(self.host.state()["verifier"]["imageId"], NEW_IMAGE)
        self.assertEqual((auto._current(self.host.home) / ".image").read_text(), NEW_IMAGE)
        self.assertIsNone(self.host.state()["adopting"])

    def test_i9_a_pending_adoption_or_finish_never_runs_another_images_files(self):
        self.host.plan = [("deployed_host_files_failed", None, NEW_IMAGE, False)]
        self.host.run()
        installs, docker = len(self.host.installs), self.host._docker

        def gone(args, timeout_s=30):
            return (1, "") if "{{.Id}}" in args and args[-1] == NEW_IMAGE else docker(args, timeout_s)

        with mock.patch.object(auto, "_docker", gone):
            self.host.run()
            state = self.host.state()
            state["adopting"], state["finish"] = state["finish"], None
            auto.save(self.host.home, state)
            self.host.answers = [{"result": "up_to_date", "version": "1.10.0"}]
            self.host.run()
        self.assertEqual(len(self.host.installs), installs)
        self.assertEqual(self.host.state()["verifier"]["imageId"], OLD_IMAGE)
        self.assertEqual(self.host.state()["adopting"]["imageId"], NEW_IMAGE)

    def test_i13_the_instructions_look_for_a_journal_before_they_stop_a_core(self):
        for name in ("docs/RUNBOOK.md", "docs/trd/deployment.md"):
            text = (ROOT / name).read_text()
            at = text.index("docker stop <id>")
            self.assertIn("deploy-journal.json", text[max(0, at - 600):at], name)

    def test_the_documents_name_every_unit_that_needs_the_hosts_node(self):
        text = (ROOT / "docs" / "trd" / "deployment.md").read_text()
        for unit in (ROOT / "deploy" / "host").glob("*.service"):
            if "/usr/bin/node" in unit.read_text():
                self.assertIn(f"`{unit.name}`", text[text.index("## Deploy\n"):text.index("### Release Image Payload")])
        runbook = (ROOT / "docs" / "RUNBOOK.md").read_text()
        self.assertNotIn("AIRA_DEPLOY_ACCEPT_PHOTO_LOSS", runbook)
        self.assertNotIn("/var/lib/aira/deploys.jsonl", runbook)


class SecondReviewTests(unittest.TestCase):
    """One case for each finding of the second review."""

    real_tree, mine = ReviewTests.real_tree, ReviewTests.mine

    def setUp(self):
        self.host = Host(self).enrolled()
        self.trees = auto.folder(self.host.home) / "trees"

    def gone(self, image):
        """Docker cannot inspect this image for the moment."""
        docker = self.host._docker

        def fake(args, timeout_s=30):
            return (1, "") if "{{.Id}}" in args and args[-1] == image else docker(args, timeout_s)

        return mock.patch.object(auto, "_docker", fake)

    def cut_after_the_pointer_moved(self):
        """The run dies between `updater/current` and the stored verifier."""
        docker = self.host._docker

        def dies(args, timeout_s=30):
            if args[:2] == ["image", "tag"]:
                raise KeyboardInterrupt
            return docker(args, timeout_s)

        with mock.patch.object(auto, "_docker", dies), self.assertRaises(KeyboardInterrupt):
            self.host.run()
        self.host.answers = [{"result": "up_to_date", "version": "1.10.0"}]

    def assert_old_updater(self):
        self.assertEqual(self.host.state()["verifier"]["imageId"], OLD_IMAGE)
        self.assertEqual(auto._current(self.host.home).name, "v1.9.0")

    def test_b3_adoption_runs_a_fresh_copy_never_the_entrys_tree(self):
        self.host.plan = [("deployed_host_files_failed", None, NEW_IMAGE, False), ("deployed", None, None, False)]
        self.host.run()
        entry = Path(self.host.state()["finish"]["tree"])
        (entry / "aira").write_text("changed on disk")
        ran = []
        with mock.patch.object(auto.compose, "run", lambda argv, **kwargs: (ran.append(argv), (0, "", ""))[1]):
            self.assertEqual(self.host.run()["result"], "deployed")
        launchers = [Path(argv[3]) for argv in ran if "status" in argv]
        self.assertEqual(len(launchers), 1)
        self.assertNotEqual(launchers[0].parent, entry)
        self.assertEqual(auto._current(self.host.home), launchers[0].parent)

    def test_i9_an_image_that_cannot_be_inspected_keeps_the_adoption(self):
        self.cut_after_the_pointer_moved()
        with self.gone(NEW_IMAGE):
            self.host.run()
        self.assertEqual(self.host.state()["adopting"]["imageId"], NEW_IMAGE)
        self.host.run()
        state = self.host.state()
        self.assertEqual((state["verifier"]["imageId"], state["adopting"]), (NEW_IMAGE, None))
        self.assertEqual((auto._current(self.host.home) / ".image").read_text(), NEW_IMAGE)

    def test_i9_a_self_test_that_fails_after_the_pointer_moved_restores_it(self):
        self.cut_after_the_pointer_moved()
        self.host.selftest = False
        self.host.run()
        self.assert_old_updater()
        self.assertIsNone(self.host.state()["adopting"])
        self.assertEqual(auto.status(self.host.home)["selfTestFailed"], "v1.10.0")

    def test_i9_a_failed_tag_is_not_success_and_the_retries_end(self):
        self.host.tag_fails = True
        self.host.run()
        self.assertEqual(self.host.state()["verifier"]["imageId"], OLD_IMAGE)
        self.assertEqual(auto.status(self.host.home)["adoption"], {"version": "v1.10.0", "tries": 1, "gaveUp": False})
        self.host.answers = [{"result": "up_to_date", "version": "1.10.0"}]
        self.host.run()
        self.host.run()
        self.assert_old_updater()
        self.assertEqual(auto.status(self.host.home)["adoption"], {"version": "v1.10.0", "tries": 3, "gaveUp": True})
        before = len(self.host.docker)
        self.host.run()
        self.assertFalse([args for args in self.host.docker[before:] if "self-test" in args])

    def test_i9_a_docker_failure_during_the_self_test_is_tried_again(self):
        docker = self.host._docker

        def timing_out(args, timeout_s=30):
            return (-1, "") if "self-test" in args else docker(args, timeout_s)

        with mock.patch.object(auto, "_docker", timing_out):
            self.host.run()
        self.assertEqual(self.host.state()["adopting"]["tries"], 1)
        self.host.answers = [{"result": "up_to_date", "version": "1.10.0"}]
        self.host.run()
        self.assertEqual(self.host.state()["verifier"]["imageId"], NEW_IMAGE)

    def test_n1_the_verifiers_installer_only_settles_and_the_host_work_stays_open(self):
        self.host.plan = [("rollback_failed", "unhealthy", None, True), ("deployed", None, NEW_IMAGE, False)]
        self.host.run()
        with self.gone(NEW_IMAGE):
            last = self.host.run()
        self.assertEqual(self.host.installs[-1][1], ["--finish", "--settle"])
        self.assertEqual(last["result"], "committed")
        state = self.host.state()
        self.assertEqual((state["finish"]["imageId"], state["attempt"]), (NEW_IMAGE, None))
        self.assertEqual(state["verifier"]["imageId"], OLD_IMAGE)
        # Only the release's own image completes it.
        self.host.plan = [("deployed", None, None, False)]
        self.assertEqual(self.host.run()["result"], "deployed")
        self.assertEqual(self.host.installs[-1][1], ["--finish"])

    def test_n1_a_journal_no_attempt_owns_is_settled_only(self):
        (self.host.home / "deploy-journal.json").write_text("{}")
        self.host.plan = [(None, None, None, False)]
        self.host.run()
        self.assertEqual(self.host.installs[-1][1], ["--finish", "--settle"])

    def test_b5_the_state_as_written_stays_readable_and_keeps_every_held_digest(self):
        deep = [0] * 25_000
        for _ in range(99):
            deep = [deep]
        records = {"sha256:1": {"predecessor": {"extra": deep}}}
        held = {"sha256:" + str(i): ["\u00e9" * 500] * 5 for i in range(300)}
        self.host.answers = [{"result": "hold", "reason": "gap", "records": records, "held": held}]
        state = self.host.state()
        state["records"] = records
        auto.save(self.host.home, state)
        self.assertLess((auto.folder(self.host.home) / "auto.json").stat().st_size, 4 * 1024 * 1024)
        self.host.run()
        state = self.host.state()
        state["records"] = records
        auto.save(self.host.home, state)
        self.assertEqual(len(self.host.state()["held"]), 300)
        self.assertTrue(all(self.host.state()["held"].values()))

    def test_b5_thousands_of_wide_held_texts_stay_readable(self):
        state = self.host.state()
        state["held"] = {"sha256:" + format(i, "064x"): ["\U0001f600" * 500] * 5 for i in range(4000)}
        auto.save(self.host.home, state)
        self.assertLess((auto.folder(self.host.home) / "auto.json").stat().st_size, 4 * 1024 * 1024)
        held = self.host.state()["held"]
        self.assertEqual(len(held), 4000)
        self.assertTrue(all(held.values()))

    def test_b5_a_state_that_cannot_shrink_is_refused_and_the_old_one_stays(self):
        auto.save(self.host.home, self.host.state())
        before = (auto.folder(self.host.home) / "auto.json").read_text()
        state = {**self.host.state(), "rejected": {"v1.2.3": "x" * auto.STATE_BYTES}}
        with self.assertRaises(auto.CommandError) as caught:
            auto.save(self.host.home, state)
        self.assertEqual(caught.exception.code, "state_too_large")
        self.assertEqual((auto.folder(self.host.home) / "auto.json").read_text(), before)

    def test_a_paused_host_keeps_no_third_tree_after_an_adoption_retry(self):
        (auto.folder(self.host.home) / "auto.off").write_text("{}")
        self.host.tag_fails = True
        auto.apply(self.host.home, "v1.10.0", False, False)
        self.host.tag_fails = False
        self.assertEqual(self.host.run()["result"], "paused")
        self.assertEqual(self.host.state()["verifier"]["imageId"], NEW_IMAGE)
        # A folder without the updater's mark, as the fixture's first one, is never removed.
        trees = [tree for tree in (auto.folder(self.host.home) / "trees").iterdir() if auto._made_here(tree)]
        self.assertEqual(trees, [auto._current(self.host.home)])

    def test_the_extraction_container_goes_with_its_volume(self):
        self.real_tree()
        auto._tree(self.host.home, "v1.10.0", NEW_IMAGE)
        self.assertIn(["rm", "-f", "-v", "container"], self.removed)

    def test_n2_no_instruction_reads_the_version_or_data_folder_from_the_shell(self):
        runbook = (ROOT / "docs" / "RUNBOOK.md").read_text()
        for line in runbook.split("\n"):
            if "up -d aira" in line:
                self.assertIn('env -i HOME="$HOME" PATH="$PATH" docker compose', line)
        self.assertNotIn("up -d aira", runbook)
        self.assertIn("create --pull never aira", runbook)
        # The replacement image comes from what the updater verified, not from a page or a tag.
        missing = runbook.split("With no container at all")[1].split("## Health Check")[0]
        self.assertIn("`verifier` in `~/aira/updater/auto.json`", missing)
        self.assertIn("docker pull ghcr.io/tolonglabs/aira@<digest>", missing)
        self.assertIn("docker start <id>", runbook)
        self.assertNotIn("compose.yml stop aira", (ROOT / "docs" / "trd" / "deployment.md").read_text())


class BootstrapTests(unittest.TestCase):
    def setUp(self):
        self.host = Host(self)

    def bootstrap(self):
        return auto.bootstrap(self.host.home, "v1.10.0", NEW_DIGEST)

    def held_is_left_to_apply(self, answers):
        self.host.answers = answers
        last = self.bootstrap()
        self.assertEqual((last["result"], last["reason"]), ("refused", "manual"))
        self.assertEqual(self.host.installs, [])
        report = auto.status(self.host.home)
        self.assertEqual((report["hold"]["lines"], report["next"]),
                         (["bootstrap by hand"],
                          f"aira update apply v1.10.0 --accept-gap --home {self.host.home}"))
        self.assertEqual(auto.apply(self.host.home, "v1.10.0", True, False)["result"], "deployed")
        self.assertEqual(self.host.state()["held"], {})

    def test_i7_a_withdrawal_bootstrap_saw_is_not_bypassed(self):
        seen = candidate(follows=False, held={NEW_DIGEST: ["bootstrap by hand"]})
        self.held_is_left_to_apply([seen, candidate(follows=False)])

    def test_i7_a_release_with_a_manual_line_is_bootstrapped_and_then_applied(self):
        self.held_is_left_to_apply([candidate(follows=False, manual=["bootstrap by hand"])])

    def test_i7_the_refusal_says_that_only_apply_approves(self):
        self.host.answers = [candidate(manual=["x"])]
        result = auto.run(Namespace(home=str(self.host.home), update_command="bootstrap", version="v1.10.0",
                                    digest=NEW_DIGEST), "op")
        # The `aira` on PATH may still be the release before the updater, which has no `apply`.
        launcher = auto.folder(self.host.home) / "current" / "aira"
        self.assertIn(f"{launcher} update apply v1.10.0 --home {self.host.home}", json.dumps(result))

    def test_bootstrap_over_a_local_build_then_the_first_automatic_update(self):
        self.host.core["ref"] = auto.IMAGE + ":sha-0123456"
        self.host.answers = [candidate(follows=False)]
        self.assertEqual(self.bootstrap()["result"], "deployed")
        self.assertIsNone(self.host.asked[0][1]["installed"]["version"])
        auto.on(self.host.home)
        self.host.asked.clear()
        self.host.answers = [candidate(tag="v1.11.0", version="1.11.0")]
        self.assertEqual(self.host.run()["result"], "deployed")
        self.assertEqual(self.host.asked[0][1]["installed"]["version"], "1.10.0")
        self.assertEqual(self.host.state()["verifier"]["version"], "v1.11.0")


class CommandTests(unittest.TestCase):
    def setUp(self):
        self.host = Host(self)

    def args(self, command, **more):
        return Namespace(home=str(self.host.home), update_command=command, **more)

    def test_bootstrap_enrols_paused_and_installs_through_the_unit(self):
        self.host.answers = [candidate(follows=False)]
        result = auto.run(self.args("bootstrap", version="v1.10.0", digest=NEW_DIGEST), "op")
        self.assertEqual(result["outcome"], "ok", result)
        state = self.host.state()
        unit = self.host.units / (auto.UNIT_PREFIX + state["installId"] + ".service")
        text = unit.read_text()
        current = auto.folder(self.host.home) / "current" / "aira"
        self.assertIn(f'"{current}" "--home" "{self.host.home}" "update" "run"', text)
        for line in ("KillMode=process", "Restart=on-abnormal", "TimeoutStartSec=90min", "Type=oneshot"):
            self.assertIn(line, text)
        self.assertIn("OnCalendar=*:0/15", unit.with_suffix(".timer").read_text())
        self.assertTrue((auto.folder(self.host.home) / "auto.off").exists())
        before = (text, unit.stat().st_mtime_ns)
        auto.run(self.args("on"), "op")
        self.assertFalse((auto.folder(self.host.home) / "auto.off").exists())
        self.assertEqual(unit.read_text(), before[0])
        # dev2 runs its GitHub runner under the repository's other runner's name.
        self.assertNotIn("aira-runner", json.dumps(self.host.systemctl))
        names = sorted(p.name for p in self.host.units.iterdir())
        self.assertEqual(names, [unit.name, unit.with_suffix(".timer").name])

    def test_bootstrap_requires_the_typed_digest_and_lingering(self):
        with self.assertRaises(CommandError):
            auto.bootstrap(self.host.home, "v1.10.0", OLD_DIGEST)
        self.host.lingering = False
        with self.assertRaisesRegex(CommandError, "lingering"):
            auto.bootstrap(self.host.home, "v1.10.0", NEW_DIGEST)
        with self.assertRaisesRegex(CommandError, "lingering"):
            auto.on(self.host.home)
        self.assertFalse(self.host.units.exists())

    def test_apply_needs_an_enrolled_install(self):
        with self.assertRaisesRegex(CommandError, "not_enrolled"):
            auto.apply(self.host.home, "v1.10.0", False, False)

    def test_an_attended_run_that_fails_outright_ends_with_its_reason_and_is_not_repeated(self):
        self.host.enrolled()

        def refused(digest, commit=None):
            raise auto.operational_error("image_pull_failed", "x", "update")

        with mock.patch.object(auto, "_checked_image", refused):
            with self.assertRaisesRegex(CommandError, "image_pull_failed"):
                auto.run_once(self.host.home)
            self.assertEqual(self.host.state()["last"]["reason"], "image_pull_failed")
            auto._request(self.host.home, "apply", "v1.10.0")
            with self.assertRaises(CommandError):
                auto.run_once(self.host.home)
        self.assertFalse((auto.folder(self.host.home) / "request.json").exists())
        self.assertIsNotNone(self.host.state()["last"]["requestId"])

    def test_status_shows_the_hold_the_attempt_and_the_next_command(self):
        self.host.answers = [candidate(manual=["x"])]
        self.host.run()
        report = auto.run(self.args("status"), "op")["updater"]
        self.assertEqual(report["installed"], "v1.9.0")
        self.assertEqual(report["next"], f"aira update apply v1.10.0 --home {self.host.home}")
        self.assertIsInstance(report["lastGoodCheck"], int)
        warnings = []
        auto.on_status(self.host.home, warnings)
        self.assertIn("manual", warnings[0])

    def test_the_next_command_names_its_installation_also_when_another_is_selected(self):
        # Without --home the command would change the installation that AIRA_HOME or the locator names.
        home = Path("/srv/aira one")
        for hold, words in (({"reason": "gap", "version": "v1.10.0"}, "apply v1.10.0 --accept-gap"),
                            ({"reason": "manual", "version": "v1.10.0"}, "apply v1.10.0"),
                            ({"reason": "rejected", "version": "v1.10.0", "gap": True}, "apply v1.10.0 --accept-gap"),
                            ({"reason": "other", "version": None}, "status")):
            with self.subTest(hold), mock.patch.object(auto, "_host_hold", return_value=hold):
                self.assertEqual(auto._next_command(home, {}), f"aira update {words} --home '/srv/aira one'")

    def test_human_output_prints_the_next_command_ready_to_copy(self):
        command = "aira update status --home " + shlex.quote("/srv/a'ira é")
        envelope = ok_envelope("update", "op")
        envelope["updater"] = {"installed": "v1.9.0", "next": command}
        with mock.patch("sys.stdout", new_callable=io.StringIO) as out:
            emit(envelope, False)
        self.assertIn(f"\nnext: {command}\n", out.getvalue())
        self.assertEqual(out.getvalue().count("--home"), 1)
        self.assertEqual(envelope["updater"]["next"], command)

    def test_advice_names_the_chosen_installation(self):
        home = "/srv/aira one"
        named = "--home '/srv/aira one'"
        for text, expected in (
                ("Run aira update, then retry.", f"Run aira update {named} then retry."),
                ("Run aira update status; the timer recovers it.",
                 f"Run aira update status {named} the timer recovers it."),
                ("Run aira setup to resume, or aira doctor to diagnose.",
                 f"Run aira setup {named} to resume, or aira doctor {named} to diagnose."),
                ("The timer is missing; run aira update notices on.",
                 f"The timer is missing; run aira update notices on {named}"),
                ("Turn that off with: aira update off --home /x", "Turn that off with: aira update off --home /x"),
                ("run aira update apply v1.10.0 --accept-gap --home /x",
                 "run aira update apply v1.10.0 --accept-gap --home /x"),
                ("Run aira update notices off from the folder it names, or inspect the unit files.",
                 "Run aira update notices off from the folder it names, or inspect the unit files."),
                ("x: the WhatsApp runtime was not moved; run aira whatsapp prepare --apply.",
                 f"x: the WhatsApp runtime was not moved; run aira whatsapp prepare --apply {named}"),
                ("Managed by CI; aira update changes nothing.", "Managed by CI; aira update changes nothing.")):
            with self.subTest(text):
                envelope = error_envelope("update", "op", CommandError("c", text, "update", text), warnings=[text])
                name_installation(envelope, home)
                self.assertEqual(envelope["error"]["recovery"], expected)
                self.assertEqual(envelope["error"]["message"], expected)
                self.assertEqual(envelope["warnings"], [expected])
                envelope["notices"] = {"apply": text}
                name_installation(envelope, home)
                self.assertEqual(envelope["notices"]["apply"], expected)
                name_installation(envelope, None)
                self.assertEqual(envelope["warnings"], [expected])

    def test_an_update_command_names_the_installation_in_its_advice(self):
        for argv, env in ((["--home", "/srv/other", "update", "on"], {}), (["update", "on"], {"AIRA_HOME": "/srv/other"})):
            refusal = CommandError("update_open", "An update is not settled.", "update", "Run aira update, then retry.")
            with self.subTest(argv), mock.patch.dict(os.environ, env), \
                    mock.patch.object(auto, "run", side_effect=refusal), \
                    mock.patch("sys.stdout", new_callable=io.StringIO) as out:
                main.main([*argv, "--json"])
            self.assertEqual(json.loads(out.getvalue())["error"]["recovery"],
                             "Run aira update --home /srv/other then retry.")

    def test_an_interrupted_setup_names_its_installation(self):
        with mock.patch.object(auto, "enrol", side_effect=KeyboardInterrupt):
            self.assertTrue(auto.after_setup(Path("/srv/other")).endswith("aira update on --home /srv/other"))
            self.assertTrue(auto.after_setup(launcher.fresh_home_default()).endswith("aira update on"))

    def test_a_complete_standalone_install_is_refused_only_what_belongs_to_a_host(self):
        install.write_manifest(self.host.home, install.Manifest(
            installId="0" * 32, mode="standalone", project="aira", imageId=OLD_IMAGE, sitePort=9890, corePort=9881,
            uid=os.geteuid(), gid=os.getegid(), stage="installed"))
        with self.assertRaisesRegex(CommandError, "no bootstrap"):
            auto.run(self.args("bootstrap", version="v1.10.0", digest=NEW_DIGEST), "op")
        with self.assertRaisesRegex(CommandError, "no --accept-photo-loss"):
            auto.run(self.args("apply", version="v1.10.0", accept_gap=False, accept_photo_loss=True), "op")
        self.assertEqual(auto.run(self.args("status"), "op")["outcome"], "ok")

    def test_systemd_calls_reach_the_user_manager(self):
        with mock.patch.dict(os.environ, {"DBUS_SESSION_BUS_ADDRESS": "unix:path=/x", "AIRA_DATA_DIR": "/x"}):
            env = auto._env()
        self.assertEqual(env["XDG_RUNTIME_DIR"], f"/run/user/{os.getuid()}")
        self.assertNotIn("DBUS_SESSION_BUS_ADDRESS", env)
        self.assertNotIn("AIRA_DATA_DIR", env)


@unittest.skipUnless(shutil.which("node"), "node is not installed")
class LockHandOverTests(unittest.TestCase):
    """The installer holds the run's lock after the updater died; what the installer starts does not."""

    def test_the_installer_holds_the_lock_and_its_children_do_not(self):
        home = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(shutil.rmtree, home, True)
        tree = home / "tree"
        (tree / "scripts" / "updater").mkdir(parents=True)
        shutil.copy(ROOT / "scripts" / "updater" / "limit.py", tree / "scripts" / "updater" / "limit.py")
        worker = tree / "worker.mjs"
        worker.write_text(
            "import { spawn } from 'node:child_process'\nimport { writeFileSync, existsSync } from 'node:fs'\n"
            "const home = process.argv.at(-1)\n"
            "const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' }); child.unref()\n"
            "writeFileSync(home + '/child', String(child.pid))\n"
            "const wait = () => existsSync(home + '/go') ? process.exit(0) : setTimeout(wait, 50); wait()\n")
        lock = auto._Lock(home)
        lock.acquire()
        probe = os.open(lock.path, os.O_RDWR)
        self.addCleanup(os.close, probe)

        def held():
            try:
                fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return True
            fcntl.flock(probe, fcntl.LOCK_UN)
            return False

        command = ["python3", "-I", "-S", str(tree / "scripts" / "updater" / "limit.py"), "30", shutil.which("node"),
                   str(worker), str(home)]
        import subprocess
        process = subprocess.Popen(command, pass_fds=(lock.fd,), start_new_session=True)
        self.addCleanup(process.wait)
        deadline = time.monotonic() + 10
        while not (home / "child").exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        child = int((home / "child").read_text())
        self.addCleanup(os.kill, child, 9)
        lock.release()  # The updater is gone.
        self.assertTrue(held())
        (home / "go").touch()
        process.wait(timeout=10)
        os.kill(child, 0)  # The child lives on, without the lock.
        self.assertFalse(held())


class LostResultTests(unittest.TestCase):
    def test_i4_a_finish_whose_result_line_is_lost_is_read_from_the_outcome(self):
        host = Host(self).enrolled()
        state = host.state()
        state["finish"] = {"version": "v1.10.0", "digest": NEW_DIGEST, "imageId": NEW_IMAGE, "tries": 2,
                           "requestId": None, "afterwards": [], "leaving": None}
        auto.save(host.home, state)
        host.core["imageId"] = NEW_IMAGE

        def killed_after_its_outcome(home, tree, args, lock_fd):
            auto._write(home / "deploy-outcome.json",
                        {"schemaVersion": 1, "to": "v1.10.0", "imageId": NEW_IMAGE, "action": "deployed"})
            return None

        with mock.patch.object(auto, "_install", killed_after_its_outcome):
            self.assertEqual(host.run()["result"], "deployed")
        self.assertIsNone(host.state()["finish"])


class RejectedQuestionTests(unittest.TestCase):
    def test_i16_a_host_question_stays_as_released(self):
        host = Host(self).enrolled()
        state = host.state()
        state["rejected"] = {"v1.10.0": "rolled_back"}
        auto.save(host.home, state)
        host.run()
        self.assertNotIn("rejected", host.asked[0][1])


class LockedFinishTests(unittest.TestCase):
    def test_a_locked_finish_costs_no_try(self):
        """With the installer of a standalone installation, whose own report the run reads."""
        from cli import update
        host = Host(self).enrolled()
        install.write_manifest(host.home, install.Manifest(
            installId="5" * 32, mode="standalone", project="aira", imageId=NEW_IMAGE, sitePort=9890, corePort=9881,
            uid=os.geteuid(), gid=os.getegid(), stage="installed"))
        state = host.state()
        state["finish"] = {"version": "v1.10.0", "digest": NEW_DIGEST, "imageId": NEW_IMAGE, "tries": 1,
                           "requestId": None, "afterwards": [], "leaving": None}
        auto.save(host.home, state)
        host.core["imageId"] = NEW_IMAGE

        def installer(home, tree, args, lock_fd):
            options = Namespace(finish=True, settle=False, release=None, image_id=None, from_image=None)
            return update.run_installer(options, home, "6" * 32)

        with mock.patch.object(auto, "_install", installer), install.DeployLock(host.home), \
                mock.patch.object(install.DeployLock.acquire, "__defaults__", (0,)), \
                mock.patch.object(auto._Lock, "acquire", lambda self, timeout_s=0: None):
            last = auto.run_once(host.home)
        self.assertEqual((last["reason"], host.state()["finish"]["tries"]), ("locked", 1))


if __name__ == "__main__":
    unittest.main()
