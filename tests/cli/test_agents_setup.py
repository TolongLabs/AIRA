"""`aira agents` steps, journal, undo and removal on a synthetic host."""
import errno
import json
import os
import shutil
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from deploy.cli import agents_connector, agents_setup, compose, install, standalone_agents, result as results

from agents_fakes import (FakeHost, Killed, SECRETS, killed_at, make_install, run, snapshot, write)

FUNNEL = ("agents", "setup", "--address", "funnel", "--yes")
OWN = ("agents", "setup", "--address", "own", "--public-url", "https://aira.fixture.example", "--yes")


class Case(unittest.TestCase):
    def setUp(self):
        # A simulated death is an exception, so durability is not under test, and fsync would take most of the time.
        synced = patch.object(os, "fsync")
        synced.start()
        self.addCleanup(synced.stop)
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.home = make_install(self.root)
        self.host = FakeHost(self.home)

    def setup_ok(self, argv=FUNNEL):
        result, visible = run(self.host, self.home, *argv)
        self.assertEqual(result["outcome"], "ok", result)
        return result, visible

    def code(self, result):
        return results.exit_for_envelope(result)

    def assert_no_secrets(self, visible):
        for secret in SECRETS:
            self.assertNotIn(secret, visible)
        journal = self.home / "agents/journal.json"
        if journal.exists():
            for secret in SECRETS:
                self.assertNotIn(secret, journal.read_text())

    def assert_restored(self, before):
        self.assertEqual(snapshot(self.home), before)
        self.assertEqual(self.host.projects, {})
        self.assertEqual(self.host.held, set())
        self.assertFalse((self.home / "agents").exists())


class SetupTests(Case):
    def test_accepted_setup_turns_on_with_one_restart_and_nobody_allowed(self):
        result, visible = self.setup_ok()
        self.assertEqual(result["agents"]["publicUrl"], "https://aira-agents-ababab.fixture.ts.net")
        config = (self.home / "config.yml").read_text()
        for line in ("enabled: 'on'", "publicUrl: 'https://aira-agents-ababab.fixture.ts.net'",
                     "clientIpHeader: 'x-forwarded-for'"):
            self.assertIn(line, config)
        self.assertIn("AIRA_AGENTS_CONTAINER: '1'", (self.home / "compose.yml").read_text())
        restarts = [c for c in self.host.calls if c[0] == "compose" and c[-1] == "aira"]
        self.assertEqual(len(restarts), 1)
        self.assertFalse([c for c in self.host.calls if c[:2] == ["owner", "PUT"]])
        for path, mode in (("agents", 0o700), ("agents/state", 0o700), ("agents/journal.json", 0o600),
                           ("agents/.env", 0o600)):
            self.assertEqual((self.home / path).stat().st_mode & 0o777, mode, path)
        self.assertLess(visible.index("Send /dev"), visible.index("approve that request"))
        self.assertIn("gateway start", "".join(self.host.said))
        self.assert_no_secrets(visible)

    def test_an_active_photo_route_is_warned_about_because_it_blocks_updates(self):
        receipt = self.home / "data/standalone/hermes-photo.json"
        write(receipt, json.dumps({"schemaVersion": 3, "routeId": "x"}))
        result, visible = self.setup_ok()
        self.assertIn("aira update refuses", " ".join(result["warnings"]))
        write(receipt, json.dumps({"schemaVersion": 3, "state": "disconnected"}))
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        result, _ = self.setup_ok()
        self.assertEqual(result["warnings"], [])

    def test_own_address_publishes_loopback_only_and_has_no_connector(self):
        result, _ = self.setup_ok(OWN)
        compose = (self.home / "agents/compose.yml").read_text()
        self.assertIn("127.0.0.1:${AIRA_AGENTS_PORT:?}:9884", compose)
        self.assertNotIn("tailscale", compose)
        self.assertEqual(result["agents"]["publicUrl"], "https://aira.fixture.example")

    def test_second_run_changes_nothing_and_another_address_is_refused(self):
        self.setup_ok()
        before, calls = snapshot(self.home), len(self.host.calls)
        result, _ = self.setup_ok()
        self.assertFalse(result["agents"]["changed"])
        self.assertEqual(snapshot(self.home), before)
        self.assertFalse([c for c in self.host.calls[calls:] if "up" in c or "restart" in c])
        refused, _ = run(self.host, self.home, *OWN)
        self.assertEqual((refused["error"]["code"], self.code(refused)), ("agents_already_set_up", 4))
        self.assertIn("signs everyone out", refused["error"]["message"])

    def test_dry_run_escape_and_refusal_write_nothing(self):
        before = sorted(p for p in self.root.rglob("*"))
        for argv, answers in ((("agents", "setup", "--dry-run", "--address", "funnel"), []),
                              (("agents", "setup"), [None]),
                              (("agents", "setup"), ["1", "n"]),
                              (("agents", "setup", "--address", "funnel"), [None])):
            self.host.answers = list(answers)
            result, _ = run(self.host, self.home, *argv)
            self.assertEqual(self.code(result), 0 if "--dry-run" in argv else 4, result)
            self.assertEqual(sorted(p for p in self.root.rglob("*")), before)
            self.assertEqual(self.host.projects, {})

    def test_dry_run_reports_the_plan_with_a_running_gateway(self):
        self.host.left_running = True
        result, _ = run(self.host, self.home, "agents", "setup", "--dry-run", "--address", "own")
        self.assertEqual(result["outcome"], "ok", result)
        self.assertEqual(result["agents"]["publishedPorts"], ["127.0.0.1:9884"])

    def test_unattended_needs_address_and_yes(self):
        for argv in (("agents", "setup", "--non-interactive"),
                     ("agents", "setup", "--non-interactive", "--address", "funnel"),
                     ("agents", "setup", "--json", "--yes"),
                     ("agents", "remove", "--non-interactive")):
            result, _ = run(self.host, self.home, *argv)
            self.assertEqual(self.code(result), 2, argv)

    def test_unattended_sign_in_is_an_error_and_is_undone(self):
        self.host.signed_in = False
        before = snapshot(self.home)
        result, visible = run(self.host, self.home, *FUNNEL, "--non-interactive")
        self.assertEqual((result["error"]["code"], self.code(result)), ("agents_signin_required", 1))
        self.assert_restored(before)
        self.assert_no_secrets(visible)

    def test_interactive_sign_in_link_goes_to_the_terminal_only(self):
        self.host.signed_in = False
        self.host.sleep = lambda seconds: setattr(self.host, "signed_in", True)
        result, visible = self.setup_ok()
        self.assertIn(SECRETS[2], "\n".join(self.host.said))
        self.assertNotIn(SECRETS[2], json.dumps(result) + (self.home / "agents/journal.json").read_text())
        self.assertNotIn(SECRETS[3], visible)

    def test_account_is_confirmed_by_name_and_a_refusal_is_undone(self):
        before = snapshot(self.home)
        self.host.answers = ["y", "n"]
        result, visible = run(self.host, self.home, "agents", "setup", "--address", "funnel")
        self.assertEqual((result["error"]["code"], self.code(result)), ("agents_account_declined", 4))
        self.assertIn("fixture-tailnet", visible)
        self.assert_restored(before)

    def test_missing_funnel_grant_is_refused(self):
        self.host.caps = {"https"}
        before = snapshot(self.home)
        result, _ = run(self.host, self.home, *FUNNEL)
        self.assertEqual(result["error"]["code"], "agents_funnel_not_granted")
        self.assert_restored(before)


