"""Offline backups and update transaction tests with a synthetic Docker boundary."""

import json
import os
import sqlite3
import tempfile
import unittest
import uuid
from contextlib import ExitStack, closing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from deploy.cli import backup, compose, install, operations, update, whatsapp
from deploy.cli.result import CommandError, operational_error, prereq_error


def private(path, text):
    path.write_text(text, encoding="utf-8")
    path.chmod(0o600)


def fixture_data(data):
    data.mkdir(mode=0o700)
    with closing(sqlite3.connect(data / "aira.db")) as db, db:
        db.execute("CREATE TABLE fixture (value TEXT)")
        db.execute("INSERT INTO fixture VALUES ('before')")
    (data / "standalone").mkdir(mode=0o700)
    private(data / "standalone" / "owner.token", "a" * 64)
    private(data / "standalone" / "gateway.token", "b" * 64)
    (data / "standalone" / "revisions").mkdir(mode=0o700)
    private(data / "standalone" / "revisions" / "fixture.credentials.json", '{"main":"synthetic-secret"}')
    (data / "characters").mkdir(mode=0o755)
    private(data / "characters" / "fixture.yml", "fictional pack")


class BackupTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.data = self.root / "data"
        fixture_data(self.data)

    def test_verified_backup_restores_private_state_without_losing_later_writes(self):
        path = backup.create_backup(self.data, "1" * 32)
        inventory = backup.verify_backup(path)
        self.assertTrue(any(e.path.endswith("fixture.credentials.json") for e in inventory.entries))
        with closing(sqlite3.connect(self.data / "aira.db")) as db, db:
            db.execute("INSERT INTO fixture VALUES ('after')")
        restored = backup.restore_backup(path, self.root / "restored")
        self.assertEqual((restored / "standalone/owner.token").read_bytes(),
                         (self.data / "standalone/owner.token").read_bytes())
        self.assertEqual((restored / "standalone/revisions/fixture.credentials.json").stat().st_mode & 0o777, 0o600)
        with closing(sqlite3.connect(restored / "aira.db")) as db:
            self.assertEqual(db.execute("SELECT value FROM fixture").fetchall(), [("before",)])
        with closing(sqlite3.connect(self.data / "aira.db")) as db:
            self.assertEqual(db.execute("SELECT value FROM fixture").fetchall(), [("before",), ("after",)])

    def test_tamper_and_unsafe_destination_refuse_without_mutation(self):
        path = backup.create_backup(self.data, "2" * 32)
        target = self.root / "occupied"
        target.mkdir(mode=0o755)
        (target / "unrelated").write_text("untouched")
        with self.assertRaises(CommandError):
            backup.restore_backup(path, target)
        self.assertEqual(target.stat().st_mode & 0o777, 0o755)
        self.assertEqual((target / "unrelated").read_text(), "untouched")
        private(path / "standalone/owner.token", "corrupted")
        with self.assertRaises(CommandError):
            backup.verify_backup(path)
        with self.assertRaises(CommandError):
            backup.restore_backup(path, self.root / "absent")
        self.assertFalse((self.root / "absent").exists())

    def test_link_or_missing_credential_prevents_backup_publication(self):
        (self.data / "standalone/link").symlink_to(self.data / "standalone/owner.token")
        with self.assertRaises(CommandError):
            backup.create_backup(self.data, "3" * 32)
        self.assertFalse((self.data / "deploy-recovery" / ("3" * 32)).exists())
        (self.data / "standalone/link").unlink()
        (self.data / "standalone/gateway.token").unlink()
        with self.assertRaises(CommandError):
            backup.create_backup(self.data, "4" * 32)

    def test_wal_database_backup_remains_verifiable_after_repeated_readback(self):
        with closing(sqlite3.connect(self.data / "aira.db")) as db, db:
            self.assertEqual(db.execute("PRAGMA journal_mode=WAL").fetchone()[0], "wal")
            db.execute("INSERT INTO fixture VALUES ('wal-state')")
        path = backup.create_backup(self.data, "6" * 32)
        backup.verify_backup(path)
        backup.verify_backup(path)
        self.assertFalse((path / "aira.db-wal").exists())
        self.assertFalse((path / "aira.db-shm").exists())


