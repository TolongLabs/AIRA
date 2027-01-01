"""Contract tests for `aira whatsapp` (docs/trd/whatsapp-runtime.md). No Docker, network or real credential."""
import contextlib
import hashlib
import io
import json
import os
import re
import shutil
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from deploy.cli.result import CommandError, prereq_error
from deploy.cli import compose, hermes, install, launcher, main, update, whatsapp

REPO = Path(__file__).resolve().parents[2]
IMAGE = "sha256:" + "a" * 64
NEXT_IMAGE = "sha256:" + "b" * 64
SECRET = "not-a-real-value"
OBSERVE = install.observe
FILES = {name: f"// fixture {name}\n".encode() for name in ("bridge.js", "package.json", "package-lock.json")}


def tree(root):
    return {str(p.relative_to(root)): (os.readlink(p) if p.is_symlink() else p.read_bytes() if p.is_file() else None)
            for p in sorted(root.rglob("*"))}


class Docker:
    """Fake process runner. Every child output carries a sentinel that must never surface."""

    def __init__(self):
        self.calls, self.project, self.image, self.label = [], None, None, "1"
        self.npm_code, self.npm_error, self.interrupt, self.up_code = 0, "", None, 0
        self.registry, self.registry_code = b"", 0
        self.daemon, self.listing = "daemon-fixture-1", None
        self.other_mounts, self.ps_code, self.ps_out, self.total = {}, 0, None, None
        self.up_error, self.compose_ps, self.bundle = False, None, None
        self.totals, self.on_down, self.on_list = [], None, None
        self.running_state = "running"
        self.container, self.second, self.session = "c" * 64, None, None
        # The core's own Compose project, and the answers that an observation of it needs.
        self.core, self.core_ps, self.port_code, self.image_code = None, [], 0, 0
        self.core_id, self.core_state, self.port_shift = "f" * 64, "running", 0
        self.core_image_code, self.enabled, self.policy = 0, False, (0, "unless-stopped\n")

    def core_call(self, argv):
        if "ps" in argv:
            entry = {"ID": self.core_id, "State": self.core_state, "Service": "aira"}
            return 0, self.core_ps.pop(0) if self.core_ps else json.dumps([entry]), ""
        port = argv[-1]
        return self.port_code, f"127.0.0.1:{int(port) + self.port_shift}\n", ""

    def read_output(self, argv, limit, timeout_s):
        self.calls.append(argv)
        return self.registry_code, self.registry[:limit + 1]

    def __call__(self, argv, timeout_s=90, env=None):
        self.calls.append(argv)
        out, code = "", 0
        if "--env-file" in argv:
            return self.core_call(argv)
        if argv[1] == "inspect" and argv[-1] == "f" * 64 and "{{.Image}}" in argv:
            return self.core_image_code, IMAGE, ""
        if argv[1] == "inspect" and "{{json .State.Status}}" in argv[3]:
            ports = {f"{port}/tcp": [{"HostIp": "127.0.0.1", "HostPort": str(port + self.port_shift)}]
                     for port in (9881, 9890)}
            state = self.core_state if argv[-1] == self.core_id else "exited"
            return 0, json.dumps({"state": state, "ports": ports if state == "running" else {}}), ""
        if argv[1] == "inspect" and "{{json .HostConfig.PortBindings}}" in argv:
            return 0, json.dumps({f"{port}/tcp": [{"HostIp": "127.0.0.1", "HostPort": str(port)}]
                                  for port in (9881, 9890)}), ""
        if argv[0] == "systemctl" and self.enabled:
            return 0, "enabled\n", ""
        if argv[1] == "inspect" and "{{.HostConfig.RestartPolicy.Name}}" in argv:
            return (*self.policy, "")
        if argv[1] == "rm" and argv[-1] in [e["ID"] for e in self.entries()]:
            self.project = self.second = None
            return 0, "", ""
        if argv[1] == "ps" and "--filter" in argv:
            return 0, "".join(json.dumps(e) + "\n" for e in self.entries()), ""
        if argv[1:3] == ["image", "inspect"]:
            if self.label is None:
                return 1, "", SECRET
            out = self.label
        elif argv[1:3] == ["compose", "ls"]:
            listed = [p for p in (self.core, self.project) if p]
            out = json.dumps(listed) if self.listing is None else self.listing
        elif argv[1] == "run":
            mount = argv[argv.index("--mount") + 1]
            staging = Path(mount.split("source=")[1].split(",")[0])
            (staging / "node_modules" / ".bin").mkdir(parents=True)
            (staging / "node_modules" / "tool.js").write_text("x")
            (staging / "node_modules" / ".bin" / "tool").symlink_to("../tool.js")
            if self.interrupt == "run":
                raise KeyboardInterrupt
            return self.npm_code, SECRET, self.npm_error + SECRET
        elif argv[1] == "info":
            known = len(self.entries()) + len(self.other_mounts) if self.total is None else self.total
            if self.totals and "{{.Containers}}" in argv:
                known = self.totals.pop(0)
            out = str(known) if "{{.Containers}}" in argv else self.daemon
        elif argv[1] == "ps":
            if self.on_list and self.on_list():
                self.on_list = None
            ids = [e["ID"] for e in self.entries()] + list(self.other_mounts)
            return self.ps_code, "".join(i + "\n" for i in ids) if self.ps_out is None else self.ps_out, SECRET
        elif argv[1] == "inspect" and "{{json .Id}}" in argv[3]:
            own = {e["ID"]: [self.session, *filter(None, [self.second if e["ID"] == "d" * 64 else self.bundle])]
                   for e in self.entries()}
            out = "".join(json.dumps({"id": cid, "mounts": [{"Type": "bind", "Source": source} for source in
                                                             {**own, **self.other_mounts}[cid]]}) + "\n"
                          for cid in argv[4:])
        elif argv[1] == "inspect":
            code = self.image_code if "{{.Image}}" in argv else 0
            out = self.image if "{{.Image}}" in argv else json.dumps(
                [{"Type": "bind", "Destination": "/bridge",
                  "Source": self.second if argv[-1] == "d" * 64 else self.bundle}])
        elif argv[1] == "compose" and "up" in argv:
            if self.interrupt == "up":
                raise KeyboardInterrupt
            if self.up_error:
                return 1, SECRET, SECRET
            path = argv[argv.index("-f") + 1]
            self.bundle = json.loads(re.search(r"source: (\".*/runtime/.*\")", Path(path).read_text()).group(1))
            self.project = {"Name": argv[argv.index("--project-name") + 1], "ConfigFiles": path}
            self.image = next(x for x in (IMAGE, NEXT_IMAGE) if x in Path(path).read_text())
            code = self.up_code
        elif argv[1] == "compose" and "ps" in argv:
            if self.compose_ps is not None:
                return 0, self.compose_ps, ""
            out = json.dumps(self.entries())
        elif argv[1] == "compose" and "down" in argv:
            self.project = self.second = None
            if self.on_down:
                self.on_down()
        return code, out + ("" if out else SECRET), SECRET

    def entries(self):
        """The runtime's container, and the one a stopped replacement left beside it."""
        ids = [(self.container, self.running_state)] * bool(self.project) + [("d" * 64, "created")] * bool(self.second)
        return [{"ID": cid, "Service": "whatsapp", "State": state} for cid, state in ids]

    def ran(self, word):
        return [c for c in self.calls if word in c]


class WhatsAppTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="aira-wa-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.patch(patch.dict(os.environ, {
            "HOME": str(self.root), "PATH": os.environ.get("PATH", ""),
            "XDG_CONFIG_HOME": str(self.root / "config"), "XDG_STATE_HOME": str(self.root / "state")}, clear=True))
        self.repo = self.root / "repo"
        (self.repo / "deploy").mkdir(parents=True)
        shutil.copy(REPO / "deploy" / "whatsapp.compose.yml", self.repo / "deploy")
        self.registry = json.dumps({
            "schemaVersion": 1, "revision": "1" * 40, "source": "scripts/whatsapp-bridge",
            "files": [{"path": n, "sha256": hashlib.sha256(d).hexdigest()} for n, d in FILES.items()]}).encode()
        self.bundle_id = hashlib.sha256(self.registry).hexdigest()

        self.home = self.root / "install"
        self.home.mkdir(mode=0o700)
        (self.home / "data" / "standalone").mkdir(parents=True, mode=0o700)
        self.private("data/standalone/whatsapp-link.token", "ef" * 32 + "\n")
        self.private("data/standalone/owner.token", "ab" * 32 + "\n")
        self.private("data/standalone/gateway.token", "cd" * 32 + "\n")
        self.private("compose.yml", "core\n")
        self.private(".env", "AIRA_PORT=9881\n")
        self.private("config.yml", "gateway: {}\n")
        self.manifest = install.Manifest(
            installId="d" * 32, project="aira-fixture", imageId=IMAGE, sitePort=9890, corePort=9881,
            uid=os.geteuid(), gid=os.getegid(), stage="installed")
        install.write_manifest(self.home, self.manifest)
        hermes = self.root / ".hermes"
        (hermes / "session").mkdir(parents=True)
        (hermes / "config.yaml").write_text("unrelated: true\n")

        self.docker = Docker()
        self.docker.session = str(self.home / "whatsapp/session")
        self.docker.core = {"Name": "aira-fixture", "ConfigFiles": str(self.home / "compose.yml")}
        self.docker.registry = self.registry
        self.patch(patch.object(whatsapp, "_read_output", self.docker.read_output))
        self.state = {"installation": "installed", "service": "running", "hermes": "detected"}
        self.image_known, self.core_image = True, None
        self.downloads = []
        self.served = dict(FILES)
        self.free = 10 * 1024 ** 3
        self.patch(patch.object(compose, "run", self.docker))
        self.patch(patch.object(compose.shutil, "which", return_value="/usr/bin/docker"))
        self.patch(patch.object(install, "check_native_platform"))
        self.patch(patch.object(install, "observe", self.observe))
        # No test reaches the loopback port of an installation that may run on this host.
        self.patch(patch.object(compose, "http_request", return_value=(0, b"", "unreachable")))
        self.patch(patch.object(whatsapp, "download", self.download))
        self.patch(patch.object(whatsapp.shutil, "disk_usage", lambda _: SimpleNamespace(free=self.free)))

    def patch(self, patcher):
        patcher.start()
        self.addCleanup(patcher.stop)

    def private(self, name, text):
        path = self.home / name
        path.write_text(text)
        path.chmod(0o600)

    def observe(self, home, manifest, **options):
        return {"state": dict(self.state), "checks": [], "warnings": [], "mode": "standalone",
                "imageId": (self.core_image or manifest.imageId) if self.image_known else None,
                "dashboard": {"url": "http://127.0.0.1:9890/overview", "sitePort": 9890}, "project": manifest.project,
                "containerId": "f" * 64, "bindings": {9881: ("127.0.0.1", 9881), 9890: ("127.0.0.1", 9890)}}

    def download(self, url):
        self.downloads.append(url)
        data = self.served[url.rsplit("/", 1)[1]]
        if isinstance(data, BaseException):
            raise data
        return data

    def cli(self, *argv, json_out=True):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = main.main(["--home", str(self.home), *(["--json"] if json_out else []), "whatsapp", *argv],
                             repo_root=str(self.repo))
        log = self.root / "state" / "aira" / "operations.jsonl"
        everything = out.getvalue() + err.getvalue() + (log.read_text() if log.exists() else "")
        self.assertNotIn(SECRET, everything)
        self.assertNotIn("ab" * 32, everything)
        return code, json.loads(out.getvalue()) if json_out else out.getvalue()

    def prepare(self):
        return self.cli("prepare", "--apply", "--yes")

    def assert_error(self, outcome, name, exit_code):
        code, result = outcome
        self.assertEqual((result.get("error", {}).get("code"), code), (name, exit_code), result)

    def receipt(self):
        return json.loads((self.home / "whatsapp" / "runtime.json").read_text())

    def test_dry_run_writes_nothing(self):
        before = tree(self.home)
        code, result = self.cli("prepare", "--dry-run")
        self.assertEqual(code, 0, result)
        self.assertEqual(result["whatsapp"]["bundleId"], self.bundle_id)
        self.assertEqual(result["whatsapp"]["project"], "aira-fixture-whatsapp")
        self.assertEqual(result["whatsapp"]["network"], "aira-fixture_default")
        self.assertEqual(tree(self.home), before)
        self.assertFalse(self.downloads or self.docker.ran("npm") or self.docker.ran("up"))

    def refused(self, name, exit_code):
        before = tree(self.home)
        for flags in (("--dry-run",), ("--apply", "--yes")):
            self.assert_error(self.cli("prepare", *flags), name, exit_code)
        self.assertEqual(tree(self.home), before)
        self.assertFalse(self.downloads or self.docker.ran("npm") or self.docker.ran("up"))

    def test_refuses_legacy(self):
        self.manifest.mode = "legacy"
        install.write_manifest(self.home, self.manifest)
        self.refused("standalone_required", 4)

    def test_refuses_unhealthy_core(self):
        self.state["service"] = "unhealthy"
        self.refused("standalone_required", 4)

    def test_refuses_missing_link_credential(self):
        (self.home / "data/standalone/whatsapp-link.token").unlink()
        self.refused("standalone_required", 4)

    def test_refuses_unlabelled_image(self):
        self.docker.label = "<no value>"
        self.refused("image_unsupported", 3)
        self.assertEqual(self.docker.ran("inspect")[0][-1], IMAGE)

    def test_refuses_low_disk(self):
        self.free = 1024 ** 3 - 1
        self.refused("disk_space", 3)

    def test_refuses_connected_hermes_route(self):
        self.state["hermes"] = "connected"
        self.refused("hermes_route_active", 4)

    def test_refuses_hermes_receipts_that_are_not_a_disconnect(self):
        for name, text in (("hermes.json", '{"schemaVersion":1,"state":"connected"}'), ("attach-host.json", "{}")):
            self.private("data/standalone/" + name, text)
            self.refused("hermes_route_active", 4)
            (self.home / "data/standalone" / name).unlink()
        self.private("data/standalone/hermes.json", '{"schemaVersion":1,"state":"disconnected"}')
        self.private("data/standalone/attach-host.json", "{}")
        self.assertEqual(self.prepare()[0], 0)

    def test_refuses_foreign_directory_content(self):
        (self.home / "whatsapp").mkdir(mode=0o700)
        self.private("whatsapp/notes.txt", "mine")
        self.refused("whatsapp_state_conflict", 4)

    def test_refuses_symlinked_directory_and_session(self):
        outside = self.root / "outside"
        outside.mkdir(mode=0o700)
        (self.home / "whatsapp").symlink_to(outside)
        self.refused("whatsapp_state_conflict", 4)
        self.assertEqual(list(outside.iterdir()), [])
        (self.home / "whatsapp").unlink()
        self.assertEqual(self.prepare()[0], 0)
        (self.home / "whatsapp/session/link").symlink_to(outside)
        for command in ("prepare", "remove"):
            self.assert_error(self.cli(command, "--apply", "--yes"), "whatsapp_state_conflict", 4)

    def test_refuses_foreign_compose_project(self):
        self.docker.project = {"Name": "aira-fixture-whatsapp", "ConfigFiles": "/elsewhere/compose.yml"}
        self.refused("whatsapp_state_conflict", 4)
        self.assert_error(self.cli("remove", "--apply", "--yes"), "whatsapp_state_conflict", 4)
        self.assertFalse(self.docker.ran("down"))

    def test_apply_publishes_isolated_runtime(self):
        code, result = self.prepare()
        self.assertEqual(code, 0, result)
        root = self.home / "whatsapp"
        self.assertEqual(self.receipt(), {"schemaVersion": 1, "installId": "d" * 32, "bundleId": self.bundle_id,
                                          "imageId": IMAGE, "stage": "installed",
                                          "daemonId": "daemon-fixture-1", "bundles": {
                                              self.bundle_id: whatsapp.tree_id(root / "runtime" / self.bundle_id)}})
        self.assertEqual((root / "runtime.json").stat().st_mode & 0o777, 0o600)
        self.assertEqual((root / "session").stat().st_mode & 0o777, 0o700)
        self.assertEqual(sorted(p.name for p in root.iterdir()), ["compose.yml", "runtime", "runtime.json", "session"])
        self.assertEqual(self.downloads[0], "https://raw.githubusercontent.com/NousResearch/hermes-agent/"
                         + "1" * 40 + "/scripts/whatsapp-bridge/bridge.js")
        read, run = self.docker.ran("run")[0], self.docker.ran("npm")[0]
        for flag in ("--rm", "none", "--read-only", "ALL", "no-new-privileges"):
            self.assertIn(flag, read)
        self.assertEqual(read[-4:], ["--entrypoint", "cat", IMAGE, "/app/dist/src/whatsapp-runtime/bundle.json"])
        for flag in ("--rm", "--read-only", "--cap-drop", "no-new-privileges", "--memory"):
            self.assertIn(flag, run)
        self.assertEqual(run[-4:], [IMAGE, "ci", "--ignore-scripts", "--omit=dev"])
        self.assertEqual(run.count("--mount"), 1)
        self.assertEqual(self.docker.ran("up")[0][-4:], ["up", "-d", "--pull", "never"])
        text = (root / "compose.yml").read_text()
        for forbidden in ("ports:", "env_file", "docker.sock", f'"{self.home / "data"}"', "AIRA_BUILD_SHA", "@"):
            self.assertNotIn(forbidden, text)
        for required in (f'image: "{IMAGE}"', "read_only: true", "      - /data\n", "disable: true", "- ALL",
                         "no-new-privileges", "mem_limit: 512m",
                         "restart: unless-stopped", 'name: "aira-fixture_default"', self.bundle_id):
            self.assertIn(required, text)

    def test_repeat_changes_nothing(self):
        self.prepare()
        before, calls = tree(self.home), len(self.downloads)
        code, result = self.prepare()
        self.assertEqual(code, 0, result)
        self.assertFalse(result["whatsapp"]["changes"])
        self.assertEqual(tree(self.home), before)
        self.assertEqual((len(self.downloads), len(self.docker.ran("up")), len(self.docker.ran("npm"))), (calls, 1, 1))

    def test_image_change_recreates_the_container_without_downloading(self):
        self.prepare()
        calls = len(self.downloads)
        self.manifest.imageId = NEXT_IMAGE
        install.write_manifest(self.home, self.manifest)
        self.assertEqual(self.prepare()[0], 0)
        self.assertEqual((self.receipt()["imageId"], self.docker.image), (NEXT_IMAGE, NEXT_IMAGE))
        self.assertEqual((len(self.downloads), len(self.docker.ran("up"))), (calls, 2))

    def failed_before_publication(self, name, exit_code=1):
        self.assert_error(self.prepare(), name, exit_code)
        self.assertEqual(sorted(tree(self.home / "whatsapp")), ["runtime"])
        self.assertFalse(self.docker.ran("up"))

    def test_bad_downloads_publish_nothing(self):
        for data, name in ((b"tampered", "artifact_invalid"), (FILES["bridge.js"][:-3], "artifact_invalid"),
                           (b"x" * (whatsapp.MAX_FILE_BYTES + 1), "artifact_invalid"),
                           (ValueError("redirect refused"), "artifact_invalid"),
                           (urllib.error.URLError(SECRET), "artifact_unavailable")):
            self.served["bridge.js"] = data
            self.failed_before_publication(name)
        self.assertFalse(self.docker.ran("npm"))
        self.served = dict(FILES)
        self.assertEqual(self.prepare()[0], 0)

    def test_npm_failure_publishes_nothing(self):
        self.docker.npm_code = 1
        self.failed_before_publication("package_install_failed")
        self.docker.npm_error = "npm error code EINTEGRITY "
        self.failed_before_publication("artifact_invalid")

    def test_interrupted_package_install_cleans_up_then_repeats(self):
        self.docker.interrupt = "run"
        self.assert_error(self.prepare(), "operation_interrupted", 1)
        self.assertEqual(sorted(tree(self.home / "whatsapp")), ["runtime"])
        self.assertTrue(self.docker.ran("rm"))
        self.docker.interrupt = None
        self.assertEqual(self.prepare()[0], 0)

    def test_interrupted_start_stays_prepared_then_repeats(self):
        self.docker.interrupt = "up"
        self.assert_error(self.prepare(), "operation_interrupted", 1)
        self.assertEqual(self.receipt()["stage"], "prepared")
        self.docker.interrupt, self.docker.up_code = None, 1
        self.assert_error(self.prepare(), "service_start_failed", 1)
        self.docker.up_code = 0
        calls = len(self.downloads)
        self.assertEqual(self.prepare()[0], 0)
        self.assertEqual((self.receipt()["stage"], len(self.downloads)), ("installed", calls))

    def test_killed_around_publication_or_mid_stage_repeats(self):
        root = self.home / "whatsapp"
        rename = Path.rename
        for after in (False, True):
            def killed(path, target):
                if after:
                    rename(path, target)
                raise KeyboardInterrupt

            with patch.object(Path, "rename", killed):
                self.assert_error(self.prepare(), "operation_interrupted", 1)
            self.assertEqual(self.receipt()["stage"], "prepared")
            stage = root / f".stage-{self.manifest.installId}-partial"
            stage.mkdir(mode=0o700)
            (stage / "bridge.js").write_text("half")
            self.assertEqual(self.prepare()[0], 0)
            self.assertFalse(stage.exists())
            self.assertEqual(self.receipt()["stage"], "installed")
            self.assertEqual(self.cli("remove", "--apply", "--yes")[0], 0)

    def test_a_bundle_the_receipt_does_not_name_is_foreign(self):
        self.prepare()
        root = self.home / "whatsapp"
        other = root / "runtime" / ("a" * 64)
        shutil.copytree(root / "runtime" / self.bundle_id, other, symlinks=True)
        other.chmod(0o700)
        self.refuses_everything(root)
        shutil.rmtree(other)
        for name in ("runtime.json", "compose.yml"):
            (root / name).unlink()
        (root / "session").rmdir()
        self.docker.project = None
        self.refuses_everything(root)

    def refuses_everything(self, root):
        before = tree(root)
        for action in ("prepare", "remove"):
            self.assert_error(self.cli(action, "--apply", "--yes"), "whatsapp_state_conflict", 4)
        self.assertEqual(tree(root), before)

    def test_foreign_session_entries_and_hard_links_are_refused(self):
        self.prepare()
        root, outside = self.home / "whatsapp", self.root / "outside.json"
        outside.write_text("mine")
        outside.chmod(0o600)
        session = root / "session"
        for add, drop in ((lambda: (session / "notes").mkdir(), lambda: (session / "notes").rmdir()),
                          (lambda: (session / "a.txt").write_text("x"), lambda: (session / "a.txt").unlink()),
                          (lambda: os.link(outside, session / "creds.json"),
                           lambda: (session / "creds.json").unlink())):
            add()
            self.refuses_everything(root)
            drop()
        (root / ".compose.yml.notes").write_text("x")
        self.refuses_everything(root)

    def test_another_daemon_or_an_unreadable_answer_removes_nothing(self):
        self.prepare()
        before = tree(self.home)
        self.docker.daemon = "daemon-fixture-2"
        self.assert_error(self.cli("remove", "--apply", "--yes"), "whatsapp_state_conflict", 4)
        self.docker.daemon = "daemon-fixture-1"
        for listing in ("not json", "[1]", '"text"', "", "\n", "[{}]", '[{"Name": "aira-fixture-whatsapp"}]'):
            self.docker.listing = listing
            self.assert_error(self.cli("remove", "--apply", "--yes"), "docker_unreachable", 1)
        self.assertEqual(tree(self.home), before)

    def test_a_runtime_outside_the_project_stops_removal(self):
        self.prepare()
        before = tree(self.home)
        compose_file = str(self.home / "whatsapp/compose.yml")
        # Our file with an override beside it, under our name or another, is not what we started.
        for name, files in (("whatsapp", "/x.yml," + compose_file),
                            ("aira-fixture-whatsapp", compose_file + ",/override.yml")):
            self.docker.listing = json.dumps([{"Name": name, "ConfigFiles": files}])
            self.assert_error(self.cli("remove", "--apply", "--yes"), "whatsapp_state_conflict", 4)
        self.docker.listing = None
        session = str(self.home / "whatsapp/session")
        for others, code, error, status in (
                ({}, 1, "docker_unreachable", 1), ({"short": []}, 0, "docker_unreachable", 1),
                *(({"e" * 64: ["/elsewhere", source]}, 0, "whatsapp_state_conflict", 4)
                  for source in (session, session + "/creds.json", str(self.home / "whatsapp"), str(self.home)))):
            self.docker.other_mounts, self.docker.ps_code = others, code
            self.assert_error(self.cli("remove", "--apply", "--yes"), error, status)
        self.docker.other_mounts, self.docker.ps_code = {}, 0
        # Docker knows containers, but the listing is blank or misses the runtime's own.
        for blank in ("", "\n"):
            self.docker.ps_out = blank
            self.assert_error(self.cli("remove", "--apply", "--yes"), "docker_unreachable", 1)
        self.docker.other_mounts, self.docker.ps_out = {"e" * 64: []}, "e" * 64 + "\n"
        self.assert_error(self.cli("remove", "--apply", "--yes"), "docker_unreachable", 1)
        self.assertEqual(tree(self.home), before)
        # Unrelated containers, also one that mounts something wider than the installation, stop nothing.
        self.docker.other_mounts, self.docker.ps_out = {"e" * 64: [str(self.home) + "-other", "/"]}, None
        self.assertEqual(self.cli("remove", "--apply", "--yes")[0], 0)

    def test_a_replaced_session_directory_recreates_the_container(self):
        self.prepare()
        ups, session = len(self.docker.ran("up")), self.home / "whatsapp/session"
        session.rename(self.root / "moved")
        session.mkdir(mode=0o700)
        self.assertEqual(self.prepare()[0], 0)
        self.assertEqual(len(self.docker.ran("up")), ups + 1)
        self.assertIn(str(session.stat().st_ino), (self.home / "whatsapp/compose.yml").read_text())

    def test_hard_linked_top_level_files_are_refused(self):
        self.prepare()
        for name in ("runtime.json", "compose.yml", ".compose.yml.abcd1234"):
            path = self.home / "whatsapp" / name
            if not path.exists():
                path.write_text("x")
            os.link(path, self.root / "outside")
            self.refuses_everything(self.home / "whatsapp")
            (self.root / "outside").unlink()

    def test_a_link_credential_without_its_newline_is_refused(self):
        for text in ("ef" * 32, "ef" * 32 + "\n\n", "EF" * 32 + "\n"):
            self.private("data/standalone/whatsapp-link.token", text)
            self.refused("standalone_required", 4)

    def test_a_killed_marker_write_does_not_block_removal(self):
        self.prepare()
        (self.home / "whatsapp/session/.12345678-1234-4234-8234-123456789abc.tmp").write_text("{}")
        self.assertEqual(self.cli("remove", "--apply", "--yes")[0], 0)

    def test_the_receipt_never_outgrows_its_reader(self):
        self.prepare()
        for up_code, rounds, most in ((1, 40, 2), (0, 2, 1)):
            self.docker.up_code = up_code
            for step in range(rounds):
                self.docker.registry += b"\n"
                self.assertEqual(self.prepare()[0], up_code)
                self.assertLessEqual(len(self.receipt()["bundles"]), most)
                self.assertEqual({p.name for p in (self.home / "whatsapp/runtime").iterdir()},
                                 set(self.receipt()["bundles"]))

    def next_bundle(self):
        self.docker.registry += b"\n"
        return hashlib.sha256(self.docker.registry).hexdigest()

    def published(self):
        return {p.name for p in (self.home / "whatsapp/runtime").iterdir()}

    def test_an_interrupted_prune_blocks_nothing(self):
        for action in (("prepare", "--apply", "--yes"), ("remove", "--apply", "--yes")):
            self.prepare()
            new = self.next_bundle()
            real = whatsapp.shutil.rmtree

            def killed(path, *rest, **options):
                if ".stage-" in str(path) and any(Path(path).rglob("tool")):
                    raise KeyboardInterrupt
                return real(path, *rest, **options)
            with patch.object(whatsapp.shutil, "rmtree", killed):
                self.assertNotEqual(self.prepare()[0], 0)
            self.assertTrue(list((self.home / "whatsapp").glob(".stage-*")))
            self.assertEqual(self.cli(*action)[0], 0)
            self.assertFalse(list(self.home.glob("whatsapp/.stage-*")))
            if action[0] == "prepare":
                self.assertEqual(self.published(), {new})

    def test_the_mounted_bundle_stays_until_its_replacement_runs(self):
        self.prepare()
        self.docker.up_error = True
        for _ in range(2):
            new = self.next_bundle()
            self.assertEqual(self.prepare()[0], 1)
            self.assertEqual(self.published(), {self.bundle_id, new})
        self.next_bundle()
        self.served = {name: b"other" for name in FILES}
        self.assertEqual(self.prepare()[0], 1)
        self.assertIn(self.bundle_id, self.published())
        # A failed download retires nothing: the receipt and the Compose file still name the last published bundle.
        self.assertEqual(self.published(), {self.bundle_id, new})
        self.assertEqual(set(self.receipt()["bundles"]), {self.bundle_id, new})
        self.served, self.docker.up_error = dict(FILES), False
        self.assertEqual(self.prepare()[0], 0)
        self.assertEqual(self.published(), {self.receipt()["bundleId"]})

    def test_an_unprovable_mounted_bundle_stops_preparation(self):
        self.prepare()
        before = tree(self.home / "whatsapp")
        self.next_bundle()
        self.docker.bundle = "/elsewhere"
        self.assertEqual(self.prepare()[0], 4)
        self.assertEqual(tree(self.home / "whatsapp"), before)

    def attended(self, *argv, answer="y\n"):
        """One attended command with a real confirmation prompt."""
        class Tty(io.StringIO):
            def isatty(self):
                return True
        with patch.object(sys, "stdin", Tty(answer)), patch.object(Tty, "fileno", lambda _: 0, create=True), \
                contextlib.redirect_stdout(Tty()), contextlib.redirect_stderr(io.StringIO()) as err:
            code = main.main(["--home", str(self.home), "whatsapp", *argv], repo_root=str(self.repo))
        return code, err.getvalue().count("[y/N]")

    def test_a_plan_that_changed_before_the_lock_needs_a_new_confirmation(self):
        self.prepare()
        real = install.DeployLock

        def changed(change):
            def lock(home):
                change()
                return real(home)
            return patch.object(install, "DeployLock", lock)
        done = []

        def once(*argv):
            if not done:
                done.append(1)
                with patch.object(install, "DeployLock", real):
                    self.cli(*argv)
        with changed(lambda: once("remove", "--apply", "--yes")):
            self.assertEqual(self.attended("prepare", "--apply"), (4, 0))
        self.assertFalse((self.home / "whatsapp").exists())
        self.assertEqual(self.attended("prepare", "--apply"), (0, 1))
        done.clear()
        with changed(lambda: once("remove", "--apply", "--yes")):
            self.assertEqual(self.attended("remove", "--apply"), (4, 1))

    def test_a_removal_never_deletes_what_replaced_the_shown_runtime(self):
        self.prepare()
        session = self.home / "whatsapp/session"
        real = install.DeployLock

        def replace_session():
            session.rename(self.root / "moved")
            session.mkdir(mode=0o700)
            (session / "creds.json").write_text("{}")

        def replace_container():
            self.docker.container = "e" * 64
        for change in (replace_session, replace_container):
            def lock(home, change=change):
                change()
                return real(home)
            with patch.object(install, "DeployLock", lock):
                self.assertEqual(self.attended("remove", "--apply"), (4, 1))
            self.assertTrue(session.is_dir())
        self.assertTrue((session / "creds.json").exists())

    def test_an_interrupted_container_replacement_is_repaired(self):
        self.prepare()
        self.docker.up_error = True
        new = self.next_bundle()
        self.assertEqual(self.prepare()[0], 1)
        self.docker.up_error = False
        self.docker.second = str(self.home / "whatsapp/runtime" / new)
        for fresh in (False, True):
            if fresh:
                self.docker.second = str(self.home / "whatsapp/runtime" / new)
                new = self.next_bundle()
            self.docker.calls.clear()
            self.assertEqual(self.prepare()[0], 0)
            self.assertEqual(len(self.docker.ran("down")), 1)
            self.assertEqual(self.published(), {new})
            self.assertTrue((self.home / "whatsapp/session").is_dir())

    def test_two_containers_stay_until_the_new_bundle_is_verified(self):
        self.prepare()
        self.docker.second = str(self.home / "whatsapp/runtime" / self.bundle_id)
        self.next_bundle()
        self.served = {name: b"other" for name in FILES}
        self.assert_error(self.prepare(), "artifact_invalid", 1)
        self.assertFalse(self.docker.ran("down"))
        self.served = dict(FILES)
        self.assertEqual(self.prepare()[0], 0)
        self.assertEqual(len(self.docker.ran("down")), 1)

    def test_a_failed_receipt_write_keeps_every_earlier_bundle(self):
        self.prepare()
        self.docker.up_error = True
        second = self.next_bundle()
        self.assertEqual(self.prepare()[0], 1)
        self.docker.up_error = False
        for both in (False, True):
            if both:
                self.docker.second = str(self.home / "whatsapp/runtime" / second)
            else:
                # No container is left, so nothing but the receipt says what the bundles are for.
                shown, self.docker.project = self.docker.project, None
            before = tree(self.home / "whatsapp")
            self.next_bundle()
            self.docker.calls.clear()
            real = install.atomic_write_text

            def full(path, text, **options):
                if path.name == "runtime.json":
                    raise OSError(28, "No space left on device")
                return real(path, text, **options)
            with patch.object(install, "atomic_write_text", full):
                self.assertNotEqual(self.prepare()[0], 0)
            self.assertEqual(tree(self.home / "whatsapp"), before)
            self.assertFalse(self.docker.ran("down"))
            if not both:
                self.docker.project = shown
        self.assertEqual(self.prepare()[0], 0)
        self.assertEqual(self.published(), {self.receipt()["bundleId"]})

    def test_a_pairing_after_the_prompt_stops_the_command(self):
        self.prepare()
        self.docker.registry += b"\n"
        session, real = self.home / "whatsapp/session", install.DeployLock
        changes = {
            "first pairing": lambda: (session / "creds.json").write_text("{}"),
            "new pairing": lambda: (session / "aira-attempt.json").write_text('{"attempt":"2"}'),
            "unlinked": lambda: (session / "creds.json").unlink(),
        }
        for name, change in changes.items():
            for action in ("prepare", "remove") if name == "new pairing" else ("remove",):
                (session / "aira-attempt.json").write_text('{"attempt":"1"}')

                def lock(home, change=change):
                    change()
                    return real(home)
                with patch.object(install, "DeployLock", lock):
                    self.assertEqual(self.attended(action, "--apply"), (4, 1), (name, action))
                self.assertTrue(session.is_dir())
        # What a running bridge does all the time is no new pairing.
        (session / "creds.json").write_text("{}")

        def running(home):
            (session / "fresh").write_text('{"next":1}')
            (session / "fresh").rename(session / "creds.json")
            (session / "pre-key-7.json").write_text("{}")
            return real(home)
        with patch.object(install, "DeployLock", running):
            self.assertEqual(self.attended("remove", "--apply"), (0, 1))

    def test_a_pairing_that_completes_while_the_runtime_stops_is_kept(self):
        self.prepare()
        session = self.home / "whatsapp/session"
        self.docker.on_down = lambda: (session / "creds.json").write_text("{}")
        self.assertEqual(self.attended("remove", "--apply"), (4, 1))
        self.assertTrue((session / "creds.json").exists())
        self.assertTrue((self.home / "whatsapp/runtime.json").exists())
        # The runtime is stopped and still provably ours, so both ways on are open.
        self.docker.on_down = None
        self.assertEqual(self.prepare()[0], 0)
        self.assertTrue((session / "creds.json").exists())
        # Foreign content that appears meanwhile stops an unattended removal too.
        self.docker.on_down = lambda: (session / "notes.txt").write_text("mine")
        self.assert_error(self.cli("remove", "--apply", "--yes"), "whatsapp_state_conflict", 4)
        self.assertTrue((session / "notes.txt").exists())

    def test_a_confirmation_covers_what_lies_deeper_in_a_bundle(self):
        self.prepare()
        modules, real = self.home / "whatsapp/runtime" / self.bundle_id / "node_modules", install.DeployLock

        def lock(home):
            (modules / ".bin" / "mine").write_text("keep")
            return real(home)
        with patch.object(install, "DeployLock", lock):
            self.assertEqual(self.attended("remove", "--apply"), (4, 1))
        self.assertTrue((modules / ".bin" / "mine").exists())

    def test_a_session_mounted_through_another_path_stops_removal(self):
        self.prepare()
        session = self.home / "whatsapp/session"
        (session / "creds.json").write_text("{}")
        real = os.stat
        # A bind mount shows the same directory, by device and inode, under a path that shares nothing with it.
        for alias, target in (("/srv/wa", session), ("/srv/wa-home", self.home)):
            def aliased(path, *rest, alias=alias, target=target, **options):
                text = os.fspath(path)
                if isinstance(text, str) and (text == alias or text.startswith(alias + "/")):
                    return real(str(target) + text[len(alias):], *rest, **options)
                return real(path, *rest, **options)
            for source in (alias, alias + ("/creds.json" if target == session else "/whatsapp/session")):
                self.docker.other_mounts = {"9" * 64: [source]}
                with patch.object(os, "stat", aliased):
                    self.assert_error(self.cli("remove", "--apply", "--yes"), "whatsapp_state_conflict", 4)
                self.assertTrue((session / "creds.json").exists())
        # One file of the session, mounted alone under a path of its own.
        def one_file(path, *rest, **options):
            same = os.fspath(path) == "/srv/export/creds.json"
            return real(session / "creds.json" if same else path, *rest, **options)
        self.docker.other_mounts = {"9" * 64: ["/srv/export/creds.json"]}
        with patch.object(os, "stat", one_file):
            self.assert_error(self.cli("remove", "--apply", "--yes"), "whatsapp_state_conflict", 4)
        self.assertTrue((session / "creds.json").exists())
        # Volumes of other users cannot be looked up, or are gone. They are judged by their path.
        self.docker.other_mounts = {"9" * 64: ["/var/lib/docker/volumes/x/_data", "/gone/away"]}
        self.assertEqual(self.cli("remove", "--apply", "--yes")[0], 0)

    def test_a_confirmation_covers_the_files_of_a_stopped_session(self):
        self.prepare()
        session, real = self.home / "whatsapp/session", install.DeployLock
        (session / "creds.json").write_text("{}")
        self.docker.project = None  # The container is gone, so nothing rewrites the session any more.

        def replaced():
            (session / "other").write_text('{"restored":1}')
            (session / "other").rename(session / "creds.json")
        changes = {"added": lambda: (session / "recovered.json").write_text("{}"), "replaced": replaced,
                   "rewritten": lambda: (session / "creds.json").write_text('{"restored":2}')}
        for name, change in changes.items():
            def lock(home, change=change):
                change()
                return real(home)
            with patch.object(install, "DeployLock", lock):
                self.assertEqual(self.attended("remove", "--apply"), (4, 1), name)
            self.assertTrue((session / "creds.json").exists(), name)
        self.assertEqual(self.attended("remove", "--apply"), (0, 1))

    def test_a_receipt_that_was_replaced_but_not_synced_is_put_back(self):
        real, armed = install.fsync_dir, []

        def failing(directory):
            if armed and Path(directory).name == "whatsapp" and armed.pop():
                raise OSError(5, "Input/output error")
            return real(directory)
        write = install.atomic_write_text

        def stored(path, text, **options):
            if path.name == "runtime.json" and not done:
                done.append(1)
                armed.append(1)
            return write(path, text, **options)
        for first in (True, False):
            before = tree(self.home / "whatsapp") if not first else None
            done = []
            with patch.object(install, "fsync_dir", failing), patch.object(install, "atomic_write_text", stored):
                self.assertNotEqual(self.prepare()[0], 0)
            self.assertEqual(done, [1])
            if first:
                self.assertEqual(sorted(tree(self.home / "whatsapp")), ["runtime"])
                self.assertEqual(self.prepare()[0], 0)
                self.next_bundle()
            else:
                self.assertEqual(tree(self.home / "whatsapp"), before)

    def test_a_known_bundle_keeps_the_earlier_receipt_when_storing_fails(self):
        self.prepare()
        first = self.docker.registry
        self.docker.up_error = True
        self.next_bundle()
        self.assertEqual(self.prepare()[0], 1)
        self.docker.up_error, self.docker.registry = False, first
        before, real = tree(self.home / "whatsapp"), install.fsync_dir
        armed = [1]

        def failing(directory):
            if Path(directory).name == "whatsapp" and armed:
                armed.pop()
                raise OSError(5, "Input/output error")
            return real(directory)
        with patch.object(install, "fsync_dir", failing):
            self.assertNotEqual(self.prepare()[0], 0)
        self.assertEqual((armed, tree(self.home / "whatsapp")), ([], before))
        self.assertEqual(self.prepare()[0], 0)

    def test_a_foreign_mount_stops_the_first_preparation(self):
        for source in (self.home, self.home / "whatsapp", self.home / "whatsapp/session"):
            self.docker.other_mounts = {"9" * 64: [str(source)]}
            self.refused("whatsapp_state_conflict", 4)
            self.assertFalse((self.home / "whatsapp").exists())
            # Without a runtime there is nothing to protect yet, so a look at it is no conflict.
            self.assertEqual(self.cli("status")[0], 0)
        self.docker.other_mounts = {"9" * 64: ["/"], "8" * 64: [str(self.home / "data")]}
        self.assertEqual(self.prepare()[0], 0)

    def test_a_foreign_mount_that_appears_during_preparation_starts_nothing(self):
        backup = {"e" * 64: [str(self.home)]}
        for owner, name in ((whatsapp, "_install_packages"), (whatsapp, "render_compose")):
            real = getattr(owner, name)

            def meanwhile(*args, real=real):
                self.docker.other_mounts = backup
                return real(*args)
            with patch.object(owner, name, meanwhile):
                self.assert_error(self.prepare(), "whatsapp_state_conflict", 4)
            self.assertFalse(self.docker.ran("up"), name)
            if name == "_install_packages":
                self.assertFalse((self.home / "whatsapp/session").exists())
            self.docker.other_mounts = {}
        self.assertEqual(self.prepare()[0], 0)

    def test_a_running_container_stays_when_a_foreign_mount_appears(self):
        self.prepare()
        self.docker.second = self.docker.bundle  # A stopped replacement: preparation would take both down.
        real = whatsapp._still_alone

        def meanwhile(*args):
            self.docker.other_mounts = {"e" * 64: [str(self.home)]}
            return real(*args)
        with patch.object(whatsapp, "_still_alone", meanwhile):
            self.assert_error(self.prepare(), "whatsapp_state_conflict", 4)
        self.assertFalse(self.docker.ran("down"))

    def test_a_publication_that_is_not_written_through_is_taken_back(self):
        real = install.fsync_dir
        for first in (True, False):
            for directory in ("runtime", "whatsapp"):
                if not first:
                    self.assertEqual(self.prepare()[0], 0)
                    old, new = (b'"1111', b'"2222') if b'"1111' in self.registry else (b'"2222', b'"1111')
                    self.registry = self.registry.replace(old, new)
                    self.docker.registry = self.registry
                before = tree(self.home / "whatsapp") if not first else None
                published = self.home / "whatsapp/runtime" / hashlib.sha256(self.registry).hexdigest()
                failed = []

                def failing(path, directory=directory, published=published, failed=failed):
                    if Path(path).name == directory and published.exists() and not failed:
                        failed.append(1)
                        raise OSError(5, "Input/output error")
                    return real(path)
                with self.subTest(first=first, directory=directory):
                    with patch.object(install, "fsync_dir", failing):
                        self.assertNotEqual(self.prepare()[0], 0)
                    self.assertEqual(failed, [1])
                    if first:
                        self.assertEqual(sorted(tree(self.home / "whatsapp")), ["runtime"])
                    else:
                        self.assertEqual(tree(self.home / "whatsapp"), before)
                    self.assertEqual(self.prepare()[0], 0)
                    self.assertEqual(self.cli("remove", "--apply", "--yes")[0], 0)

    def test_a_bundle_that_cannot_be_taken_back_keeps_the_receipt_that_names_it(self):
        real_sync, real_rename = install.fsync_dir, Path.rename
        published = self.home / "whatsapp/runtime" / self.bundle_id

        def failing(path):
            if published.exists():
                raise OSError(5, "Input/output error")
            return real_sync(path)

        def stuck(path, target):
            if path == published:
                raise OSError(5, "Input/output error")
            return real_rename(path, target)
        with patch.object(install, "fsync_dir", failing), patch.object(Path, "rename", stuck):
            self.assertNotEqual(self.prepare()[0], 0)
        self.assertEqual((self.receipt()["stage"], published.exists()), ("prepared", True))
        self.assertEqual(self.prepare()[0], 0)

    def test_a_retracted_first_receipt_is_written_through(self):
        real, synced = install.fsync_dir, []

        def recorded(path):
            synced.append((Path(path).name, (self.home / "whatsapp/runtime.json").exists()))
            return real(path)

        def full(path, target):
            raise OSError(28, "No space left on device")
        with patch.object(install, "fsync_dir", recorded), patch.object(Path, "rename", full):
            self.assertNotEqual(self.prepare()[0], 0)
        self.assertEqual(synced[-1], ("whatsapp", False))

    def test_a_credential_replaced_while_the_command_waits_needs_a_new_confirmation(self):
        real = install.DeployLock
        for name in whatsapp.CREDENTIALS:
            def lock(home, name=name):
                self.private("data/standalone/" + name, hashlib.sha256(name.encode()).hexdigest() + "\n")
                return real(home)
            with patch.object(install, "DeployLock", lock):
                self.assertEqual(self.attended("prepare", "--apply"), (4, 1), name)
            self.assertFalse(self.docker.ran("up"), name)
        self.assertEqual(self.attended("prepare", "--apply"), (0, 1))

    def test_a_compose_listing_that_repeats_a_container_is_unverified(self):
        self.prepare()
        self.docker.compose_ps = json.dumps(self.docker.entries() * 2)
        for action in (("prepare", "--apply", "--yes"), ("remove", "--apply", "--yes"), ("status",)):
            self.assert_error(self.cli(*action), "docker_unreachable", 1)
        self.assertFalse(self.docker.ran("down"))

    def test_a_guard_record_that_cannot_be_read_is_a_conflict(self):
        self.private("data/standalone/hermes.json", '{"schemaVersion":1,"state":"disconnected"}')
        self.private("data/standalone/attach-host.json", "{}")
        real = os.open
        for name in ("data/standalone/hermes.json", "data/standalone/attach-host.json", "update.json"):
            if name == "update.json":
                self.private(name, "{}")

            def unreadable(path, *rest, name=name, **options):
                if str(path).endswith(name):
                    raise OSError(5, "Input/output error")
                return real(path, *rest, **options)
            with self.subTest(name=name):
                with patch.object(os, "open", unreadable):
                    self.refused("whatsapp_state_conflict", 4)
                # A record that others can write is not one of ours either.
                (self.home / name).chmod(0o644)
                self.refused("whatsapp_state_conflict", 4)
                (self.home / name).chmod(0o600)
        self.refused("repair_required", 4)

    def test_a_core_whose_image_is_unknown_is_unverified(self):
        self.image_known = False
        self.refused("docker_unreachable", 1)

    def test_an_absent_runtime_is_told_from_one_that_lost_its_receipt(self):
        self.assertFalse(whatsapp.to_move(self.home, self.manifest))
        self.prepare()
        self.assertTrue(whatsapp.to_move(self.home, self.manifest))
        (self.home / "whatsapp/runtime.json").unlink()
        for left in ("everything", "files", "container"):
            with self.subTest(left=left), self.assertRaises(CommandError) as caught:
                if left == "files":
                    project, self.docker.project = self.docker.project, None
                if left == "container":
                    self.docker.project = project
                    shutil.rmtree(self.home / "whatsapp")
                whatsapp.to_move(self.home, self.manifest)
            self.assertEqual(caught.exception.code, "whatsapp_state_conflict")

    def test_a_credential_that_changes_during_preparation_is_never_mounted(self):
        private, real = self.home / "data/standalone", whatsapp._install_packages
        link = (private / "whatsapp-link.token").read_text()
        for name, text, mode in (("whatsapp-link.token", (private / "owner.token").read_text(), 0o600),
                                 ("whatsapp-link.token", "12" * 32 + "\n", 0o600),
                                 ("whatsapp-link.token", link, 0o644)):
            def packages(*args, name=name, text=text, mode=mode):
                real(*args)
                (private / name).write_text(text)
                (private / name).chmod(mode)
            with patch.object(whatsapp, "_install_packages", packages):
                self.assertNotEqual(self.prepare()[0], 0)
            self.assertFalse(self.docker.ran("up"))
            self.private("data/standalone/whatsapp-link.token", link)
            self.assertEqual(self.cli("remove", "--apply", "--yes")[0], 0)
        self.assertEqual(self.prepare()[0], 0)

    def test_a_session_of_ours_that_cannot_be_looked_up_hides_no_mount(self):
        self.prepare()
        session, real = self.home / "whatsapp/session", os.stat
        (session / "creds.json").write_text("{}")
        self.docker.other_mounts = {"9" * 64: ["/srv/wa"]}
        for broken in (session, session / "creds.json", self.home / "whatsapp", self.home):
            def failing(path, *rest, broken=str(broken), **options):
                text = os.fspath(path) if not isinstance(path, int) else ""
                if text == broken:
                    raise OSError(5, "Input/output error")
                return real(str(session) if text == "/srv/wa" else path, *rest, **options)
            with patch.object(os, "stat", failing), self.assertRaises(CommandError) as caught:
                whatsapp._reaches_session(self.home, "/srv/other")
            self.assertEqual(caught.exception.code, "whatsapp_state_conflict", broken)
        self.assertTrue((session / "creds.json").exists())

    def test_a_listing_with_a_repeated_container_is_unverified(self):
        self.prepare()
        self.docker.total = 2
        self.docker.ps_out = (self.docker.container + "\n") * 2
        self.assert_error(self.cli("remove", "--apply", "--yes"), "docker_unreachable", 1)
        self.assertTrue((self.home / "whatsapp/runtime.json").exists())
        self.assertFalse(self.docker.ran("down"))

    def test_a_republished_bundle_recreates_the_container(self):
        self.prepare()
        compose_file = self.home / "whatsapp/compose.yml"
        before = compose_file.read_text()
        # The running container keeps the deleted directory, which therefore keeps its inode.
        with open(self.home / "whatsapp/runtime" / self.bundle_id / "bridge.js", "rb"):
            held = os.open(self.home / "whatsapp/runtime" / self.bundle_id, os.O_RDONLY)
            self.addCleanup(os.close, held)
            shutil.rmtree(self.home / "whatsapp/runtime" / self.bundle_id)
            self.assertEqual(self.prepare()[0], 0)
        self.assertNotEqual(compose_file.read_text(), before)
        self.assertEqual(self.cli("prepare", "--dry-run")[1]["whatsapp"]["changes"], False)

    def test_an_attachment_record_that_cannot_be_read_is_a_conflict(self):
        self.private("data/standalone/hermes.json", '{"schemaVersion":1,"state":"disconnected"}')
        # Path.lstat itself: Python 3.12 answers it through os.stat, and 3.14 through os.lstat.
        real_open, real_lstat = os.open, Path.lstat

        def unreadable(path, *rest, **options):
            if str(path).endswith("standalone/hermes.json"):
                raise OSError(5, "Input/output error")
            return real_open(path, *rest, **options)

        def unknown(path, *rest, **options):
            if str(path).endswith("standalone/attach-host.json"):
                raise OSError(5, "Input/output error")
            return real_lstat(path, *rest, **options)
        with patch.object(os, "open", unreadable):
            self.refused("whatsapp_state_conflict", 4)
        with patch.object(Path, "lstat", unknown):
            self.refused("whatsapp_state_conflict", 4)

    def test_a_listing_that_misses_a_container_is_unverified(self):
        self.prepare()
        self.docker.total = 2
        before = tree(self.home / "whatsapp")
        self.assert_error(self.cli("remove", "--apply", "--yes"), "docker_unreachable", 1)
        self.assertEqual(tree(self.home / "whatsapp"), before)
        self.assertFalse(self.docker.ran("down"))
        # One that came or went between the two answers is listed again.
        self.docker.total, self.docker.totals = None, [2]
        self.assertEqual(self.cli("remove", "--apply", "--yes")[0], 0)
        self.assertEqual(self.docker.totals, [])

    def test_a_lookup_that_fails_is_never_absence(self):
        self.prepare()
        self.docker.up_error = True
        self.next_bundle()
        self.assertEqual(self.prepare()[0], 1)
        self.docker.up_error = False
        receipt, real = self.receipt(), Path.lstat
        root = self.home / "whatsapp"
        for broken in (root, root / "runtime" / self.bundle_id):
            def failing(path, *rest, broken=broken, **options):
                if path == broken:
                    raise OSError(5, "Input/output error")
                return real(path, *rest, **options)
            with patch.object(Path, "lstat", failing):
                for action in (("status",), ("prepare", "--apply", "--yes"), ("remove", "--apply", "--yes")):
                    self.assertNotEqual(self.cli(*action)[0], 0, (broken, action))
                if broken != root:
                    with self.assertRaises(CommandError):
                        whatsapp._prune(self.manifest, root, {self.bundle_id: "0" * 64}, set(), {}, None)
            self.assertEqual(self.receipt(), receipt)
            self.assertEqual(self.published(), set(receipt["bundles"]))

    def test_a_guard_that_cannot_be_looked_up_stops_preparation(self):
        real = Path.lstat
        for name in ("data/standalone/attach-host.json", "update.json"):
            def failing(path, *rest, broken=self.home / name, **options):
                if path == broken:
                    raise OSError(5, "Input/output error")
                return real(path, *rest, **options)
            with patch.object(Path, "lstat", failing):
                self.refused("whatsapp_state_conflict", 4)

    def test_a_guard_record_counts_also_under_a_connected_report(self):
        self.state["hermes"] = "connected"
        self.private("data/standalone/hermes.json", '{"schemaVersion":1,"state":"connected"}')
        self.private("data/standalone/attach-host.json", "{}")
        (self.home / "data/standalone/attach-host.json").chmod(0o644)
        self.refused("whatsapp_state_conflict", 4)
        (self.home / "data/standalone/attach-host.json").chmod(0o600)
        self.refused("hermes_route_active", 4)

    def test_a_host_mount_that_appears_during_preparation_is_never_used(self):
        self.prepare()
        old, root, real = self.bundle_id, self.home / "whatsapp", Path.read_text
        point = []

        def mounts(path, *rest, **options):
            text = real(path, *rest, **options)
            return text + "".join(f"9 1 0:9 / {p} rw - tmpfs x rw\n" for p in point) \
                if str(path) == "/proc/self/mountinfo" else text
        for name, below in (("_install_packages", f"runtime/{old}"), ("render_compose", "session")):
            self.next_bundle()
            staged, ups = getattr(whatsapp, name), len(self.docker.ran("up"))

            def meanwhile(*args, staged=staged, below=below):
                point.append(str(root / below))
                return staged(*args)
            with patch.object(Path, "read_text", mounts), patch.object(whatsapp, name, meanwhile):
                self.assert_error(self.prepare(), "whatsapp_state_conflict", 4)
            self.assertEqual(len(self.docker.ran("up")), ups, name)
            self.assertTrue((root / "runtime" / old / "bridge.js").exists(), name)
            point.clear()
        # One that appears while the container starts is not descended into either.
        self.next_bundle()
        up = whatsapp._compose

        def started(home, project, args):
            if "up" in args:
                point.append(str(root / "runtime" / old))
            return up(home, project, args)
        with patch.object(Path, "read_text", mounts), patch.object(whatsapp, "_compose", started):
            self.assert_error(self.prepare(), "whatsapp_state_conflict", 4)
        self.assertTrue((root / "runtime" / old / "bridge.js").exists())
        point.clear()
        self.assertEqual(self.prepare()[0], 0)
        self.assertEqual(self.published(), {self.receipt()["bundleId"]})

    def test_a_credential_replaced_during_the_last_listing_is_never_mounted(self):
        rendered = self.home / "whatsapp/compose.yml"

        def restore():
            if rendered.exists():
                self.private("data/standalone/whatsapp-link.token", "ab" * 32 + "\n")
                return True
        self.docker.on_list = restore
        self.assertNotEqual(self.prepare()[0], 0)
        self.assertIsNone(self.docker.on_list)
        self.assertFalse(self.docker.ran("up"))

    def test_a_repeat_writes_the_published_directory_through(self):
        real_sync, real_rename, synced = install.fsync_dir, Path.rename, []
        broken = [True]

        def sync(directory):
            if Path(directory).name == "runtime":
                if broken:
                    raise OSError(5, "Input/output error")
                synced.append((self.receipt()["stage"], sorted(self.published())))
            return real_sync(directory)

        def rename(path, target):
            if broken and path.parent.name == "runtime":
                raise OSError(5, "Input/output error")
            return real_rename(path, target)
        with patch.object(install, "fsync_dir", sync), patch.object(Path, "rename", rename):
            self.assertNotEqual(self.prepare()[0], 0)
            self.assertEqual((self.receipt()["stage"], self.published()), ("prepared", {self.bundle_id}))
            # Still broken: a repeat never calls it installed.
            self.assertNotEqual(self.prepare()[0], 0)
            self.assertEqual(self.receipt()["stage"], "prepared")
            self.assertFalse(self.docker.ran("up"))
            broken.clear()
            self.assertEqual(self.prepare()[0], 0)
            self.assertEqual(synced[0], ("prepared", [self.bundle_id]))
            # A bundle that was moved out goes from the disk before the receipt stops naming it.
            synced.clear()
            self.next_bundle()
            self.assertEqual(self.prepare()[0], 0)
        self.assertEqual(synced[-1], ("prepared", [self.receipt()["bundleId"]]))

    def test_only_a_running_container_exempts_the_session_files(self):
        self.prepare()
        session, real = self.home / "whatsapp/session", install.DeployLock
        for state in ("paused", "restarting", "removing"):
            self.docker.running_state = state
            (session / "creds.json").write_text("{}")

            def lock(home):
                (session / "other").write_text('{"restored":1}')
                (session / "other").rename(session / "creds.json")
                return real(home)
            with patch.object(install, "DeployLock", lock):
                self.assertEqual(self.attended("remove", "--apply"), (4, 1), state)
            self.assertTrue((session / "creds.json").exists())

    def test_a_failed_look_at_the_core_is_unverified(self):
        entry = {"ID": "f" * 64, "State": "running", "Service": "aira"}
        for entries, image in (([entry], compose.RunError("timeout")), ([entry, entry], None)):
            with patch.object(install, "observe", OBSERVE), \
                    patch.object(compose, "detect_project", return_value=self.manifest.project), \
                    patch.object(compose, "ps_entries", return_value=entries), \
                    patch.object(compose, "published_bindings", return_value={}), \
                    patch.object(compose, "container_image_id",
                                 **({"side_effect": image} if image else {"wraps": compose.container_image_id})):
                self.refused("docker_unreachable", 1)
        self.docker.label = None
        self.refused("docker_unreachable", 1)

    def test_status_compares_with_the_image_the_core_runs(self):
        self.prepare()
        self.assertIs(self.cli("status")[1]["whatsapp"]["imageCurrent"], True)
        # An update stopped after it started the new core and before it stored the manifest.
        self.core_image = NEXT_IMAGE
        self.assertIs(self.cli("status")[1]["whatsapp"]["imageCurrent"], False)
        self.image_known = False
        self.assertIsNone(self.cli("status")[1]["whatsapp"]["imageCurrent"])

    def test_a_preparation_that_another_command_finished_needs_a_new_look(self):
        real, waited = install.DeployLock, []

        def lock(home):
            if not waited:
                waited.append(True)
                self.assertEqual(self.prepare()[0], 0)
            return real(home)
        with patch.object(install, "DeployLock", lock):
            self.assertEqual(self.attended("prepare", "--apply"), (4, 1))
        self.assertEqual(len(self.docker.ran("up")), 1)

    def test_a_directory_that_cannot_be_listed_is_not_published(self):
        self.prepare()
        before = tree(self.home / "whatsapp")
        self.next_bundle()
        real, walk = os.scandir, []

        def failing(path=".", *rest):
            # Only the walk that writes the files through to the disk.
            if walk and str(path).endswith("node_modules"):
                raise OSError(5, "Input/output error")
            return real(path, *rest)
        sync = whatsapp._fsync_tree

        def synced(root):
            walk.append(root)
            try:
                return sync(root)
            finally:
                walk.clear()
        with patch.object(os, "scandir", failing), patch.object(whatsapp, "_fsync_tree", synced):
            self.assertNotEqual(self.prepare()[0], 0)
        self.assertEqual(tree(self.home / "whatsapp"), before)

    def test_a_failed_publication_restores_the_receipt(self):
        real = Path.rename

        def full(path, target):
            if Path(target).parent.name == "runtime":
                raise OSError(28, "No space left on device")
            return real(path, target)
        with patch.object(Path, "rename", full):
            self.assertNotEqual(self.prepare()[0], 0)
        self.assertEqual(sorted(tree(self.home / "whatsapp")), ["runtime"])
        self.assertEqual(self.prepare()[0], 0)
        before = tree(self.home / "whatsapp")
        self.next_bundle()
        with patch.object(Path, "rename", full):
            self.assertNotEqual(self.prepare()[0], 0)
        self.assertEqual(tree(self.home / "whatsapp"), before)

    def test_an_unreadable_directory_is_a_conflict_in_every_command(self):
        self.prepare()
        real, root = Path.iterdir, self.home / "whatsapp"
        for error in (PermissionError(13, "denied"), FileNotFoundError(2, "gone")):
            for skip in range(4):
                left = [skip]

                def failing(path, left=left, error=error):
                    if path == root:
                        if not left[0]:
                            raise error
                        left[0] -= 1
                    return real(path)
                for action in (("status",), ("remove", "--dry-run"), ("prepare", "--dry-run")):
                    left[0] = skip
                    with patch.object(Path, "iterdir", failing):
                        code, result = self.cli(*action)
                    if code:
                        self.assert_error((code, result), "whatsapp_state_conflict", 4)
        receipt = root / "runtime.json"
        owned = whatsapp._owned
        with patch.object(whatsapp, "_owned", lambda path, *rest: (_ for _ in ()).throw(PermissionError(13, "x"))
                          if path == receipt else owned(path, *rest)):
            self.assert_error(self.cli("status"), "whatsapp_state_conflict", 4)

    def test_status_reports_a_killed_first_preparation(self):
        for leave in (lambda root: (root / f".stage-{self.manifest.installId}-x").mkdir(mode=0o700),
                      lambda root: (root / ".runtime.json.abcdefgh").write_text("{}")):
            root = self.home / "whatsapp"
            root.mkdir(mode=0o700)
            (root / "runtime").mkdir(mode=0o700)
            self.assertEqual(self.cli("status")[1]["whatsapp"]["stage"], "absent")
            leave(root)
            self.assert_error(self.cli("status"), "whatsapp_state_conflict", 4)
            self.assertEqual(self.prepare()[0], 0)
            self.assertEqual(self.cli("remove", "--apply", "--yes")[0], 0)

    def test_an_entry_that_goes_while_it_is_read_is_a_conflict(self):
        self.prepare()
        stage = self.home / "whatsapp" / f".stage-{self.manifest.installId}-x"
        stage.mkdir(mode=0o700)
        real = whatsapp._owned

        def gone(path, *rest):
            if path == stage:
                raise FileNotFoundError(2, "gone")
            return real(path, *rest)
        with patch.object(whatsapp, "_owned", gone):
            self.assert_error(self.cli("prepare", "--dry-run"), "whatsapp_state_conflict", 4)

    def test_a_confirmation_covers_exactly_the_shown_operation(self):
        self.prepare()
        self.docker.up_error = True
        self.next_bundle()
        root, real = self.home / "whatsapp", install.DeployLock

        def second():
            self.docker.second = str(root / "runtime" / self.bundle_id)

        def stage():
            (root / f".stage-{self.manifest.installId}-late").mkdir(mode=0o700)

        def runtime():
            (root / "runtime").rename(self.root / "moved")
            shutil.copytree(self.root / "moved", root / "runtime", symlinks=True)
        for change in (second, stage, runtime):
            for action in ("prepare", "remove"):
                def lock(home, change=change):
                    change()
                    return real(home)
                before = len(self.docker.ran("down")) + len(self.docker.ran("up"))
                with patch.object(install, "DeployLock", lock):
                    self.assertEqual(self.attended(action, "--apply"), (4, 1), (change, action))
                self.assertEqual(len(self.docker.ran("down")) + len(self.docker.ran("up")), before)
                self.docker.second = None
                shutil.rmtree(self.root / "moved", ignore_errors=True)
                for left in root.glob(".stage-*"):
                    left.rmdir()

    def test_a_bundle_published_meanwhile_is_a_conflict_not_a_crash(self):
        self.prepare()
        for receipt in (None, {**self.receipt(), "bundles": {}}):
            with patch.object(whatsapp, "scan", return_value=receipt), \
                    patch.object(whatsapp, "containers", return_value=[]):
                self.assert_error(self.cli("prepare", "--dry-run"), "whatsapp_state_conflict", 4)

    def test_an_unreadable_receipt_is_never_absent(self):
        self.prepare()
        real = Path.lstat

        def denied(path, *rest, **options):
            if str(path).endswith("whatsapp/runtime.json"):
                raise PermissionError(13, "denied")
            return real(path, *rest, **options)
        with patch.object(Path, "lstat", denied):
            with self.assertRaises(CommandError) as caught:
                whatsapp.receipt_present(self.home)
            self.assertEqual(caught.exception.code, "whatsapp_state_conflict")
            for action in (("status",), ("remove", "--apply", "--yes")):
                self.assert_error(self.cli(*action), "whatsapp_state_conflict", 4)
            warnings = []
            update._move_whatsapp_runtime(SimpleNamespace(repo_root=str(self.repo)), self.home, self.manifest, warnings)
            self.assertIn("whatsapp_state_conflict", warnings[0])
            with patch.object(hermes.configure, "selected_api", return_value={
                    "home": self.home, "manifest": self.manifest}), self.assertRaises(CommandError) as caught:
                hermes._plan(SimpleNamespace(home=str(self.home)))
            self.assertEqual(caught.exception.code, "whatsapp_state_conflict")

    def test_status_finds_a_runtime_without_its_receipt(self):
        self.assertEqual(self.cli("status")[1]["whatsapp"]["stage"], "absent")
        self.prepare()
        (self.home / "whatsapp/runtime.json").unlink()
        self.assert_error(self.cli("status"), "whatsapp_state_conflict", 4)
        shutil.rmtree(self.home / "whatsapp")
        self.assert_error(self.cli("status"), "whatsapp_state_conflict", 4)

    def test_a_receipt_with_too_many_bundles_or_a_linked_credential_is_refused(self):
        self.prepare()
        path = self.home / "whatsapp/runtime.json"
        good, value = path.read_text(), self.receipt()
        value["bundles"].update({f"{n:064x}": "2" * 64 for n in range(whatsapp.MAX_BUNDLES)})
        path.write_text(json.dumps(value))
        self.docker.calls.clear()
        self.downloads.clear()
        self.refused("whatsapp_state_conflict", 4)
        path.write_text(good)
        for name in ("whatsapp-link", "owner", "gateway"):
            os.link(self.home / f"data/standalone/{name}.token", self.root / "link")
            self.refused("standalone_required", 4)
            (self.root / "link").unlink()

    def test_a_listed_project_without_containers_is_unverified(self):
        self.prepare()
        before = tree(self.home / "whatsapp")
        for answer in ("\n", "[]"):
            self.docker.compose_ps = answer
            self.assert_error(self.cli("remove", "--apply", "--yes"), "docker_unreachable", 1)
        self.assertEqual(tree(self.home / "whatsapp"), before)

    def test_one_command_records_one_event(self):
        for argv in (("prepare", "--dry-run"), ("prepare", "--apply", "--yes"), ("status",)):
            log = self.root / "state/aira/operations.jsonl"
            before = len(log.read_text().splitlines()) if log.exists() else 0
            self.cli(*argv)
            self.assertEqual(len(log.read_text().splitlines()), before + 1, argv)

    def test_a_replaced_link_credential_recreates_the_container(self):
        self.prepare()
        ups = len(self.docker.ran("up"))
        self.private("data/standalone/whatsapp-link.token", "12" * 32 + "\n")
        self.assertEqual(self.prepare()[0], 0)
        self.assertEqual(len(self.docker.ran("up")), ups + 1)
        self.assertNotIn("12" * 32, (self.home / "whatsapp/compose.yml").read_text())
        # The container holds the replaced file, also when the new one has the same bytes.
        text = (self.home / "whatsapp/compose.yml").read_text()
        self.private("data/standalone/fresh", "12" * 32 + "\n")
        (self.home / "data/standalone/fresh").rename(self.home / "data/standalone/whatsapp-link.token")
        self.assertEqual(self.prepare()[0], 0)
        self.assertEqual(len(self.docker.ran("up")), ups + 2)
        self.assertNotEqual((self.home / "whatsapp/compose.yml").read_text(), text)

    def test_a_changed_or_missing_package_stops_reuse(self):
        self.prepare()
        bundle = self.home / "whatsapp/runtime" / self.bundle_id
        tool = bundle / "node_modules" / "tool.js"
        for change in (lambda: tool.write_text("changed"), tool.unlink, lambda: shutil.rmtree(bundle / "node_modules")):
            change()
            self.assert_error(self.prepare(), "artifact_invalid", 1)

    def test_tree_id_follows_the_contract(self):
        root = self.root / "tree"
        (root / "b").mkdir(parents=True)
        (root / "b" / "x").write_text("1")
        (root / "b.js").write_text("2")
        (root / "a").symlink_to("b/x")
        lines = (f"l b/x a\nf {hashlib.sha256(b'2').hexdigest()} b.js\n"
                 f"f {hashlib.sha256(b'1').hexdigest()} b/x\n")
        self.assertEqual(whatsapp.tree_id(root), hashlib.sha256(lines.encode()).hexdigest())
        os.mkfifo(root / "pipe")
        with self.assertRaises(CommandError):
            whatsapp.tree_id(root)

    def test_foreign_stage_names_and_mounts_are_never_deleted(self):
        root = self.home / "whatsapp"
        root.mkdir(mode=0o700)
        for name in (".stage-notes", f".stage-{'e' * 32}-other"):
            (root / name).mkdir(mode=0o700)
            (root / name / "mine").write_text("keep")
            for action in ("prepare", "remove"):
                self.assert_error(self.cli(action, "--apply", "--yes"), "whatsapp_state_conflict", 4)
            self.assertEqual((root / name / "mine").read_text(), "keep")
            shutil.rmtree(root / name)
        stage = root / f".stage-{self.manifest.installId}-x"
        stage.mkdir(mode=0o700)
        real = Path.read_text
        mounted = f"36 35 98:0 / {os.path.realpath(stage)} rw - ext4 /dev/x rw\n"
        with patch.object(Path, "read_text", lambda path, *a, **k: mounted if str(path) == "/proc/self/mountinfo"
                          else real(path, *a, **k)):
            self.assert_error(self.prepare(), "whatsapp_state_conflict", 4)
        self.assertTrue(stage.exists())

    def test_refuses_malformed_or_shared_credentials(self):
        self.private("data/standalone/owner.token", "cd" * 32 + "\n")
        self.refused("standalone_required", 4)
        self.private("data/standalone/owner.token", "ab" * 32 + "\n")
        self.private("data/standalone/whatsapp-link.token", "t" * 32)
        self.refused("standalone_required", 4)

    def test_refuses_a_link_credential_that_is_not_separate(self):
        for other in ("owner.token", "gateway.token"):
            self.private("data/standalone/whatsapp-link.token", (self.home / "data/standalone" / other).read_text())
            self.refused("standalone_required", 4)

    def test_remove_checks_the_docker_daemon_first(self):
        self.prepare()
        before = tree(self.home)
        with patch.object(install, "check_native_platform", side_effect=prereq_error("unsupported_platform", "x", "y")):
            self.assert_error(self.cli("remove", "--apply", "--yes"), "unsupported_platform", 3)
        self.assertEqual(tree(self.home), before)

    def test_status_reports_the_image_that_really_runs(self):
        self.prepare()
        self.docker.image = NEXT_IMAGE
        detail = self.cli("status")[1]["whatsapp"]
        self.assertEqual((detail["imageId"], detail["imageCurrent"]), (NEXT_IMAGE, False))
        self.docker.image = ""
        self.assert_error(self.cli("status"), "docker_unreachable", 1)

    def test_tampered_bundle_stops_preparation(self):
        self.prepare()
        (self.home / "whatsapp/runtime" / self.bundle_id / "bridge.js").write_text("changed")
        self.assert_error(self.prepare(), "artifact_invalid", 1)

    def test_missing_or_invalid_registry_is_an_unsupported_image(self):
        valid = json.loads(self.registry)
        for registry, code in ((b"", 1), (b"not json", 0), (self.registry, 1),
                               (self.registry + b" " * whatsapp.MAX_REGISTRY_BYTES, 0),
                               (json.dumps({**valid, "files": [{"path": "../x", "sha256": "a" * 64}]}).encode(), 0),
                               (json.dumps({**valid, "files": valid["files"] + valid["files"][:1]}).encode(), 0),
                               (json.dumps({**valid, "revision": "main"}).encode(), 0)):
            self.docker.registry, self.docker.registry_code = registry, code
            self.refused("image_unsupported", 3)

    def test_a_new_image_registry_publishes_a_new_bundle(self):
        self.prepare()
        self.docker.registry = self.registry + b"\n"
        self.manifest.imageId = NEXT_IMAGE
        install.write_manifest(self.home, self.manifest)
        self.assertEqual(self.prepare()[0], 0)
        self.assertEqual(self.receipt()["bundleId"], hashlib.sha256(self.registry + b"\n").hexdigest())

    def test_status_and_remove_need_no_registry(self):
        self.prepare()
        self.docker.registry_code = 1
        self.docker.calls.clear()
        with patch.object(compose, "http_get_json", return_value=(200, {"state": "unlinked",
                                                                          "reason": "session_missing"}, "ok")):
            code, result = self.cli("status")
        self.assertEqual((code, result["whatsapp"]["core"]["reason"]), (0, "session_missing"))
        self.assertEqual(self.cli("remove", "--apply", "--yes")[0], 0)
        self.assertFalse(self.docker.ran("cat"))
        self.assertFalse((self.home / "whatsapp").exists())

    def test_update_hook_moves_the_runtime_to_the_new_image(self):
        self.prepare()
        self.manifest.imageId = NEXT_IMAGE
        install.write_manifest(self.home, self.manifest)
        warnings = []
        with contextlib.redirect_stderr(io.StringIO()):
            update._move_whatsapp_runtime(SimpleNamespace(repo_root=str(self.repo)), self.home, self.manifest, warnings)
        self.assertEqual((warnings, self.receipt()["imageId"], self.docker.image), ([], NEXT_IMAGE, NEXT_IMAGE))

    def test_unattended_apply_needs_yes(self):
        before = tree(self.home)
        for command in ("prepare", "remove"):
            self.assert_error(self.cli(command, "--apply"), "invalid_args", 2)
        self.assertEqual(tree(self.home), before)
        self.assertFalse(self.docker.calls)

    def test_remove_touches_only_the_runtime(self):
        neighbour = self.root / "neighbour"
        neighbour.mkdir()
        (neighbour / "file").write_text("keep")
        core = tree(self.home)
        self.prepare()
        (self.home / "whatsapp/session/creds.json").write_text(SECRET)
        prepared = tree(self.home)
        code, result = self.cli("remove", "--dry-run")
        self.assertEqual(code, 0, result)
        self.assertEqual(tree(self.home), prepared)
        self.assertNotIn("creds.json", json.dumps(result))
        self.assertEqual(self.cli("remove", "--apply", "--yes")[0], 0)
        down = self.docker.ran("down")[0]
        self.assertEqual(down[down.index("--project-name") + 1], "aira-fixture-whatsapp")
        self.assertNotIn("--volumes", down)
        after = tree(self.home)
        after.pop("deploy.lock")
        self.assertEqual(after, core)
        self.assertEqual((neighbour / "file").read_text(), "keep")
        self.assertEqual(self.cli("remove", "--apply", "--yes")[0], 0)

    def test_remove_refuses_another_installations_receipt(self):
        self.prepare()
        self.private("whatsapp/runtime.json", json.dumps({**self.receipt(), "installId": "e" * 32}))
        before = tree(self.home)
        self.assert_error(self.cli("remove", "--apply", "--yes"), "whatsapp_state_conflict", 4)
        self.assertEqual(tree(self.home), before)

    def test_unrelated_hermes_home_is_byte_identical(self):
        before = tree(self.root / ".hermes")
        self.docker.npm_code = 1
        self.prepare()
        self.assertEqual(tree(self.root / ".hermes"), before)
        self.docker.npm_code = 0
        self.assertEqual(self.prepare()[0], 0)
        self.assertEqual(self.cli("remove", "--apply", "--yes")[0], 0)
        self.assertEqual(tree(self.root / ".hermes"), before)

    def test_status_never_prints_code_or_account(self):
        self.prepare()
        body = {"state": "linked_unapproved", "reason": SECRET, "online": True, "account": SECRET, "modules": SECRET}
        with patch.object(compose, "http_get_json", return_value=(200, body, "ok")):
            code, result = self.cli("status")
            _, human = self.cli("status", json_out=False)
        self.assertEqual(code, 0, result)
        self.assertEqual(result["whatsapp"]["core"], {"state": "linked_unapproved", "reason": None, "online": True})
        self.assertEqual((result["whatsapp"]["stage"], result["whatsapp"]["container"]), ("installed", "running"))
        self.assertIn('"stage": "installed"', human)

    def test_installed_launcher_carries_template_but_no_registry(self):
        target, _, _ = launcher.install_runtime(str(REPO))
        self.assertFalse((target / "whatsapp.bundle.json").exists())
        self.assertEqual((target / "whatsapp.compose.yml").read_bytes(),
                         (REPO / "deploy/whatsapp.compose.yml").read_bytes())
        self.assertTrue((target / "cli" / "whatsapp.py").is_file())
        self.assertIn("LABEL io.tolonglabs.aira.whatsapp-runtime=1", (REPO / "deploy/Dockerfile").read_text())

    def mounted(self, *points):
        """/proc/self/mountinfo with these paths as further mount points, once they are in the list."""
        real, found = Path.read_text, list(points)

        def mounts(path, *rest, **options):
            text = real(path, *rest, **options)
            if str(path) != "/proc/self/mountinfo":
                return text
            return text + "".join(f"9 1 0:9 / {p} rw - tmpfs x rw\n" for p in found)
        self.patch(patch.object(Path, "read_text", mounts))
        return found

    def test_removal_without_a_container_proves_the_mounts_again(self):
        self.prepare()
        session = self.home / "whatsapp/session"
        (session / "creds.json").write_text("{}")
        self.docker.project = None
        points, real = self.mounted(), whatsapp._still_approved

        def approved(*args):
            real(*args)
            points.append(str(session))
        with patch.object(whatsapp, "_still_approved", approved):
            self.assert_error(self.cli("remove", "--apply", "--yes"), "whatsapp_state_conflict", 4)
        self.assertTrue((session / "creds.json").exists())
        self.assertTrue((self.home / "whatsapp/runtime.json").exists())

    def test_clean_up_below_a_mount_deletes_nothing_and_keeps_the_first_error(self):
        points, real = self.mounted(), whatsapp._install_packages

        def packages(manifest, staging):
            points.append(str(staging / "node_modules"))
            real(manifest, staging)
        self.docker.npm_code = 1
        with patch.object(whatsapp, "_install_packages", packages):
            self.assert_error(self.prepare(), "package_install_failed", 1)
        self.assertEqual(len(list(self.home.glob("whatsapp/.stage-*/node_modules/tool.js"))), 1)

    def test_a_leftover_stage_is_proven_again_before_it_goes(self):
        stage = self.home / "whatsapp" / f".stage-{self.manifest.installId}-x"
        stage.mkdir(parents=True)
        (self.home / "whatsapp").chmod(0o700)
        stage.chmod(0o700)
        (stage / "bridge.js").write_text("half")
        points, real, planned = self.mounted(), whatsapp.plan, []

        def plan(*args):
            result = real(*args)
            planned.append(1)
            if len(planned) == 2:  # Under the lock: the clean-up is next.
                points.append(str(stage))
            return result
        with patch.object(whatsapp, "plan", plan):
            self.assert_error(self.prepare(), "whatsapp_state_conflict", 4)
        self.assertTrue((stage / "bridge.js").exists())

    def test_a_copied_installation_never_uses_the_original_core(self):
        original = self.home
        self.home = self.root / "copy"
        shutil.copytree(original, self.home)
        self.refused("standalone_required", 4)
        for files in (f"{self.home / 'compose.yml'},/override.yml", f"{self.home / 'compose.yml'},"):
            self.docker.core = {"Name": "aira-fixture", "ConfigFiles": files}
            self.refused("standalone_required", 4)
        self.docker.core = None
        self.refused("standalone_required", 4)

    def test_a_refused_core_names_the_cause_and_the_way_out(self):
        ours = str(self.home / "compose.yml")
        cases = ((f"{ours},/override.yml", ("/override.yml", "--force-recreate")),
                 ("/elsewhere/compose.yml", ("move it back", "--home")))
        for files, wanted in cases:
            self.docker.core = {"Name": "aira-fixture", "ConfigFiles": files}
            for action in (("prepare", "--dry-run"), ("status",), ("remove", "--apply", "--yes")):
                with self.subTest(files=files, action=action):
                    error = self.cli(*action)[1]["error"]
                    self.assertEqual(error["code"], "standalone_required")
                    self.assertIn("exactly " + ours, error["message"])
                    for part in wanted:
                        self.assertIn(part, error["recovery"])

    def real_observe(self):
        health = {"status": "ready", "installationMode": "standalone", "schemaVersion": 1}
        self.patch(patch.object(install, "observe", OBSERVE))
        self.patch(patch.object(compose, "http_get_json", return_value=(200, health, "ok")))

    def unverified(self, *actions):
        for action in actions or (("prepare", "--dry-run"), ("status",)):
            self.assert_error(self.cli(*action), "docker_unreachable", 1)

    def test_a_registry_container_that_docker_could_not_run_is_unverified(self):
        for code in (125, 126, 127, 137):
            with self.subTest(code=code):
                self.docker.registry_code = code
                self.refused("docker_unreachable", 1)

    def test_a_failed_answer_about_the_core_is_unverified(self):
        self.real_observe()
        self.assertEqual(self.prepare()[0], 0)
        entry = {"ID": "f" * 64, "State": "running", "Service": "aira"}
        answers = {"malformed": "not json", "not an object": "[1]", "no state": '[{"ID": "%s"}]' % ("f" * 64),
                   "no id": '[{"ID": "x", "State": "running"}]', "repeated": json.dumps([entry, entry]),
                   "deep": "[" * 200000}
        for name, answer in answers.items():
            for action in (("prepare", "--dry-run"), ("status",)):
                with self.subTest(name=name, action=action):
                    self.docker.core_ps = [answer]  # Only the first listing fails.
                    self.unverified(action)
                    self.assertEqual(self.docker.core_ps, [])
        for setting in ("port_code", "core_image_code"):
            with self.subTest(setting=setting):
                setattr(self.docker, setting, 1)
                self.docker.calls.clear()
                self.unverified()
                if setting == "core_image_code":
                    self.assertIn("f" * 64, [c[-1] for c in self.docker.ran("{{.Image}}")])
                setattr(self.docker, setting, 0)
        for name, listing in (("malformed", "not json"), ("blank", ""),
                              ("repeated", json.dumps([self.docker.core] * 2))):
            with self.subTest(listing=name):
                self.docker.listing = listing
                self.unverified()
        self.docker.listing = None
        self.assertEqual(self.cli("status")[0], 0)

    def test_a_runtime_image_that_cannot_be_inspected_is_unverified(self):
        self.prepare()
        self.docker.image_code = 1
        self.docker.calls.clear()
        self.unverified(("prepare", "--dry-run"), ("prepare", "--apply", "--yes"), ("status",))
        self.assertIn(self.docker.container, [c[-1] for c in self.docker.ran("{{.Image}}")])

    def test_a_bad_answer_about_the_mounted_bundle_is_unverified(self):
        self.prepare()
        bridge = {"Destination": "/bridge", "Source": self.docker.bundle}
        real = self.docker.__call__
        for name, mounts in (("no source", [{"Destination": "/bridge"}]), ("repeated", [bridge, bridge])):
            def answer(argv, *rest, mounts=mounts, **options):
                if argv[1] == "inspect" and "{{json .Mounts}}" in argv:
                    return 0, json.dumps(mounts), ""
                return real(argv, *rest, **options)
            with self.subTest(name=name), patch.object(compose, "run", answer):
                self.unverified(("prepare", "--dry-run"))

    def test_a_package_container_that_docker_could_not_run_is_unverified(self):
        for code in (125, 126, 127):
            self.docker.npm_code = code
            self.failed_before_publication("docker_unreachable")

    def test_compose_always_gets_the_runtime_file(self):
        compose_file = self.home / "whatsapp/compose.yml"
        for action in (("status",), ("prepare", "--apply", "--yes"), ("remove", "--apply", "--yes")):
            with self.subTest(action=action):
                self.assertEqual(self.prepare()[0], 0)
                compose_file.unlink()
                self.docker.calls.clear()
                self.assertEqual(self.cli(*action)[0], 0)
                for call in self.docker.calls:
                    if call[1] == "compose" and call[2] != "ls":
                        # `status` also asks the core's project, which has its own file.
                        expected = self.home / "compose.yml" if "--env-file" in call else compose_file
                        self.assertEqual(call[call.index("-f") + 1], str(expected), call)
        self.assertIsNone(self.docker.project)
        self.assertFalse((self.home / "whatsapp").exists())

    def test_a_confirmation_covers_the_content_of_a_stopped_session(self):
        self.prepare()
        creds, real = self.home / "whatsapp/session/creds.json", install.DeployLock
        creds.write_text('{"restored":1}')
        self.docker.project = None
        before = creds.stat()

        def lock(home):
            creds.write_text('{"restored":2}')
            os.utime(creds, ns=(before.st_atime_ns, before.st_mtime_ns))
            return real(home)
        with patch.object(install, "DeployLock", lock):
            self.assertEqual(self.attended("remove", "--apply"), (4, 1))
        after = creds.stat()
        self.assertEqual((after.st_ino, after.st_size, after.st_mtime_ns),
                         (before.st_ino, before.st_size, before.st_mtime_ns))

    def test_a_deeply_nested_or_oversized_record_is_a_conflict(self):
        nested = lambda depth: "[" * depth + "]" * depth
        record = self.home / "data/standalone/hermes.json"
        for name, text in (("nested", nested(2000)), ("deeper", nested(32000)), ("deepest", nested(200000)),
                           ("oversized", " " * (1024 * 1024 + 1))):
            with self.subTest(record="hermes", name=name):
                self.private("data/standalone/hermes.json", text)
                self.refused("whatsapp_state_conflict", 4)
        record.unlink()
        self.assertEqual(self.prepare()[0], 0)
        for name, text in (("nested", nested(2000)), ("oversized", " " * 4097)):
            with self.subTest(record="receipt", name=name):
                self.private("whatsapp/runtime.json", text)
                for action in (("status",), ("prepare", "--dry-run"), ("remove", "--apply", "--yes")):
                    self.assert_error(self.cli(*action), "whatsapp_state_conflict", 4)

    def test_a_line_break_character_in_our_path_hides_no_mount(self):
        # The kernel escapes only space, tab, newline and backslash. A path with \r or \n is refused before this.
        for odd in ("\x0c", "\x1c", "\x85", "\u2028"):
            root = self.root / f"a{odd}b"
            root.mkdir()
            points = self.mounted(f"{root}/session")
            with self.subTest(odd=odd), self.assertRaises(CommandError) as caught:
                whatsapp._refuse_mounts(root)
            self.assertEqual(caught.exception.code, "whatsapp_state_conflict")
            points.clear()


    def restored(self, change):
        """Publication with `change` happening while the packages are installed."""
        real = whatsapp._install_packages

        def packages(*args):
            real(*args)
            change()
        return patch.object(whatsapp, "_install_packages", packages)

    def test_publication_adopts_nothing_that_arrived_during_staging(self):
        root = self.home / "whatsapp"
        receipt = {"schemaVersion": 1, "installId": "e" * 32, "daemonId": "daemon-fixture-9",
                   "bundleId": "a" * 64, "imageId": IMAGE, "bundles": {"a" * 64: "b" * 64}, "stage": "installed"}

        def session():
            (root / "session").mkdir(mode=0o700)
            (root / "session/creds.json").write_text("{}")
        for name, change in (("receipt", lambda: self.private("whatsapp/runtime.json", json.dumps(receipt))),
                             ("session", session)):
            with self.subTest(first=name):
                with self.restored(change):
                    self.assert_error(self.prepare(), "whatsapp_state_conflict", 4)
                self.assertFalse(self.docker.ran("up"))
                self.assertEqual(list((root / "runtime").iterdir()), [])
                if name == "receipt":
                    self.assertEqual(self.receipt(), receipt)
                else:
                    self.assertFalse((root / "runtime.json").exists())
            shutil.rmtree(root)
        # Under a receipt of ours, a session that was missing or has been replaced is not the planned one either.
        self.prepare()
        for name in ("appeared", "replaced"):
            if name == "appeared":
                shutil.rmtree(root / "session")
            before = (root / "runtime.json").read_text()

            def arrived():
                if (root / "session").exists():
                    (root / "session").rename(self.root / "moved")
                session()
            self.next_bundle()
            with self.subTest(later=name), self.restored(arrived):
                self.assert_error(self.prepare(), "whatsapp_state_conflict", 4)
            self.assertEqual((root / "runtime.json").read_text(), before)

    def test_removal_deletes_only_what_it_proved_under_the_lock(self):
        self.prepare()
        root, real = self.home / "whatsapp", whatsapp._still_approved
        for name in ("compose.yml", "runtime", "session"):
            shutil.rmtree(root / name) if (root / name).is_dir() else (root / name).unlink()
        self.docker.project = None  # An interrupted removal left the receipt alone.
        receipt = (root / "runtime.json").read_text()

        def added():
            (root / "notes.txt").write_text("mine")

        def replaced():
            (self.root / "other.json").write_text("another installation")
            (self.root / "other.json").rename(root / "runtime.json")
        for change, left, text in ((added, ["notes.txt", "runtime.json"], receipt),
                                   (replaced, ["runtime.json"], "another installation")):
            def approved(*args, change=change):
                real(*args)
                change()
            with self.subTest(change=change.__name__), patch.object(whatsapp, "_still_approved", approved):
                self.assert_error(self.cli("remove", "--apply", "--yes"), "whatsapp_state_conflict", 4)
                self.assertEqual(sorted(p.name for p in root.iterdir()), left)
                self.assertEqual((root / "runtime.json").read_text(), text)
            (root / "notes.txt").unlink(missing_ok=True)

    def test_a_container_that_mounts_late_keeps_the_session(self):
        self.prepare()
        session, real = self.home / "whatsapp/session", whatsapp._still_approved
        (session / "creds.json").write_text("{}")
        self.docker.project = None

        def approved(*args):
            real(*args)
            self.docker.other_mounts = {"e" * 64: [str(session)]}
        with patch.object(whatsapp, "_still_approved", approved):
            self.assert_error(self.cli("remove", "--apply", "--yes"), "whatsapp_state_conflict", 4)
        self.assertTrue((session / "creds.json").exists())
        self.assertTrue((self.home / "whatsapp/runtime.json").exists())

    def test_a_copy_is_recognised_before_any_authenticated_probe(self):
        self.real_observe()
        original, self.home = self.home, self.root / "copy"
        shutil.copytree(original, self.home)
        for action in (("prepare", "--dry-run"), ("status",), ("remove", "--dry-run"), ("remove", "--apply", "--yes")):
            compose.http_get_json.reset_mock()
            with self.subTest(action=action):
                self.assert_error(self.cli(*action), "standalone_required", 4)
                self.assertEqual(compose.http_get_json.call_args_list, [])

    def test_nothing_runs_between_the_last_credential_look_and_the_start(self):
        real = whatsapp.progress

        def slow(message):
            if message.startswith("Starting"):
                self.private("data/standalone/whatsapp-link.token", "12" * 32 + "\n")
            real(message)
        with patch.object(whatsapp, "progress", slow):
            self.assert_error(self.prepare(), "whatsapp_state_conflict", 4)
        self.assertFalse(self.docker.ran("up"))

    def test_an_invalid_value_from_docker_is_unverified(self):
        self.real_observe()
        self.assertEqual(self.prepare()[0], 0)
        stopped = json.dumps([{"ID": "f" * 64, "State": "exited", "Service": "aira"}])
        real = self.docker.__call__

        asked = []

        def docker(ports):
            def answer(argv, *rest, **options):
                if argv[1] == "inspect" and "{{json .HostConfig.PortBindings}}" in argv:
                    asked.append(argv)
                    return 0, json.dumps(ports), ""
                return real(argv, *rest, **options)
            return patch.object(compose, "run", answer)
        with self.subTest("unknown core state"):
            self.docker.core_ps = [json.dumps([{"ID": "f" * 64, "State": "sleeping", "Service": "aira"}])]
            self.unverified(("status",))
            self.assertEqual(self.docker.core_ps, [])
        with self.subTest("unknown runtime state"):
            self.docker.running_state = "sleeping"
            self.unverified()
            self.docker.running_state = "running"
        good = {"HostIp": "127.0.0.1", "HostPort": "9890"}
        for name, value in (("port", [{**good, "HostPort": "0"}]), ("host", [{**good, "HostIp": "nowhere"}]),
                            ("two", [good, good]), ("not a list", "")):
            self.docker.core_ps = [stopped] * 8
            with self.subTest(name), docker({"9890/tcp": value}):
                asked.clear()
                self.unverified(("status",))
                self.assertTrue(asked)
        # Docker's own notation for every address is no damage.
        self.docker.core_ps = [stopped] * 8
        with docker({"9890/tcp": [{**good, "HostIp": ""}]}):
            asked.clear()
            self.assert_error(self.cli("prepare", "--dry-run"), "standalone_required", 4)
            self.assertTrue(asked)
        self.docker.core_ps = []
        for label in ("1\n1\n", "<no value>\n<no value>"):
            with self.subTest(label=label):
                self.docker.label = label
                self.unverified(("prepare", "--dry-run"))
        self.docker.label = "1"
        for name, source in (("bind", ""),):
            with self.subTest(name):
                self.docker.other_mounts = {"9" * 64: [source]}
                self.unverified()
        self.docker.other_mounts = {}

        def tmpfs(argv, *rest, **options):
            code, out, err = real(argv, *rest, **options)
            if argv[1] == "inspect" and "{{json .Id}}" in argv[3]:
                out = out.replace('"mounts": [', '"mounts": [{"Type": "tmpfs", "Source": ""}, ')
            return code, out, err
        with patch.object(compose, "run", tmpfs):
            self.assertEqual(self.cli("status")[0], 0)

    def test_a_restart_policy_that_cannot_be_inspected_is_unverified(self):
        self.real_observe()
        self.docker.enabled = True
        self.assertEqual(self.prepare()[0], 0)
        for policy in ((1, ""), (0, "sometimes\n"), (0, "no\nno\n")):
            with self.subTest(policy=policy):
                self.docker.policy = policy
                self.docker.calls.clear()
                self.unverified()
                self.assertTrue(self.docker.ran("{{.HostConfig.RestartPolicy.Name}}"))
        # A caller that only reports keeps its own answer.
        self.docker.policy = (1, "")
        self.assertEqual(install.check_persistence(self.home, self.manifest.project)[0], "degraded")

    def test_a_host_without_systemd_is_no_docker_fault(self):
        self.real_observe()
        real = self.docker.__call__

        def docker(argv, *rest, **options):
            if argv[0] == "systemctl":
                raise compose.RunError("missing")
            return real(argv, *rest, **options)
        with patch.object(compose, "run", docker):
            self.assertEqual(self.prepare()[0], 0)
            self.assertEqual(self.cli("status")[0], 0)

    def test_a_damaged_record_counts_under_any_report(self):
        private = self.home / "data/standalone"
        disconnected = '{"schemaVersion":1,"state":"disconnected"}'
        damaged = (("hermes.json", '{"schemaVersion":true,"state":"disconnected"}'),
                   ("hermes.json", '{"schemaVersion":1.0,"state":"disconnected"}'),
                   ("hermes.json", '{"schemaVersion":1,"state":"connected","state":"disconnected"}'),
                   ("attach-host.json", "[" * 65), ("attach-host.json", " " * 8193),
                   ("attach-host.json", '{"profile":"a","profile":"b"}'), ("update.json", "[" * 65))
        for connected in (False, True):
            self.state["hermes"] = "connected" if connected else "detected"
            for name, text in damaged + (("hermes.json", "[" * 65),):
                with self.subTest(connected=connected, name=name, text=text[:60]):
                    path = self.home / name if name == "update.json" else private / name
                    if name == "attach-host.json":
                        self.private("data/standalone/hermes.json", disconnected)
                    path.write_text(text)
                    path.chmod(0o600)
                    self.refused("whatsapp_state_conflict", 4)
                    path.unlink()
                    (private / "hermes.json").unlink(missing_ok=True)
        self.state["hermes"] = "detected"
        self.assertEqual(self.prepare()[0], 0)
        self.private("whatsapp/runtime.json", json.dumps({**self.receipt(), "schemaVersion": True}))
        self.assert_error(self.cli("status"), "whatsapp_state_conflict", 4)

    def test_a_repeated_id_keeps_its_old_code_for_other_callers(self):
        entry = {"ID": "f" * 64, "State": "running", "Service": "aira"}
        with patch.object(compose, "ps_entries", return_value=[entry, entry]):
            with self.assertRaises(CommandError) as caught:
                compose.container_id(self.home, "aira-fixture")
            self.assertEqual(caught.exception.code, "install_ambiguous")
            with self.assertRaises(compose.RunError):
                compose.container_id(self.home, "aira-fixture", strict=True)


    def inventory_runs(self, change):
        """`change` happens during the Docker inventory that follows the approval, which is a deletion's own."""
        real = whatsapp._still_approved

        def approved(*args):
            real(*args)
            self.docker.on_list = lambda: change() or True
        return patch.object(whatsapp, "_still_approved", approved)

    def stopped_runtime(self):
        self.prepare()
        session = self.home / "whatsapp/session"
        (session / "creds.json").write_text("{}")
        self.docker.project = None
        return session

    def test_removal_never_deletes_a_session_replaced_during_the_inventory(self):
        session = self.stopped_runtime()

        def replaced():
            session.rename(self.root / "moved")
            session.mkdir(mode=0o700)
            (session / "restored.json").write_text("{}")

        def rewritten():
            (session / "restored.json").write_text('{"restored":2}')
        for change in (replaced, rewritten):
            with self.subTest(change=change.__name__), self.inventory_runs(change):
                self.assert_error(self.cli("remove", "--apply", "--yes"), "whatsapp_state_conflict", 4)
                self.assertTrue((session / "restored.json").exists())
                self.assertTrue((self.home / "whatsapp/runtime.json").exists())

    def test_removal_never_deletes_the_session_of_a_runtime_that_started_late(self):
        self.prepare()
        session, real, project = self.home / "whatsapp/session", whatsapp._still_approved, self.docker.project
        (session / "creds.json").write_text("{}")
        self.docker.project = None

        def approved(*args):
            real(*args)
            self.docker.project = project  # An interrupted `compose up` finishes now.
        with patch.object(whatsapp, "_still_approved", approved):
            self.assert_error(self.cli("remove", "--apply", "--yes"), "whatsapp_state_conflict", 4)
        self.assertTrue((session / "creds.json").exists())
        self.assertTrue((self.home / "whatsapp/runtime.json").exists())

    def replaced_by_a_copy(self, path):
        aside = self.root / ("moved-" + path.name)
        path.rename(aside)
        if aside.is_dir():
            shutil.copytree(aside, path, symlinks=True)
        else:
            shutil.copy2(aside, path)

    def test_publication_exempts_only_what_it_made_itself(self):
        root = self.home / "whatsapp"
        self.prepare()
        self.next_bundle()
        for name in ("runtime", "runtime.json"):
            before = (root / "runtime.json").read_text()
            with self.subTest(replaced=name), self.restored(lambda: self.replaced_by_a_copy(root / name)):
                self.assert_error(self.prepare(), "whatsapp_state_conflict", 4)
                self.assertEqual((root / "runtime.json").read_text(), before)
                self.assertEqual(self.published(), {self.bundle_id})
            shutil.rmtree(self.root / ("moved-" + name), ignore_errors=True)
        # A stage of ours by its name only is not the one that this preparation made.
        stage = root / f".stage-{self.manifest.installId}-restored"
        with self.restored(lambda: stage.mkdir(mode=0o700)):
            self.assert_error(self.prepare(), "whatsapp_state_conflict", 4)
        self.assertEqual(self.published(), {self.bundle_id})

    def test_a_later_step_keeps_what_replaced_its_proof(self):
        root = self.home / "whatsapp"
        self.prepare()
        old = root / "runtime" / self.bundle_id
        self.docker.second = str(old)  # A stopped replacement: preparation takes both down and prunes the bundle.
        self.next_bundle()
        real = whatsapp._still_alone

        def bundle(*args):
            entries = real(*args)
            if old.exists() and not (self.root / ("moved-" + self.bundle_id)).exists():
                self.replaced_by_a_copy(old)
            return entries
        with patch.object(whatsapp, "_still_alone", bundle):
            self.assert_error(self.prepare(), "whatsapp_state_conflict", 4)
        self.assertTrue((old / "bridge.js").exists())
        self.assertTrue(self.docker.ran("down"))
        # The receipt is replaced while Compose starts: the final write leaves it alone.
        run = self.docker.__call__

        def docker(argv, *rest, **options):
            answer = run(argv, *rest, **options)
            if "up" in argv:
                self.replaced_by_a_copy(root / "runtime.json")
                self.private("whatsapp/runtime.json", json.dumps({**self.receipt(), "stage": "prepared"}, indent=1))
            return answer
        self.next_bundle()
        with patch.object(compose, "run", docker):
            self.assert_error(self.prepare(), "whatsapp_state_conflict", 4)
        self.assertIn("\n ", (root / "runtime.json").read_text())

    def test_the_receipt_is_compared_right_before_it_is_replaced(self):
        root = self.home / "whatsapp"
        self.prepare()
        self.next_bundle()
        real, done = os.fsync, []

        def fsync(fd):
            # The new receipt's staging file is being written through: the last slow step before it replaces ours.
            if not done and list(root.glob(".runtime.json.*")):
                done.append(1)
                self.replaced_by_a_copy(root / "runtime.json")
            return real(fd)
        before = (root / "runtime.json").read_text()
        with patch.object(os, "fsync", fsync):
            self.assert_error(self.prepare(), "whatsapp_state_conflict", 4)
        self.assertEqual((done, (root / "runtime.json").read_text()), ([1], before))

    def test_nothing_that_blocks_follows_the_last_mount_check(self):
        real = whatsapp.progress

        def slow(message):
            if message.startswith("Starting"):
                self.docker.other_mounts = {"e" * 64: [str(self.home)]}
            real(message)
        with patch.object(whatsapp, "progress", slow):
            self.assert_error(self.prepare(), "whatsapp_state_conflict", 4)
        self.assertFalse(self.docker.ran("up"))

    def test_a_core_that_appears_meanwhile_gets_no_credential(self):
        self.real_observe()
        self.assertEqual(self.prepare()[0], 0)
        theirs = self.docker.core
        original, self.home = self.home, self.root / "copy"
        shutil.copytree(original, self.home, symlinks=True)
        real = self.docker.__call__

        kept = self.root / "kept"
        shutil.copytree(self.home / "whatsapp", kept, symlinks=True)
        project = self.docker.project
        shutil.rmtree(self.home / "whatsapp")
        self.docker.project = None
        for action in (("status",), ("remove", "--dry-run")):
            listed = []

            def docker(argv, *rest, **options):
                if argv[1:3] == ["compose", "ls"]:
                    listed.append(argv)
                    self.docker.core = None if len(listed) <= 2 else theirs  # The original starts meanwhile.
                return real(argv, *rest, **options)
            compose.http_get_json.reset_mock()
            with self.subTest(action=action), patch.object(compose, "run", docker):
                self.cli(*action)
                self.assertGreater(len(listed), 2)
                self.assertEqual([c for c in compose.http_get_json.call_args_list if len(c.args) > 2], [])
        # A copy that holds a runtime is told what it is, not that the runtime is foreign.
        shutil.copytree(kept, self.home / "whatsapp", symlinks=True)
        self.docker.project, self.docker.core = project, theirs
        self.assert_error(self.cli("status"), "standalone_required", 4)

    def test_ownership_is_proved_again_right_before_the_owner_token_goes(self):
        self.real_observe()
        self.assertEqual(self.prepare()[0], 0)
        ours, health = self.docker.core, compose.http_get_json.return_value

        def probe(url, *rest, **options):
            if url.endswith("/health") and not rest[1:]:
                self.docker.core = {**ours, "ConfigFiles": "/elsewhere/compose.yml"}
            return health
        with patch.object(compose, "http_get_json", side_effect=probe) as sent:
            self.assert_error(self.cli("status"), "docker_unreachable", 1)
        self.assertEqual([c.args[0] for c in sent.call_args_list if len(c.args) > 2], [])

    def test_strict_parsing_accepts_only_what_docker_prints(self):
        self.real_observe()
        self.assertEqual(self.prepare()[0], 0)
        real = self.docker.__call__

        def answering(match, change):
            def answer(argv, *rest, **options):
                code, out, err = real(argv, *rest, **options)
                return code, change(out) if match(argv) else out, err
            return patch.object(compose, "run", answer)
        with self.subTest("blank project listing"):
            with answering(lambda a: a[1:3] == ["compose", "ls"], lambda out: "\n"):
                self.assertTrue(install.observe(self.home, self.manifest, strict=True)["dockerUnverified"])
        core = self.docker.core
        self.docker.listing = '[{"Name":"aira-fixture","ConfigFiles":"/x","ConfigFiles":"%s"}]' % core["ConfigFiles"]
        with self.subTest("duplicate listing field"):
            self.unverified(("status",))
        self.docker.listing = None
        two = [{"ID": i * 64, "State": "running", "Service": "aira"} for i in "fa"]
        self.docker.core_ps = [json.dumps(two)] * 8
        with self.subTest("two core containers"):
            self.unverified(("status",))
        with self.subTest("running port"):
            self.docker.core_ps, asked = [], []
            with answering(lambda a: a[-2:] == ["aira", "9881"], lambda out: asked.append(out) or "127.0.0.1:98_81\n"):
                self.unverified(("status",))
            self.assertTrue(asked)
        stopped = json.dumps([{"ID": "f" * 64, "State": "exited", "Service": "aira"}])
        good = '"HostIp": "127.0.0.1", "HostPort": "9890"'
        for name, fields in (("host not text", '"HostIp": false, "HostPort": "9890"'),
                             ("port not text", '"HostIp": "127.0.0.1", "HostPort": 9890'),
                             ("port not digits", '"HostIp": "127.0.0.1", "HostPort": "98_90"'),
                             ("duplicate field", '"HostPort": "1", ' + good)):
            self.docker.core_ps = [stopped] * 8
            text, asked = '{"9890/tcp": [{%s}]}' % fields, []
            with self.subTest(name), answering(lambda a: "{{json .HostConfig.PortBindings}}" in a,
                                               lambda out: asked.append(out) or text):
                self.unverified(("status",))
                self.assertTrue(asked)
        self.docker.core_ps = []
        self.docker.other_mounts = {"9" * 64: ["relative/dir"]}
        with self.subTest("relative bind source"):
            self.unverified()
        self.docker.other_mounts = {}
        with self.subTest("duplicate source"):
            with answering(lambda a: a[1] == "inspect" and "{{json .Id}}" in a[3],
                           lambda out: out.replace('"Source":', '"Source": "/x", "Source":')):
                self.unverified()

    def test_a_damaged_receipt_counts_under_a_connected_report(self):
        self.prepare()
        self.state["hermes"] = "connected"
        self.private("whatsapp/runtime.json", json.dumps({**self.receipt(), "schemaVersion": True}))
        self.refused_again("whatsapp_state_conflict", 4)

    def refused_again(self, name, exit_code):
        before = tree(self.home)
        for flags in (("--dry-run",), ("--apply", "--yes")):
            self.assert_error(self.cli("prepare", *flags), name, exit_code)
        self.assertEqual(tree(self.home), before)

    def test_status_reports_the_image_of_the_one_running_container(self):
        self.prepare()
        self.docker.second = str(self.home / "whatsapp/runtime" / self.bundle_id)
        detail = self.cli("status")[1]["whatsapp"]
        self.assertEqual((detail["container"], detail["imageId"], detail["imageCurrent"]), ("running", IMAGE, True))


    def test_a_bundle_mounted_during_staging_is_not_pruned(self):
        self.prepare()
        old, project = self.home / "whatsapp/runtime" / self.bundle_id, self.docker.project
        self.docker.project = None
        self.docker.up_error = True  # Nothing replaces the late container before the first pruning.
        self.next_bundle()

        def started():
            self.docker.project = project  # An earlier `compose up` finishes now.
        with self.restored(started):
            self.assertNotEqual(self.prepare()[0], 0)
        self.assertTrue((old / "bridge.js").exists())

    def test_the_start_runs_only_the_compose_file_that_was_rendered(self):
        root, real = self.home / "whatsapp", whatsapp.progress

        def session():
            (root / "session").rename(self.root / "moved")
            (root / "session").mkdir(mode=0o700)
        for change in (lambda: self.private("whatsapp/compose.yml", "restored\n"), session):
            def slow(message, change=change):
                if message.startswith("Starting"):
                    change()
                real(message)
            with patch.object(whatsapp, "progress", slow):
                self.assert_error(self.prepare(), "whatsapp_state_conflict", 4)
            self.assertFalse(self.docker.ran("up"))

    def test_the_compose_file_is_written_only_under_our_receipt(self):
        self.prepare()
        root, real = self.home / "whatsapp", whatsapp.render_compose
        before = (root / "compose.yml").read_text()
        self.next_bundle()

        def render(*args):
            text = real(*args)
            if self.receipt()["bundleId"] != self.bundle_id:  # The new receipt is stored: this is the write.
                self.replaced_by_a_copy(root / "runtime.json")
            return text
        with patch.object(whatsapp, "render_compose", render):
            self.assert_error(self.prepare(), "whatsapp_state_conflict", 4)
        self.assertEqual((root / "compose.yml").read_text(), before)

    def test_a_write_that_failed_adopts_no_replaced_receipt(self):
        self.prepare()
        self.next_bundle()
        root, real = self.home / "whatsapp", install.atomic_write_text
        foreign = json.dumps({**self.receipt(), "installId": "e" * 32})

        def full(path, text, **options):
            if path.name != "runtime.json" or done:
                return real(path, text, **options)
            done.append(1)
            self.private("other.json", foreign)
            (self.home / "other.json").rename(path)  # A restore, and then the disk is full.
            raise OSError(28, "No space left on device")
        done = []
        with patch.object(install, "atomic_write_text", full):
            self.assertNotEqual(self.prepare()[0], 0)
        self.assertEqual((root / "runtime.json").read_text(), foreign)

    def test_a_repeated_owner_request_asks_again_whose_the_core_is(self):
        self.real_observe()
        self.assertEqual(self.prepare()[0], 0)
        ours, health, tokens = self.docker.core, compose.http_get_json.return_value, []

        def probe(url, *rest, **options):
            if len(rest) < 2:
                return health
            tokens.append(url)
            self.docker.core = {**ours, "ConfigFiles": "/elsewhere/compose.yml"}
            return 503, None, "http_503"
        with patch.object(compose, "http_get_json", side_effect=probe):
            self.assert_error(self.cli("status"), "docker_unreachable", 1)
        self.assertEqual(len(tokens), 1)


    def token_requests(self, path):
        return [c for c in compose.http_get_json.call_args_list if len(c.args) > 2 and c.args[0].endswith(path)]

    CORE_CHANGES = (("stopped", {"core_state": "exited"}), ("replaced", {"core_id": "a" * 64}),
                    ("remapped", {"port_shift": 1}))

    def test_a_retry_sends_nothing_to_another_listener(self):
        self.real_observe()
        self.assertEqual(self.prepare()[0], 0)
        health = compose.http_get_json.return_value
        for name, change in self.CORE_CHANGES:
            tokens = []

            def probe(url, *rest, change=change, tokens=tokens, **options):
                if len(rest) < 2:
                    return health
                tokens.append(url)
                vars(self.docker).update(change)  # The core goes, and something else may take its port.
                return 503, None, "http_503"
            with self.subTest(name), patch.object(compose, "http_get_json", side_effect=probe):
                self.assert_error(self.cli("status"), "docker_unreachable", 1)
                self.assertEqual(len(tokens), 1)
            vars(self.docker).update(core_state="running", core_id="f" * 64, port_shift=0)

    def test_the_status_request_goes_only_to_the_observed_core(self):
        self.real_observe()
        self.assertEqual(self.prepare()[0], 0)
        observe = install.observe
        for name, change in self.CORE_CHANGES:
            def observed(*args, change=change, **options):
                report = observe(*args, **options)
                vars(self.docker).update(change)
                return report
            compose.http_get_json.reset_mock()
            with self.subTest(name), patch.object(install, "observe", observed):
                detail = self.cli("status")[1]["whatsapp"]
                self.assertEqual(detail["core"]["state"], "unavailable")
                self.assertEqual(self.token_requests("/whatsapp"), [])
            vars(self.docker).update(core_state="running", core_id="f" * 64, port_shift=0)

    def test_a_legacy_installation_is_refused_before_any_request(self):
        self.real_observe()
        token = self.root / ".hermes/brain/.site-token"
        token.parent.mkdir(parents=True)
        token.write_text("ab" * 32 + "\n")
        token.chmod(0o600)
        self.manifest.mode = "legacy"
        install.write_manifest(self.home, self.manifest)
        for action in (("status",), ("prepare", "--dry-run"), ("remove", "--dry-run")):
            compose.http_get_json.reset_mock()
            self.docker.calls.clear()
            with self.subTest(action=action):
                self.assert_error(self.cli(*action), "standalone_required", 4)
                self.assertEqual((compose.http_get_json.call_args_list, self.docker.calls), ([], []))

    def test_a_bundle_that_another_container_mounts_stays(self):
        self.prepare()
        old = self.home / "whatsapp/runtime" / self.bundle_id
        self.next_bundle()
        for source in (old, old / "bridge.js", old.parent):
            self.docker.other_mounts = {"e" * 64: [str(source)]}
            with self.subTest(source=source.name):
                self.assert_error(self.prepare(), "whatsapp_state_conflict", 4)
                self.assertTrue((old / "bridge.js").exists())
                self.assertIn(self.bundle_id, self.receipt()["bundles"])
        # Removal deletes the bundles too.
        self.assert_error(self.cli("remove", "--apply", "--yes"), "whatsapp_state_conflict", 4)
        self.assertTrue((old / "bridge.js").exists())
        self.docker.other_mounts = {}
        self.assertEqual(self.prepare()[0], 0)
        self.assertFalse(old.exists())

    def test_a_session_restored_during_the_last_inventory_keeps_the_receipt(self):
        self.prepare()
        root = self.home / "whatsapp"
        for name in ("compose.yml", "runtime", "session"):
            shutil.rmtree(root / name) if (root / name).is_dir() else (root / name).unlink()
        self.docker.project = None  # An interrupted removal left the receipt alone.

        def restored():
            (root / "session").mkdir(mode=0o700)
            (root / "session/creds.json").write_text("{}")
        with self.inventory_runs(restored):
            self.assert_error(self.cli("remove", "--apply", "--yes"), "whatsapp_state_conflict", 4)
        self.assertEqual(sorted(p.name for p in root.iterdir()), ["runtime.json", "session"])

    def test_an_approval_covers_a_stopped_session_without_a_container(self):
        session, real = self.stopped_runtime(), whatsapp._still_approved

        def approved(*args):
            real(*args)
            (session / "creds.json").write_text('{"restored":1}')
        with patch.object(whatsapp, "_still_approved", approved):
            self.assertEqual(self.attended("remove", "--apply"), (4, 1))
        self.assertEqual((session / "creds.json").read_text(), '{"restored":1}')

    def before_the_start(self, change):
        """`change` happens during the last Docker inventory before the runtime starts."""
        real = whatsapp.progress

        def message(text):
            if text.startswith("Starting"):
                self.docker.on_list = lambda: change() or True
            real(text)
        return patch.object(whatsapp, "progress", message)

    def test_the_last_look_before_the_start_follows_the_last_docker_call(self):
        root, points = self.home / "whatsapp", self.mounted()

        def host_mount():
            points.append(str(root / "session/creds.json"))

        def leftover():
            (root / ".compose.yml.abcd1234").write_text("x")

        def session():
            (root / "session/creds.json").write_text('{"restored":1}')
        for change in (host_mount, leftover, session):
            with self.subTest(change=change.__name__), self.before_the_start(change):
                self.assert_error(self.prepare(), "whatsapp_state_conflict", 4)
                self.assertFalse(self.docker.ran("up"))
            points.clear()
            shutil.rmtree(root, ignore_errors=True)

    def test_docker_text_is_checked_as_docker_wrote_it(self):
        self.real_observe()
        self.assertEqual(self.prepare()[0], 0)
        real = self.docker.__call__

        def answering(match, change):
            def answer(argv, *rest, **options):
                code, out, err = real(argv, *rest, **options)
                return (*change(code, out), err) if match(argv) else (code, out, err)
            return patch.object(compose, "run", answer)
        for host in ("127.0.0.1]", "[127.0.0.1", "[127.0.0.1]"):
            asked = []
            with self.subTest(host=host), answering(
                    lambda a: a[-2:] == ["aira", "9890"], lambda c, o: asked.append(1) or (c, host + ":9890\n")):
                self.unverified(("status",))
                self.assertTrue(asked)
        for mount_type in (False, "other", None):
            def typed(code, out, mount_type=mount_type):
                return code, out.replace('"mounts": [', '"mounts": [%s, ' % json.dumps(
                    {"Type": mount_type, "Source": ""}))
            with self.subTest(type=mount_type), answering(lambda a: a[1] == "inspect" and "{{json .Id}}" in a[3], typed):
                self.unverified()
        for name, answer in (("no number", (0, "x\n")), ("failed", (1, "3\n")), ("twice", (0, "1\n1\n"))):
            asked = []

            def once(code, out, answer=answer, asked=asked):
                asked.append(1)
                return answer if len(asked) == 1 else (code, out)
            with self.subTest(count=name), answering(lambda a: "{{.Containers}}" in a, once):
                self.unverified(("status",))
                self.assertEqual(len(asked), 1)

    def test_packages_are_installed_only_into_the_staging_directory_made(self):
        real = whatsapp.progress

        def message(text):
            if text.startswith("Installing"):
                stage = next((self.home / "whatsapp").glob(".stage-*"))
                self.replaced_by_a_copy(stage)
            real(text)
        with patch.object(whatsapp, "progress", message):
            self.assert_error(self.prepare(), "whatsapp_state_conflict", 4)
        self.assertFalse(self.docker.ran("npm"))

    def test_a_rollback_drops_no_receipt_from_over_a_restored_session(self):
        root, real = self.home / "whatsapp", Path.rename

        def full(path, target):
            if path.name.startswith(".stage-"):
                (root / "session").mkdir(mode=0o700)  # A restore, and then the disk is full.
                raise OSError(28, "No space left on device")
            return real(path, target)
        with patch.object(Path, "rename", full):
            self.assertNotEqual(self.prepare()[0], 0)
        self.assertTrue((root / "runtime.json").exists())

    def test_a_runtime_is_taken_down_only_after_the_last_look(self):
        self.prepare()
        root, real = self.home / "whatsapp", whatsapp._still_approved

        def approved(*args):
            real(*args)
            self.docker.on_list = lambda: (root / "notes.txt").write_text("mine") or True
        with patch.object(whatsapp, "_still_approved", approved):
            self.assert_error(self.cli("remove", "--apply", "--yes"), "whatsapp_state_conflict", 4)
        self.assertFalse(self.docker.ran("down"))


    def test_the_session_counts_once_the_bridge_has_stopped(self):
        self.prepare()
        session = self.home / "whatsapp/session"
        (session / "creds.json").write_text("{}")
        self.next_bundle()
        ups = len(self.docker.ran("up"))

        def stops():
            self.docker.running_state = "exited"  # It ran at the plan, so its session was not held to any content.

        def restored():
            (session / "creds.json").write_text('{"restored":1}')
        with self.restored(stops), self.before_the_start(restored):
            self.assert_error(self.prepare(), "whatsapp_state_conflict", 4)
        self.assertEqual(len(self.docker.ran("up")), ups)

    def test_a_refused_removal_has_deleted_nothing(self):
        self.prepare()
        root = self.home / "whatsapp"
        (root / "session/creds.json").write_text("{}")
        self.docker.other_mounts = {"e" * 64: [str(root / "runtime" / self.bundle_id)]}
        self.assert_error(self.cli("remove", "--apply", "--yes"), "whatsapp_state_conflict", 4)
        self.assertTrue((root / "session/creds.json").exists())


    def test_removal_holds_everything_below_to_what_was_approved(self):
        self.prepare()
        kept = self.home / "whatsapp/runtime" / self.bundle_id / "node_modules/.bin/restored"
        real = whatsapp.shutil.rmtree

        def rmtree(path, *rest, **options):
            real(path, *rest, **options)
            if Path(path).name == "session":
                kept.write_text("keep")  # Arrives between two deletions, deep below what is left.
        with patch.object(whatsapp.shutil, "rmtree", rmtree):
            self.assert_error(self.cli("remove", "--apply", "--yes"), "whatsapp_state_conflict", 4)
        self.assertTrue(kept.exists())


    def test_only_one_live_answer_about_the_observed_container_authorises_a_request(self):
        self.real_observe()
        self.assertEqual(self.prepare()[0], 0)
        health, real = compose.http_get_json.return_value, self.docker.__call__
        running = json.dumps([{"ID": "f" * 64, "State": "running", "Service": "aira"}])
        # The core is seen running once more, and is gone by the time its mapping is read.
        for name, change in (("stopped", {"core_state": "exited"}), ("replaced", {"core_id": "a" * 64})):
            calls, sent = [], []

            def docker(argv, *rest, **options):
                calls.append(argv)
                return real(argv, *rest, **options)

            def probe(url, *rest, change=change, calls=calls, sent=sent, **options):
                if len(rest) < 2:
                    return health
                sent.append(calls[-1])
                vars(self.docker).update(change, core_ps=[running])
                return 503, None, "http_503"
            with self.subTest(name), patch.object(compose, "run", docker), \
                    patch.object(compose, "http_get_json", side_effect=probe):
                self.cli("status")
                self.assertEqual(len(sent), 1)
                self.assertEqual((sent[0][1], sent[0][-1]), ("inspect", "f" * 64))
                self.assertIn(".NetworkSettings.Ports", sent[0][3])
            vars(self.docker).update(core_state="running", core_id="f" * 64, core_ps=[])

    def after_the_approval(self, change):
        """`change` happens right after the next reading of the whole runtime directory under the lock."""
        real_still, real_identity, armed = whatsapp._still_approved, whatsapp._identity, []

        def approved(*args):
            real_still(*args)
            armed.append(1)

        def identity(*args):
            found = real_identity(*args)
            if armed and armed.pop():
                change()
            return found
        return patch.multiple(whatsapp, _still_approved=approved, _identity=identity)

    def test_the_settled_session_is_read_once(self):
        session = self.stopped_runtime()

        def restored():
            (session / "creds.json").write_text('{"restored":1}')
        with self.after_the_approval(restored):
            self.assertEqual(self.attended("remove", "--apply"), (4, 1))
        self.assertEqual((session / "creds.json").read_text(), '{"restored":1}')

    def test_only_an_approved_container_is_taken_down(self):
        self.prepare()
        real = whatsapp._still_approved

        def approved(*args):
            real(*args)
            self.docker.container = "e" * 64  # An interrupted `compose up` finishes now.
        with patch.object(whatsapp, "_still_approved", approved):
            self.assert_error(self.cli("remove", "--apply", "--yes"), "whatsapp_state_conflict", 4)
        self.assertFalse(self.docker.ran("down"))

    def test_without_the_file_only_the_proved_ids_are_removed(self):
        self.prepare()
        (self.home / "whatsapp/compose.yml").unlink()
        real = whatsapp._final

        def final(*args, **options):
            entries = real(*args, **options)
            self.docker.container = "e" * 64  # It comes after the last proof.
            return entries
        with patch.object(whatsapp, "_final", final):
            self.assertNotEqual(self.cli("remove", "--apply", "--yes")[0], 0)
        self.assertEqual([c[-1] for c in self.docker.ran("rm") if c[1] == "rm"], ["c" * 64])

    def test_a_mounted_file_of_the_runtime_stops_removal_before_anything_goes(self):
        self.prepare()
        root, real = self.home / "whatsapp", os.stat
        (root / "session/creds.json").write_text("{}")
        nested = root / "runtime" / self.bundle_id / "node_modules/tool.js"

        def aliased(path, *rest, **options):
            same = not isinstance(path, int) and os.fspath(path) == "/srv/export/tool.js"
            return real(nested if same else path, *rest, **options)
        for source in (str(root / "runtime.json"), str(root / "compose.yml"), "/srv/export/tool.js"):
            self.docker.other_mounts = {"9" * 64: [source]}
            with self.subTest(source=source), patch.object(os, "stat", aliased):
                self.assert_error(self.cli("remove", "--apply", "--yes"), "whatsapp_state_conflict", 4)
                self.assertTrue((root / "session/creds.json").exists())
                self.assertTrue((root / "runtime.json").exists())

    def test_a_published_path_that_holds_something_keeps_the_new_receipt(self):
        published, real = self.home / "whatsapp/runtime" / self.bundle_id, install.fsync_dir
        failed = []

        def failing(path):
            if published.exists() and not failed:
                failed.append(1)
                self.replaced_by_a_copy(published)
                raise OSError(5, "Input/output error")
            return real(path)
        with patch.object(install, "fsync_dir", failing):
            self.assertNotEqual(self.prepare()[0], 0)
        self.assertTrue(published.exists())
        self.assertIn(self.bundle_id, self.receipt()["bundles"])

    def test_a_failed_inspection_is_refused(self):
        self.prepare()
        real, asked = self.docker.__call__, []

        def docker(argv, *rest, **options):
            code, out, err = real(argv, *rest, **options)
            if argv[1] == "inspect" and "{{json .Id}}" in argv[3]:
                asked.append(1)
                code = 1 if len(asked) == 1 else code
            return code, out, err
        with patch.object(compose, "run", docker):
            self.assert_error(self.cli("status"), "docker_unreachable", 1)
        self.assertEqual(len(asked), 1)

    def test_only_the_line_ending_of_a_published_port_is_removed(self):
        self.real_observe()
        self.assertEqual(self.prepare()[0], 0)
        real = self.docker.__call__
        for text in (" 127.0.0.1:9890\n", "127.0.0.1:9890 \n", "::1:9890\n", "127.0.0.1:9890\n\n"):
            asked = []

            def docker(argv, *rest, text=text, asked=asked, **options):
                if argv[-2:] == ["aira", "9890"]:
                    asked.append(1)
                    return 0, text, ""
                return real(argv, *rest, **options)
            with self.subTest(text=text), patch.object(compose, "run", docker):
                self.unverified(("status",))
                self.assertTrue(asked)

    def test_removal_checks_the_kind_of_installation_again_under_the_lock(self):
        self.prepare()
        real = install.DeployLock

        def legacy():
            self.manifest.mode = "legacy"
            install.write_manifest(self.home, self.manifest)
        for name, change in (("legacy", legacy), ("gone", lambda: (self.home / "install.json").unlink())):
            def lock(home, change=change):
                change()
                self.docker.calls.clear()
                return real(home)
            before = tree(self.home / "whatsapp")
            with self.subTest(name), patch.object(install, "DeployLock", lock):
                self.assert_error(self.cli("remove", "--apply", "--yes"), "standalone_required", 4)
                self.assertEqual((tree(self.home / "whatsapp"), self.docker.calls), (before, []))
            self.manifest.mode = "standalone"
            install.write_manifest(self.home, self.manifest)

    def test_a_guarded_record_that_is_not_json_is_a_conflict(self):
        private = self.home / "data/standalone"
        self.private("data/standalone/hermes.json", '{"schemaVersion":1,"state":"disconnected"}')
        for name in ("data/standalone/attach-host.json", "update.json", "data/standalone/hermes.json"):
            self.private(name, '{"schemaVersion":1,')
            with self.subTest(name=name):
                self.refused("whatsapp_state_conflict", 4)
            (self.home / name).unlink()


