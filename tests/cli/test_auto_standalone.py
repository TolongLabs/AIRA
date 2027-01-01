"""The updater of a standalone installation (docs/trd/deployment.md#standalone-automatic-updates), with the fakes of
the host-managed tests. The installer's own transaction is tested in test_update_install."""

from __future__ import annotations

import contextlib
import json
import os
import shutil
import sys
import unittest
from argparse import Namespace
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

from test_auto import NEW_DIGEST, NEW_IMAGE, OLD_DIGEST, OLD_IMAGE, REAL_INSTALL, Host, candidate  # noqa: E402

from cli import auto, install  # noqa: E402
from cli.result import CommandError  # noqa: E402


ENV = "AIRA_IMAGE='ghcr.io/tolonglabs/aira'\nAIRA_VERSION='stable'\n"
REAL_DOCKER = auto._docker  # Every fixture replaces it.


class Standalone(Host):
    """A complete standalone installation whose `.env` names a channel, as setup leaves it."""

    def __init__(self, test):
        super().__init__(test)
        first = auto._current(self.home)
        (first / auto.MARK).write_text(str(first))  # Every real tree carries it.
        install.write_manifest(self.home, install.Manifest(
            installId="5" * 32, project="aira-fixture", imageId=OLD_IMAGE, sitePort=9890, corePort=9881,
            uid=os.geteuid(), gid=os.getegid(), stage="installed"))
        install.ensure_private_dir(self.home / "data")
        install.atomic_write_text(self.home / ".env", ENV)
        self.core["ref"] = auto.IMAGE + ":stable"
        self.labels = {auto.HOST_LABEL, auto.STANDALONE_LABEL}
        self.digests = [f"{auto.IMAGE}@{OLD_DIGEST}"]
        self.manager = True
        self.plan = [("deployed", None, NEW_IMAGE, False)]

    def _docker(self, args, timeout_s=30):
        if "/app/host/package.json" in args:
            self.docker.append(args)
            return 0, json.dumps({"version": "1.9.0" if OLD_IMAGE in args else "1.10.0"})
        if args[:2] == ["image", "inspect"] and "{{index .Config.Labels" in args[3]:
            self.docker.append(args)
            return 0, "1" if any(f'"{label}"' in args[3] for label in self.labels) else "<no value>"
        if args[:2] == ["image", "inspect"] and args[-1].startswith("aira-standalone-"):
            self.docker.append(args)
            return 0, "sha256:" + "7" * 64
        if "{{json .RepoDigests}}" in args:
            return 0, json.dumps(self.digests)
        return super()._docker(args, timeout_s)

    def _systemctl(self, *args):
        if args == ("show-environment",) and not self.manager:
            return False, ""
        return super()._systemctl(*args)

    def _install(self, home, tree, args, lock_fd):
        """`action` None is an installer that was killed: it leaves whatever the updater recorded before it."""
        self.installs.append((tree.name, args))
        action, reason, image, journal = self.plan.pop(0) if len(self.plan) > 1 else self.plan[0]
        if action:
            auto._write(home / "deploy-outcome.json", {"action": action, "reason": reason})
        if image:
            self.core["imageId"] = image
        if journal:
            (home / "update.json").write_text("{}")
        else:
            (home / "update.json").unlink(missing_ok=True)
        return {"action": action, "reason": reason} if action else None


def args(host, command, **more):
    return Namespace(home=str(host.home), update_command=command, **more)


class RunTests(unittest.TestCase):
    def setUp(self):
        self.host = Standalone(self).enrolled()

    def test_installs_the_next_release_and_reads_the_version_from_the_image(self):
        self.assertEqual(self.host.run()["result"], "deployed")
        self.assertEqual(self.host.asked[0][1]["installed"], {"version": "1.9.0", "digests": [OLD_DIGEST]})
        self.assertEqual(self.host.installs[0][1][2:], [
            "--image-id", NEW_IMAGE, "--from", OLD_IMAGE, "--record-url", "http://releases.invalid/record"])
        self.assertEqual(auto.status(self.host.home)["installed"], "v1.10.0")

    def test_a_release_without_the_standalone_installer_holds(self):
        self.host.labels = {auto.HOST_LABEL}
        self.assertEqual(self.host.run()["reason"], "label")
        self.assertEqual(self.host.installs, [])

    def test_active_web_photos_hold_before_any_pull(self):
        install.ensure_private_dir(self.host.home / "data" / "standalone")
        install.atomic_write_text(self.host.home / "data" / "standalone" / "hermes-photo.json", '{"schemaVersion": 3}')
        with mock.patch.object(auto, "_checked_image", side_effect=AssertionError("pulled")):
            last = self.host.run()
        self.assertEqual((last["result"], last["reason"]), ("hold", "web_photos_active"))

    def test_the_installer_is_the_releases_own_cli(self):
        tree = auto.folder(self.host.home) / "trees" / "t"
        commands = []

        def popen(command, **_):
            commands.append(command)
            raise OSError("fixture")

        with mock.patch.object(auto.subprocess, "Popen", popen):
            self.assertIsNone(REAL_INSTALL(self.host.home, tree, ["--finish"], 0))
        self.assertEqual(commands[0][5:], [sys.executable, "-I", "-B", str(tree / "aira"), "update", "install",
                                           "--finish", "--install", str(self.host.home)])

    def test_a_kill_before_the_stop_costs_a_try_not_the_release(self):
        self.host.plan = [(None, None, None, False)]
        for tried in range(1, auto.TRIES + 1):
            self.assertEqual((self.host.run()["result"], self.host.state()["tries"]["v1.10.0"]), ("failed", tried))
        self.assertEqual(self.host.state()["rejected"], {"v1.10.0": "interrupted"})
        self.assertEqual(self.host.run()["reason"], "rejected")
        self.assertEqual(len(self.host.installs), auto.TRIES)

    def test_a_kill_from_the_stop_on_rejects_at_once(self):
        # The installer records `interrupted` just before the stop; recovery from its journal restores the old version.
        self.host.plan = [("interrupted", None, None, True), (None, None, None, False)]
        self.assertEqual(self.host.run()["reason"], "journal_open")
        self.assertEqual(self.host.run()["result"], "interrupted")
        self.assertEqual(self.host.installs[1][1], ["--finish"])
        self.assertEqual(self.host.state()["rejected"], {"v1.10.0": "interrupted"})

    def test_a_commit_whose_runtime_did_not_move_is_finished_later(self):
        self.host.plan = [("committed", None, NEW_IMAGE, False), ("deployed", None, None, False)]
        self.assertEqual(self.host.run()["reason"], "host_work_incomplete")
        self.assertEqual(self.host.run()["result"], "deployed")
        self.assertEqual(self.host.installs[1][1], ["--finish"])