class UpdateTests(unittest.TestCase):
    OLD = "sha256:" + "1" * 64
    NEW = "sha256:" + "2" * 64

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.manifest = install.Manifest(installId="a" * 32, project="aira-fixture", release="old",
            imageId=self.OLD, sitePort=9891, corePort=9882, uid=os.geteuid(), gid=os.getegid(), stage="installed")
        install.write_manifest(self.home, self.manifest)
        private(self.home / ".env", "AIRA_IMAGE='fixture'\nAIRA_VERSION='old'\nAIRA_SITE_PORT='9891'\n")
        fixture_data(self.home / "data")
        self.bindings = {9881: ("127.0.0.1", 9882), 9890: ("127.0.0.1", 9891)}
        self.active = self.OLD
        self.trace = []
        self.probe_ok = True
        self.fail_recovery = False
        self.fail_pull = False
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        def pin(image, _tag): self.trace.append(("pin", image))
        def pull(_ref):
            self.trace.append(("pull", None))
            if self.fail_pull:
                raise operational_error("image_pull_failed", "Pull failed.", "pull")
        def up(home, _project):
            ref = compose.parse_env_file(home / ".env")["AIRA_VERSION"]
            self.active = self.OLD if ref.startswith("prev-") else self.NEW
            self.trace.append(("start", self.active))
            if self.active == self.OLD and self.fail_recovery:
                raise compose.RunError("failed")
        def verify(*_args, **_kwargs): return self.bindings, self.active, {"status": "ready"}
        def observe(*_args):
            return {"state": {"installation": "installed", "service": "running"}, "checks": [], "warnings": [],
                    "dashboard": None, "mode": "standalone", "management": "stable", "imageId": self.active}
        for obj, name, kw in [
            (compose, "detect_project", {"return_value": self.manifest.project}),
            (compose, "ps_entries", {"return_value": [{"State": "running"}]}),
            (compose, "published_bindings", {"return_value": self.bindings}),
            (compose, "container_image_id", {"side_effect": lambda *_args: self.active}),
            (compose, "pull_image", {"side_effect": pull}),
            (compose, "compose_stop", {"side_effect": lambda *_a: self.trace.append(("stop", None))}),
            (compose, "compose_up", {"side_effect": up}),
            (compose, "compose_start", {"side_effect": lambda *_a: self.trace.append(("start", self.active))}),
            (compose, "projects", {"return_value": [
                {"Name": self.manifest.project, "ConfigFiles": str(self.home / "compose.yml")}]}),
            (install, "_verify", {"side_effect": verify}),
            (install, "observe", {"side_effect": observe}),
            (update, "_ensure_pin", {"side_effect": pin}),
            (update, "_docker_image_id", {"side_effect": lambda ref: self.OLD if ":prev-" in ref else self.NEW}),
            (update, "_docker_label", {"return_value": "1"}),
            # The look for a runtime without a receipt: this host's Docker is never asked.
            (whatsapp, "_docker", {"side_effect": lambda argv, *_a: (0, "[]" if "ls" in argv else "0", "")}),
            (install, "check_native_platform", {"return_value": "linux/amd64"}),
            (install, "normalize_native_arch", {"return_value": "amd64"}),
            (compose, "image_platform", {"return_value": "linux/amd64"}),
            (update, "_wait_for_idle", {"return_value": True}),
            (update, "_probe_candidate", {"side_effect": lambda *_a: self.probe_ok}),
            (operations, "log_event", {"return_value": "fixture"}),
        ]:
            self.stack.enter_context(patch.object(obj, name, **kw))

    def run_update(self):
        return update.update_command(SimpleNamespace(image=None), self.home, self.manifest, "5" * 32)

    def capability_receipt(self, value):
        path = self.home / "data/standalone/hermes-photo.json"
        private(path, json.dumps(value))
        return path

    def test_active_delivery_receipt_refuses_update_without_mutation(self):
        receipt = self.capability_receipt({"schemaVersion": 3, "routeId": "fixture-route"})
        env_before = (self.home / ".env").read_bytes()
        receipt_before = receipt.read_bytes()
        result = self.run_update()
        self.assertEqual(result["outcome"], "error")
        self.assertEqual(result["error"]["code"], "capability_revocation_required")
        self.assertEqual(self.trace, [])
        self.assertEqual((self.home / ".env").read_bytes(), env_before)
        self.assertEqual(install.read_manifest(self.home).imageId, self.OLD)
        self.assertEqual(receipt.read_bytes(), receipt_before)
        self.assertFalse((self.home / "update.json").exists())

    def test_only_explicit_disconnected_receipt_allows_update(self):
        receipt = self.capability_receipt({"schemaVersion": 3, "state": "disconnected"})
        parent = receipt.with_name("hermes.json")
        private(parent, '{"protocolVersion":2,"routeId":"fixture-parent"}')
        parent_before = parent.read_bytes()
        before = receipt.read_bytes()
        self.assertEqual(self.run_update()["outcome"], "ok")
        self.assertEqual(receipt.read_bytes(), before)
        self.assertEqual(parent.read_bytes(), parent_before)
        self.assertEqual(install.read_manifest(self.home).imageId, self.NEW)

    def test_invalid_or_unreadable_receipt_fails_closed(self):
        receipt = self.home / "data/standalone/hermes-photo.json"
        for contents, mode in (
            ("not JSON", 0o600),
            ('{"schemaVersion":4,"state":"disconnected"}', 0o600),
            ('{"schemaVersion":3.0,"state":"disconnected"}', 0o600),
            ('{"schemaVersion":3,"state":"disconnected","routeId":"fixture-route"}', 0o600),
            ('{"schemaVersion":3,"state":"disconnected"}', 0o644),
            ('{"schemaVersion":3,"state":"connected","state":"disconnected"}', 0o600),
        ):
            with self.subTest(contents=contents, mode=mode):
                private(receipt, contents)
                receipt.chmod(mode)
                result = self.run_update()
                self.assertEqual(result["outcome"], "error")
                self.assertEqual(result["error"]["code"], "capability_revocation_required")
                self.assertEqual(self.trace, [])
                self.assertFalse((self.home / "update.json").exists())

    def test_symlink_receipt_is_not_treated_as_revoked(self):
        target = self.home / "fixture-receipt.json"
        private(target, '{"schemaVersion":3,"state":"disconnected"}')
        receipt = self.home / "data/standalone/hermes-photo.json"
        receipt.symlink_to(target)
        result = self.run_update()
        self.assertEqual(result["error"]["code"], "capability_revocation_required")
        self.assertEqual(self.trace, [])
        self.assertTrue(receipt.is_symlink())

    def test_receipt_appearing_during_drain_prevents_stop(self):
        def idle(*_args):
            self.capability_receipt({"schemaVersion": 3, "routeId": "fixture-route"})
            return True

        with patch.object(update, "_wait_for_idle", side_effect=idle):
            result = self.run_update()
        self.assertEqual(result["outcome"], "error")
        self.assertEqual(result["error"]["code"], "capability_revocation_required")
        self.assertNotIn(("stop", None), self.trace)
        self.assertFalse((self.home / "update.json").exists())

    def test_receipt_appearing_at_stop_prevents_image_switch_and_restarts_the_old_core(self):
        before = (self.home / ".env").read_bytes()

        def stop(*_args):
            self.capability_receipt({"schemaVersion": 3, "routeId": "fixture-route"})
            self.trace.append(("stop", None))

        started = []
        with patch.object(compose, "compose_stop", side_effect=stop), \
                patch.object(compose, "compose_start", side_effect=lambda *_a: started.append(self.active)):
            result = self.run_update()
        # Nothing was switched, so the same container starts again: without it the owner cannot revoke.
        self.assertEqual((result["outcome"], result["error"]["code"]), ("error", "update_rolled_back"))
        self.assertEqual(started, [self.OLD])
        self.assertNotIn(("start", self.NEW), self.trace)
        self.assertEqual(compose.parse_env_file(self.home / ".env")["AIRA_VERSION"],
                         "prev-" + self.OLD[7:19])
        self.assertFalse((self.home / "update.json").exists())

    def test_rollback_refuses_new_active_receipt_and_retains_journal(self):
        def failed_probe(*_args):
            self.capability_receipt({"schemaVersion": 3, "routeId": "fixture-route"})
            return False

        with patch.object(update, "_probe_candidate", side_effect=failed_probe):
            result = self.run_update()
        self.assertEqual(result["error"]["code"], "rollback_failed")
        self.assertIn("revok", result["error"]["recovery"].lower())
        self.assertEqual(self.active, self.NEW)
        self.assertTrue((self.home / "update.json").exists())
        self.assertEqual(install.read_manifest(self.home).imageId, self.OLD)

    def test_unfinished_restore_refuses_active_receipt_before_switch(self):
        self.probe_ok = False
        self.fail_recovery = True
        self.assertEqual(self.run_update()["error"]["code"], "rollback_failed")
        journal = self.home / "update.json"
        journal_before = journal.read_bytes()
        env_before = (self.home / ".env").read_bytes()
        self.active = self.NEW  # The failed recovery never replaced the candidate's container.
        self.capability_receipt({"schemaVersion": 3, "routeId": "fixture-route"})
        self.trace.clear()
        self.fail_recovery = False
        result = self.run_update()
        self.assertEqual(result["error"]["code"], "capability_revocation_required")
        self.assertEqual(self.trace, [])
        self.assertEqual(journal.read_bytes(), journal_before)
        self.assertEqual((self.home / ".env").read_bytes(), env_before)

    def test_unfinished_restore_accepts_explicit_disconnected_receipt(self):
        self.probe_ok = False
        self.fail_recovery = True
        self.assertEqual(self.run_update()["error"]["code"], "rollback_failed")
        receipt = self.capability_receipt({"schemaVersion": 3, "state": "disconnected"})
        before = receipt.read_bytes()
        self.fail_recovery = False
        result = self.run_update()
        self.assertEqual(result["error"]["code"], "update_rolled_back")
        self.assertEqual(self.active, self.OLD)
        self.assertEqual(receipt.read_bytes(), before)
        self.assertFalse((self.home / "update.json").exists())

    def test_good_update_pins_before_pull_and_commits_after_verified_snapshot(self):
        result = self.run_update()
        self.assertEqual(result["outcome"], "ok")
        self.assertEqual(self.trace[:2], [("pin", self.OLD), ("pull", None)])
        self.assertEqual(install.read_manifest(self.home).imageId, self.NEW)
        self.assertFalse((self.home / "update.json").exists())
        backup.verify_backup(self.home / "data/deploy-recovery" / ("5" * 32))

    def test_pull_failure_does_not_stop_or_change_selection(self):
        self.fail_pull = True
        before = (self.home / ".env").read_bytes()
        result = self.run_update()
        self.assertEqual(result["error"]["code"], "image_pull_failed")
        self.assertNotIn(("stop", None), self.trace)
        self.assertEqual((self.home / ".env").read_bytes(), before)

    def test_probe_failure_rolls_back_exact_image_and_keeps_data(self):
        self.probe_ok = False
        result = self.run_update()
        self.assertEqual(result["error"]["code"], "update_rolled_back")
        self.assertEqual(self.active, self.OLD)
        self.assertEqual(install.read_manifest(self.home).imageId, self.OLD)
        self.assertFalse((self.home / "update.json").exists())

    def test_failed_recovery_preserves_journal_and_reports_manual_recovery(self):
        self.probe_ok = False
        self.fail_recovery = True
        result = self.run_update()
        self.assertEqual(result["error"]["code"], "rollback_failed")
        self.assertEqual(result["error"]["exitClass"], "rollback")
        self.assertTrue((self.home / "update.json").exists())

    def test_ci_managed_install_changes_nothing(self):
        self.manifest.management = "ci"
        result = self.run_update()
        self.assertEqual(result["outcome"], "ok")
        self.assertEqual(self.trace, [])

    def test_wrong_image_platform_refuses_before_stop(self):
        before = (self.home / ".env").read_bytes()
        with patch.object(compose, "image_platform", return_value="linux/arm64"):
            result = self.run_update()
        self.assertEqual(result["error"]["code"], "image_incompatible")
        self.assertEqual(result["error"]["stage"], "compatibility")
        self.assertNotIn(("stop", None), self.trace)
        self.assertEqual((self.home / ".env").read_bytes(), before)
        self.assertFalse((self.home / "update.json").exists())

    def test_unknown_image_platform_refuses_before_stop(self):
        before = (self.home / ".env").read_bytes()
        with patch.object(compose, "image_platform", return_value=None):
            result = self.run_update()
        self.assertEqual(result["error"]["code"], "image_incompatible")
        self.assertEqual(result["error"]["stage"], "compatibility")
        self.assertNotIn(("stop", None), self.trace)
        self.assertEqual((self.home / ".env").read_bytes(), before)
        self.assertFalse((self.home / "update.json").exists())

    def test_unsupported_host_refuses_before_lock_or_mutation(self):
        before = (self.home / ".env").read_bytes()
        with patch.object(install, "check_native_platform",
                          side_effect=prereq_error("unsupported_platform", "Refused.", "test")):
            result = self.run_update()
        self.assertEqual(result["error"]["code"], "unsupported_platform")
        self.assertEqual(self.trace, [])
        self.assertEqual((self.home / ".env").read_bytes(), before)
        self.assertFalse((self.home / "update.json").exists())

    def runtime_receipt(self):
        (self.home / "whatsapp").mkdir(mode=0o700)
        private(self.home / "whatsapp/runtime.json", "synthetic receipt")

    def test_committed_update_moves_the_runtime_inside_the_lock(self):
        self.runtime_receipt()
        moved = []

        def apply(home, manifest, planned):
            with self.assertRaises(CommandError):
                install.DeployLock(home).acquire(timeout_s=0)
            moved.append((manifest.imageId, install.read_manifest(home).imageId, planned,
                          (home / "update.json").exists()))

        with (patch.object(whatsapp, "plan", return_value="planned"), patch.object(whatsapp, "apply", apply)):
            result = self.run_update()
        self.assertEqual((result["outcome"], result["warnings"]), ("ok", []))
        self.assertEqual(moved, [(self.NEW, self.NEW, "planned", False)])

    def test_runtime_failure_is_a_warning_and_keeps_the_update(self):
        self.runtime_receipt()
        for failure, code in ((prereq_error("disk_space", "Full.", "test"), "disk_space"),
                              (OSError("fixture"), "whatsapp_move_failed"),
                              (KeyError("fixture"), "whatsapp_move_failed")):
            with self.subTest(code=code):
                self.active, self.manifest.imageId = self.OLD, self.OLD
                install.write_manifest(self.home, self.manifest)
                private(self.home / ".env", "AIRA_IMAGE='fixture'\nAIRA_VERSION='old'\n")
                with patch.object(whatsapp, "plan", side_effect=failure):
                    result = update.update_command(SimpleNamespace(image=None), self.home, self.manifest,
                                                   uuid.uuid4().hex)
                self.assertEqual(result["outcome"], "ok", result)
                self.assertEqual(result["warnings"], [
                    f"{code}: the WhatsApp runtime was not moved; run aira whatsapp prepare --apply."])
                self.assertEqual(install.read_manifest(self.home).imageId, self.NEW)
                self.assertEqual(self.active, self.NEW)

    def test_a_repeated_update_moves_a_runtime_that_was_left_behind(self):
        self.runtime_receipt()
        self.assertEqual(self.run_update()["outcome"], "ok")
        # The process died after the commit: the image is current and the runtime is not.
        moved = []
        with patch.object(whatsapp, "plan", return_value="planned"), \
                patch.object(whatsapp, "apply", lambda home, manifest, planned: moved.append(manifest.imageId)):
            result = update.update_command(SimpleNamespace(image=None), self.home,
                                           install.read_manifest(self.home), uuid.uuid4().hex)
        self.assertEqual((result["outcome"], moved), ("ok", [self.NEW]))
        with patch.object(whatsapp, "receipt_present", side_effect=OSError("fixture")):
            result = update.update_command(SimpleNamespace(image=None), self.home,
                                           install.read_manifest(self.home), uuid.uuid4().hex)
        self.assertEqual(result["outcome"], "ok")
        self.assertTrue(any("whatsapp_move_failed" in w for w in result["warnings"]), result)

    def test_a_retry_that_moves_the_runtime_takes_back_the_warning(self):
        self.runtime_receipt()
        warnings = ["another warning"]
        with patch.object(whatsapp, "plan", side_effect=[OSError("fixture"), "planned"]), \
                patch.object(whatsapp, "apply", lambda home, manifest, planned: None):
            update._move_whatsapp_runtime(SimpleNamespace(), self.home, self.manifest, warnings)
            self.assertEqual(len(warnings), 2)
            update._move_whatsapp_runtime(SimpleNamespace(), self.home, self.manifest, warnings)
        self.assertEqual(warnings, ["another warning"])

    def test_a_runtime_that_lost_its_receipt_is_a_warning(self):
        (self.home / "whatsapp/session").mkdir(mode=0o700, parents=True)
        (self.home / "whatsapp").chmod(0o700)
        result = self.run_update()
        self.assertEqual((result["outcome"], len(result["warnings"])), ("ok", 1), result)
        self.assertIn("whatsapp_state_conflict", result["warnings"][0])

    def test_an_interrupt_at_the_first_look_is_a_warning(self):
        self.runtime_receipt()
        with patch.object(whatsapp, "receipt_present", side_effect=KeyboardInterrupt):
            result = self.run_update()
        self.assertEqual((result["outcome"], len(result["warnings"])), ("ok", 1))
        self.assertIn("whatsapp_move_failed", result["warnings"][0])

    def test_rolled_back_update_leaves_the_runtime(self):
        self.runtime_receipt()
        self.probe_ok = False
        with patch.object(whatsapp, "plan") as plan, patch.object(whatsapp, "apply") as apply:
            self.assertEqual(self.run_update()["error"]["code"], "update_rolled_back")
        plan.assert_not_called()
        apply.assert_not_called()
        self.assertEqual((self.home / "whatsapp/runtime.json").read_text(), "synthetic receipt")

    def test_update_without_a_runtime_never_plans_one(self):
        with patch.object(whatsapp, "plan") as plan:
            self.assertEqual(self.run_update()["outcome"], "ok")
        plan.assert_not_called()
        self.assertFalse((self.home / "whatsapp").exists())

    def test_validates_the_resolved_image_id_not_the_mutable_candidate_tag(self):
        with patch.object(install, "verify_native_image", wraps=install.verify_native_image) as verify:
            self.assertEqual(self.run_update()["outcome"], "ok")
        verify.assert_called_once_with(self.NEW)


if __name__ == "__main__":
    unittest.main()