class RegistryReadTests(unittest.TestCase):
    def test_reads_exact_bytes_and_stops_past_the_limit(self):
        echo = [sys.executable, "-c", "import sys; sys.stdout.buffer.write(b'a\\r\\n' * int(sys.argv[1]))"]
        self.assertEqual(whatsapp._read_output([*echo, "2"], 64, 30), (0, b"a\r\na\r\n"))
        self.assertEqual(len(whatsapp._read_output([*echo, "100000"], 64, 30)[1]), 65)
        with self.assertRaises(compose.RunError):
            whatsapp._read_output([sys.executable, "-c", "import time; time.sleep(30)"], 64, 0.2)


class DownloadTests(unittest.TestCase):
    def test_refuses_other_hosts_schemes_and_redirects(self):
        for url in ("http://raw.githubusercontent.com/x", "https://example.invalid/x"):
            with self.assertRaises(ValueError):
                whatsapp.download(url)
        handler = whatsapp._SameHostRedirect()
        for target in ("https://example.invalid/x", "http://raw.githubusercontent.com/x"):
            with self.assertRaises(ValueError):
                handler.redirect_request(None, None, 302, "Found", {}, target)

    def test_read_is_bounded(self):
        class Response(io.BytesIO):
            read1 = io.BytesIO.read

        opener = SimpleNamespace(open=lambda *a, **k: Response(b"x" * (whatsapp.MAX_FILE_BYTES + 1)))
        with patch.object(whatsapp.urllib.request, "build_opener", return_value=opener):
            with self.assertRaises(ValueError):
                whatsapp.download("https://raw.githubusercontent.com/x")


if __name__ == "__main__":
    unittest.main()