class EnrolmentTests(unittest.TestCase):
    def setUp(self):
        self.host = Standalone(self)
        auto.folder(self.host.home).joinpath("current").unlink()
        auto.folder(self.host.home).joinpath("auto.json").unlink()

    def refused(self, code):
        with self.assertRaises(CommandError) as raised:
            auto.on(self.host.home)
        self.assertEqual(raised.exception.code, code)
        self.assertFalse(self.host.units.exists())

    def test_on_enrols_the_running_image(self):
        auto.run(args(self.host, "on"), "op")
        state = self.host.state()
        self.assertEqual(state["verifier"], {"imageId": OLD_IMAGE, "digest": OLD_DIGEST, "version": "v1.9.0"})
        self.assertEqual((auto._current(self.host.home) / ".image").read_text(), OLD_IMAGE)
        self.assertTrue((self.host.units / (auto._unit(state) + ".timer")).is_file())
        self.assertIn(("enable", "--now", auto._unit(state) + ".timer"), self.host.systemctl)
        self.assertFalse((auto.folder(self.host.home) / "auto.off").exists())

    def test_on_refuses_without_what_a_timer_needs(self):
        for name, value, code in (("lingering", False, "lingering_required"),
                                  ("manager", False, "user_manager_unavailable"),
                                  ("labels", {auto.HOST_LABEL}, "label"),
                                  ("digests", [], "registry_digest_missing")):
            with self.subTest(code=code):
                before = getattr(self.host, name)
                setattr(self.host, name, value)
                self.refused(code)
                setattr(self.host, name, before)

    def test_standalone_has_no_bootstrap_and_no_photo_loss(self):
        with self.assertRaisesRegex(CommandError, "update on"):
            auto.run(args(self.host, "bootstrap", version="v1.10.0", digest=OLD_DIGEST), "op")
        with self.assertRaises(CommandError):
            auto.run(args(self.host, "apply", version="v1.10.0", accept_gap=False, accept_photo_loss=True), "op")

    def test_a_ci_managed_installation_is_refused(self):
        manifest = install.read_manifest(self.host.home)
        manifest.management = "ci"
        install.write_manifest(self.host.home, manifest)
        with self.assertRaises(CommandError) as raised:
            auto.run(args(self.host, "on"), "op")
        self.assertEqual(raised.exception.code, "ci_managed")


class OlderLauncherTests(unittest.TestCase):
    def setUp(self):
        self.host = Standalone(self).enrolled()
        state = self.host.state()
        state["schemaVersion"] = auto.SCHEMA + 1
        auto._write(auto.folder(self.host.home) / "auto.json", state)
        self.current = str(auto.folder(self.host.home) / "current" / "aira")

    def test_every_updater_subcommand_names_the_current_launcher(self):
        for command, more in (("run", {}), ("status", {}), ("on", {}), ("off", {}),
                              ("apply", {"version": "v1.10.0", "accept_gap": False, "accept_photo_loss": False})):
            with self.subTest(command=command), self.assertRaises(CommandError) as raised:
                auto.run(args(self.host, command, **more), "op")
            self.assertEqual(raised.exception.code, "updater_newer")
            self.assertIn(self.current, raised.exception.message)
        self.assertFalse((auto.folder(self.host.home) / "auto.off").exists())

    def test_status_of_the_installation_says_it_too(self):
        warnings = []
        auto.on_status(self.host.home, warnings)
        self.assertIn(self.current, warnings[0])


class PruneTests(unittest.TestCase):
    def setUp(self):
        self.host = Standalone(self).enrolled()
        self.host.removed, self.host.refuse, self.host.unknown, self.host.gone = [], set(), set(), set()
        docker = self.host._docker

        def fake(command, timeout_s=30):
            if command[:2] == ["image", "rm"]:
                self.host.removed.append(command[2])
                return (1 if command[2] in self.host.refuse else 0), ""
            if command[:2] == ["image", "inspect"] and command[-1].startswith("aira-standalone-"):
                if command[-1] in self.host.unknown:
                    return -1, ""
                return (1, "") if command[-1] in self.host.gone else (0, "sha256:" + "7" * 64)
            return docker(command, timeout_s)

        patcher = mock.patch.object(auto, "_docker", fake)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.backups = self.host.home / "data" / "deploy-recovery"

    def made(self, number, committed=True):
        """A record of an earlier installer, with its backup on disk."""
        record = {"backupId": str(number) * 32, "pins": [f"aira-standalone-555:next-{number}"],
                  "committed": committed}
        (self.backups / record["backupId"]).mkdir(parents=True)
        return record

    def seed(self, *records):
        state = self.host.state()
        state["made"] = list(records)
        auto.save(self.host.home, state)

    def installs(self, action="deployed", image=NEW_IMAGE, published=True):
        """One run whose installer reports what it made."""
        if published:
            self.made(9)
        real = self.host._install

        def install_(home, tree, args, lock_fd):
            result = real(home, tree, args, lock_fd)
            auto._write(home / "deploy-outcome.json", {"action": action, "reason": None, "made": {
                "backupId": "9" * 32, "pins": ["aira-standalone-555:next-9"]}})
            return result

        self.host.plan = [(action, None, image, False)]
        with mock.patch.object(auto, "_install", install_):
            return self.host.run()["result"]

    def kept(self):
        return sorted(path.name[0] for path in self.backups.iterdir())

    def test_keeps_the_last_two_committed_updates_and_nothing_it_did_not_record(self):
        self.seed(self.made(1), self.made(2, committed=False), self.made(3))
        (self.backups / ("7" * 32)).mkdir()  # A manual update's.
        self.assertEqual(self.installs(), "deployed")
        self.assertEqual(self.kept(), ["3", "7", "9"])
        self.assertEqual(self.host.removed, ["aira-standalone-555:next-1", "aira-standalone-555:next-2"])
        self.assertEqual([r["backupId"][0] for r in self.host.state()["made"]], ["3", "9"])

    def test_never_removes_the_pin_that_env_names(self):
        install.atomic_write_text(self.host.home / ".env",
                                  "AIRA_IMAGE='aira-standalone-555'\nAIRA_VERSION='next-1'\n")
        self.seed(self.made(1), self.made(3))
        self.installs()
        self.assertEqual(self.host.removed, [])
        self.assertEqual(self.kept(), ["3", "9"])

    def test_a_kept_update_owns_the_pin_it_uses_even_when_a_failed_attempt_made_it(self):
        used = auto.update._pin_ref("5" * 32, OLD_IMAGE, "prev")
        self.seed(self.made(1), {**self.made(2, committed=False), "pins": [used]})
        self.installs()
        self.assertNotIn(used, self.host.removed)
        self.assertIn(used, self.host.state()["made"][-1]["pins"])

    def test_a_deletion_that_fails_is_not_a_failed_update(self):
        self.host.refuse = {"aira-standalone-555:next-1"}
        self.seed(self.made(1), self.made(3))
        self.assertEqual(self.installs(), "deployed")
        self.assertIn("aira-standalone-555:next-1", self.host.state()["made"][0]["pins"])

    def test_deletes_nothing_after_a_run_that_did_not_end_deployed(self):
        self.seed(self.made(1), self.made(3))
        self.assertEqual(self.installs("rolled_back", None), "rolled_back")
        self.assertEqual((self.host.removed, self.kept()), ([], ["1", "3", "9"]))
        self.assertEqual(len(self.host.state()["made"]), 3)


    def test_i7_an_uncertain_name_or_an_unreadable_env_deletes_nothing(self):
        env = self.host.home / ".env"
        for name in ("kept pin", "env"):
            with self.subTest(name=name):
                shutil.rmtree(self.backups, ignore_errors=True)
                self.host.removed.clear()
                self.host.unknown = {"aira-standalone-555:next-3"} if name == "kept pin" else set()
                self.seed(self.made(1), self.made(3))
                if name == "env":
                    env.unlink()
                    env.symlink_to(self.host.home / "nowhere")
                self.assertEqual(self.installs(), "deployed")
                self.assertEqual((self.host.removed, self.kept()), ([], ["1", "3", "9"]))
                env.unlink()
                install.atomic_write_text(env, ENV)

    def test_i7_a_pin_that_is_confirmed_gone_leaves_the_record(self):
        self.host.gone = {"aira-standalone-555:next-1"}
        self.seed(self.made(1), self.made(3))
        self.installs()
        self.assertEqual(self.host.removed, [])
        self.assertEqual([r["backupId"][0] for r in self.host.state()["made"]], ["3", "9"])

    def test_i9_removes_the_staging_folder_of_a_backup_that_was_cut_short(self):
        record = self.made(2, committed=False)
        (self.backups / record["backupId"]).rmdir()
        staging = self.backups / f".{record['backupId']}.abcdefgh.staging"
        staging.mkdir()
        self.seed(record, self.made(1), self.made(3))
        self.installs()
        self.assertFalse(staging.exists())

    def test_i9_a_later_run_finishes_a_deletion_that_did_not_happen(self):
        self.host.refuse = {"aira-standalone-555:next-1"}
        self.seed(self.made(1), self.made(3))
        self.installs()
        self.host.refuse = set()
        auto.off(self.host.home)  # It needs neither the network nor a new release.
        self.assertEqual(self.host.run()["result"], "paused")
        self.assertEqual([r["backupId"][0] for r in self.host.state()["made"]], ["3", "9"])


