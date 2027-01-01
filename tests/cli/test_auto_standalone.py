"""The updater of a standalone installation (docs/trd/deployment.md#standalone-automatic-updates), with the fakes of
the host-managed tests. The installer's own transaction is tested in test_update_install."""

from __future__ import annotations

import json
import os
import sys
import unittest
from argparse import Namespace
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

from test_auto import NEW_IMAGE, OLD_DIGEST, OLD_IMAGE, REAL_INSTALL, Host, candidate  # noqa: E402

from cli import auto, install  # noqa: E402
from cli.result import CommandError  # noqa: E402


class Standalone(Host):
    """A complete standalone installation whose `.env` names a channel, as setup leaves it."""

    def __init__(self, test):
        super().__init__(test)
        install.write_manifest(self.home, install.Manifest(
            installId="5" * 32, project="aira-fixture", imageId=OLD_IMAGE, sitePort=9890, corePort=9881,
            uid=os.geteuid(), gid=os.getegid(), stage="installed"))
        install.ensure_private_dir(self.home / "data")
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


if __name__ == "__main__":
    unittest.main()
