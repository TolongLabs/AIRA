"""`aira update install`, the installer that the updater runs, over the synthetic Docker boundary of test_update."""

import json
import unittest
import uuid
from types import SimpleNamespace
from unittest.mock import patch

import test_update
from test_update import private
from deploy.cli import compose, install, update, whatsapp
from deploy.cli.result import conflict_error, operational_error


class Installer(unittest.TestCase):
    OLD, NEW = test_update.UpdateTests.OLD, test_update.UpdateTests.NEW
    run_update = test_update.UpdateTests.run_update

    def setUp(self):
        test_update.UpdateTests.setUp(self)
        self.pins = {}
        self.seen = []
        self.started = []
        self.listed = None
        self.record = self.home / "release.json"
        test_update.private(self.record, '{"tag": "v1.12.0", "version": "1.12.0"}')
        for obj, name, kw in [
            (update, "_docker_image_id", {"side_effect": self.pins.get}),
            (update, "_ensure_pin", {"side_effect": self.ensure}),
            (compose, "compose_stop", {"side_effect": self.stopping}),
            (compose, "compose_up", {"side_effect": self.up}),
            (compose, "compose_start", {"side_effect": lambda *_a: self.started.append(self.active)}),
            (compose, "projects", {"side_effect": lambda *_a: [
                {"Name": self.manifest.project, "ConfigFiles": self.listed or str(self.home / "compose.yml")}]}),
        ]:
            self.stack.enter_context(patch.object(obj, name, **kw))

    def ensure(self, image, pin, absent=None):
        if pin not in self.pins and absent:
            absent()
        self.pins.setdefault(pin, image)

    def up(self, home, _project):
        tag = compose.parse_env_file(home / ".env")["AIRA_VERSION"]
        self.active = self.OLD if tag.startswith("prev-") else self.NEW

    def stopping(self, *_):
        self.seen.append(("stop", self.outcome()))
        self.trace.append(("stop", None))

    def outcome(self):
        try:
            return json.loads((self.home / "deploy-outcome.json").read_text())
        except FileNotFoundError:
            return None

    def run_installer(self, **more):
        options = {"release": str(self.record), "image_id": self.NEW, "from_image": self.OLD, "finish": False,
                   "settle": False, "repo_root": None, "image": None, **more}
        return update.run_installer(SimpleNamespace(**options), self.home, uuid.uuid4().hex)