class DockerAnswerTests(unittest.TestCase):
    def test_i6_only_a_stated_absence_is_one(self):
        for err, code in (("Error response from daemon: No such image: x", 1),
                          ("Cannot connect to the Docker daemon at unix:///x.", -1)):
            with self.subTest(code=code), mock.patch.object(auto.compose, "run", lambda *a, **k: (1, "", err)):
                self.assertEqual(REAL_DOCKER(["image", "inspect", "x"])[0], code)

    def test_i6_only_docker_naming_the_image_proves_that_it_is_absent(self):
        for err in ("Cannot connect to the Docker daemon.", "dial unix /x.sock: connect: no such file or directory",
                    "Error response from daemon: No such image: other:t"):
            with self.subTest(err=err), mock.patch.object(auto.compose, "run", lambda *a, **k: (1, "", err)):
                self.assertEqual(REAL_DOCKER(["image", "inspect", "p:t"])[0], -1)

    def test_i6_an_uncertain_name_is_neither_recorded_nor_tagged(self):
        absent = "Error response from daemon: No such image: p:t"
        for err, made, tagged in ((absent, ["p:t"], 1), ("Cannot connect to the Docker daemon.", [], 0),
                                  ("connect: no such file or directory", [], 0)):
            run, commands = {"made": {"pins": []}}, []

            def docker(argv, **_):
                commands.append(argv[1:3])
                return (1, "", err) if argv[2] == "inspect" else (0, "", "")

            with self.subTest(err=err), mock.patch.object(auto.compose, "run", docker), \
                    mock.patch.object(auto.update, "_write_outcome", lambda *a: None):
                with contextlib.suppress(CommandError):
                    auto.update._pin(Path("/nowhere"), OLD_IMAGE, "p:t", run)
            self.assertEqual((run["made"]["pins"], commands.count(["image", "tag"])), (made, tagged))


class RejectedSuccessorTests(unittest.TestCase):
    def test_i16_sends_the_rejected_versions_with_the_check_unless_one_is_named(self):
        host = Standalone(self).enrolled()
        state = host.state()
        state["rejected"] = {"v1.10.0": "rolled_back"}
        auto.save(host.home, state)
        host.run()
        self.assertEqual(host.asked[0][1]["rejected"], ["v1.10.0"])
        host.asked.clear()
        auto._request(host.home, "apply", "v1.10.0")
        host.run()
        self.assertNotIn("rejected", host.asked[0][1])


class StandaloneAdviceTests(unittest.TestCase):
    def setUp(self):
        self.host = Standalone(self).enrolled()

    def open_attempt(self):
        state = self.host.state()
        state["attempt"] = {"version": "v1.10.0", "digest": NEW_DIGEST, "imageId": NEW_IMAGE, "from": OLD_IMAGE,
                            "tree": "", "startedAt": 0, "afterwards": [], "requestId": None, "leaving": None}
        auto.save(self.host.home, state)
        (self.host.home / "update.json").write_text("{}")

    def advice(self, call):
        with self.assertRaises(CommandError) as raised:
            call()
        self.assertNotIn("bootstrap", raised.exception.recovery)
        return raised.exception.recovery

    def test_minor2_never_points_at_bootstrap(self):
        self.open_attempt()
        with mock.patch.object(auto, "_have", lambda image: False):
            self.assertIn("aira update", self.advice(self.host.run))
        (auto.folder(self.host.home) / "current").unlink()
        apply = lambda: auto.apply(self.host.home, "v1.10.0", False, False)
        self.assertIn("aira update on", self.advice(apply))

    def test_minor2_a_manual_update_runs_when_no_image_is_left_to_settle_with(self):
        self.open_attempt()
        with mock.patch.object(auto, "_have", lambda image: False):
            self.assertEqual(auto.manual(self.host.home, lambda: {"outcome": "ok", "warnings": []})["outcome"], "ok")
        self.assertIsNone(self.host.state()["attempt"])


class RemoveTests(unittest.TestCase):
    def setUp(self):
        self.host = Standalone(self).enrolled()

    def test_removes_the_units_the_verifier_tag_and_the_folder(self):
        unit = auto._unit(self.host.state())
        auto.run(args(self.host, "remove"), "op")
        self.assertEqual(list(self.host.units.glob("*")), [])
        self.assertFalse(auto.folder(self.host.home).exists())
        self.assertIn(("disable", "--now", unit + ".timer"), self.host.systemctl)
        self.assertIn(["image", "rm", auto.VERIFIER_TAG + unit[len(auto.UNIT_PREFIX):]], self.host.docker)

    def test_refuses_while_an_update_is_open(self):
        (self.host.home / "update.json").write_text("{}")
        with self.assertRaises(CommandError) as raised:
            auto.run(args(self.host, "remove"), "op")
        self.assertEqual(raised.exception.code, "update_open")
        self.assertTrue(auto.folder(self.host.home).exists())

    def test_leaves_a_unit_that_names_another_folder(self):
        service = self.host.units / (auto._unit(self.host.state()) + ".service")
        other = self.host.home.parent / "other"
        other.mkdir()
        service.write_text(f'[Service]\nExecStart="x" "--home" "{other}"\n')
        service.chmod(0o600)
        result = auto.run(args(self.host, "remove"), "op")
        self.assertTrue(service.exists())
        self.assertTrue(result["warnings"])


