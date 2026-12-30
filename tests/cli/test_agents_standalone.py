"""The agents adapter transaction and the host's public address probes. No provider or real gateway."""
import http.server
import json
import os
import socket
import subprocess
import sys
import threading
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from deploy.cli import agents_connector, configure, hermes, install, launcher, standalone_agents, standalone_photo
from deploy.cli.result import CommandError
from deploy.gateway import standalone_agents_patch

from agents_fakes import ADAPTER, REPO, FakeHost, fake_patch, make_install, snapshot, write


class ReleaseTests(unittest.TestCase):
    def test_the_real_module_offers_the_interface_and_accepts_the_release_pair(self):
        for name in ("patch_adapter", "restore_adapter", "classify_adapter", "helper_digest",
                     "verified_helper_digest"):
            self.assertTrue(callable(getattr(standalone_agents_patch, name)), name)
        digest = standalone_agents_patch.verified_helper_digest(*standalone_agents.release_files(str(REPO)))
        self.assertRegex(digest, r"^[0-9a-f]{64}$")

    def test_the_marker_fields_match_the_wrapper(self):
        source = (REPO / "deploy/gateway/standalone_agents_adapter.py").read_text()
        self.assertIn(f'MARKER = "{standalone_agents.MARKER}"', source)
        for field in ("schemaVersion", "state", "profile", "parentRouteId", "routeId", "helperSha256"):
            self.assertIn(f'"{field}"', source)