class InstallTests(Installer):
    def test_installs_the_given_image_without_a_pull_and_records_what_it_made(self):
        result = self.run_installer()
        self.assertEqual(result, {"action": "deployed", "reason": None})
        self.assertNotIn(("pull", None), self.trace)
        self.assertEqual(install.read_manifest(self.home).release, "v1.12.0")
        outcome = self.outcome()
        self.assertEqual((outcome["action"], sorted(outcome["made"]["pins"])), ("deployed", sorted(self.pins)))
        self.assertTrue((self.home / "data/deploy-recovery" / outcome["made"]["backupId"]).is_dir())
        # Recorded before the core stops, so that a kill from here on is never read as one before it.
        self.assertEqual(self.seen[0][1]["action"], "interrupted")

    def test_a_pin_that_already_existed_is_not_recorded(self):
        prev = update._pin_ref(self.manifest.installId, self.OLD, "prev")
        self.pins[prev] = self.OLD
        self.run_installer()
        self.assertEqual(self.outcome()["made"]["pins"],
                         [update._pin_ref(self.manifest.installId, self.NEW, "next")])

    def test_another_image_running_defers_with_the_service_untouched(self):
        self.assertEqual(self.run_installer(from_image=self.NEW),
                         {"action": "deferred", "reason": "image_changed"})
        self.assertEqual(self.trace, [])

    def test_too_little_space_defers_before_the_stop(self):
        with patch.object(update.shutil, "disk_usage", return_value=SimpleNamespace(free=install.MIN_DISK_BYTES)):
            self.assertEqual(self.run_installer(), {"action": "deferred", "reason": "low_disk"})
        self.assertNotIn(("stop", None), self.trace)
        self.assertFalse((self.home / "update.json").exists())

    def test_busy_turns_defer(self):
        with patch.object(update, "_wait_for_idle", return_value=False):
            self.assertEqual(self.run_installer(), {"action": "deferred", "reason": "turns_busy"})

    def test_a_taken_deploy_lock_is_failed_and_locked(self):
        with install.DeployLock(self.home), patch.object(install, "LOCK_WAIT_TIMEOUT_S", 0), \
                patch.object(install.DeployLock.acquire, "__defaults__", (0,)):
            self.assertEqual(self.run_installer(), {"action": "failed", "reason": "locked"})
        self.assertEqual(self.outcome()["reason"], "locked")

    def test_a_failure_after_the_switch_is_rolled_back_and_recorded_before_the_journal_goes(self):
        self.probe_ok = False
        removed = []
        with patch.object(update, "_remove_journal", side_effect=lambda home: removed.append(self.outcome()["action"])):
            result = self.run_installer()
        self.assertEqual((result["action"], removed), ("rolled_back", ["rolled_back"]))
        self.assertEqual(self.active, self.OLD)

    def test_a_failed_backup_is_failed_not_rolled_back(self):
        from deploy.cli import backup
        with patch.object(backup, "create_backup", side_effect=operational_error("backup_failed", "Full.", "backup")):
            self.assertEqual(self.run_installer(), {"action": "failed", "reason": "backup_failed"})
        self.assertEqual(self.active, self.OLD)

    def test_a_lost_rollback_keeps_the_journal(self):
        self.probe_ok = False
        with patch.object(compose, "compose_up", side_effect=compose.RunError("failed")):
            self.assertEqual(self.run_installer()["action"], "rollback_failed")
        self.assertTrue((self.home / "update.json").exists())

    def test_a_runtime_that_did_not_move_is_committed(self):
        test_update.private(self.home / "data/x", "x")
        with patch.object(whatsapp, "to_move", side_effect=OSError("fixture")):
            self.assertEqual(self.run_installer()["action"], "committed")
        self.assertEqual(self.outcome()["action"], "committed")


class FinishTests(Installer):
    def kill(self, at):
        """Run up to `at`, and die there: nothing after it happens, no recovery included."""
        class Killed(BaseException):
            pass

        def die(*_args, **_kwargs):
            raise Killed

        target = {"while_waiting": (update, "_wait_for_idle"), "at_stop": (compose, "compose_stop"),
                  "before_start": (compose, "compose_up"), "after_commit": (update, "_move_whatsapp_runtime")}[at]
        with patch.object(*target, side_effect=die), self.assertRaises(Killed):
            self.run_installer()

    def finish(self, **more):
        return self.run_installer(release=None, image_id=None, from_image=None, finish=True, **more)

    def test_a_kill_before_the_stop_leaves_the_updaters_marker(self):
        test_update.private(self.home / "deploy-outcome.json", '{"action": "failed", "reason": "interrupted"}')
        self.kill("while_waiting")
        self.assertEqual(self.finish(), {"action": "recovered", "reason": None})
        self.assertEqual((self.active, self.outcome()["action"]), (self.OLD, "failed"))
        self.assertEqual(self.trace, [])

    def test_a_kill_before_the_stop_has_already_recorded_what_was_made(self):
        # Else nothing would ever delete these pins, and their images would stay for good.
        self.kill("while_waiting")
        outcome = self.outcome()
        self.assertEqual((outcome["action"], outcome["reason"]), ("failed", "interrupted"))
        self.assertEqual(sorted(outcome["made"]["pins"]), sorted(self.pins))

    def test_a_kill_from_the_stop_on_restores_the_old_version_and_pulls_nothing(self):
        for at in ("at_stop", "before_start"):
            with self.subTest(at=at):
                self.kill(at)
                self.assertEqual(self.finish(), {"action": "recovered", "reason": None})
                self.assertEqual((self.active, self.outcome()["action"]), (self.OLD, "interrupted"))
                self.assertFalse((self.home / "update.json").exists())
                self.assertNotIn(("pull", None), self.trace)

    def test_a_kill_after_the_commit_is_completed(self):
        self.kill("after_commit")
        self.assertEqual(self.outcome()["action"], "committed")
        made = self.outcome()["made"]
        self.assertEqual(self.finish(), {"action": "deployed", "reason": None})
        self.assertEqual(self.outcome()["made"], made)
        self.assertEqual(self.active, self.NEW)

    def test_settle_moves_no_runtime(self):
        self.kill("after_commit")
        with patch.object(update, "_move_whatsapp_runtime", side_effect=AssertionError("moved")):
            self.assertEqual(self.finish(settle=True), {"action": "committed", "reason": None})