class ManualUpdateTests(unittest.TestCase):
    def setUp(self):
        self.host = Standalone(self).enrolled()
        state = self.host.state()
        state["finish"] = {"version": "v1.10.0", "tries": auto.TRIES, "imageId": NEW_IMAGE}
        auto.save(self.host.home, state)

    def test_waits_for_no_run_and_refuses_beside_one(self):
        lock = auto._Lock(self.host.home)
        lock.acquire()
        self.addCleanup(lock.release)
        with self.assertRaises(CommandError) as raised:
            auto.manual(self.host.home, lambda: self.fail("ran"))
        self.assertEqual(raised.exception.code, "update_running")

    def test_a_successful_one_ends_unfinished_host_work(self):
        auto.manual(self.host.home, lambda: {"outcome": "ok", "warnings": ["x" + auto.update.NOT_MOVED]})
        self.assertIsNotNone(self.host.state()["finish"])
        auto.manual(self.host.home, lambda: {"outcome": "ok", "warnings": []})
        self.assertIsNone(self.host.state()["finish"])


class SetupSentenceTests(unittest.TestCase):
    def setUp(self):
        self.host = Standalone(self)
        auto.folder(self.host.home).joinpath("current").unlink()
        auto.folder(self.host.home).joinpath("auto.json").unlink()

    def test_says_that_aira_updates_itself_and_how_to_turn_it_off(self):
        sentence = auto.after_setup(self.host.home)
        for words in ("AIRA updates itself", "may stay unanswered", f"aira update off --home {self.host.home}"):
            self.assertIn(words, sentence)
        self.assertTrue(auto.updating(self.host.home))

    def test_says_why_updates_stay_manual(self):
        self.host.lingering = False
        sentence = auto.after_setup(self.host.home)
        self.assertIn("Updates stay manual", sentence)
        self.assertIn("lingering", sentence.lower())
        self.assertFalse(auto.updating(self.host.home))


class PulledReferenceTests(unittest.TestCase):
    """The registry references of the updater's own pulls, over a small image store."""

    REF = auto.IMAGE + "@" + NEW_DIGEST

    def setUp(self):
        self.host = Standalone(self).enrolled()
        host = self.host
        host.references, host.containers, host.refuse, host.removals = {}, set(), set(), []
        docker = host._docker

        def fake(command, timeout_s=30):
            if command[:2] == ["image", "rm"]:
                host.removals.append(command[2:])
                if command[2] in host.refuse:
                    return 1, ""
                host.references.pop(command[2], None)
                return 0, ""
            if command[:2] == ["image", "inspect"] and command[-1].startswith((auto.IMAGE + "@", "aira-standalone-")):
                image = host.references.get(command[-1])
                return (0, image) if image else (1, "")
            if command[:2] == ["ps", "-a"] and "ancestor=" in command[-1]:
                return 0, "c1" if command[-1].rpartition("=")[2] in host.containers else ""
            return docker(command, timeout_s)

        patcher = mock.patch.object(auto, "_docker", fake)
        patcher.start()
        self.addCleanup(patcher.stop)

    def pulls(self):
        """The real check of a pulled release would put the reference there."""
        def checked(digest, commit=None):
            self.host.references[auto.IMAGE + "@" + digest] = NEW_IMAGE
            return NEW_IMAGE, None

        return mock.patch.object(auto, "_checked_image", checked)

    def test_records_a_reference_only_when_it_was_absent_before_the_pull(self):
        with self.pulls():
            self.assertEqual(self.host.run()["result"], "deployed")
        self.assertEqual(self.host.state()["pulled"], [self.REF])

    def test_a_reference_that_was_already_there_is_not_the_updaters(self):
        self.host.references[self.REF] = NEW_IMAGE
        with self.pulls():
            self.host.run()
        self.assertEqual(self.host.state()["pulled"], [])

    def test_a_pull_that_fails_records_nothing(self):
        with mock.patch.object(auto, "_checked_image", side_effect=auto.operational_error("image_pull_failed", "x",
                                                                                          "update")), \
                self.assertRaises(CommandError):
            self.host.run()
        self.assertEqual(self.host.state()["pulled"], [])

    def seed(self, count):
        """`count` earlier committed updates, oldest first: record n installed image n, pulled by its reference.
        The ids start at 6, so that none is one of the fixture's own."""
        state = self.host.state()
        for number in range(6, 6 + count):
            image, digest = "sha256:" + str(number) * 64, "sha256:" + str(number) * 64
            self.host.references[f"{auto.IMAGE}@{digest}"] = image
            state["pulled"].append(f"{auto.IMAGE}@{digest}")
            state["made"].append({"backupId": str(number) * 32, "pins": [], "committed": True, "digest": digest})
        auto.save(self.host.home, state)

    def delete(self):
        auto._delete_made(self.host.home, self.host.state())
        return [reference[-1] for reference in self.host.state()["pulled"]]

    def test_keeps_the_references_of_the_last_two_updates_and_removes_without_force(self):
        self.seed(4)
        self.assertEqual(self.delete(), ["8", "9"])
        self.assertEqual(self.host.removals, [[auto.IMAGE + "@sha256:" + n * 64] for n in "67"])

    def test_never_removes_the_reference_of_an_image_that_is_in_use(self):
        image = "sha256:" + "5" * 64
        reference = auto.IMAGE + "@" + image
        # The last case is the control: with nothing that holds it, the same reference goes.
        for name in ("running", "verifier", "selected by .env", "with a container", "held", "unused"):
            with self.subTest(name=name):
                host = self.host
                host.references, host.containers, host.removals = {reference: image}, set(), []
                before = host.core["imageId"]
                state = host.state()
                state.update(pulled=[reference], made=[], held={}, verifier={**state["verifier"], "imageId": OLD_IMAGE})
                if name == "running":
                    host.core["imageId"] = image
                if name == "verifier":
                    state["verifier"]["imageId"] = image
                if name == "selected by .env":
                    host.references["aira-standalone-555:next-5"] = image
                    install.atomic_write_text(host.home / ".env",
                                              "AIRA_IMAGE='aira-standalone-555'\nAIRA_VERSION='next-5'\n")
                if name == "with a container":
                    host.containers = {image}
                if name == "held":
                    state["held"] = {image: ["by hand"]}
                auto.save(host.home, state)
                auto._delete_made(host.home, host.state())
                expected = ([[reference]], []) if name == "unused" else ([], [reference])
                self.assertEqual((host.removals, host.state()["pulled"]), expected)
                host.core["imageId"] = before
                install.atomic_write_text(host.home / ".env", ENV)

    def test_nothing_goes_while_an_attempt_or_a_journal_is_open(self):
        self.seed(3)
        (self.host.home / "update.json").write_text("{}")
        self.assertEqual(self.delete(), ["6", "7", "8"])

    def test_a_failed_removal_stays_recorded_and_the_update_is_deployed(self):
        self.seed(2)
        old = auto.IMAGE + "@sha256:" + "6" * 64
        self.host.refuse = {old}
        with self.pulls():
            self.assertEqual(self.host.run()["result"], "deployed")
        self.assertIn(old, self.host.state()["pulled"])