class AdapterTests(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = make_install(Path(folder.name))
        self.host = FakeHost(self.home)
        manifest = SimpleNamespace(project="aira-fixture")
        self.effects = self.host.adapter(lambda body: self.host.core_post(manifest, self.home, body))
        patcher = patch.object(standalone_agents, "patch_module", fake_patch)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.loc = standalone_agents.locate(self.home)
        self.args = SimpleNamespace(repo_root=str(REPO))
        self.record, self.save = {}, lambda record: None

    def test_attach_publishes_the_active_marker_last_and_detach_is_exact(self):
        before = snapshot(self.home)
        seen = []
        original = self.effects.core_post

        def post(body):
            seen.append((standalone_agents.read_json(self.loc["marker"])["state"], body["action"]))
            return original(body)

        self.effects.core_post = post
        standalone_agents.attach(self.args, self.loc, self.effects, "op1", self.record, self.save)
        self.assertEqual(seen, [("revoked", "connect")])
        self.assertEqual(self.loc["marker"].stat().st_mode & 0o777, 0o600)
        for name in (*standalone_agents.ADAPTER_STATE, "aira-agents-tmp/part"):  # Saved by the running adapter.
            write(self.loc["profileDir"] / name, "[]")
        self.assertEqual(standalone_agents.read_json(self.loc["marker"])["routeId"], self.record["routeId"])
        for name in ("common", "helper"):
            self.assertTrue(self.loc[name].is_file())
        self.assertTrue(standalone_agents.detach(self.args, self.loc, self.effects, self.record))
        self.assertEqual(seen[-1], ("revoked", "disconnect"))
        self.assertEqual(snapshot(self.home), before)
        self.assertEqual(self.host.held, set())

    def test_every_refusal_of_the_core_restores_the_exact_files(self):
        before = snapshot(self.home)
        self.effects.core_post = lambda body: (409, {"error": {"code": "agents_transport_unsupported"}})
        with self.assertRaises(CommandError):
            standalone_agents.attach(self.args, self.loc, self.effects, "op1", self.record, self.save)
        self.assertEqual(snapshot(self.home), before)

    def test_a_failed_disconnect_is_not_finished_while_the_receipt_names_the_route(self):
        standalone_agents.attach(self.args, self.loc, self.effects, "op1", self.record, self.save)
        original = self.effects.core_post
        # Agents already off: health would report no capability, but the receipt still names the route.
        self.effects.core_post = lambda body: (original(body) if body["action"] == "connect"
                                               else (409, {"error": {"code": "hermes_contract_failed"}}))
        with self.assertRaises(CommandError):
            standalone_agents.detach(self.args, self.loc, self.effects, self.record)
        self.assertTrue(self.loc["marker"].exists())
        self.effects.core_post = original
        self.assertTrue(standalone_agents.detach(self.args, self.loc, self.effects, self.record))
        self.assertEqual(self.host.held, set())

    def test_an_inert_marker_takes_the_held_route_from_the_idempotent_connect(self):
        standalone_agents.attach(self.args, self.loc, self.effects, "op1", self.record, self.save)
        marker = standalone_agents.read_json(self.loc["marker"])
        standalone_agents._write_marker(self.loc, {**marker, "routeId": standalone_agents.INERT_ROUTE})
        actions, original = [], self.effects.core_post
        self.effects.core_post = lambda body: (actions.append(body["action"]), original(body))[1]
        self.assertTrue(standalone_agents.detach(self.args, self.loc, self.effects, self.record))
        self.assertEqual(actions, ["connect", "disconnect"])

    def test_a_receipt_for_another_parent_or_none_needs_no_core_call(self):
        standalone_agents.attach(self.args, self.loc, self.effects, "op1", self.record, self.save)
        write(self.home / "data/standalone/hermes-agents.json", '{"schemaVersion":1,"state":"disconnected"}')
        self.effects.core_post = lambda body: self.fail("no core call expected")
        self.assertTrue(standalone_agents.detach(self.args, self.loc, self.effects, self.record))

    def test_running_gateway_and_foreign_files_are_left_alone(self):
        before = snapshot(self.home)
        self.host.gateway_running = True
        with self.assertRaises(CommandError) as caught:
            standalone_agents.attach(self.args, self.loc, self.effects, "op1", self.record, self.save)
        self.assertIn("gateway stop", caught.exception.recovery)
        self.assertEqual(snapshot(self.home), before)
        self.host.gateway_running = False
        write(self.loc["helper"], "# someone else\n", 0o644)
        with self.assertRaises(CommandError):
            standalone_agents.attach(self.args, self.loc, self.effects, "op2", self.record, self.save)
        self.assertEqual(self.loc["helper"].read_text(), "# someone else\n")

    def test_photo_files_are_required(self):
        self.effects.parent = lambda args: {"photoOverlay": False}
        with self.assertRaises(CommandError) as caught:
            standalone_agents.attach(self.args, self.loc, self.effects, "op1", self.record, self.save)
        self.assertEqual(caught.exception.code, "agents_photo_files_missing")
        self.assertIn("attach-web-photos", caught.exception.recovery)

    def test_unfamiliar_adapter_edit_is_not_overwritten_by_detach(self):
        standalone_agents.attach(self.args, self.loc, self.effects, "op1", self.record, self.save)
        native = self.loc["sourceDir"] / ADAPTER
        native.write_text(native.read_text() + "# owner edit\n")
        with patch.object(standalone_agents, "patch_module",
                          lambda: SimpleNamespace(**{**vars(fake_patch()),
                                                     "classify_adapter": lambda body: "unsupported"})):
            with self.assertRaises(CommandError):
                standalone_agents.detach(self.args, self.loc, self.effects, self.record)
        self.assertIn("# owner edit", native.read_text())
        self.assertTrue(self.loc["marker"].exists())


class InstalledLauncherTests(unittest.TestCase):
    """The bundle alone: no checkout on the path."""

    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.env = {"PATH": os.environ["PATH"], "HOME": str(self.root / "user"), "PYTHONDONTWRITEBYTECODE": "1"}
        (self.root / "user").mkdir(mode=0o700)
        with patch.dict(os.environ, self.env):
            self.runtime, self.shim, _ = launcher.install_runtime(str(REPO))

    def run_python(self, *args):
        return subprocess.run([sys.executable, *args], env=self.env, cwd=self.root, capture_output=True, text=True,
                              timeout=60)

    def test_the_command_runs_and_explains_the_managed_runtime(self):
        home = make_install(self.root)
        write(home / "whatsapp/runtime.json", "{}")
        for argv in (("status",), ("setup", "--dry-run", "--address", "funnel"), ("remove", "--yes")):
            result = self.run_python(str(self.shim), "agents", *argv, "--home", str(home), "--json")
            self.assertEqual(result.returncode, 4, result.stdout + result.stderr)
            self.assertEqual(json.loads(result.stdout)["error"]["code"], "agents_transport_unsupported")

    def test_it_carries_every_file_the_commands_read(self):
        probe = """
import sys, types
sys.path.insert(0, sys.argv[1])
from cli import agents_connector, hermes, install, standalone_agents
pair = standalone_agents.release_files(None)
print(standalone_agents.patch_module().verified_helper_digest(*pair))
assert hermes.agents_patch_module() and hermes.photo_patch_module()
manifest = types.SimpleNamespace(project="p", installId="a" * 32)
for address in ("funnel", "own"):
    home = install.canonical(sys.argv[2]) / address
    home.mkdir(mode=0o700)
    agents_connector.Connector(None, home, manifest, address).write_files({})
"""
        result = self.run_python("-c", probe, str(self.runtime), str(self.root))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(),
                         standalone_agents_patch.VERIFIED_HELPER_DIGESTS[-1])
        self.assertTrue((self.root / "funnel/agents/serve/serve.json").is_file())


