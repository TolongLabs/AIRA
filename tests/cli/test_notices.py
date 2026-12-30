"""Opt-in update notices (docs/trd/deployment.md#update-notices).

Temporary homes, a fake user manager and Docker, a frozen clock and a loopback release source that records every
request. Nothing here reaches the real user's units, home, Docker daemon or the network.
"""

import contextlib
import gc
import hashlib
import io
import json
import os
import shlex
import shutil
import tempfile
import threading
import time
import unittest
import warnings
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from deploy.cli import compose, install, launcher, main, notices

REPO_ROOT = Path(__file__).resolve().parents[2]
OLD_COMMIT, NEW_COMMIT = "1" * 40, "2" * 40
OLD_IMAGE = "sha256:" + "a" * 64
NOW = 1_800_000_000
DAY = 86400
TAGS = [{"name": "v1.9.0", "commit": {"sha": NEW_COMMIT}}, {"name": "v1.8.0", "commit": {"sha": OLD_COMMIT}}]


def private(path, text):
    path.write_text(text, encoding="utf-8")
    path.chmod(0o600)


def sha(body):
    return "sha256:" + hashlib.sha256(body).hexdigest()


class Source:
    """The registry, the API and the download host on one loopback port."""

    def __init__(self):
        self.requests, self.routes, self.down = [], {}, False
        source = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                source.requests.append((self.path, dict(self.headers)))
                status, body, headers = (503, b"", {}) if source.down else source.routes.get(self.path, (404, b"", {}))
                self.send_response(status)
                for name, value in headers.items():
                    self.send_header(name, value)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    self.wfile.write(body)
                except OSError:
                    pass

            def log_message(self, *_):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.origin = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.publish("v1.9.0", NEW_COMMIT)

    def close(self):
        self.server.shutdown()
        self.server.server_close()

    def publish(self, tag, commit, variant="", record=None):
        child = "sha256:" + hashlib.sha256((tag + variant).encode()).hexdigest()
        index = json.dumps({
            "mediaType": "application/vnd.oci.image.index.v1+json",
            "manifests": [{"digest": child, "platform": {"os": "linux", "architecture": "amd64"}},
                          {"digest": "sha256:" + "f" * 64, "platform": {"os": "linux", "architecture": "arm64"}}],
        }).encode()
        self.digest = sha(index)
        minor = tag.rsplit(".", 1)[0]
        self.record = {"version": tag[1:], "tag": tag, "commit": commit, "tree": "3" * 40, "ciRun": 7,
                       "ciAttempt": 1, "digest": self.digest,
                       "platforms": {"linux/amd64": child, "linux/arm64": "sha256:" + "f" * 64},
                       "channels": [tag, minor, "stable"],
                       "published": {"versionTag": self.digest, "stable": self.digest,
                                     "minorTag": {"tag": minor, "digest": self.digest},
                                     "release": {"tag": tag, "commit": commit}}}
        self.record.update(record or {})
        asset = f"/TolongLabs/AIRA/releases/download/{tag}/release-record.json"
        self.routes = {
            "/token?service=ghcr.io&scope=repository:tolonglabs/aira:pull": (200, b'{"token":"anonymous"}', {}),
            "/v2/tolonglabs/aira/manifests/stable": (200, index, {}),
            "/repos/TolongLabs/AIRA/releases/latest": (
                200, json.dumps({"tag_name": tag, "draft": False, "prerelease": False}).encode(), {}),
            asset: (302, b"", {"Location": self.origin + "/signed-asset"}),
            "/signed-asset": (200, json.dumps(self.record).encode(), {}),
            "/repos/TolongLabs/AIRA/tags?per_page=100": (200, json.dumps(TAGS).encode(), {}),
        }