class OpenWorkTests(unittest.TestCase):
    def setUp(self):
        self.host = Standalone(self).enrolled()

    def open_attempt(self, **made):
        state = self.host.state()
        state["attempt"] = {"version": "v1.10.0", "digest": NEW_DIGEST, "imageId": NEW_IMAGE, "from": OLD_IMAGE,
                            "tree": "", "startedAt": 0, "afterwards": [], "requestId": None, "leaving": None}
        state.update(made)
        auto.save(self.host.home, state)

    def outcome(self, action, pins=()):
        auto._write(self.host.home / "deploy-outcome.json",
                    {"action": action, "reason": None, "made": {"backupId": "9" * 32, "pins": list(pins)}})

    def test_i2_a_manual_update_starts_only_after_the_open_attempt_is_settled(self):
        self.open_attempt()
        self.outcome("deployed")
        self.host.core["imageId"] = NEW_IMAGE
        seen = []

        def manual():
            seen.append((self.host.state()["attempt"], self.host.state()["rejected"]))
            return {"outcome": "ok", "warnings": []}

        auto.manual(self.host.home, manual)
        self.assertEqual(seen, [(None, {})])
        self.assertTrue(self.host.state()["made"][0]["committed"])

    def test_i2_an_attempt_that_cannot_be_settled_refuses_the_manual_update(self):
        self.open_attempt()
        self.host.core["running"] = False
        with self.assertRaises(CommandError) as raised:
            auto.manual(self.host.home, lambda: self.fail("ran"))
        self.assertEqual(raised.exception.code, "update_open")

    def test_i3_a_recovered_manual_commit_keeps_the_runtime_move_open(self):
        (self.host.home / "update.json").write_text("{}")
        self.host.core["imageId"] = NEW_IMAGE
        self.host.plan = [("committed", None, None, False), ("deployed", None, None, False)]
        self.host.run()
        entry = self.host.state()["finish"]
        self.assertEqual((entry["imageId"], entry["tries"]), (NEW_IMAGE, 0))
        self.host.run()
        state = self.host.state()
        self.assertEqual((state["finish"], state["adopting"], state["verifier"]["imageId"]), (None, None, OLD_IMAGE))
        self.assertEqual([args for _, args in self.host.installs], [["--finish"], ["--finish"]])

    def test_i8_settling_again_keeps_the_pins_and_counts_a_commit_only_when_it_runs(self):
        used = auto.update._pin_ref("5" * 32, OLD_IMAGE, "prev")
        self.open_attempt(made=[{"backupId": "2" * 32, "pins": [used], "committed": False, "digest": NEW_DIGEST}])
        self.outcome("deployed")
        self.host.core.update(imageId=NEW_IMAGE, running=False)
        for _ in range(2):
            self.host.run()
        self.assertNotIn(True, [entry["committed"] for entry in self.host.state()["made"]])
        self.host.core["running"] = True
        self.host.run()
        kept = [entry for entry in self.host.state()["made"] if entry["committed"]]
        self.assertEqual([entry["pins"] for entry in kept], [[used]])


class ManualOnlyTests(unittest.TestCase):
    def setUp(self):
        self.host = Standalone(self)
        auto.folder(self.host.home).joinpath("current").unlink()
        auto.folder(self.host.home).joinpath("auto.json").unlink()

    def test_i13_a_folder_without_an_enrolment_does_not_get_in_the_way(self):
        auto.folder(self.host.home).chmod(0o755)
        self.assertEqual(auto.manual(self.host.home, lambda: "ran"), "ran")
        self.assertEqual(auto.folder(self.host.home).stat().st_mode & 0o777, 0o755)

    def test_i13_a_ci_managed_installation_gets_no_lock(self):
        self.host = Standalone(self).enrolled()
        manifest = install.read_manifest(self.host.home)
        manifest.management = "ci"
        install.write_manifest(self.host.home, manifest)
        self.assertEqual(auto.manual(self.host.home, lambda: "ran"), "ran")
        self.assertFalse((auto.folder(self.host.home) / "auto.lock").exists())


class VisibleReasonTests(unittest.TestCase):
    def setUp(self):
        self.host = Standalone(self).enrolled()

    def shown(self):
        warnings = []
        auto.on_status(self.host.home, warnings)
        return (self.host.state()["hold"] or {}).get("reason"), warnings

    def test_i14_a_stopped_core_is_shown_until_a_run_passes_it(self):
        self.host.core["running"] = False
        self.host.run()
        reason, warnings = self.shown()
        self.assertEqual(reason, "service_not_running")
        self.assertIn("service_not_running", warnings[0])
        self.host.core["running"] = True
        self.host.answers = [{"result": "unavailable", "reason": "offline"}]
        self.host.run()
        self.assertEqual(self.shown(), (None, []))

    def test_i14_a_docker_that_does_not_answer_is_shown(self):
        with mock.patch.object(auto, "_docker", lambda *a, **k: (-1, "")), \
                mock.patch.object(auto, "DOCKER_WAIT_S", 0), self.assertRaises(CommandError):
            self.host.run()
        state = self.host.state()
        self.assertEqual((state["hold"]["reason"], state["last"]["reason"]), ("docker_unreachable",) * 2)


class StateFirstTests(unittest.TestCase):
    def setUp(self):
        self.host = Standalone(self).enrolled()

    def newer(self):
        state = self.host.state()
        state["schemaVersion"] = auto.SCHEMA + 1
        auto._write(auto.folder(self.host.home) / "auto.json", state)

    def test_i15_a_newer_state_is_refused_before_anything_is_asked(self):
        self.newer()
        self.host.lingering = False
        self.host.docker.clear()
        for call in (self.host.run, lambda: auto.on(self.host.home), lambda: auto.enrol(self.host.home),
                     lambda: auto.apply(self.host.home, "v1.10.0", False, False),
                     lambda: auto.remove(self.host.home)):
            with self.assertRaises(CommandError) as raised:
                call()
            self.assertEqual(raised.exception.code, "updater_newer")
        self.assertEqual(self.host.docker, [])

    def test_i15_off_pauses_when_the_state_is_damaged(self):
        install.atomic_write_text(auto.folder(self.host.home) / "auto.json", "{")
        auto.off(self.host.home)
        self.assertTrue((auto.folder(self.host.home) / "auto.off").exists())