class PreflightTests(Case):
    def refused(self, code, exit_code):
        before = snapshot(self.home)
        result, _ = run(self.host, self.home, *FUNNEL)
        self.assertEqual((result["error"]["code"], self.code(result)), (code, exit_code), result)
        self.assertTrue(result["error"]["recovery"])
        self.assertEqual(snapshot(self.home), before)
        self.assertFalse([c for c in self.host.calls if c[0] == "compose" and "up" in c])
        return result

    def test_unsupported_transports(self):
        record = self.home / "data/standalone/attach-host.json"
        host = json.loads(record.read_text())
        for change in ({"adapterVersion": "hermes-v0.23.3"}, {"schemaVersion": 1}, None):
            if change is None:
                record.unlink()
            else:
                write(record, json.dumps({**host, **change}))
            self.refused("agents_transport_unsupported", 4)

    def test_all_missing_items_are_reported_together(self):
        self.host.packs = {"example": True, "plain": False}
        self.host.left_running = True
        result = self.refused("hermes_unsupported", 4)
        failed = [c["name"] for c in result["checks"] if not c["ok"]]
        self.assertEqual(failed, ["transport", "pack_lines"])
        self.assertIn("hermes -p default gateway stop", result["checks"][2]["recovery"])
        self.assertIn("plain", result["checks"][3]["reason"])

    def test_foreign_project_and_network_are_left_untouched(self):
        self.host.projects = {"aira-fixture-agents": {"file": "/elsewhere/compose.yml", "running": True}}
        self.refused("agents_project_conflict", 4)
        self.assertTrue(self.host.projects["aira-fixture-agents"]["running"])
        self.host.projects = {}
        self.host.networks["aira-fixture-agents_edge"] = "other"
        self.refused("agents_project_conflict", 4)
        self.assertIn("aira-fixture-agents_edge", self.host.networks)

    def test_foreign_core_network_directory_and_port(self):
        self.host.networks["aira-fixture_default"] = "other"
        self.refused("agents_project_conflict", 4)
        self.host.networks["aira-fixture_default"] = "aira-fixture"
        write(self.home / "agents/notes.txt", "mine")
        self.refused("agents_path_conflict", 4)
        self.assertEqual((self.home / "agents/notes.txt").read_text(), "mine")
        shutil.rmtree(self.home / "agents")
        self.host.busy_ports = {9884}
        result, _ = run(self.host, self.home, *OWN)
        self.assertEqual(result["error"]["code"], "port_conflict")


class FailureTests(Case):
    POINTS = ("attach", "connect", "status", "restart", "test")

    def test_every_failed_step_restores_config_closes_the_address_and_is_repeatable(self):
        for point in self.POINTS:
            for failure in (OSError("synthetic"), KeyboardInterrupt()):
                with self.subTest(point=point, failure=type(failure).__name__):
                    before = snapshot(self.home)
                    self.host.fail = {point: failure}
                    result, visible = run(self.host, self.home, *FUNNEL)
                    self.assertEqual(self.code(result), 1, result)
                    self.assertFalse(self.host.fail)
                    self.assert_restored(before)
                    self.assert_no_secrets(visible)
        self.setup_ok()

    def test_process_killed_at_each_step_is_undone_by_the_next_run(self):
        for point in self.POINTS:
            with self.subTest(point=point):
                before = snapshot(self.home)
                self.host.fail = {point: Killed()}
                with self.assertRaises(Killed):
                    run(self.host, self.home, *FUNNEL)
                self.assertTrue((self.home / "agents/journal.json").is_file())
                result, _ = run(self.host, self.home, "agents", "status")
                self.assertEqual(result["agents"]["setup"], "unfinished")
                result, _ = self.setup_ok()
                self.assertIn("undone first", result["warnings"][0])
                removed, _ = run(self.host, self.home, "agents", "remove", "--yes")
                self.assertEqual(removed["outcome"], "ok", removed)
                self.assertEqual(self.host.projects, {})
                # Removal turns the three keys off in place; everything else matches the start.
                (self.home / "config.yml").write_bytes(before["install/config.yml"])
                self.host.applied["aira-fixture"] = before["install/config.yml"].decode()
                self.assertEqual(snapshot(self.home), before)

    def test_leaking_route_and_trusted_forged_header_fail_the_public_test(self):
        for leaks, trusted in (({"/app/": 200}, True), ({"/health": 200}, True), ({"/mcp": 401}, True),
                               ({}, False)):
            before = snapshot(self.home)
            self.host.leaks, self.host.header_trusted, self.host.rate = leaks, trusted, 0
            result, _ = run(self.host, self.home, *FUNNEL)
            self.assertEqual(result["error"]["code"], "agents_public_check_failed", result)
            self.assert_restored(before)

    def test_settling_address_is_retried(self):
        fetch = self.host.fetch
        self.host.fetch = lambda *a, **k: (500, "") if self.host.clock < 30 else fetch(*a, **k)
        self.setup_ok()
        self.assertGreaterEqual(self.host.clock, 30)

    def test_failed_undo_exits_5_names_what_remains_and_remove_finishes(self):
        self.host.fail = {"test": OSError(), "down": OSError()}
        result, _ = run(self.host, self.home, *FUNNEL)
        self.assertEqual((result["error"]["code"], self.code(result)), ("agents_rollback_failed", 5))
        self.assertIn("connector project", result["error"]["message"])
        self.assertFalse(self.host.projects["aira-fixture-agents"]["running"])
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual(result["outcome"], "ok", result)
        self.assertEqual(self.host.projects, {})

    def test_owner_edits_during_setup_survive_the_undo_and_only_setup_keys_go_back(self):
        for had_block in (False, True):
            with self.subTest(had_block=had_block):
                config = self.home / "config.yml"
                if had_block:
                    config.write_text(config.read_text() + "\nagents:\n  explainPerDay: 3\n  enabled: 'off'\n")
                before = config.read_text()
                fetch = self.host.fetch

                def edit_then_fail(*args, **kwargs):
                    config.write_text(config.read_text().replace("\nllm:", "\n# owner edit\nllm:"))
                    self.host.fetch = fetch
                    raise OSError("synthetic")

                self.host.fetch = edit_then_fail
                result, _ = run(self.host, self.home, *FUNNEL)
                self.assertEqual(self.code(result), 1, result)
                self.assertEqual(config.read_text(), before.replace("\nllm:", "\n# owner edit\nllm:"))
                self.assertNotIn("AIRA_AGENTS_CONTAINER", (self.home / "compose.yml").read_text())
                self.assertEqual(self.host.projects, {})

    def test_owner_edit_after_a_kill_still_closes_the_address(self):
        self.host.fail = {"test": Killed()}
        with self.assertRaises(Killed):
            run(self.host, self.home, *FUNNEL)
        for name in ("config.yml", "compose.yml"):
            path = self.home / name
            path.write_text(path.read_text() + "# owner edit\n")
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual(result["outcome"], "ok", result)
        config = (self.home / "config.yml").read_text()
        self.assertIn("# owner edit", config)
        self.assertNotIn("publicUrl: 'https", config)
        compose = (self.home / "compose.yml").read_text()
        self.assertIn("# owner edit", compose)
        self.assertNotIn("AIRA_AGENTS_CONTAINER", compose)
        self.assertEqual(self.host.projects, {})


