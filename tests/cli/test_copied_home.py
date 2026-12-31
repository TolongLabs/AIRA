"""A copied installation carries the original's project name: no owner token goes to the original's core."""

import json
import os
import shlex
import shutil
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from deploy.cli import compose, configure, install, login
from deploy.cli.result import CommandError

HEALTH = {"status": "ready", "schemaVersion": 1, "installationMode": "standalone",
          "configuration": "setup_required", "chatbot": "inactive"}


class CopiedHome(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        self.original, self.copy = root / "original", root / "copy"
        self.original.mkdir(mode=0o700)
        for name in ("compose.yml", ".env", "config.yml"):
            (self.original / name).write_text("AIRA_INSTALL_MODE='standalone'\n" if name == ".env" else "x\n")
        private = self.original / "data" / "standalone"
        private.mkdir(mode=0o700, parents=True)
        (private / "owner.token").write_text("ab" * 32 + "\n")
        os.chmod(private / "owner.token", 0o600)
        install.write_manifest(self.original, install.Manifest(
            installId="1" * 32, project="aira-original", management="stable", release="stable",
            imageId="sha256:" + "a" * 64, sitePort=9890, corePort=9881, uid=os.geteuid(), gid=os.getegid(),
            stage="installed"))
        shutil.copytree(self.original, self.copy)
        self.state, self.calls, self.sent = "running", [], []
        self.files = str(self.original / "compose.yml")
        for target, name, fake in (
                (compose, "run", self.docker), (compose, "http_get_json", self.get),
                (compose, "http_request", lambda *a, **k: (200, b"<html>", "ok")),
                (compose, "probe_core", lambda *a, **k: ("ready", HEALTH)),
                (install, "check_persistence", lambda *a, **k: ("verified", ""))):
            patcher = patch.object(target, name, side_effect=fake)
            patcher.start()
            self.addCleanup(patcher.stop)

    def docker(self, args, timeout_s=90, env=None):
        self.calls.append(args)
        if args[1:3] == ["compose", "ls"]:
            return 0, json.dumps([{"Name": "aira-original",
                                   "ConfigFiles": self.files}]), ""
        if "ps" in args:
            return 0, json.dumps([{"ID": "c" * 64, "State": self.state}]), ""
        if "port" in args:
            return 0, "127.0.0.1:" + ("9890\n" if args[-1] == "9890" else "9881\n"), ""
        if args[1] == "inspect" and "PortBindings" in args[args.index("--format") + 1]:
            return 0, json.dumps({f"{p}/tcp": [{"HostIp": "127.0.0.1", "HostPort": p}] for p in ("9890", "9881")}), ""
        return 0, "sha256:" + "a" * 64, ""

    def get(self, url, timeout_s=3, headers=None):
        if headers and "X-TolongAI-Token" in headers:
            self.sent.append(url)
        return 200, HEALTH, "ok"

    def assert_refused(self, call):
        with self.assertRaises(CommandError) as caught:
            call()
        self.assertEqual(caught.exception.code, "service_unverified")
        self.assertEqual(self.sent, [])

    def test_selected_api_needs_the_project_of_this_home(self):
        self.assert_refused(lambda: configure.selected_api(str(self.copy)))
        self.assertEqual(configure.selected_api(str(self.original))["base"], "http://127.0.0.1:9890")

    def test_selected_api_keeps_the_stopped_error(self):
        self.state = "exited"
        for home in (self.original, self.copy):
            with self.assertRaises(CommandError) as caught:
                configure.selected_api(str(home))
            self.assertEqual(caught.exception.code, "service_stopped")

    def test_status_of_a_copy_sends_no_token(self):
        report = install.observe(self.copy, install.read_manifest(self.copy))
        self.assertEqual(self.sent, [])
        self.assertEqual(report["state"]["service"], "unhealthy")
        self.assertTrue(any(w.startswith("service_unverified") for w in report["warnings"]), report["warnings"])
        report = install.observe(self.original, install.read_manifest(self.original))
        self.assertEqual(report["state"]["service"], "running")
        self.assertEqual(len(self.sent), 1)

    def test_the_refusal_names_the_compose_file_that_must_be_listed(self):
        with self.assertRaises(CommandError) as caught:
            configure.selected_api(str(self.copy))
        wanted = str(self.copy / "compose.yml")
        self.assertIn("exactly " + wanted, caught.exception.message)
        for cause in ("moved", "move it back", "copy", "--home"):
            self.assertIn(cause, caught.exception.recovery)
        # Only a listing tells an extra file from a copy or a move, where a new container could lose the data.
        self.assertNotIn("recreate", caught.exception.recovery)
        self.assertNotIn("aira doctor", caught.exception.recovery)

    def test_an_extra_compose_file_gets_the_command_that_leaves_it_out(self):
        self.files = f"{self.original / 'compose.yml'},{self.original / 'compose.override.yml'}"
        with self.assertRaises(CommandError) as caught:
            configure.selected_api(str(self.original))
        self.assertEqual((caught.exception.code, self.sent), ("service_unverified", []))
        text, _, command = caught.exception.recovery.partition("\n")
        self.assertIn("compose.override.yml", text)
        words = shlex.split(command)
        self.assertEqual([words[i + 1] for i, word in enumerate(words) if word == "-f"],
                         [str(self.original / "compose.yml")])
        self.assertEqual(words[words.index("--project-name") + 1], "aira-original")
        self.assertIn("--force-recreate", words)

    def test_verification_of_a_copy_sends_no_token(self):
        self.assert_refused(lambda: install._verify(
            self.copy, install.read_manifest(self.copy), "standalone", "aira-original", [], []))

    def test_new_token_of_a_copy_restarts_and_sends_nothing(self):
        path = self.copy / "data" / "standalone" / "owner.token"
        before = path.read_text()
        self.assert_refused(lambda: login.replace_owner_token(
            self.copy, install.read_manifest(self.copy), path, {"port": 9890}, True))
        self.assertEqual(path.read_text(), before)
        self.assertFalse([call for call in self.calls if "restart" in call])

    def test_setup_of_a_copy_touches_nothing(self):
        for self.state in ("running", "exited"):
            del self.calls[:]
            args = SimpleNamespace(home=str(self.copy), site_port=None, core_port=None, image=None, repo_root=None)
            with patch.object(install, "preflight", return_value=[]), \
                    patch.object(compose, "probe_core", side_effect=AssertionError("asked the original")):
                result, _ = install.run_setup(args)
            self.assertEqual(result["error"]["code"], "service_unverified", result)
            self.assertIn("exactly " + str(self.copy / "compose.yml"), result["error"]["message"])
            self.assertIn("move it back", result["error"]["recovery"])
            self.assertNotIn("recreate", result["error"]["recovery"])
            self.assertEqual(self.sent, [])
            self.assertEqual([c for c in self.calls if set(c) & {"up", "start", "stop"}], [])


if __name__ == "__main__":
    unittest.main()