class InstallerArgumentTests(unittest.TestCase):
    def setUp(self):
        self.host = Standalone(self).enrolled()
        state = self.host.state()
        state["attempt"] = {"version": "v1.10.0", "imageId": NEW_IMAGE}
        auto.save(self.host.home, state)
        self.record = self.host.home / "release.json"
        install.atomic_write_text(self.record, '{"tag": "v1.10.0"}')

    def install_line(self, drop=(), **more):
        from cli import main, update
        options = {"--release": str(self.record), "--image-id": NEW_IMAGE, "--from": OLD_IMAGE,
                   "--record-url": "http://releases.invalid/r", "--install": str(self.host.home), **more}
        words = [word for name, value in options.items() if name not in drop for word in (name, value)]
        ran = []
        with mock.patch.object(update, "run_installer", lambda *a: ran.append(a) or {"action": "deployed"}), \
                mock.patch.object(sys, "stdout") as out:
            main.main(["update", "install", *words])
        return len(ran), "".join(call.args[0] for call in out.write.call_args_list)

    def test_i17_installs_only_with_every_option_and_for_the_open_attempt(self):
        self.assertEqual(self.install_line()[0], 1)
        for drop in ("--release", "--image-id", "--from", "--record-url", "--install"):
            with self.subTest(drop=drop):
                ran, said = self.install_line(drop=(drop,))
                self.assertEqual((ran, "invalid_release" in said), (0, True))
        for name, more in (("another image", {"--image-id": OLD_IMAGE}), ("no attempt", {})):
            with self.subTest(name=name):
                if name == "no attempt":
                    state = self.host.state()
                    state["attempt"] = None
                    auto.save(self.host.home, state)
                self.assertEqual(self.install_line(**more)[0], 0)


class RemovalSafetyTests(unittest.TestCase):
    def setUp(self):
        self.host = Standalone(self).enrolled()
        self.folder = auto.folder(self.host.home)

    def refused(self, code):
        with self.assertRaises(CommandError) as raised:
            auto.remove(self.host.home)
        self.assertEqual(raised.exception.code, code)
        self.assertTrue((self.folder / "auto.json").exists())
        self.assertTrue(list(self.host.units.glob("*.timer")))
        return raised.exception

    def test_b2_removes_only_what_the_updater_wrote(self):
        install.atomic_write_text(self.folder / "notes.txt", "mine")
        (self.folder / "trees" / "mine").mkdir()
        kept = (".auto.keep", ".installer-notes", ".request.json.old")
        for name in ("installer.log", *kept):
            install.atomic_write_text(self.folder / name, "x")
        warnings = auto.remove(self.host.home)
        self.assertEqual(sorted(p.relative_to(self.folder).as_posix() for p in self.folder.rglob("*")),
                         sorted([*kept, "notes.txt", "trees", "trees/mine"]))
        self.assertIn(str(self.folder), warnings[0])

    def test_b2_refuses_a_folder_without_an_enrolment(self):
        (self.folder / "auto.json").unlink()
        with self.assertRaises(CommandError) as raised:
            auto.remove(self.host.home)
        self.assertEqual(raised.exception.code, "not_enrolled")
        self.assertTrue((self.folder / "trees").is_dir())

    def test_b2_refuses_while_data_lies_inside_the_folder(self):
        install.atomic_write_text(self.host.home / ".env", "AIRA_DATA_DIR='updater/data'\n")
        self.refused("unsafe_storage")

    def test_i10_refuses_unfinished_host_work_and_an_open_request(self):
        state = self.host.state()
        state["finish"] = {"version": "v1.10.0", "imageId": NEW_IMAGE, "tries": 3}
        auto.save(self.host.home, state)
        self.assertIn("aira update,", self.refused("update_open").recovery)
        state["finish"] = None
        auto.save(self.host.home, state)
        auto._write(self.folder / "request.json", {"id": "r"})
        self.assertIn("aira update run", self.refused("request_pending").recovery)


class EnrolmentSafetyTests(unittest.TestCase):
    def setUp(self):
        self.host = Standalone(self)
        self.folder = auto.folder(self.host.home)
        (self.folder / "current").unlink()
        (self.folder / "auto.json").unlink()

    def stays_manual(self):
        sentence = auto.after_setup(self.host.home)
        self.assertIn("Updates stay manual", sentence)
        self.assertFalse(auto.updating(self.host.home))
        self.assertEqual(list(self.host.units.glob("*")), [])

    def test_i11_takes_what_the_timer_takes(self):
        manifest = install.read_manifest(self.host.home)
        for name, value in (("management", "ci"), ("stage", "prepared"), ("imageId", NEW_IMAGE)):
            with self.subTest(name=name):
                before = getattr(manifest, name)
                setattr(manifest, name, value)
                install.write_manifest(self.host.home, manifest)
                self.stays_manual()
                setattr(manifest, name, before)
                install.write_manifest(self.host.home, manifest)
        (self.host.home / "update.json").write_text("{}")
        self.stays_manual()

    def test_i12_a_failed_step_leaves_updates_off(self):
        def fail(*_):
            raise OSError(28, "No space left")

        enable = lambda *args: (args[0] != "enable", "")
        for name, patch in (("unit", mock.patch.object(auto, "_write_units", fail)),
                            ("timer", mock.patch.object(auto, "_systemctl", lambda *a: enable(*a))),
                            ("tag", mock.patch.object(self.host, "tag_fails", True))):
            with self.subTest(name=name), patch:
                self.stays_manual()
        auto.on(self.host.home)
        self.assertTrue(auto.updating(self.host.home))

    def test_i12_an_interrupt_does_not_fail_a_finished_setup(self):
        def interrupt(*_):
            raise KeyboardInterrupt

        with mock.patch.object(auto, "_enable", interrupt):
            self.stays_manual()


class Enrolling(unittest.TestCase):
    def setUp(self):
        self.host = Standalone(self)
        self.folder = auto.folder(self.host.home)
        (self.folder / "current").unlink()
        (self.folder / "auto.json").unlink()