class RemoveTests(Case):
    def test_remove_closes_first_keeps_owner_data_and_leaves_no_resource(self):
        self.setup_ok()
        data = self.home / "data/standalone/kept"
        write(data, "people")
        start, ended, docker = len(self.host.calls), [], self.host.docker

        def watch(args, timeout_s=60):
            reply = docker(args, timeout_s)
            if args[-1] == "aira":
                ended.append(agents_setup.REMOVED_URL in self.host.applied["aira-fixture"])
            return reply

        self.host.docker = watch
        result, visible = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual(result["outcome"], "ok", result)
        order = [c[c.index("--project-name") + 2] if "--project-name" in c else (c[1] if c[0] == "owner" else "")
                 for c in self.host.calls[start:]]
        order = [v for v in order if v in ("exec", "stop", "up", "down")]
        self.assertLess(order.index("stop"), order.index("up"))
        self.assertLess(order.index("up"), order.index("down"))
        self.assertEqual((self.host.projects, self.host.held), ({}, set()))
        self.assertNotIn("aira-fixture-agents_edge", self.host.networks)
        self.assertFalse((self.home / "agents").exists())
        self.assertIn("enabled: 'off'", (self.home / "config.yml").read_text())
        # A core start with another address ends every connection, with no gateway.
        self.assertEqual(ended, [True, False])
        self.assertNotIn("AIRA_AGENTS_CONTAINER", (self.home / "compose.yml").read_text())
        hermes = self.root / "install-hermes"
        self.assertEqual(sorted(p.name for p in hermes.rglob("*aira*") if p.name != ".aira-attach.lock"), [])
        self.assertEqual(data.read_text(), "people")
        self.assertIn("admin console", " ".join(result["warnings"]))
        self.assert_no_secrets(visible)
        again, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertFalse(again["agents"]["changed"])

    def test_remove_dry_run_refusal_and_running_gateway_change_nothing(self):
        self.setup_ok()
        before = snapshot(self.home)
        for argv in (("--dry-run",), ()):
            run(self.host, self.home, "agents", "remove", *argv)
            self.assertEqual(snapshot(self.home), before)
        self.host.left_running = True
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertIn("gateway stop", result["error"]["recovery"])
        self.assertEqual(snapshot(self.home), before)
        self.assertTrue(self.host.projects["aira-fixture-agents"]["running"])

    def test_remove_killed_at_each_point_finishes_on_repeat(self):
        for point in ("stop", "restart", "down", "disconnect"):
            with self.subTest(point=point):
                self.setup_ok()
                self.host.fail = {point: Killed()}
                with self.assertRaises(Killed):
                    run(self.host, self.home, "agents", "remove", "--yes")
                refused, _ = run(self.host, self.home, *FUNNEL)
                self.assertEqual(refused["error"]["code"], "agents_removal_unfinished")
                result, _ = run(self.host, self.home, "agents", "remove", "--yes")
                self.assertEqual(result["outcome"], "ok", result)
                self.assertEqual((self.host.projects, self.host.held), ({}, set()))
                self.assertFalse(self.host.enabled(self.home))

    def test_status_is_read_only(self):
        self.setup_ok()
        before = sorted(p for p in self.root.rglob("*"))
        stopped, _ = run(self.host, self.home, "agents", "status")
        self.assertEqual((stopped["agents"]["capability"], stopped["agents"]["listener"]), (False, None))
        self.assertIn("no Hermes gateway", " ".join(stopped["warnings"]))
        self.host.left_running = True
        result, visible = run(self.host, self.home, "agents", "status")
        self.assertEqual(result["agents"] | {"service": None}, {
            "setup": "ready", "address": "funnel", "publicUrl": "https://aira-agents-ababab.fixture.ts.net",
            "adapter": True, "connector": "running", "provider": "signed_in", "capability": True, "listener": True,
            "service": None})
        self.assertEqual(sorted(p for p in self.root.rglob("*")), before)
        self.assert_no_secrets(visible)
        self.host.signed_in = False
        result, _ = run(self.host, self.home, "agents", "status")
        self.assertEqual(result["agents"]["provider"], "signed_out")
        self.assertTrue(result["warnings"])