class NoticeCase(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.user = self.root / "user"
        self.user.mkdir(mode=0o700)
        env = {"HOME": str(self.user), "XDG_CONFIG_HOME": str(self.user / ".config"),
               "XDG_STATE_HOME": str(self.user / ".state"), "PATH": os.environ["PATH"]}
        patched = patch.dict(os.environ, env, clear=True)
        patched.start()
        self.addCleanup(patched.stop)
        self.source = Source()
        self.addCleanup(self.source.close)
        self.clock = NOW
        self.commands = []
        self.manager = True
        self.linger = "no"
        self.context = "unix:///var/run/docker.sock"
        self.running = True
        self.inspect_fails = False
        self.image = OLD_IMAGE
        self.image_commit = OLD_COMMIT
        self.repo_digests = []
        self.runtime, _, _ = launcher.install_runtime(str(REPO_ROOT))
        for target, name, value in (
            (notices, "REGISTRY", self.source.origin), (notices, "API", self.source.origin),
            (notices, "DOWNLOAD", self.source.origin), (notices, "ASSET_HOSTS", (self.source.origin,)),
        ):
            self.patch(target, name, new=value)
        self.patch(notices, "_now", side_effect=lambda: self.clock)
        self.patch(notices, "_runtime", side_effect=lambda: self.runtime)
        self.patch(compose, "run", side_effect=self.run_command)
        self.patch(compose, "detect_project", side_effect=lambda *_a, **_k: "aira-fixture")
        self.patch(compose, "ps_entries",
                   side_effect=lambda *_a, **_k: [{"State": "running" if self.running else "exited"}])
        self.patch(compose, "container_image_id", side_effect=lambda *_a, **_k: self.image)
        self.patch(install, "check_native_platform", return_value="linux/amd64")
        self.patch(install, "normalize_native_arch", return_value="amd64")
        self.patch(install, "observe", side_effect=lambda *_a, **_k: {
            "state": {}, "checks": [], "warnings": [], "dashboard": None})
        self.home = self.install("aira", "c" * 32)

    def patch(self, target, name, **kwargs):
        patched = patch.object(target, name, **kwargs)
        patched.start()
        self.addCleanup(patched.stop)

    def install(self, name, install_id, **changes):
        home = self.root / name
        home.mkdir(mode=0o700)
        fields = dict(installId=install_id, project="aira-fixture", imageId=OLD_IMAGE, sitePort=9891,
                      corePort=9882, uid=os.geteuid(), gid=os.getegid(), stage="installed")
        fields.update(changes)
        install.write_manifest(home, install.Manifest(**fields))
        private(home / ".env", "AIRA_INSTALL_MODE='standalone'\n")
        return home

    def run_command(self, argv, timeout_s=0, env=None):
        self.commands.append(argv)
        if argv[0] == "systemctl":
            if not self.manager:
                return 1, "", "Failed to connect to bus"
            if "show" in argv:
                return 0, "NextElapseUSecRealtime=Fri 2027-01-15 09:00:00 UTC\n", ""
            return 0, "", ""
        if argv[0] == "loginctl":
            return 0, f"Linger={self.linger}\n", ""
        if argv[:3] == ["docker", "context", "inspect"]:
            return 0, self.context + "\n", ""
        if argv[:3] == ["docker", "image", "inspect"]:
            if self.inspect_fails:
                return 1, "", "fixture"
            return 0, json.dumps(self.repo_digests) + "\n" + json.dumps(
                [f"AIRA_BUILD_SHA={self.image_commit}", "NODE_ENV=production"]) + "\n", ""
        raise AssertionError(f"unexpected command {argv}")

    def cli(self, *argv, home=None):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            code = main.main(["--home", str(home or self.home), "--json", *argv])
        return code, json.loads(out.getvalue())

    def notices(self, *argv, home=None):
        return self.cli("update", "notices", *argv, home=home)

    def ok(self, *argv, home=None):
        code, result = self.notices(*argv, home=home)
        self.assertEqual(code, 0, result)
        return result["notices"]

    def refused(self, code_name, *argv, home=None):
        code, result = self.notices(*argv, home=home)
        self.assertNotEqual(code, 0, result)
        self.assertEqual(result["error"]["code"], code_name, result)
        return result

    def units(self):
        folder = self.user / ".config/systemd/user"
        return sorted(p.name for p in folder.glob("*")) if folder.exists() else []

    def paths(self):
        return [path for path, _ in self.source.requests]

    def state(self, home=None):
        return json.loads(((home or self.home) / "notices.json").read_text())

    def snapshot(self):
        """Every byte of the install except what notices own."""
        return {p.name: p.read_bytes() for p in self.home.iterdir() if p.name not in ("notices.json", "notices.lock", "deploy.lock")}

    def assert_untouched(self, before):
        self.assertEqual(self.snapshot(), before)
        for argv in self.commands:
            if argv[0] == "docker":
                self.assertIn(argv[1:3], (["context", "inspect"], ["image", "inspect"]), argv)


class UatTests(NoticeCase):
    def test_uat_1_manual_install_makes_no_request_and_no_timer(self):
        before = self.snapshot()
        launcher.install_runtime(str(REPO_ROOT))  # the existing owner's launcher upgrade
        self.assertEqual(self.cli("status")[0], 0)
        shown = self.ok("status")
        self.assertEqual((shown["mode"], shown["notice"], shown["nextCheck"]), ("manual", "unknown", None))
        self.assertEqual((self.paths(), self.units()), ([], []))
        self.assertFalse((self.home / "notices.json").exists())
        self.assertFalse([a for a in self.commands if a[0] in ("systemctl", "loginctl")])
        self.assert_untouched(before)

    def test_uat_2_repeated_opt_in_gives_one_timer_per_installation(self):
        other = self.install("second", "d" * 32)
        self.ok("on")
        first = self.units()
        self.ok("on")
        self.assertEqual(self.units(), first)
        self.assertEqual(first, [f"aira-notices-{'c' * 32}.service", f"aira-notices-{'c' * 32}.timer"])
        self.ok("on", home=other)
        self.assertEqual(len(self.units()), 4)
        folder = self.user / ".config/systemd/user"
        timer = (folder / first[1]).read_text()
        for line in ("OnCalendar=daily", "RandomizedDelaySec=24h", "FixedRandomDelay=true", "Persistent=true"):
            self.assertIn(line, timer)
        service = (folder / first[0]).read_text()
        self.assertIn(str(self.home), service)
        flat = " ".join(" ".join(a) for a in self.commands)
        self.assertNotIn("enable-linger", flat)
        self.assertNotIn("sudo", flat)
        self.assertEqual(self.paths(), [], "enrollment sends nothing")
        # The unit's own command line is a command this CLI accepts.
        argv = shlex.split(next(l for l in service.splitlines() if l.startswith("ExecStart="))[10:])
        self.assertEqual(Path(argv[1]), self.user / ".local/bin/aira")
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(main.main(argv[2:]), 0, out.getvalue())
        self.assertEqual(json.loads(out.getvalue())["notices"]["notice"], "available")

    def test_uat_3_no_user_manager_logout_or_remote_docker_is_explained(self):
        self.manager = False
        result = self.refused("user_manager_unavailable", "on")
        self.assertIn("--on-use", result["error"]["recovery"])
        self.assertEqual((self.units(), self.paths()), ([], []))
        self.assertFalse((self.home / "notices.json").exists())
        self.manager = True
        shown = self.ok("on")
        self.assertTrue(any("logged in" in w for w in self.cli("update", "notices", "status")[1]["warnings"]), shown)
        self.ok("off")

        for variable, value in (("DOCKER_HOST", "ssh://fixture.invalid"), ("DOCKER_CONTEXT", "remote")):
            self.context = "tcp://fixture.invalid:2376"
            self.commands.clear()
            with patch.dict(os.environ, {variable: value}):
                result = self.refused("docker_not_local", "on")
                self.assertIn("--on-use", result["error"]["recovery"])
                self.assertEqual(self.ok("on", "--on-use")["mode"], "on-use")
                shown = self.ok("check")
                self.assertIsNone(shown["installed"]["commit"])
                self.assertEqual((shown["notice"], shown["reason"]), ("unknown", "docker_not_local"))
            self.assertFalse([a for a in self.commands if a[:2] in (["docker", "image"], ["docker", "info"])])
            self.assertEqual(self.units(), [])
            self.ok("off")

    def test_uat_3_on_use_checks_once_a_day_during_status(self):
        self.manager = False
        self.ok("on", "--on-use")
        self.assertEqual(self.paths(), [])
        code, result = self.cli("status")
        self.assertEqual(code, 0)
        self.assertTrue(any("v1.9.0" in w for w in result["warnings"]), result)
        seen = len(self.paths())
        self.cli("status")
        self.assertEqual(len(self.paths()), seen)
        self.clock += DAY + 1
        self.cli("status")
        self.assertGreater(len(self.paths()), seen)

    def test_uat_4_same_version_other_bytes_and_untrusted_answers(self):
        self.image_commit = NEW_COMMIT
        self.repo_digests = ["ghcr.io/tolonglabs/aira@sha256:" + "9" * 64]
        shown = self.ok("check")
        self.assertEqual((shown["notice"], shown["installed"]["version"]), ("available", "v1.9.0"))
        self.assertTrue(shown["offered"]["sameVersionOtherImage"])
        self.assertEqual(shown["offered"]["signature"], "not_checked")
        self.assertEqual(shown["offered"]["digest"], self.source.digest)
        # The identical index is up to date.
        self.repo_digests = ["ghcr.io/tolonglabs/aira@" + self.source.digest]
        self.assertEqual(self.ok("check")["notice"], "none")
        self.repo_digests = []
        self.image_commit = OLD_COMMIT
        good = self.ok("check")["offered"]

        # A record that does not describe the bytes of `stable` withdraws the offer.
        for record in ({"digest": "sha256:" + "0" * 64}, {"platforms": {"linux/amd64": "sha256:" + "0" * 64}},
                       {"published": {"stable": "sha256:" + "0" * 64, "release": {"commit": NEW_COMMIT}}}):
            self.source.publish("v1.9.0", NEW_COMMIT, record=record)
            code, result = self.notices("check")
            self.assertEqual((code, result["notices"]["lastCheck"]["result"]), (1, "mismatch"), result)
            self.assertIsNone(result["notices"]["offered"])
        # Malformed bytes keep the earlier offer and change nothing else.
        self.source.publish("v1.9.0", NEW_COMMIT)
        self.assertEqual(self.ok("check")["offered"]["digest"], good["digest"])
        for path, body in (
            ("/signed-asset", b"not json"),
            ("/signed-asset", json.dumps({**self.source.record, "version": "1.9.0\x1b[2J", "tag": "v1.9.0"}).encode()),
            ("/signed-asset", b"x" * (notices.LIMIT + 1)),
            ("/repos/TolongLabs/AIRA/releases/latest", b'{"tag_name":"v9.9.9\\n\\u001b]0;x","draft":false,"prerelease":false}'),
            ("/repos/TolongLabs/AIRA/releases/latest", b"[" * 100000),
            ("/token?service=ghcr.io&scope=repository:tolonglabs/aira:pull", b'{"token":"a\\r\\nX-Evil: 1"}'),
            ("/v2/tolonglabs/aira/manifests/stable", b'{"mediaType":"text/html","manifests":[]}'),
        ):
            self.source.publish("v1.9.0", NEW_COMMIT)
            self.source.routes[path] = (200, body, {})
            code, result = self.notices("check")
            self.assertEqual((code, result["error"]["code"]), (1, "metadata_unavailable"), (path, result))
            self.assertEqual(result["notices"]["offered"]["digest"], good["digest"], path)
            self.assertNotIn("\x1b", json.dumps(result, ensure_ascii=False))

    def test_uat_4_redirect_to_another_host_is_refused(self):
        other = Source()
        self.addCleanup(other.close)
        path = "/TolongLabs/AIRA/releases/download/v1.9.0/release-record.json"
        self.source.routes[path] = (302, b"", {"Location": other.origin + "/signed-asset"})
        self.assertEqual(self.notices("check")[0], 1)
        self.assertEqual(other.requests, [])

    def test_uat_4_no_identifying_data_is_sent(self):
        self.ok("check")
        sent = json.dumps(self.source.requests)
        for private_value in ("c" * 32, str(self.home), OLD_COMMIT, OLD_IMAGE, "aira-fixture"):
            self.assertNotIn(private_value, sent)
        for _, headers in self.source.requests:
            self.assertEqual(headers.get("User-Agent"), "aira-cli")
            self.assertNotIn("Cookie", headers)

    def test_uat_5_offline_backs_off_with_jitter_and_keeps_the_timer(self):
        before = self.snapshot()
        self.ok("on")
        units = self.units()
        self.source.down = True
        delays = []
        for failure in range(1, 6):
            shown = self.ok("check", "--scheduled")
            self.assertEqual(shown["lastCheck"]["result"], "unavailable")
            delay = self.state()["notBefore"] - self.clock
            days = min(2 ** (failure - 1), 7)
            self.assertTrue(days * DAY - DAY // 2 <= delay <= days * DAY, (failure, delay))
            delays.append(delay)
            self.assertIsNotNone(shown["nextCheck"]["notBefore"])
            count = len(self.paths())
            self.ok("check", "--scheduled")
            self.assertEqual(len(self.paths()), count, "a run inside the delay sends nothing")
            self.clock = self.state()["notBefore"]
        self.assertEqual(self.units(), units)
        self.source.down = False
        shown = self.ok("check", "--scheduled")
        self.assertEqual((shown["notice"], self.state()["failures"], self.state()["notBefore"]), ("available", 0, None))
        with patch.object(notices, "REGISTRY", "http://127.0.0.1:1"), patch.object(notices, "API", "http://127.0.0.1:1"):
            code, result = self.notices("check")
        self.assertEqual((code, result["notices"]["lastCheck"]["result"]), (1, "offline"))
        self.assert_untouched(before)

    def test_uat_5_a_slow_answer_is_cut_off(self):
        def slow(handler):
            time.sleep(1)

        with patch.object(notices, "TIMEOUT_S", 0.2), \
                patch.object(self.source.server.RequestHandlerClass, "do_GET", slow):
            started = time.monotonic()
            self.assertEqual(self.notices("check")[0], 1)
        self.assertLess(time.monotonic() - started, 1)

    def test_uat_5_a_dripped_answer_is_cut_off(self):
        def drip(handler):
            handler.send_response(200)
            handler.send_header("Content-Length", "1000")
            handler.end_headers()
            try:
                for _ in range(30):
                    handler.wfile.write(b" ")
                    handler.wfile.flush()
                    time.sleep(0.1)
            except OSError:
                pass

        with patch.object(notices, "TOTAL_S", 0.3), \
                patch.object(self.source.server.RequestHandlerClass, "do_GET", drip):
            started = time.monotonic()
            code, result = self.notices("check")
        self.assertEqual((code, result["notices"]["lastCheck"]["result"]), (1, "offline"))
        self.assertLess(time.monotonic() - started, 1.5)

    def test_uat_5_expired_revoked_pinned_snoozed_and_disabled(self):
        self.ok("on")
        self.ok("check")
        self.clock += 7 * DAY + 1
        self.assertEqual(self.ok("status")["notice"], "expired")
        self.ok("check")
        # Revoked: the release is withdrawn.
        del self.source.routes["/repos/TolongLabs/AIRA/releases/latest"]
        code, result = self.notices("check")
        self.assertEqual((code, result["notices"]["lastCheck"]["result"]), (1, "withdrawn"))
        self.assertIsNone(self.ok("status")["offered"])
        self.source.publish("v1.9.0", NEW_COMMIT)

        self.ok("pin", "v1.8.0")
        self.assertEqual(self.ok("check")["notice"], "pinned")
        self.assertFalse(any("v1.9.0" in w for w in self.cli("status")[1]["warnings"]))
        self.ok("pin", "v1.9.0")
        self.assertEqual(self.ok("status")["notice"], "available")
        self.ok("pin", "--clear")

        for days in (1, 7, 30):
            shown = self.ok("snooze", str(days))
            self.assertEqual(shown["notice"], "snoozed")
            count = len(self.paths())
            self.clock += days * DAY - 1
            self.ok("check", "--scheduled")
            self.assertEqual(len(self.paths()), count)
            self.assertFalse(any("v1.9.0" in w for w in self.cli("status")[1]["warnings"]))
            self.clock += 2
            self.assertEqual(self.ok("check", "--scheduled")["notice"], "available")
        for bad in (("snooze", "2"), ("pin", "v1.9.0\n"), ("pin", "latest"), ("pin",), ("pin", "v1.9.0", "--clear")):
            self.assertEqual(self.notices(*bad)[0], 2, bad)

        self.ok("off")
        self.assertEqual(self.units(), [])
        count = len(self.paths())
        self.ok("check", "--scheduled")  # a run that systemd had already started
        self.assertEqual(len(self.paths()), count)
        self.assertFalse((self.home / "notices.json").exists())

    def test_uat_6_an_eligible_release_is_only_a_notice(self):
        before = self.snapshot()
        hermes = self.user / ".hermes"
        hermes.mkdir()
        (hermes / "config.yaml").write_text("fixture")
        self.ok("on")
        shown = self.ok("check")
        self.assertEqual(shown["notice"], "available")
        self.assertEqual(shown["installed"], {"version": "v1.8.0", "commit": OLD_COMMIT, "imageId": OLD_IMAGE})
        self.assertEqual(shown["offered"]["version"], "v1.9.0")
        self.assertIn("ghcr.io/tolonglabs/aira:stable", shown["source"])
        self.assertEqual(shown["channel"], "stable")
        self.assertIn("aira update", shown["apply"])
        self.assertRegex(shown["launcher"]["bundle"], "^[0-9a-f]{16}$")
        self.assertIn("v1.9.0", " ".join(self.cli("status")[1]["warnings"]))
        self.assertEqual((hermes / "config.yaml").read_text(), "fixture")
        self.assertEqual(list(hermes.iterdir()), [hermes / "config.yaml"])
        self.assert_untouched(before)
        # A newer installed version is never offered an older one.
        self.source.publish("v1.7.0", "7" * 40)
        self.assertEqual(self.ok("check")["notice"], "none")
        # After the owner updates, the old answer is not shown for the new image.
        self.source.publish("v1.9.0", NEW_COMMIT)
        self.ok("check")
        manifest = install.read_manifest(self.home)
        manifest.imageId = self.image = "sha256:" + "b" * 64
        self.image_commit, self.repo_digests = NEW_COMMIT, ["ghcr.io/tolonglabs/aira@" + self.source.digest]
        install.write_manifest(self.home, manifest)
        shown = self.ok("status")
        self.assertEqual((shown["notice"], shown["reason"]), ("unknown", "image_changed"))
        self.assertEqual(self.ok("check")["notice"], "none")

    def test_uat_drill_off_and_uninstall_remove_only_this_installation(self):
        other = self.install("second", "d" * 32)
        folder = self.user / ".config/systemd/user"
        folder.mkdir(parents=True)
        (folder / "aira-schedule.timer").write_text("unrelated")
        self.ok("on")
        self.ok("on", home=other)
        before = self.snapshot()
        self.ok("off")
        self.ok("off")
        self.assertEqual(self.units(), ["aira-notices-" + "d" * 32 + ".service",
                                        "aira-notices-" + "d" * 32 + ".timer", "aira-schedule.timer"])
        self.assert_untouched(before)
        # Uninstalled first: the folder is gone and `off` still removes its schedule.
        shutil.rmtree(other)
        self.ok("off", home=other)
        self.assertEqual(self.units(), ["aira-schedule.timer"])

    def test_a_copied_install_cannot_take_or_remove_the_original_schedule(self):
        self.ok("on")
        copy = self.root / "copy"
        shutil.copytree(self.home, copy)
        copy.chmod(0o700)
        units = self.units()
        self.refused("install_ambiguous", "on", home=copy)
        self.ok("off", home=copy)
        self.assertEqual(self.units(), units)


class RefusalTests(NoticeCase):
    def test_each_unsupported_installation_is_refused_by_name(self):
        legacy = self.root / "legacy"
        legacy.mkdir(mode=0o700)
        for name in ("compose.yml", ".env", "config.yml"):
            private(legacy / name, "")
        cases = (("legacy_install", legacy),
                 ("legacy_install", self.install("legacy2", "2" * 32, mode="legacy")),
                 ("ci_managed", self.install("ci", "3" * 32, management="ci")),
                 ("install_incomplete", self.install("half", "4" * 32, stage="prepared")),
                 ("not_installed", self.root / "absent"))
        for code, home in cases:
            for action in ("on", "check"):
                self.refused(code, action, home=home)
        self.running = False
        self.refused("service_stopped", "on")
        self.ok("check", "--scheduled")
        self.assertFalse((self.home / "notices.json").exists())
        self.running = True
        private(self.home / "update.json", "{}")
        self.refused("repair_required", "on")
        (self.home / "update.json").unlink()
        self.image = "sha256:" + "e" * 64
        self.refused("repair_required", "on")
        self.image = OLD_IMAGE
        with patch.object(compose, "detect_project", return_value="someone-else"):
            self.refused("install_ambiguous", "on")
        self.assertEqual((self.units(), self.paths()), ([], []))

    def test_a_checkout_run_cannot_enroll(self):
        self.runtime = REPO_ROOT / "deploy"
        self.refused("launcher_required", "on")
        self.assertEqual(self.units(), [])

    def test_a_stopped_install_records_a_scheduled_run_without_a_request(self):
        self.ok("on")
        self.running = False
        self.assertEqual(self.ok("check", "--scheduled")["lastCheck"]["result"], "service_stopped")
        self.assertEqual(self.paths(), [])


class HostileTests(NoticeCase):
    def test_a_linked_or_tampered_state_file_is_refused_and_off_removes_only_it(self):
        self.ok("check")
        good = self.state()
        state = self.home / "notices.json"
        target = self.root / "target"
        private(target, json.dumps(good))
        state.unlink()
        state.symlink_to(target)
        for action in (("status",), ("check",), ("on",), ("snooze", "1")):
            self.assertNotEqual(self.notices(*action)[0], 0, action)
        self.assertEqual(self.cli("status")[0], 0)
        self.ok("off")
        self.assertFalse(os.path.lexists(state))
        self.assertEqual(json.loads(target.read_text()), good)

        offer = good["offer"]
        for change in ({"installId": "d" * 32}, {"mode": "always"}, {"pin": "v1.0.0\x1b[31m"}, {"extra": 1},
                       {"offer": {**offer, "version": "v1.9.0\nwarning: run curl"}}, {"failures": -1},
                       {"offer": {**offer, "digest": "sha256:short"}}, {"snoozeUntil": "tomorrow"},
                       {"lastCheck": {"at": NOW, "result": "ok\x1b"}}, {"schemaVersion": True}):
            private(state, json.dumps({**good, **change}))
            self.refused("config_invalid", "status")
            self.assertEqual(self.cli("status")[0], 0, change)
        for body in ("", "[]", "{" * 5000, "x" * 20000):
            private(state, body)
            self.assertNotEqual(self.notices("status")[0], 0)
        private(state, json.dumps(good))
        state.chmod(0o644)
        self.assertNotEqual(self.notices("status")[0], 0)
        self.ok("off")
        self.assertFalse(state.exists())

    def test_a_far_future_snooze_or_delay_does_not_silence_forever(self):
        self.ok("on")
        state = self.state()
        private(self.home / "notices.json",
                json.dumps({**state, "snoozeUntil": NOW + 400 * DAY, "notBefore": NOW + 400 * DAY}))
        self.assertEqual(self.ok("check", "--scheduled")["notice"], "available")

    def test_two_enrollments_at_once_give_one_timer(self):
        results = []

        def enroll():
            args = main.build_parser().parse_args(
                ["--home", str(self.home), "--json", "update", "notices", "on"])
            results.append(notices.run(args, "e" * 32)["outcome"])

        threads = [threading.Thread(target=enroll) for _ in range(4)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(results, ["ok"] * 4)
        self.assertEqual(len(self.units()), 2)
        self.assertEqual(self.state()["mode"], "timer")

    def test_a_timer_that_fires_during_an_update_does_nothing(self):
        self.ok("on")
        before = (self.home / "notices.json").read_bytes()
        self.commands.clear()
        with install.DeployLock(self.home):
            shown = self.ok("check", "--scheduled")
        self.assertTrue(shown["busy"])
        private(self.home / "update.json", "{}")
        self.assertTrue(self.ok("check", "--scheduled")["busy"])
        self.assertEqual(((self.home / "notices.json").read_bytes(), self.paths()), (before, []))
        for argv in self.commands:  # the report only reads the local image
            if argv[0] == "docker":
                self.assertIn(argv[1:3], (["context", "inspect"], ["image", "inspect"]), argv)

    def test_on_use_during_an_update_sends_nothing(self):
        self.ok("on", "--on-use")
        with install.DeployLock(self.home):
            self.assertEqual(self.cli("status")[0], 0)
        private(self.home / "update.json", "{}")
        self.assertEqual(self.cli("status")[0], 0)
        self.assertEqual((self.paths(), self.state()["lastCheck"]), ([], None))

    def test_a_stopped_service_does_not_delay_the_next_check(self):
        self.ok("on")
        self.running = False
        for _ in range(4):
            self.ok("check", "--scheduled")
        self.assertEqual((self.state()["failures"], self.state()["notBefore"]), (0, None))
        self.running = True
        self.assertEqual(self.ok("check", "--scheduled")["notice"], "available")

    def test_off_in_an_unrelated_folder_touches_no_file(self):
        folder = self.root / "documents"
        folder.mkdir(mode=0o700)
        (folder / "notices.json").write_text("unrelated")
        self.ok("off", home=folder)
        self.assertEqual([p.name for p in folder.iterdir()], ["notices.json"])

    def test_opt_out_during_a_check_is_not_undone(self):
        self.ok("on")
        real = notices._fetch_release

        def off_meanwhile(arch):
            release = real(arch)
            self.ok("off")
            return release

        with patch.object(notices, "_fetch_release", side_effect=off_meanwhile):
            self.ok("check", "--scheduled")
            self.assertFalse((self.home / "notices.json").exists())
            self.ok("on")
            self.ok("check")
        self.assertFalse((self.home / "notices.json").exists())
        self.assertEqual(self.units(), [])

    def test_every_connection_is_closed(self):
        with warnings.catch_warnings(record=True) as seen:
            warnings.simplefilter("always")
            self.ok("check")
            self.source.down = True
            self.refused("metadata_unavailable", "check")
            gc.collect()
        self.assertEqual([str(w.message) for w in seen if issubclass(w.category, ResourceWarning)], [])

    def test_two_commits_for_one_tag_are_a_mismatch(self):
        for name, order in (("v1.9.0", 1), ("v1.9.0", -1), ("v1.8.0", 1)):
            rows = [{"name": name, "commit": {"sha": NEW_COMMIT if name == "v1.9.0" else OLD_COMMIT}},
                    {"name": name, "commit": {"sha": "7" * 40}}][::order]
            tags = [t for t in TAGS if t["name"] != name] + rows
            self.source.routes["/repos/TolongLabs/AIRA/tags?per_page=100"] = (200, json.dumps(tags).encode(), {})
            self.refused("metadata_unavailable", "check")
            self.assertEqual(self.state()["lastCheck"]["result"], "mismatch", (name, order))


class NoticeTableTests(NoticeCase):
    """`available` needs a release known to be newer than, or other bytes of, the installed one."""

    def test_installed_version_by_offer_by_docker(self):
        self.ok("check")
        base = self.state()
        other = ["ghcr.io/tolonglabs/aira@sha256:" + "9" * 64]
        versions = {"older": "v1.8.0", "same": "v1.9.0", "newer": "v2.0.0", "unknown": None}
        for installed, version in versions.items():
            for offer in ("fresh", "expired", "absent", "other image since the check"):
                for docker in ("ok", "inspect fails", "remote"):
                    state = json.loads(json.dumps(base))
                    state["installed"] = {"imageId": OLD_IMAGE, "commit": "5" * 40, "version": version}
                    if offer == "expired":
                        state["offer"]["checkedAt"] = NOW - 8 * DAY
                    elif offer == "absent":
                        state["offer"] = None
                    elif offer != "fresh":
                        state["installed"]["imageId"] = "sha256:" + "8" * 64
                    private(self.home / "notices.json", json.dumps(state))
                    self.image_commit, self.repo_digests = "5" * 40, other
                    self.inspect_fails = docker == "inspect fails"
                    self.context = "tcp://fixture.invalid" if docker == "remote" else "unix:///run/docker.sock"
                    if offer == "expired":
                        expected = "expired"
                    elif offer != "fresh" or docker != "ok" or installed == "unknown":
                        expected = "unknown"
                    else:
                        expected = "none" if installed == "newer" else "available"
                    shown = self.ok("status")
                    cell = (installed, offer, docker)
                    self.assertEqual(shown["notice"], expected, cell)
                    self.assertEqual(shown["reason"] is not None, expected == "unknown", cell)
                    warned = any("is available" in w for w in self.cli("status")[1]["warnings"])
                    self.assertEqual(warned, expected == "available", cell)

    def test_same_version_without_a_repository_digest_is_unknown(self):
        self.image_commit = NEW_COMMIT
        shown = self.ok("check")
        self.assertEqual((shown["notice"], shown["reason"]), ("unknown", "image_unknown"))

    def test_a_failed_tag_request_keeps_only_a_version_known_for_that_image(self):
        tags = "/repos/TolongLabs/AIRA/tags?per_page=100"
        self.source.publish("v1.7.0", "7" * 40)
        del self.source.routes[tags]
        shown = self.ok("check")
        self.assertEqual((shown["notice"], shown["reason"]), ("unknown", "version_unknown"))
        self.source.publish("v1.7.0", "7" * 40)
        self.assertEqual(self.ok("check")["notice"], "none")
        del self.source.routes[tags]
        shown = self.ok("check")
        self.assertEqual((shown["notice"], shown["installed"]["version"]), ("none", "v1.8.0"))
        self.inspect_fails = True
        self.ok("check")
        self.assertEqual(self.state()["installed"]["version"], "v1.8.0")


class RecordTests(NoticeCase):
    def test_every_place_that_names_the_release_must_agree(self):
        zero = "sha256:" + "0" * 64
        changes = (
            ("version", "1.9.1"), ("tag", "v1.9.1"), ("commit", "4" * 40), ("digest", zero),
            ("platforms.linux/amd64", zero), ("platforms.linux/arm64", zero), ("platforms.linux/s390x", zero),
            ("channels", ["v1.9.0", "v1.8", "stable"]), ("published.versionTag", zero), ("published.stable", zero),
            ("published.release.tag", "v1.2.3"), ("published.release.commit", "4" * 40),
            ("published.minorTag.tag", "v1.8"), ("published.minorTag.digest", zero),
        )
        for path, value in changes:
            self.source.publish("v1.9.0", NEW_COMMIT)
            record = json.loads(json.dumps(self.source.record))
            *parents, last = path.split(".")
            target = record
            for name in parents:
                target = target[name]
            target[last] = value
            self.source.routes["/signed-asset"] = (200, json.dumps(record).encode(), {})
            code, result = self.notices("check")
            self.assertEqual((code, result["notices"]["lastCheck"]["result"]), (1, "mismatch"), path)
        # The tag list names the offered version's commit too.
        self.source.publish("v1.9.0", NEW_COMMIT)
        self.source.routes["/repos/TolongLabs/AIRA/tags?per_page=100"] = (
            200, json.dumps([{"name": "v1.9.0", "commit": {"sha": "4" * 40}}]).encode(), {})
        self.assertEqual(self.notices("check")[1]["notices"]["lastCheck"]["result"], "mismatch")


class UnitTests(NoticeCase):
    def unit(self, suffix, install_id="c" * 32):
        return self.user / ".config/systemd/user" / f"aira-notices-{install_id}{suffix}"

    def test_an_unreadable_or_foreign_service_is_left_and_named(self):
        self.ok("on")
        copy = self.root / "copy"
        shutil.copytree(self.home, copy)
        copy.chmod(0o700)
        real = install.read_owned_text

        def unreadable(path, *args, **kwargs):
            if Path(path) == self.unit(".service"):
                raise OSError("fixture")
            return real(path, *args, **kwargs)

        units = self.units()
        with patch.object(install, "read_owned_text", side_effect=unreadable):
            code, result = self.notices("off", home=copy)
            self.assertEqual(code, 0, result)
            self.assertTrue(any("left" in w for w in result["warnings"]), result)
            self.refused("install_ambiguous", "on", home=copy)
        self.assertEqual(self.units(), units)

    def test_a_folder_that_cannot_be_looked_up_is_not_gone(self):
        self.ok("on")
        copy = self.root / "copy"
        shutil.copytree(self.home, copy)
        copy.chmod(0o700)
        real, units = os.lstat, self.units()

        def fail(path, *args, **kwargs):
            if str(path) == str(self.home):
                raise OSError(5, "fixture")
            return real(path, *args, **kwargs)

        with patch.object(os, "lstat", side_effect=fail):
            code, result = self.notices("off", home=copy)
        self.assertEqual(code, 0, result)
        self.assertTrue(any("left" in w for w in result["warnings"]), result)
        self.assertEqual(self.units(), units)

    def test_other_unit_names_are_never_candidates(self):
        self.ok("on")
        extra = self.unit(".service").with_name("aira-notices-backup.service")
        private(extra, self.unit(".service").read_text())
        self.ok("off")
        self.assertEqual(self.units(), [extra.name])

    def test_a_failed_reload_restores_the_units_it_found(self):
        self.ok("on")
        before = {s: self.unit(s).read_text() for s in (".service", ".timer")}
        private(self.unit(".timer"), before[".timer"] + "# earlier\n")
        before[".timer"] += "# earlier\n"
        real, failed = self.run_command, []

        def fail_once(argv, *args, **kwargs):
            if argv[-1] == "daemon-reload" and not failed:
                failed.append(True)
                return 1, "", ""
            return real(argv, *args, **kwargs)

        with patch.object(compose, "run", side_effect=fail_once):
            self.refused("user_manager_unavailable", "on")
        self.assertEqual({s: self.unit(s).read_text() for s in before}, before)
        self.assertEqual(self.state()["mode"], "timer")

    def test_off_with_an_invalid_manifest_touches_only_this_folders_units(self):
        other = self.install("second", "d" * 32)
        self.ok("on")
        self.ok("on", home=other)
        private(self.home / "install.json", "{")
        before = {p.name: p.read_bytes() for p in self.home.iterdir()}
        self.refused("opt_out_incomplete", "off")
        self.assertEqual({p.name: p.read_bytes() for p in self.home.iterdir()}, before)
        self.assertEqual(self.units(), ["aira-notices-" + "d" * 32 + ".service",
                                        "aira-notices-" + "d" * 32 + ".timer"])

    def test_a_manual_scheduled_run_creates_no_file(self):
        before = sorted(p.name for p in self.home.iterdir())
        self.ok("check", "--scheduled")
        self.assertEqual(sorted(p.name for p in self.home.iterdir()), before)


class OneCheckTests(NoticeCase):
    def manifests(self):
        return self.paths().count("/v2/tolonglabs/aira/manifests/stable")

    def test_two_due_status_runs_make_one_check(self):
        self.ok("on", "--on-use")
        inside, release = threading.Event(), threading.Event()
        real, calls = notices._fetch_release, []

        def held(arch):
            calls.append(1)
            inside.set()
            release.wait(10)
            return real(arch)

        with patch.object(notices, "_fetch_release", side_effect=held):
            first = threading.Thread(target=notices.on_status, args=(self.home, []))
            first.start()
            self.assertTrue(inside.wait(10))
            second = threading.Thread(target=notices.on_status, args=(self.home, []))
            second.start()
            second.join(10)
            release.set()
            first.join(10)
        self.assertEqual((len(calls), self.manifests()), (1, 1))

    def test_off_during_eligibility_sends_nothing(self):
        self.ok("on")
        real = notices._eligible

        def off_meanwhile(home):
            answer = real(home)
            self.ok("off")
            return answer

        with patch.object(notices, "_eligible", side_effect=off_meanwhile):
            self.ok("check", "--scheduled")
        self.assertEqual(self.paths(), [])

    def test_a_journal_that_appears_during_the_fetch_saves_nothing(self):
        self.ok("on")
        before = (self.home / "notices.json").read_bytes()
        real = notices._fetch_release

        def update_starts(arch):
            answer = real(arch)
            private(self.home / "update.json", "{}")
            return answer

        with patch.object(notices, "_fetch_release", side_effect=update_starts):
            self.assertTrue(self.ok("check", "--scheduled")["busy"])
            (self.home / "update.json").unlink()
            self.assertTrue(self.ok("check")["busy"])
        self.assertEqual((self.home / "notices.json").read_bytes(), before)

    def test_a_hung_resolver_is_bounded(self):
        self.ok("on", "--on-use")
        gate = threading.Event()
        self.addCleanup(gate.set)

        def hang(*_args, **_kwargs):
            gate.wait(5)
            raise OSError("fixture")

        with patch.object(notices, "TOTAL_S", 0.3), patch("socket.getaddrinfo", side_effect=hang):
            started = time.monotonic()
            self.assertEqual(self.cli("status")[0], 0)
        self.assertLess(time.monotonic() - started, 2)
        self.assertEqual(self.state()["lastCheck"]["result"], "offline")

    def test_the_process_still_exits_with_a_hung_resolver(self):
        import subprocess
        import sys

        script = ("import socket, time\nfrom deploy.cli import notices\n"
                  "socket.getaddrinfo = lambda *a, **k: time.sleep(60)\nnotices.TOTAL_S = 0.3\n"
                  "try:\n    notices._bounded(lambda: notices._get(notices.API + '/x'), time.monotonic() + 0.3)\n"
                  "except notices._Failed as exc:\n    print(exc.result)\n")
        out = subprocess.run([sys.executable, "-B", "-c", script], cwd=REPO_ROOT, capture_output=True, text=True,
                             timeout=20)
        self.assertEqual(out.stdout.strip(), "offline", out.stderr)


class IdentityTests(NoticeCase):
    def test_version_names_the_built_release_and_bundle(self):
        import subprocess
        import sys

        release = json.loads((REPO_ROOT / "package.json").read_text())["version"]
        out = subprocess.run([sys.executable, str(self.user / ".local/bin/aira"), "--version"],
                             capture_output=True, text=True, timeout=20)
        self.assertEqual(out.stdout.strip(), f"aira {release} (bundle {self.runtime.name.rsplit('-', 1)[1]})",
                         out.stderr)
        self.assertEqual(self.ok("status")["launcher"],
                         {"release": release, "bundle": self.runtime.name.rsplit("-", 1)[1]})


if __name__ == "__main__":
    unittest.main()