class PointerTests(Enrolling):
    def test_n1_an_unfamiliar_current_is_refused_and_left(self):
        link = self.folder / "current"
        for name, make in (("file", lambda: link.write_text("mine")),
                           ("link", lambda: link.symlink_to(self.host.home / "data"))):
            with self.subTest(name=name):
                link.unlink(missing_ok=True)
                make()
                with mock.patch.object(self.host, "tag_fails", True):
                    self.assertIn("Updates stay manual", auto.after_setup(self.host.home))
                self.assertTrue(os.path.lexists(link))
                self.assertFalse((self.folder / "auto.json").exists())
        (self.folder / "auto.lock").unlink(missing_ok=True)  # The refused enrolments took the lock.
        self.assertEqual(auto.manual(self.host.home, lambda: "ran"), "ran")  # I13: a link proves nothing.
        self.assertFalse((self.folder / "auto.lock").exists())

    def test_i11_the_manifest_belongs_to_this_account(self):
        manifest = install.read_manifest(self.host.home)
        manifest.gid += 1
        install.write_manifest(self.host.home, manifest)
        self.assertIn("Updates stay manual", auto.after_setup(self.host.home))
        self.assertEqual(list(self.host.units.glob("*")), [])

    def test_i12_a_failed_enrolment_is_not_an_enrolment(self):
        with mock.patch.object(self.host, "tag_fails", True):
            auto.after_setup(self.host.home)
        self.assertFalse((self.folder / "auto.json").exists())
        self.assertFalse((self.folder / "auto.off").exists())
        self.assertEqual(list((self.folder / "trees").glob("v1.9.0-*")), [])
        with self.assertRaises(CommandError) as raised:
            auto.remove(self.host.home)
        self.assertEqual(raised.exception.code, "not_enrolled")

    def test_i12_a_failed_enrolment_puts_the_earlier_state_back(self):
        auto.on(self.host.home)
        (self.folder / "current").unlink()
        before = (self.folder / "auto.json").read_text()
        with mock.patch.object(auto, "_enable", side_effect=OSError):
            auto.after_setup(self.host.home)
        self.assertEqual((self.folder / "auto.json").read_text(), before)
        self.assertTrue(list(self.host.units.glob("*.timer")))


class TakeoverTests(unittest.TestCase):
    def setUp(self):
        self.host = Standalone(self).enrolled()
        state = self.host.state()
        state["attempt"] = {"version": "v1.10.0", "digest": NEW_DIGEST, "imageId": NEW_IMAGE, "from": OLD_IMAGE,
                            "tree": "", "startedAt": 0, "afterwards": [], "requestId": None, "leaving": None}
        auto.save(self.host.home, state)
        (self.host.home / "update.json").write_text("{}")
        auto._write(self.host.home / "deploy-outcome.json",
                    {"action": "interrupted", "made": {"backupId": "9" * 32, "pins": []}})

    def answer(self, code):
        docker = self.host._docker
        fake = lambda command, timeout_s=30: ((code, "") if command[:2] == ["image", "inspect"]
                                              else docker(command, timeout_s))
        return mock.patch.object(auto, "_docker", fake)

    def test_i2_an_uncertain_docker_does_not_drop_the_attempt(self):
        with self.answer(-1), self.assertRaises(CommandError):
            auto.manual(self.host.home, lambda: self.fail("ran"))
        self.assertIsNotNone(self.host.state()["attempt"])

    def test_i2_a_takeover_keeps_what_the_attempt_made(self):
        with self.answer(1):
            auto.manual(self.host.home, lambda: {"outcome": "ok", "warnings": []})
        state = self.host.state()
        self.assertIsNone(state["attempt"])
        self.assertEqual([entry["backupId"] for entry in state["made"]], ["9" * 32])

    def test_i13_an_open_attempt_is_settled_also_without_the_link(self):
        (auto.folder(self.host.home) / "current").unlink()
        (self.host.home / "update.json").unlink()
        auto._write(self.host.home / "deploy-outcome.json", {"action": "deployed"})
        self.host.core["imageId"] = NEW_IMAGE
        seen = []
        auto.manual(self.host.home, lambda: seen.append(self.host.state()["attempt"]) or {"outcome": "ok",
                                                                                        "warnings": []})
        self.assertEqual((seen, self.host.state()["rejected"]), ([None], {}))

    def test_i14_a_settlement_and_a_completion_hold_and_clear_like_discovery(self):
        (self.host.home / "update.json").unlink()
        entry = {"version": "v1.10.0", "digest": NEW_DIGEST, "imageId": NEW_IMAGE, "tries": 0, "afterwards": []}
        for name in ("settlement", "completion"):
            with self.subTest(name=name):
                if name == "completion":
                    state = self.host.state()
                    state.update(attempt=None, finish=entry, hold=None)
                    auto.save(self.host.home, state)
                self.host.core.update(imageId=NEW_IMAGE, running=False)
                self.host.run()
                self.assertEqual((self.host.state()["hold"] or {}).get("reason"), "service_not_running")
                self.host.core["running"] = True
                self.host.run()
                self.assertIsNone(self.host.state()["hold"])

    def test_an_owners_current_is_left_and_the_adoption_stays_pending(self):
        link = auto.folder(self.host.home) / "current"
        link.unlink()
        link.write_text("mine")
        (self.host.home / "update.json").unlink()
        auto._write(self.host.home / "deploy-outcome.json", {"action": "deployed"})
        self.host.core["imageId"] = NEW_IMAGE
        for _ in range(auto.TRIES + 1):
            self.host.run()
            self.assertEqual(link.read_text(), "mine")
            self.assertEqual(self.host.state()["adopting"]["version"], "v1.10.0")
        link.unlink()
        self.host.run()
        self.assertEqual((auto._current(self.host.home) / ".image").read_text(), NEW_IMAGE)
        self.assertIsNone(self.host.state()["adopting"])

    def test_an_adoption_without_an_earlier_link_points_nowhere_when_it_is_given_up(self):
        state = self.host.state()
        state.update(attempt=None, adopting={"version": "v1.10.0", "digest": NEW_DIGEST, "imageId": NEW_IMAGE})
        (auto.folder(self.host.home) / "current").unlink()
        with mock.patch.object(auto, "_self_test", return_value=False):
            auto._adopt(self.host.home, state)
        self.assertFalse(os.path.lexists(auto.folder(self.host.home) / "current"))


class LostRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.host = Standalone(self).enrolled()
        (self.host.home / "update.json").write_text("{}")
        self.host.core["imageId"] = NEW_IMAGE
        auto._write(self.host.home / "deploy-outcome.json", {"action": "deployed"})  # An earlier update's.

    def killed(self, die):
        def install_(home, tree, args, lock_fd):
            (home / "update.json").unlink()
            auto._write(home / "deploy-outcome.json", {"action": "committed"})
            if die:
                raise KeyboardInterrupt

        return mock.patch.object(auto, "_install", install_)

    def test_i3_a_lost_result_line_keeps_the_finish(self):
        with self.killed(False):
            self.host.run()
        self.assertEqual(self.host.state()["finish"]["imageId"], NEW_IMAGE)

    def test_i3_a_killed_updater_keeps_the_finish(self):
        with self.killed(True), self.assertRaises(KeyboardInterrupt):
            self.host.run()
        self.host.plan = [("deployed", None, None, False)]
        self.host.run()
        self.assertEqual(self.host.state()["last"]["result"], "committed")
        self.assertEqual(self.host.state()["finish"]["imageId"], NEW_IMAGE)