class AttachRefusalTests(unittest.TestCase):
    """attach-hermes and attach-web-photos while the generation is installed."""

    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name).resolve()
        self.home = make_install(root)
        self.hermes = root / "install-hermes"
        write(self.hermes / standalone_agents.MARKER, "{}")

    def attach(self, hermes_home, apply=True):
        manifest = install.read_manifest(self.home)
        selection = {"home": self.home, "manifest": manifest,
                     "bindings": {9881: ("h", manifest.corePort), 9890: ("h", manifest.sitePort)}}
        args = SimpleNamespace(home=str(self.home), repo_root=str(REPO), apply=apply, yes=True, profile="default",
                               protocol="v2", hermes_home=str(hermes_home),
                               hermes_dir=str(self.hermes / "hermes-agent"))
        report = {"state": {"service": "running", "installation": "installed"}}
        with patch.object(configure, "selected_api", return_value=selection), \
                patch.object(install, "observe", return_value=report), \
                patch.object(hermes, "_process", side_effect=LookupError("past the check")):
            return hermes.run_attach(args, "0" * 32) if apply else hermes._plan(args)

    def test_attach_hermes_refuses_to_apply_and_still_plans(self):
        result = self.attach(self.hermes)
        self.assertEqual(result["error"]["code"], "agents_attached", result)
        self.assertIn("aira agents remove", result["error"]["recovery"])
        with self.assertRaisesRegex(LookupError, "past the check"):
            self.attach(self.hermes, apply=False)

    def test_the_attached_root_counts_when_another_is_named(self):
        other = self.hermes.parent / "other"
        (other / "hermes-agent").mkdir(parents=True)
        self.assertEqual(self.attach(other)["error"]["code"], "agents_attached")

    def test_web_photos_cannot_connect_but_can_be_revoked(self):
        plan = ({"home": self.home, "sourceDir": self.hermes / "hermes-agent", "profileDir": self.hermes}, {})

        def photos(**flags):
            args = SimpleNamespace(home=str(self.home), repo_root=str(REPO), yes=True, **flags)
            with patch.object(standalone_photo, "_parent", return_value=plan):
                standalone_photo.run_attach(args, "op")

        with self.assertRaises(CommandError) as caught:
            photos(apply=True, disable=False)
        self.assertEqual(caught.exception.code, "agents_attached")
        for flags in ({"apply": True, "disable": True}, {"apply": False, "disable": False}):
            with self.assertRaises(FileNotFoundError):  # Planning went on, to the adapter files.
                photos(**flags)


class ProbeTests(unittest.TestCase):
    def test_fetch_follows_no_redirect_and_keeps_the_host_name(self):
        seen = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                seen.append(self.headers["Host"])
                self.send_response(301)
                self.send_header("Location", "https://elsewhere.invalid/")
                self.end_headers()

            def log_message(self, *_):
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        thread = threading.Thread(target=server.handle_request)
        thread.start()
        url = f"http://127.0.0.1:{server.server_port}/healthz"
        self.assertEqual(agents_connector.Host().fetch("GET", url), (301, "https://elsewhere.invalid/"))
        thread.join(5)
        self.assertEqual(seen, [f"127.0.0.1:{server.server_port}"])

    def test_a_tailnet_answer_is_replaced_by_the_public_record(self):
        sent = []

        class Resolver:
            def __init__(self, *_):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *_):
                pass

            def settimeout(self, _):
                pass

            def sendto(self, query, address):
                sent.append((query, address))

            def recv(self, _):
                query = sent[0][0]
                record = b"\xc0\x0c\x00\x01\x00\x01\x00\x00\x00\x3c\x00\x04" + bytes([93, 184, 216, 34])
                return query[:2] + b"\x81\x80\x00\x01\x00\x01\x00\x00\x00\x00" + query[12:] + record

        tailnet = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("100.100.1.1", 443))]
        with patch.object(agents_connector.socket, "getaddrinfo", return_value=tailnet), \
                patch.object(agents_connector.socket, "socket", Resolver):
            self.assertEqual(agents_connector.public_address("a.b.ts.net"), "93.184.216.34")
        self.assertEqual(sent[0][1], ("1.1.1.1", 53))


if __name__ == "__main__":
    unittest.main()
