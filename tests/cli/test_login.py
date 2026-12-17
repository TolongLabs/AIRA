"""Contract tests for `aira login` (docs/trd/deployment.md#owner-sign-in). No Docker, network or real credential."""
import contextlib
import io
import os
import re
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from deploy.cli import compose, install, login, main
from deploy.cli.result import CommandError

SSH = "198.51.100.7 52344 100.64.0.10 22"


class Terminal(io.StringIO):
    """Captured output that reports itself as an interactive terminal."""

    def isatty(self):
        return True


def report(mode="legacy", service="running", url="http://127.0.0.1:9898/overview"):
    return {
        "mode": mode,
        "state": {"installation": "installed", "service": service},
        "checks": [],
        "warnings": [],
        "dashboard": {"url": url, "port": 9898, "sitePort": 9898} if service != "stopped" else None,
    }


class LoginTextTests(unittest.TestCase):
    def test_tunnel_forwards_the_same_port_to_this_ssh_session(self):
        self.assertEqual(login.tunnel_command("http://127.0.0.1:9898/overview", SSH, "owner"),
                         "ssh -N -o ExitOnForwardFailure=yes -L 9898:127.0.0.1:9898 owner@100.64.0.10")
        self.assertEqual(login.tunnel_command("http://127.0.0.1:9890/overview", "198.51.100.7 1 100.64.0.10 2222",
                                              "owner"),
                         "ssh -N -o ExitOnForwardFailure=yes -L 9890:127.0.0.1:9890 -p 2222 owner@100.64.0.10")

    def test_no_tunnel_off_ssh_or_for_a_private_address(self):
        self.assertIsNone(login.tunnel_command("http://127.0.0.1:9898/overview", None, "owner"))
        self.assertIsNone(login.tunnel_command("http://100.64.0.10:9898/overview", SSH, "owner"))
        self.assertIsNone(login.tunnel_command("http://127.0.0.1:9898/overview", "garbled", "owner"))
        # A value that is not an address and a port is never printed into a shell command.
        self.assertIsNone(login.tunnel_command("http://127.0.0.1:9898/overview", "a b $(id) 22", "owner"))
        self.assertIsNone(login.tunnel_command("http://127.0.0.1:9898/overview", "a b 100.64.0.10 22;x", "owner"))

    def test_token_appears_once_and_only_in_the_link_fragment(self):
        token = "f" * 64
        lines = login.sign_in_lines("http://127.0.0.1:9898/overview", token, Path("/h/.site-token"),
                                    ssh_connection=SSH, user="owner", host_name="box", new=False)
        text = "\n".join(lines)
        self.assertEqual(text.count(token), 1)
        self.assertIn(f"   http://127.0.0.1:9898/app/#token={token}", lines)
        self.assertIn("1. On your computer, run this and leave it open:", lines)
        self.assertIn("2. Open this link in your browser to sign in:", lines)
        self.assertIn("Token file: /h/.site-token", lines)
        self.assertNotIn("new owner token", text)

    def test_without_tunnel_the_link_is_step_one_and_new_is_announced(self):
        lines = login.sign_in_lines("http://100.64.0.10:9898/overview", "a" * 64, Path("/t"),
                                    ssh_connection=SSH, user="owner", host_name="box", new=True)
        self.assertIn("1. Open this link in your browser to sign in:", lines)
        self.assertIn("A new owner token is ready. Every signed-in browser must sign in again.", lines)


class NewTokenTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="aira-login-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def test_writes_a_private_64_hex_token_and_replaces_the_old_one(self):
        path = self.root / "brain" / ".site-token"
        path.parent.mkdir()
        path.write_text("old-token\n")
        token = login.new_owner_token(path)
        self.assertRegex(token, r"^[0-9a-f]{64}$")
        self.assertEqual(path.read_text(), token + "\n")
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)

    def test_refuses_to_follow_a_symlink(self):
        target = self.root / "elsewhere"
        target.write_text("x")
        link = self.root / ".site-token"
        link.symlink_to(target)
        with self.assertRaises(CommandError):
            login.new_owner_token(link)
        self.assertEqual(target.read_text(), "x")


class LoginCommandTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="aira-login-home-")
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)
        (self.home / "aira").mkdir()
        env = patch.dict(os.environ, {"HOME": str(self.home), "SSH_CONNECTION": SSH})
        env.start()
        self.addCleanup(env.stop)
        tty = patch.object(sys.stdin, "isatty", return_value=True)
        tty.start()
        self.addCleanup(tty.stop)

    def run_login(self, argv, fake_report):
        args = main.build_parser().parse_args(argv)
        buffer = Terminal()
        with (patch.object(main, "_report", return_value=(self.home / "aira", None, fake_report)),
              contextlib.redirect_stdout(buffer)):
            result = main.cmd_login(args, "opref123")
        return result, buffer.getvalue()

    def test_json_and_non_tty_are_refused_without_reading_or_printing_a_token(self):
        for argv, tty in ((["login", "--json"], True), (["login"], False)):
            args = main.build_parser().parse_args(argv)
            buffer = Terminal() if tty else io.StringIO()
            with (patch.object(install, "read_owner_token", side_effect=AssertionError("must not read")),
                  contextlib.redirect_stdout(buffer)):
                with self.assertRaises(CommandError) as ctx:
                    main.cmd_login(args, "opref123")
            self.assertEqual(ctx.exception.code, "owner_auth_failed")
            self.assertEqual(buffer.getvalue(), "")

    def test_a_missing_token_is_not_made_silently_and_points_to_new(self):
        # observe() marks the service unhealthy when its owner check cannot read the token.
        result, out = self.run_login(["login"], report(service="unhealthy"))
        self.assertEqual(result["outcome"], "error")
        self.assertIn("aira login --new", result["error"]["recovery"])
        self.assertEqual(out, "")
        self.assertFalse(install.legacy_token_file().exists())

    def test_new_works_while_the_old_token_is_missing_and_proves_the_new_one(self):
        with patch.object(compose, "probe_owner_legacy", return_value=True) as probe:
            result, out = self.run_login(["login", "--new"], report(service="unhealthy"))
        token = install.legacy_token_file().read_text().strip()
        probe.assert_called_once_with("http://127.0.0.1:9898", token)
        self.assertIn(f"http://127.0.0.1:9898/app/#token={token}", out)
        self.assertIn("A new owner token is ready.", out)
        self.assertEqual(result["login"], {"tokenFile": str(install.legacy_token_file()), "newToken": True})
        self.assertNotIn(token, repr(result))

    def test_new_is_refused_while_a_dashboard_settings_change_is_pending(self):
        state = self.home / "aira" / ".dashboard-settings" / "state.json"
        state.parent.mkdir(parents=True)
        state.write_text('{"phase": "pending"}')
        with patch.object(compose, "probe_owner_legacy", side_effect=AssertionError("must not probe")):
            with self.assertRaises(CommandError) as ctx:
                self.run_login(["login", "--new"], report())
        self.assertEqual(ctx.exception.code, "settings_pending")
        self.assertFalse(install.legacy_token_file().exists())

    def test_a_token_a_link_cannot_carry_is_refused(self):
        path = install.legacy_token_file()
        path.parent.mkdir(parents=True)
        path.write_text("abc+def/ghi=jklmnop\n")
        path.chmod(0o600)
        with self.assertRaises(CommandError) as ctx:
            self.run_login(["login"], report())
        self.assertIn("aira login --new", ctx.exception.recovery)

    def test_legacy_reads_an_existing_token_without_changing_it(self):
        path = install.legacy_token_file()
        path.parent.mkdir(parents=True)
        path.write_text("legacy-owner-fixture-token\n")
        path.chmod(0o600)
        with patch.object(compose, "probe_owner_legacy", side_effect=AssertionError("no probe without --new")):
            _, out = self.run_login(["login"], report())
        self.assertIn("#token=legacy-owner-fixture-token", out)
        self.assertEqual(path.read_text(), "legacy-owner-fixture-token\n")

    def test_new_token_that_the_owner_service_refuses_is_an_error_without_a_link(self):
        with patch.object(compose, "probe_owner_legacy", return_value=False):
            with self.assertRaises(CommandError) as ctx:
                self.run_login(["login", "--new"], report())
        self.assertEqual(ctx.exception.code, "owner_auth_failed")

    def test_standalone_new_restarts_the_core_and_proves_the_token(self):
        with (patch.object(install, "_project", return_value="aira"),
              patch.object(compose, "compose_run", return_value=(0, "", "")) as run,
              patch.object(compose, "probe_owner_standalone", return_value=(True, {})) as probe):
            result, out = self.run_login(["login", "--new"], report(mode="standalone"))
        self.assertEqual(run.call_args.args[2], ["restart", "aira"])
        token = (self.home / "aira" / "data" / "standalone" / "owner.token").read_text().strip()
        self.assertEqual(probe.call_args.args, (9898, token))
        self.assertTrue(re.fullmatch(r"[0-9a-f]{64}", token))
        self.assertIn("A new owner token is ready.", out)
        self.assertTrue(result["login"]["newToken"])

    def test_standalone_restart_failure_puts_the_old_token_back(self):
        path = self.home / "aira" / "data" / "standalone" / "owner.token"
        path.parent.mkdir(parents=True)
        path.write_text("b" * 64 + "\n")
        path.chmod(0o600)
        with (patch.object(install, "_project", return_value="aira"),
              patch.object(compose, "compose_run", side_effect=compose.RunError("timeout")),
              patch.object(compose, "probe_owner_standalone", return_value=(False, {}))):
            with self.assertRaises(CommandError) as ctx:
                self.run_login(["login", "--new"], report(mode="standalone"))
        self.assertEqual(ctx.exception.code, "owner_auth_failed")
        self.assertEqual(path.read_text(), "b" * 64 + "\n")

    def test_a_timed_out_restart_that_took_the_new_token_keeps_it(self):
        path = self.home / "aira" / "data" / "standalone" / "owner.token"
        path.parent.mkdir(parents=True)
        path.write_text("b" * 64 + "\n")
        path.chmod(0o600)
        with (patch.object(install, "_project", return_value="aira"),
              patch.object(compose, "compose_run", side_effect=compose.RunError("timeout")),
              patch.object(compose, "probe_owner_standalone", return_value=(True, {}))):
            result, out = self.run_login(["login", "--new"], report(mode="standalone"))
        token = path.read_text().strip()
        self.assertNotEqual(token, "b" * 64)
        self.assertIn(f"/app/#token={token}", out)
        self.assertTrue(result["login"]["newToken"])

    def test_stopped_service_is_an_error(self):
        result, _ = self.run_login(["login"], report(service="stopped"))
        self.assertEqual(result["error"]["code"], "service_stopped")