class CarefulCleanupTests(PruneTests):
    def test_n2_takes_only_the_staging_folder_that_a_backup_makes(self):
        record = self.made(2, committed=False)
        (self.backups / record["backupId"]).rmdir()
        cut = self.backups / f".{record['backupId']}.ab_3xy9z.staging"
        copy = self.backups / f".{record['backupId']}.owner-copy.staging"
        link = self.backups / f".{record['backupId']}.abcdefgh.staging"
        cut.mkdir()
        copy.mkdir()
        link.symlink_to(copy)
        self.seed(record, self.made(1), self.made(3))
        self.installs()
        self.assertEqual((cut.exists(), copy.is_dir(), link.is_symlink()), (False, True, True))

    def owners(self, number):
        """A folder of the owner that is named as a staging folder."""
        folder = self.backups / f".{str(number) * 32}.original.staging"
        folder.mkdir()
        return folder

    def test_a_failed_attempt_leaves_a_folder_beside_a_published_backup(self):
        self.seed(self.made(1), self.made(2, committed=False))
        folders = [self.owners(1), self.owners(2)]
        self.assertEqual(self.installs("rolled_back", None), "rolled_back")
        self.assertEqual([folder.exists() for folder in folders], [True, True])

    def test_a_committed_update_owns_no_staging_folder_even_without_its_backup(self):
        self.seed(self.made(1), self.made(2, committed=False))
        (self.backups / ("1" * 32)).rmdir()
        folder = self.owners(1)
        self.assertEqual(self.installs("rolled_back", None), "rolled_back")
        self.assertTrue(folder.exists())

    def test_the_full_cleanup_leaves_a_folder_beside_a_published_backup(self):
        self.seed(self.made(1), self.made(2), self.made(3))
        folder = self.owners(1)
        self.assertEqual(self.installs(), "deployed")
        self.assertTrue(folder.exists())
        self.assertNotIn("1", self.kept())

    def test_i9_a_failed_attempt_loses_only_its_staging_folder_at_once(self):
        self.seed(self.made(1), self.made(3))
        staging = self.backups / f".{'9' * 32}.abcdefgh.staging"
        staging.mkdir()
        self.assertEqual(self.installs("rolled_back", None, published=False), "rolled_back")
        self.assertFalse(staging.exists())
        self.assertEqual((self.host.removed, self.kept()), ([], ["1", "3"]))

    def test_i7_one_cleanup_in_a_run_and_uncertainty_keeps_it_owed(self):
        self.seed(self.made(1), self.made(3))
        state = self.host.state()
        state["cleanup"] = True
        auto.save(self.host.home, state)
        real, calls = auto._delete_made, []
        with mock.patch.object(auto, "_delete_made", lambda *a: calls.append(1) or real(*a)):
            self.host.unknown = {"aira-standalone-555:next-3"}
            self.assertEqual(self.installs(), "deployed")
        self.assertEqual((len(calls), self.host.state()["cleanup"]), (1, True))

    def test_i7_a_pass_that_open_work_blocked_is_not_the_runs_cleanup(self):
        self.seed(self.made(1), self.made(3), self.made(4))
        state = self.host.state()
        state.update(cleanup=True, finish={"version": "v1.10.0", "digest": NEW_DIGEST, "imageId": NEW_IMAGE,
                                           "tries": 0, "afterwards": []})
        auto.save(self.host.home, state)
        self.host.core["imageId"] = NEW_IMAGE
        self.host.plan = [("deployed", None, None, False)]
        self.assertEqual(self.host.run()["result"], "deployed")
        self.assertEqual(self.kept(), ["3", "4"])

    def test_i7_the_staging_pass_does_not_postpone_the_cleanup_of_a_deployment(self):
        self.seed(self.made(1), self.made(3))
        state = self.host.state()
        state["cleanup"] = "staging"
        auto.save(self.host.home, state)
        self.assertEqual(self.installs(), "deployed")
        self.assertEqual(self.kept(), ["3", "9"])

    def test_i7_a_container_lookup_that_fails_deletes_nothing(self):
        reference = auto.IMAGE + "@sha256:" + "6" * 64
        self.seed(self.made(1), self.made(3), self.made(4))
        state = self.host.state()
        state.update(pulled=[reference], cleanup=True)
        auto.save(self.host.home, state)
        docker = auto._docker

        def fake(command, timeout_s=30):
            if command[:2] == ["image", "inspect"] and command[-1] == reference:
                return 0, "sha256:" + "6" * 64
            return (-1, "") if command[:2] == ["ps", "-a"] else docker(command, timeout_s)

        with mock.patch.object(auto, "_docker", fake):
            auto._delete_made(self.host.home, self.host.state())
        self.assertEqual((self.host.removed, self.kept()), ([], ["1", "3", "4"]))
        self.assertTrue(self.host.state()["cleanup"])


for _name in [n for n in vars(PruneTests) if n.startswith("test_")]:
    setattr(CarefulCleanupTests, _name, None)  # Only the fixture is shared.


class DamagedStateTests(unittest.TestCase):
    def setUp(self):
        self.host = Standalone(self).enrolled()
        self.folder = auto.folder(self.host.home)

    def test_i15_off_succeeds_over_a_damaged_state(self):
        for text in ("{", "[]", "{}x", '{"verifier": null}', '{"schemaVersion": "9"}', '{"schemaVersion": 1.5}'):
            with self.subTest(text=text):
                (self.folder / "auto.off").unlink(missing_ok=True)
                install.atomic_write_text(self.folder / "auto.json", text)
                self.assertEqual(auto.run(args(self.host, "off"), "op")["outcome"], "ok")
                self.assertTrue((self.folder / "auto.off").exists())

    def test_i15_a_newer_state_gets_no_lock_file(self):
        auto._write(self.folder / "auto.json", {"schemaVersion": auto.SCHEMA + 1})
        for call in (self.host.run, lambda: auto.off(self.host.home),
                     lambda: auto.apply(self.host.home, "v1.10.0", False, False)):
            with self.assertRaises(CommandError) as raised:
                call()
            self.assertEqual(raised.exception.code, "updater_newer")
        self.assertFalse((self.folder / "auto.lock").exists())


class MixedModeTests(unittest.TestCase):
    def test_i17_the_installer_takes_one_mode(self):
        host = Standalone(self).enrolled()
        base = {"install": str(host.home), "release": None, "image_id": None, "from_image": None,
                "record_url": None, "finish": False, "settle": False, "accept_photo_loss": False}
        state = host.state()
        state["attempt"] = {"version": "v1.10.0", "imageId": NEW_IMAGE}
        auto.save(host.home, state)
        record = host.home / "release.json"
        install.atomic_write_text(record, '{"tag": "v1.10.0"}')
        forward = {"release": str(record), "image_id": NEW_IMAGE, "from_image": OLD_IMAGE, "record_url": "u"}
        self.assertIsNotNone(auto.installer_home(Namespace(**{**base, **forward})))
        for name, more in (("settle alone", {**forward, "settle": True}),
                           ("finish with a release", {"finish": True, "release": str(record)}),
                           ("finish with an image", {"finish": True, "image_id": NEW_IMAGE})):
            with self.subTest(name=name):
                self.assertIsNone(auto.installer_home(Namespace(**{**base, **more})))


if __name__ == "__main__":
    unittest.main()