class FinishFailureTests(Installer):
    """`--finish` says what stopped it. `invalid_release` is only for a release that cannot be read."""

    def finish(self):
        return self.run_installer(release=None, image_id=None, from_image=None, finish=True)

    def interrupted(self):
        class Killed(BaseException):
            pass

        with patch.object(compose, "compose_up", side_effect=Killed), self.assertRaises(Killed):
            self.run_installer()

    def test_a_taken_deploy_lock_is_locked(self):
        with install.DeployLock(self.home), patch.object(install.DeployLock.acquire, "__defaults__", (0,)):
            self.assertEqual(self.finish(), {"action": "failed", "reason": "locked"})

    def test_a_journal_of_another_installation_is_a_failed_rollback(self):
        self.interrupted()
        journal = json.loads((self.home / "update.json").read_text())
        test_update.private(self.home / "update.json", json.dumps({**journal, "project": "another"}))
        self.assertEqual(self.finish(), {"action": "rollback_failed", "reason": "rollback_failed"})

    def test_active_web_photos_are_named(self):
        self.interrupted()
        test_update.private(self.home / "data/standalone/hermes-photo.json", '{"schemaVersion": 3}')
        self.assertEqual(self.finish(), {"action": "failed", "reason": "capability_revocation_required"})

    def test_a_docker_that_does_not_answer_is_named(self):
        self.interrupted()
        with patch.object(compose, "container_image_id", side_effect=compose.RunError("timeout")):
            self.assertEqual(self.finish(), {"action": "failed", "reason": "docker_unreachable"})

    def test_an_unreadable_manifest_or_journal_is_named(self):
        for name in ("install.json", "update.json"):
            with self.subTest(name=name):
                kept = (self.home / name).read_text() if (self.home / name).exists() else None
                test_update.private(self.home / name, "{")
                self.assertEqual(self.finish(), {"action": "failed", "reason": "config_invalid"})
                if kept is None:
                    (self.home / name).unlink()
                else:
                    test_update.private(self.home / name, kept)

    def test_only_an_unreadable_record_or_a_missing_option_is_an_invalid_release(self):
        for missing in ({"release": str(self.home / "none.json")}, {"release": None}, {"image_id": None},
                        {"from_image": None}):
            with self.subTest(missing=missing):
                self.assertEqual(self.run_installer(**missing), {"action": "failed", "reason": "invalid_release"})
        self.assertEqual(self.trace, [])