class SecondInstallTests(Case):
    def test_second_install_has_its_own_project_device_and_address(self):
        other = make_install(self.root, "other", "cd" * 16, "aira-other", 29881)
        self.host = FakeHost(self.home, other)
        first, _ = self.setup_ok()
        second, _ = run(self.host, other, *FUNNEL)
        self.assertNotEqual(first["agents"]["publicUrl"], second["agents"]["publicUrl"])
        self.assertEqual(set(self.host.projects), {"aira-fixture-agents", "aira-other-agents"})
        before = snapshot(other)
        run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual(set(self.host.projects), {"aira-other-agents"})
        self.assertEqual(snapshot(other), before)


class GatewayWaitTests(Case):
    def test_a_gateway_that_is_never_started_is_undone(self):
        self.host.obeys = set()
        before = snapshot(self.home)
        result, _ = run(self.host, self.home, *FUNNEL)
        self.assertEqual((result["error"]["code"], self.code(result)), ("agents_not_ready", 1), result)
        self.assertIn("gateway start", "".join(self.host.said))
        self.assert_restored(before)

    def test_a_failure_with_the_gateway_started_asks_to_stop_it_before_the_adapter_comes_out(self):
        before = snapshot(self.home)
        self.host.leaks = {"/app/": 200}
        result, _ = run(self.host, self.home, *FUNNEL)
        self.assertEqual(self.code(result), 1, result)
        self.assertIn("gateway stop", "".join(self.host.said))
        self.assert_restored(before)

    def test_a_gateway_left_running_exits_5_with_the_address_closed(self):
        self.host.obeys, self.host.leaks = {"start"}, {"/app/": 200}
        result, _ = run(self.host, self.home, *FUNNEL)
        self.assertEqual((result["error"]["code"], self.code(result)), ("agents_rollback_failed", 5), result)
        self.assertIn("gateway adapter", result["error"]["message"])
        self.assertEqual(self.host.projects, {})
        self.assertFalse(self.host.enabled(self.home))
        status, _ = run(self.host, self.home, "agents", "status")
        self.assertIn("aira agents remove", " ".join(status["warnings"]))
        self.host.obeys = {"start", "stop"}
        removed, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual(removed["outcome"], "ok", removed)
        self.assertFalse((self.home / "agents").exists())

    def test_an_unexpected_error_still_closes_the_address(self):
        for point in ("connect", "test"):
            before = snapshot(self.home)
            self.host.fail = {point: AttributeError("synthetic")}
            result, _ = run(self.host, self.home, *FUNNEL)
            self.assertEqual(self.code(result), 1, result)
            self.assert_restored(before)


class ManagedRuntimeTests(Case):
    def test_all_three_refuse_by_name_and_create_nothing(self):
        write(self.home / "whatsapp/runtime.json", "{}")
        before, calls = sorted(self.root.rglob("*")), len(self.host.calls)
        for argv in (FUNNEL, ("agents", "setup", "--dry-run", "--address", "own"), ("agents", "setup"),
                     ("agents", "status"), ("agents", "remove", "--yes")):
            result, _ = run(self.host, self.home, *argv)
            self.assertEqual((result["error"]["code"], self.code(result)), ("agents_transport_unsupported", 4), argv)
            self.assertIn("managed WhatsApp runtime", result["error"]["message"])
        self.assertEqual(sorted(self.root.rglob("*")), before)
        self.assertEqual(self.host.calls[calls:], [])

    def test_remove_still_cleans_a_setup_that_was_left_there(self):
        self.setup_ok()
        write(self.home / "whatsapp/runtime.json", "{}")
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual(result["outcome"], "ok", result)
        self.assertEqual(self.host.projects, {})


class UnknownStateTests(Case):
    def test_a_lost_or_unreadable_journal_still_closes_the_project(self):
        for damage in (lambda p: p.unlink(), lambda p: p.write_text("{")):
            self.setup_ok()
            damage(self.home / "agents/journal.json")
            result, _ = run(self.host, self.home, "agents", "remove", "--yes")
            self.assertEqual(result["outcome"], "ok", result)
            self.assertEqual(self.host.projects, {})
            self.assertFalse(self.host.enabled(self.home))
            self.assertFalse((self.home / "agents").exists())

    def test_our_project_name_from_another_directory_is_left_and_reported(self):
        self.setup_ok()
        self.host.projects["aira-fixture-agents"]["file"] = "/moved/agents/compose.yml"
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual((result["error"]["code"], self.code(result)), ("agents_rollback_failed", 5), result)
        self.assertTrue(self.host.projects["aira-fixture-agents"]["running"])
        self.assertTrue((self.home / "agents/journal.json").is_file())

    def test_a_network_left_by_a_killed_start_is_removed(self):
        self.host.fail = {"connect": Killed()}
        with self.assertRaises(Killed):
            run(self.host, self.home, *FUNNEL)
        self.host.projects.clear()  # Killed before any container: only the network exists.
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual(result["outcome"], "ok", result)
        self.assertNotIn("aira-fixture-agents_edge", self.host.networks)