class RecoveryProofTests(Installer):
    """What recovery proves before it changes anything (docs/trd/deployment.md#standalone-installer)."""

    def killed(self, owner, name):
        class Killed(BaseException):
            pass

        with patch.object(owner, name, side_effect=Killed), self.assertRaises(Killed):
            self.run_installer()

    def finish(self):
        return self.run_installer(release=None, image_id=None, from_image=None, finish=True)

    def env_version(self):
        return compose.parse_env_file(self.home / ".env")["AIRA_VERSION"]

    def two_containers(self, workdir=None, images=None):
        """A replacement that was cut short: Compose made the new container and did not remove the old one."""
        self.containers = {}
        self.killed(compose, "compose_up")
        images = images or (self.OLD, self.NEW)
        self.containers = {"a" * 12: (images[0], str(self.home)), "b" * 12: (images[1], workdir or str(self.home))}
        self.removed = []

        def run(argv, timeout_s=30, env=None):
            if argv[:3] == ["docker", "ps", "-a"]:
                return 0, "\n".join(self.containers), ""
            if argv[:2] == ["docker", "inspect"]:
                image, home = self.containers[argv[-1]]
                return 0, json.dumps(image) + "\n" + json.dumps(home), ""
            if argv[:3] == ["docker", "rm", "-f"]:
                self.removed.append(argv[-1])
                del self.containers[argv[-1]]
                return 0, "", ""
            raise AssertionError(argv)

        def one_image(*_args):
            if len(self.containers) > 1:
                raise conflict_error("install_ambiguous", "Expected one AIRA container.", stage="discover")
            return self.active

        self.stack.enter_context(patch.object(compose, "run", side_effect=run))
        self.stack.enter_context(patch.object(compose, "container_image_id", side_effect=one_image))

    def test_b1_two_containers_of_a_cut_replacement_are_reconciled_and_restored(self):
        self.two_containers()
        self.assertEqual(self.finish(), {"action": "recovered", "reason": None})
        self.assertEqual(self.removed, ["b" * 12])
        self.assertFalse((self.home / "update.json").exists())
        self.assertEqual(self.active, self.OLD)

    def test_b1_a_container_that_is_not_provably_ours_is_never_removed(self):
        for name, more in (("another folder", {"workdir": "/elsewhere"}),
                           ("another image", {"images": (self.OLD, "sha256:" + "9" * 64)})):
            with self.subTest(name=name):
                self.two_containers(**more)
                self.assertEqual(self.finish()["action"], "rollback_failed")
                self.assertEqual(self.removed, [])
                self.assertTrue((self.home / "update.json").exists())
                (self.home / "update.json").unlink()
                self.active = self.OLD
                private(self.home / ".env", "AIRA_IMAGE='fixture'\nAIRA_VERSION='old'\n")

    def test_b1_nothing_goes_when_the_way_back_cannot_be_proved(self):
        prev = update._pin_ref(self.manifest.installId, self.OLD, "prev")
        for name, images, pin in (("the previous pin moved", (self.OLD, self.NEW), "sha256:" + "9" * 64),
                                  ("two of the previous image", (self.OLD, self.OLD), self.OLD),
                                  ("two of the candidate", (self.NEW, self.NEW), self.OLD)):
            with self.subTest(name=name):
                self.pins.clear()
                self.two_containers(images=images)
                self.pins[prev] = pin
                self.assertEqual(self.finish()["action"], "rollback_failed")
                self.assertEqual(self.removed, [])
                self.assertTrue((self.home / "update.json").exists())
                (self.home / "update.json").unlink()
                self.active = self.OLD
                private(self.home / ".env", "AIRA_IMAGE='fixture'\nAIRA_VERSION='old'\n")

    def test_b3_a_reassigned_previous_pin_starts_nothing(self):
        self.killed(compose, "compose_stop")
        self.pins[update._pin_ref(self.manifest.installId, self.OLD, "prev")] = "sha256:" + "9" * 64
        with patch.object(compose, "compose_up", side_effect=AssertionError("started")), \
                patch.object(compose, "compose_start", side_effect=AssertionError("started")):
            self.assertEqual(self.finish()["action"], "rollback_failed")
        self.assertTrue((self.home / "update.json").exists())

    def test_b3_a_candidate_pin_reassigned_during_the_backup_is_never_started(self):
        from deploy.cli import backup
        real = backup.create_backup
        candidate = update._pin_ref(self.manifest.installId, self.NEW, "next")

        def reassigning(data, op):
            self.pins[candidate] = "sha256:" + "9" * 64
            return real(data, op)

        started = []
        with patch.object(backup, "create_backup", side_effect=reassigning), \
                patch.object(compose, "compose_up", side_effect=lambda home, project: (
                    started.append(compose.parse_env_file(home / ".env")["AIRA_VERSION"]), self.up(home, project))):
            self.assertEqual(self.run_installer()["action"], "failed")
        # The candidate never started: the stopped previous container did, as nothing was switched.
        self.assertEqual((started, self.started), ([], [self.OLD]))

    def test_b4_a_project_that_runs_another_file_is_not_touched(self):
        self.killed(compose, "compose_stop")
        self.listed = "/elsewhere/compose.yml"
        before = (self.home / ".env").read_bytes()
        with patch.object(compose, "compose_up", side_effect=AssertionError("started")), \
                patch.object(compose, "compose_start", side_effect=AssertionError("started")):
            self.assertEqual(self.finish()["action"], "rollback_failed")
        self.assertEqual((self.home / ".env").read_bytes(), before)
        self.assertTrue((self.home / "update.json").exists())

    def test_b5_active_photos_with_nothing_switched_restart_the_old_container(self):
        self.killed(compose, "compose_stop")
        test_update.private(self.home / "data/standalone/hermes-photo.json", '{"schemaVersion": 3}')
        self.assertEqual(self.finish(), {"action": "recovered", "reason": None})
        self.assertEqual(self.started, [self.OLD])
        self.assertFalse((self.home / "update.json").exists())

    def test_b5_photos_that_appear_before_the_switch_defer(self):
        def stop(*_args):
            test_update.private(self.home / "data/standalone/hermes-photo.json", '{"schemaVersion": 3}')

        with patch.object(compose, "compose_stop", side_effect=stop):
            self.assertEqual(self.run_installer(), {"action": "deferred", "reason": "capability_revocation_required"})
        self.assertEqual(self.started, [self.OLD])

    def test_i1_a_candidate_that_env_no_longer_names_is_not_completed(self):
        self.killed(update, "_remove_journal")
        previous = update._pin_ref(self.manifest.installId, self.OLD, "prev")
        update._rewrite_env_image(self.home, *compose.split_image_ref(previous))
        self.assertEqual(self.finish()["action"], "recovered")
        self.assertEqual((self.active, install.read_manifest(self.home).imageId), (self.OLD, self.OLD))

    def test_i1_a_completed_commit_is_recorded_before_the_journal_goes(self):
        real, writes = update._write_outcome, []

        class Killed(BaseException):
            pass

        def die_at_the_commit(home, action, *rest):
            if action == "committed":
                raise Killed
            real(home, action, *rest)

        with patch.object(update, "_write_outcome", side_effect=die_at_the_commit), self.assertRaises(Killed):
            self.run_installer()
        with patch.object(update, "_remove_journal",
                          side_effect=lambda home: writes.append(self.outcome()["action"])):
            self.finish()
        self.assertEqual(writes, ["committed"])

    def test_i5_the_space_is_checked_before_the_last_wait_for_idle_turns(self):
        order = []
        with patch.object(update, "_require_space", side_effect=lambda *_a: order.append("space")), \
                patch.object(update, "_wait_for_idle", side_effect=lambda *_a: order.append("idle") or True):
            self.run_installer()
        self.assertEqual(order, ["space", "idle"])

    def test_i5_a_selection_that_cannot_be_written_is_not_a_switch(self):
        real, calls = update._rewrite_env_image, []

        def fails_first(home, repo, tag):
            calls.append(tag)
            if len(calls) == 1:
                raise OSError("full")
            real(home, repo, tag)

        with patch.object(update, "_rewrite_env_image", side_effect=fails_first):
            self.assertEqual(self.run_installer()["action"], "failed")


if __name__ == "__main__":
    unittest.main()