class KillTableTests(Case):
    """The process dies before every write, delete, container change and core call, one at a time."""

    def fresh(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.home = make_install(self.root)
        self.host = FakeHost(self.home)
        self.start = snapshot(self.home)

    def killed_at(self, number, argv):
        return killed_at(self.host, self.home, number, argv)

    def removed_clean(self, where):
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual(result["outcome"], "ok", (where, result))
        self.assertEqual((self.host.projects, self.host.held), ({}, set()), where)
        self.assertEqual(list(self.host.networks), ["aira-fixture_default"], where)
        self.assertFalse((self.home / "agents").exists(), where)
        self.assertFalse(self.host.enabled(self.home), where)
        config = (self.home / "config.yml").read_text()
        self.assertNotIn("https://aira-agents", config, where)
        self.assertNotIn("removed.invalid", config, where)
        self.assertNotIn("removed.invalid", self.host.applied["aira-fixture"], where)
        after = snapshot(self.home)
        after.pop("install/config.yml")
        self.assertEqual(after, {k: v for k, v in self.start.items() if k != "install/config.yml"}, where)

    def table(self, name, argv, prepare=lambda: None, after=None):
        number = 0
        while True:
            number += 1
            self.fresh()
            prepare()
            if not self.killed_at(number, argv):
                break
            (after or self.removed_clean)((name, number))
        print(f"\n  kill table {name}: {number - 1} points", end="", file=sys.__stderr__)
        self.assertGreater(number, 5, name)

    def test_setup_then_remove(self):
        self.table("setup funnel, then remove", FUNNEL)
        self.table("setup own, then remove", OWN)

    def test_setup_then_setup_again(self):
        def again(where):
            result, _ = run(self.host, self.home, *FUNNEL)
            self.assertEqual(result["outcome"], "ok", (where, result))
            self.assertEqual(result["agents"]["setup"], "ready", where)
            self.removed_clean(where)

        self.table("setup funnel, then setup", FUNNEL, after=again)

    def test_remove_then_remove(self):
        self.table("remove, then remove", ("agents", "remove", "--yes"), prepare=self.setup_ok)

    def test_undo_then_remove(self):
        def failing():
            self.host.leaks = {"/app/": 200}

        def heal(where):
            self.host.leaks = {}
            self.removed_clean(where)

        self.table("failed setup and its undo, then remove", FUNNEL, prepare=failing, after=heal)


def files(*roots):
    return {str(p): p.read_bytes() for root in roots for p in sorted(root.rglob("*"))
            if p.is_file() and p.name not in ("deploy.lock", ".aira-attach.lock")}


class OwnershipTests(Case):
    def test_files_this_command_did_not_make_are_never_deleted(self):
        write(self.home / "agents/compose.yml", "services:\n  connector: {}\n")
        write(self.home / "agents/notes.txt", "mine")
        refused, _ = run(self.host, self.home, *FUNNEL)
        self.assertEqual(refused["error"]["code"], "agents_path_conflict", refused)
        self.assertNotIn("agents remove", refused["error"]["recovery"])
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual((self.home / "agents/notes.txt").read_text(), "mine")
        self.assertTrue((self.home / "agents/compose.yml").is_file())
        self.assertIn("notes.txt", " ".join(result["warnings"]))

    def test_an_edited_file_stays_and_is_named(self):
        self.setup_ok()
        write(self.home / "agents/notes.txt", "mine")
        path = self.home / "agents/compose.yml"
        path.write_text(path.read_text() + "# owner edit\n")
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual(result["outcome"], "ok", result)
        self.assertEqual(sorted(p.name for p in (self.home / "agents").iterdir()), ["compose.yml", "notes.txt"])
        self.assertIn("compose.yml", " ".join(result["warnings"]))

    def test_a_copy_made_before_setup_cannot_remove_the_originals_adapter(self):
        copy = self.root / "copy"
        shutil.copytree(self.home, copy)
        self.setup_ok()
        hermes = self.root / "install-hermes"
        before = files(self.home, hermes), dict(self.host.projects)
        for argv in (("agents", "remove", "--yes"), FUNNEL):
            result, _ = run(self.host, copy, *argv)
            self.assertEqual(result["outcome"], "error", (argv, result))
        self.assertEqual((files(self.home, hermes), self.host.projects), before)
        self.assertEqual(self.host.stray, [])

    def test_a_copy_made_after_setup_changes_nothing(self):
        self.setup_ok()
        copy = self.root / "copy"
        shutil.copytree(self.home, copy)
        hermes = self.root / "install-hermes"
        before = files(self.home, hermes, copy), {k: dict(v) for k, v in self.host.projects.items()}
        for argv in (("agents", "remove", "--yes"), FUNNEL):
            result, _ = run(self.host, copy, *argv)
            self.assertEqual(result["error"]["code"], "agents_not_owned", (argv, result))
            self.assertIn(str(self.home), result["error"]["recovery"])
        status, _ = run(self.host, copy, "agents", "status")
        self.assertEqual(status["agents"]["setup"], "unknown")
        self.assertTrue(status["warnings"])
        self.assertEqual((files(self.home, hermes, copy), self.host.projects), before)
        self.assertEqual(self.host.stray, [])

    def test_a_moved_home_is_refused_until_it_is_moved_back(self):
        self.setup_ok()
        moved = self.root / "moved"
        self.home.rename(moved)
        self.host.core_owner["aira-fixture"] = moved
        result, _ = run(self.host, moved, "agents", "remove", "--yes")
        self.assertEqual(result["error"]["code"], "agents_not_owned", result)
        self.assertIn("Move", result["error"]["recovery"])
        moved.rename(self.home)
        self.host.core_owner["aira-fixture"] = self.home
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual(result["outcome"], "ok", result)

    def test_a_marker_that_names_another_route_is_not_touched(self):
        self.setup_ok()
        marker = self.root / "install-hermes/aira-agents-transport.json"
        value = json.loads(marker.read_text())
        write(marker, json.dumps({**value, "routeId": "00000000-0000-4000-8000-000000000009"}))
        before = files(self.root / "install-hermes")
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual(self.code(result), 5, result)
        self.assertEqual(files(self.root / "install-hermes"), before)


class ObservationTests(Case):
    def test_a_failed_listing_is_unknown_never_down(self):
        self.setup_ok()
        docker = self.host.docker

        def broken(args, timeout_s=60):
            return (1, "") if args[:2] == ["compose", "ls"] else docker(args, timeout_s)

        for answer in (broken, lambda args, timeout_s=60: (0, "garbage") if args[:2] == ["compose", "ls"]
                       else docker(args, timeout_s)):
            self.host.docker = answer
            result, visible = run(self.host, self.home, "agents", "status")
            self.assertEqual(result["agents"]["connector"], "unknown", result)
            self.assertNotIn("is down", visible)
            self.assertIn("may be open", " ".join(result["warnings"]))

    def test_status_with_a_lost_journal_and_record_still_finds_what_is_there(self):
        self.setup_ok()
        (self.home / "agents/journal.json").unlink()
        (self.home / "agents/owned.json").unlink(missing_ok=True)
        result, _ = run(self.host, self.home, "agents", "status")
        self.assertEqual((result["agents"]["setup"], result["agents"]["connector"]), ("unknown", "running"), result)
        self.assertIn("may be open", " ".join(result["warnings"]))
        self.assertIn("adapter", " ".join(result["warnings"]))
        removed, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual(removed["error"]["code"], "agents_not_owned", removed)


class RecoveryDataTests(Case):
    def fail_write_of(self, state, times=1):
        real, left = agents_setup.write_journal, [times]

        def write_journal(home, journal):
            if journal["state"] == state and left[0]:
                left[0] -= 1
                raise OSError("synthetic")
            real(home, journal)

        return patch.object(agents_setup, "write_journal", write_journal)

    def test_a_failed_ready_write_is_fully_undone(self):
        before = snapshot(self.home)
        with self.fail_write_of("ready"):
            result, _ = run(self.host, self.home, *FUNNEL)
        self.assertEqual(self.code(result), 1, result)
        self.assert_restored(before)

    def test_an_undo_without_its_saved_files_fails_loudly(self):
        self.host.fail = {"test": Killed()}
        with self.assertRaises(Killed):
            run(self.host, self.home, *FUNNEL)
        path = self.home / "agents/journal.json"
        journal = json.loads(path.read_text())
        del journal["files"]
        write(path, json.dumps(journal))
        result, visible = run(self.host, self.home, *FUNNEL)
        self.assertEqual((result["error"]["code"], self.code(result)), ("agents_rollback_failed", 5), result)
        self.assertIn("core configuration", result["error"]["message"])
        self.assertNotIn("were undone", visible)

    def test_a_lost_journal_still_takes_the_added_compose_line_out(self):
        self.setup_ok()
        (self.home / "agents/journal.json").unlink()
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual(result["outcome"], "ok", result)
        self.assertNotIn("AIRA_AGENTS_CONTAINER", (self.home / "compose.yml").read_text())

    def test_connections_end_even_without_an_agents_section(self):
        original = (self.home / "config.yml").read_bytes()
        self.setup_ok()
        (self.home / "config.yml").write_bytes(original)
        applied, docker = [], self.host.docker

        def watch(args, timeout_s=60):
            reply = docker(args, timeout_s)
            if args[-1] == "aira":
                applied.append(agents_setup.REMOVED_URL in self.host.applied["aira-fixture"])
            return reply

        self.host.docker = watch
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual(result["outcome"], "ok", result)
        self.assertEqual(applied, [True, False])
        self.assertEqual((self.home / "config.yml").read_bytes(), original)


class ProviderSignOutTests(Case):
    def test_a_failed_sign_out_is_reported_and_can_be_repeated(self):
        self.setup_ok()
        self.host.logout_fails = True
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual((result["error"]["code"], self.code(result)), ("agents_rollback_failed", 5), result)
        self.assertIn("provider sign-out", result["error"]["message"])
        self.assertFalse(self.host.projects["aira-fixture-agents"]["running"])
        self.assertTrue((self.home / "agents/state/node.json").is_file())
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual(self.code(result), 5, result)
        self.host.logout_fails = False
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual(result["outcome"], "ok", result)
        self.assertIn("signed-out device", " ".join(result["warnings"]))

    def test_a_connector_that_cannot_start_again_needs_one_explicit_repeat(self):
        self.setup_ok()
        self.host.projects["aira-fixture-agents"]["running"] = False
        self.host.start_fails = True
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual(self.code(result), 5, result)
        self.assertIn("admin console", result["error"]["recovery"])
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual(result["outcome"], "ok", result)
        warnings = " ".join(result["warnings"])
        self.assertIn("could not be signed out", warnings)
        self.assertNotIn("signed-out", warnings)

    def test_the_sign_in_link_is_printed_and_never_passed_on(self):
        self.host.signed_in = False
        self.host.sleep = lambda seconds: setattr(self.host, "signed_in", True)
        self.setup_ok()
        self.assertEqual(self.host.opened, [])


class SmallerFaultTests(Case):
    def test_an_owner_comment_keeps_their_setting_in_its_section(self):
        config = self.home / "config.yml"
        before = config.read_text()
        fetch = self.host.fetch

        def edit_then_fail(*args, **kwargs):
            config.write_text(config.read_text().replace("\nagents:\n", "\nagents:\n  # mine\n") + "  explainPerDay: 3\n")
            self.host.fetch = fetch
            raise OSError("synthetic")

        self.host.fetch = edit_then_fail
        run(self.host, self.home, *FUNNEL)
        after = config.read_text()
        self.assertTrue(after.startswith(before))
        self.assertRegex(after, r"(?m)^agents:\n  # mine\n  explainPerDay: 3$")

    def test_a_dated_backup_is_not_taken_for_a_staging_file(self):
        write(self.home / ".config.yml.20261231", "backup")
        self.setup_ok()
        run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual((self.home / ".config.yml.20261231").read_text(), "backup")

    def test_an_owner_api_that_answers_401_is_a_leak(self):
        self.host.leaks = {"/owner-api/core/health": 401}
        result, _ = run(self.host, self.home, *FUNNEL)
        self.assertEqual(result["error"]["code"], "agents_public_check_failed", result)


class HostOwnershipTests(unittest.TestCase):
    """The real host asks who owns the port before it sends any token."""

    def test_no_token_leaves_when_the_core_is_not_proved(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        home = make_install(Path(folder.name))
        manifest = install.read_manifest(home)
        host = agents_connector.Host()
        ports = {9881: ("127.0.0.1", manifest.corePort), 9890: ("127.0.0.1", manifest.sitePort)}
        cases = ({"project": None}, {"cid": None}, {"live": None},
                 {"live": {**ports, 9890: ("127.0.0.1", manifest.sitePort + 1)}})
        for case in cases:
            with self.subTest(case=case), \
                    patch.object(install, "_project", return_value=case.get("project", manifest.project)), \
                    patch.object(compose, "container_id", return_value=case.get("cid", "a" * 12)), \
                    patch.object(compose, "live_bindings", return_value=case.get("live", ports)), \
                    patch.object(compose, "probe_core", return_value=("ready",)), \
                    patch.object(compose, "probe_owner_standalone") as owner, \
                    patch.object(compose, "http_request") as http:
                self.assertIsNone(host.core_health(manifest, home, 1))
                self.assertEqual(host.core_post(manifest, home, {}), (-1, None))
                with self.assertRaises(results.CommandError):
                    host.select(home)
                self.assertEqual((owner.call_count, http.call_count), (0, 0))


def disk_full_from(number, start=lambda path, text: True):
    """Every write fails from the ``number``th one that ``start`` counts, and stays failing."""
    real, seen = install.atomic_write_text, [0]

    def write_text(path, text, *args, **kwargs):
        if seen[0] or start(path, text):
            seen[0] += 1
        if seen[0] >= number:
            raise OSError(errno.ENOSPC, "No space left on device")
        return real(path, text, *args, **kwargs)

    return patch.object(install, "atomic_write_text", write_text), seen


class ProviderAnswerTests(Case):
    def status_answers(self, body, code=0):
        docker = self.host.docker
        self.host.docker = lambda args, timeout_s=60: (
            (code, body) if "status" in args else docker(args, timeout_s))

    def test_an_answer_without_a_state_is_no_answer(self):
        self.setup_ok()
        self.host.left_running = True
        for body in ("{}", '{"BackendState": null}', '{"BackendState": 3}', "[]", '{"BackendState": "Starting"}'):
            with self.subTest(body=body):
                docker = self.host.docker
                self.status_answers(body)
                result, visible = run(self.host, self.home, "agents", "status")
                self.host.docker = docker
                self.assertEqual(result["agents"]["provider"], "unknown", result)
                self.assertNotIn("is down", visible)
                self.assertIn("may be open", " ".join(result["warnings"]))

    def test_only_a_stopped_state_is_signed_out(self):
        self.setup_ok()
        for state in ("NeedsLogin", "NeedsMachineAuth", "Stopped", "NoState"):
            self.status_answers(json.dumps({"BackendState": state}))
            result, _ = run(self.host, self.home, "agents", "status")
            self.assertEqual(result["agents"]["provider"], "signed_out", state)


class FullDiskTests(Case):
    def assert_closed(self, result, where):
        self.assertEqual((result["error"]["code"], self.code(result)), ("agents_rollback_failed", 5), (where, result))
        self.assertFalse(self.host.projects.get("aira-fixture-agents", {}).get("running"), where)
        for name in ("journal.json", "owned.json"):
            self.assertTrue((self.home / "agents" / name).is_file(), (where, name))

    def removes_clean(self, before, where):
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual(result["outcome"], "ok", (where, result))
        self.assertEqual((self.host.projects, self.host.held), ({}, set()), where)
        self.assertFalse(self.host.enabled(self.home), where)
        after = snapshot(self.home)
        after.pop("install/config.yml")
        self.assertEqual(after, {k: v for k, v in before.items() if k != "install/config.yml"}, where)

    def test_setup_on_a_disk_that_stays_full_from_the_ready_write_closes_the_address(self):
        before = snapshot(self.home)
        ready = lambda path, text: path.name == "journal.json" and '"state": "ready"' in text
        full, _ = disk_full_from(1, ready)
        with full:
            result, _ = run(self.host, self.home, *FUNNEL)
        self.assert_closed(result, "ready")
        self.assertIn("journal (cannot be written)", result["error"]["message"])
        self.removes_clean(before, "ready")

    def test_remove_on_a_full_disk_stops_the_connector_wherever_the_disk_fills(self):
        number = 0
        while True:
            number += 1
            self.setUp()
            before = snapshot(self.home)
            self.setup_ok()
            full, seen = disk_full_from(number)
            with full:
                result, _ = run(self.host, self.home, "agents", "remove", "--yes")
            if seen[0] < number:
                break
            self.assert_closed(result, number)
            self.removes_clean(before, number)
        self.assertGreater(number, 5)

    def test_a_setup_whose_first_journal_cannot_be_written_changes_nothing(self):
        before = snapshot(self.home)
        full, _ = disk_full_from(1, lambda path, text: path.name == "journal.json")
        with full:
            result, _ = run(self.host, self.home, *FUNNEL)
        self.assertEqual(self.code(result), 1, result)
        self.assertNotEqual(result["error"]["code"], "path_unwritable")
        self.assert_restored(before)


class AdapterStateTests(Case):
    NAMES = ("aira-agents-chats.json", "aira-agents-attempts.json", "aira-agents-tmp/kept")

    def test_state_files_that_were_there_before_setup_are_refused_and_kept(self):
        hermes = self.root / "install-hermes"
        for name in self.NAMES:
            write(hermes / name, "theirs")
        before = snapshot(self.home)
        result, _ = run(self.host, self.home, *FUNNEL)
        self.assertEqual((result["error"]["code"], self.code(result)), ("agents_path_conflict", 4), result)
        for name in self.NAMES:
            self.assertIn(name.split("/")[0], result["error"]["message"])
        self.assertEqual(snapshot(self.home), before)

    def test_state_files_that_appear_after_preflight_are_kept_too(self):
        hermes = self.root / "install-hermes"
        before = snapshot(self.home)

        def appear(prompt):
            write(hermes / self.NAMES[0], "theirs")
            return "y"

        self.host.ask = appear
        result, _ = run(self.host, self.home, "agents", "setup", "--address", "funnel")
        self.assertEqual(result["error"]["code"], "agents_path_conflict", result)
        self.assertEqual((hermes / self.NAMES[0]).read_text(), "theirs")
        (hermes / self.NAMES[0]).unlink()
        self.assertEqual(snapshot(self.home), before)


class SignOutFaultTests(Case):
    def fault(self, verb, error):
        docker = self.host.docker

        def faulty(args, timeout_s=60):
            if verb in args:
                raise error
            return docker(args, timeout_s)

        self.host.docker = faulty
        return docker

    def test_a_timeout_in_any_sign_out_call_still_stops_the_project(self):
        for verb in ("logout", "status"):
            with self.subTest(verb=verb):
                self.setUp()
                self.setup_ok()
                real = self.fault(verb, compose.RunError("timeout"))
                result, _ = run(self.host, self.home, "agents", "remove", "--yes")
                self.assertEqual(self.code(result), 5, result)
                self.assertIn("provider sign-out", result["error"]["message"])
                self.assertFalse(self.host.projects["aira-fixture-agents"]["running"])
                self.host.docker = real
                result, _ = run(self.host, self.home, "agents", "remove", "--yes")
                self.assertEqual(result["outcome"], "ok", result)

    def test_any_exception_still_stops_the_project(self):
        self.setup_ok()
        self.host.fail = {"logout": AttributeError("synthetic")}
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual(self.code(result), 5, result)
        self.assertFalse(self.host.projects["aira-fixture-agents"]["running"])

    def test_a_connector_that_exits_at_once_or_never_answers_ends_on_the_repeat(self):
        for exited in (True, False):
            with self.subTest(exited=exited):
                self.setUp()
                self.setup_ok()
                self.host.projects["aira-fixture-agents"]["running"] = not exited
                docker = self.host.docker
                self.host.docker = lambda args, timeout_s=60: (1, "") if "exec" in args else docker(args, timeout_s)
                result, _ = run(self.host, self.home, "agents", "remove", "--yes")
                self.assertEqual(self.code(result), 5, result)
                self.assertIn("admin console", result["error"]["recovery"])
                result, _ = run(self.host, self.home, "agents", "remove", "--yes")
                self.assertEqual(result["outcome"], "ok", result)
                self.assertIn("could not be signed out", " ".join(result["warnings"]))


class LostMarkerTests(Case):
    def lose_marker(self):
        self.setup_ok()
        self.hermes = self.root / "install-hermes"
        (self.hermes / "aira-agents-transport.json").unlink()

    def adapter_files(self):
        return sorted(p.name for p in self.hermes.rglob("*aira*") if p.name != ".aira-attach.lock")

    def test_remove_rebuilds_the_marker_and_takes_everything_out(self):
        before = None
        self.hermes = self.root / "install-hermes"
        before = snapshot(self.home)
        self.lose_marker()
        write(self.hermes / "aira-agents-chats.json", "[]")
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual(result["outcome"], "ok", result)
        self.assertEqual((self.adapter_files(), self.host.held), ([], set()))
        after = snapshot(self.home)
        after.pop("install/config.yml")
        self.assertEqual(after, {k: v for k, v in before.items() if k != "install/config.yml"})
        self.setup_ok()

    def test_helpers_of_the_recorded_digest_are_ours_after_a_release_changed(self):
        self.lose_marker()
        with patch.object(standalone_agents, "release_files", lambda root: (b"new common", b"new helper")):
            result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual(result["outcome"], "ok", result)
        self.assertEqual(self.adapter_files(), [])

    def test_unfamiliar_bytes_are_refused_and_the_record_is_kept(self):
        self.lose_marker()
        helper = self.hermes / "hermes-agent/gateway/aira_agents.py"
        helper.write_text("# someone else\n")
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual(self.code(result), 5, result)
        self.assertEqual(helper.read_text(), "# someone else\n")
        self.assertFalse((self.hermes / "aira-agents-transport.json").exists())
        record = json.loads((self.home / "agents/owned.json").read_text())
        self.assertIsNotNone(record["parentRouteId"])

    def test_a_running_gateway_is_asked_to_stop_also_without_a_marker(self):
        self.lose_marker()
        self.host.left_running = True
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertNotEqual(result["outcome"], "ok", result)
        self.assertTrue(self.adapter_files())


    def test_setup_never_writes_over_a_record_that_still_names_an_attach(self):
        self.hermes = self.root / "install-hermes"
        self.host.fail = {"attach": Killed()}
        with self.assertRaises(Killed):
            run(self.host, self.home, *FUNNEL)
        (self.home / "agents/journal.json").unlink()
        (self.hermes / "aira-agents-transport.json").unlink()
        record = (self.home / "agents/owned.json").read_bytes()
        result, _ = run(self.host, self.home, *FUNNEL)
        self.assertEqual((result["error"]["code"], self.code(result)), ("agents_attached", 4), result)
        self.assertIn("aira agents remove", result["error"]["recovery"])
        self.assertEqual((self.home / "agents/owned.json").read_bytes(), record)
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual((result["outcome"], self.adapter_files()), ("ok", []), result)


class UntouchedTests(Case):
    def test_a_setup_killed_before_its_first_journal_has_only_the_record_removed(self):
        config = self.home / "config.yml"
        config.write_text(config.read_text() + "\nagents:\n  enabled: 'off'\n  publicUrl: 'https://mine.example'\n"
                          "  clientIpHeader: 'x-mine'\n")
        before = snapshot(self.home)
        real = agents_setup.write_journal
        with patch.object(agents_setup, "write_journal", side_effect=Killed()):
            with self.assertRaises(Killed):
                run(self.host, self.home, *FUNNEL)
        self.assertTrue((self.home / "agents/owned.json").is_file())
        self.assertIs(agents_setup.write_journal, real)
        calls = len(self.host.calls)
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual(result["outcome"], "ok", result)
        self.assertEqual(snapshot(self.home), before)
        self.assertFalse((self.home / "agents").exists())
        self.assertFalse([c for c in self.host.calls[calls:] if c[-1] == "aira"])

    def test_the_compose_line_that_stays_is_said(self):
        self.setup_ok()
        docker = self.host.docker
        self.host.docker = lambda args, timeout_s=60: (
            (1, "") if args[:2] == ["image", "inspect"] else docker(args, timeout_s))
        result, _ = run(self.host, self.home, "agents", "remove", "--yes")
        self.assertEqual(result["outcome"], "ok", result)
        self.assertIn("AIRA_AGENTS_CONTAINER", " ".join(result["warnings"]))
        self.assertIn("AIRA_AGENTS_CONTAINER", (self.home / "compose.yml").read_text())


class ConfigTests(unittest.TestCase):
    def test_only_named_keys_change(self):
        text = "a: 1\nagents:\n  explainPerDay: 3\n  enabled: 'off'\n\n# note\nstorage:\n  path: /data\n"
        out = agents_setup.set_agents_config(text, agents_setup.config_values("on", "https://x.example", "h"))
        for line in ("  explainPerDay: 3", "  enabled: 'on'", "  publicUrl: 'https://x.example'", "storage:"):
            self.assertIn(line + "\n", out)
        self.assertEqual(out.count("enabled:"), 1)

    def test_unfamiliar_shapes_are_refused(self):
        for text in ("agents: {enabled: on}\n", "agents:\n    enabled: 'off'\n", "agents:\n  port: 1\n",
                     "agents:\nx: 1\nagents:\n"):
            with self.assertRaises(results.CommandError):
                agents_setup.set_agents_config(text, agents_setup.config_values("on"))


if __name__ == "__main__":
    unittest.main()
