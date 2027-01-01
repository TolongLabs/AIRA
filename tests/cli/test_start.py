"""Contract tests for `aira start` (docs/trd/guided-start.md). No Docker, network outside loopback or real credential.

Whole runs are a child process of this file (`--child`) on a real pseudo-terminal, against a fake Docker whose state is
a file and a fake core HTTP server in this process. The child's clock and wait are injected, so nothing sleeps.
"""
import contextlib
import fcntl
import io
import itertools
import json
import os
import platform
import re
import select
import shlex
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO))

from deploy.cli import compose, install, launcher, main, prompt, start, whatsapp  # noqa: E402
from deploy.cli.result import CommandError, operational_error, prereq_error  # noqa: E402

IMAGE = "sha256:" + "a" * 64
TOKEN = "ab" * 32
PRIVATE = ("SENTINEL-CHILD-OUTPUT", "+15550100", "Sentinel Name")
STEPS = ("computer", "install", "model", "whatsapp", "chat", "reply")
UP, DOWN, ENTER, ESC, CTRL_C, LEFT, RIGHT = b"\x1b[A", b"\x1b[B", b"\r", b"\x1b", b"\x03", b"\x1b[D", b"\x1b[C"
CHANGING = ("up", "start", "stop", "down", "run", "pull", "restart", "apply")


# The child process.

def _child(root, argv):
    root = Path(root)
    if os.isatty(0) and not os.environ.get("AIRA_TEST_NO_CTTY"):
        fcntl.ioctl(0, termios.TIOCSCTTY, 0)

    def fake():
        return json.loads((root / "fake.json").read_text())

    def change(**values):
        (root / "fake.json").write_text(json.dumps({**fake(), **values}))

    def record(words):
        with open(root / "calls.log", "a") as handle:
            handle.write(json.dumps(words) + "\n")

    def run(args, timeout_s=90, env=None):
        state = fake()
        if args[0] == "systemctl":
            return 0, "enabled\n", ""
        if state["docker"] == "missing":
            raise compose.RunError("missing")
        record(args)
        out, code = "", 0
        if args[1:3] == ["compose", "version"]:
            out = "2.29.0"
        elif args[1:3] == ["context", "inspect"]:
            out = "unix:///var/run/docker.sock"
        elif args[1] == "info":
            fmt = args[-1]
            out = "[]" if "Security" in fmt else "Ubuntu" if "OperatingSystem" in fmt else \
                f"linux/{platform.machine()}"
        elif args[1] == "pull":
            pass
        elif args[1:3] == ["image", "inspect"]:
            out = IMAGE if "{{.Id}}" in args else "linux/" + compose.normalize_arch(platform.machine())
        elif args[1:3] == ["compose", "ls"]:
            if state.get("lsFails"):
                change(lsFails=None)
                if state["lsFails"] == "timeout":
                    raise compose.RunError("timeout")
                return 1, "", PRIVATE[0]
            out = json.dumps([{"Name": state["project"],
                               "ConfigFiles": state["files"] or str(root / "aira" / "compose.yml")}]
                             if state["exists"] else [])
        elif args[1] == "compose" and "ps" in args:
            out = json.dumps([{"ID": "c" * 64, "State": "running" if state["running"] else "exited"}]
                             if state["exists"] else [])
        elif args[1] == "compose" and "port" in args:
            if state.get("portFails") and args[-1] == "9881":
                return 1, "", PRIVATE[0]
            out = ":0" if state["unpublished"] else f"127.0.0.1:{state['ports'][0 if args[-1] == '9890' else 1]}"
        elif args[1] == "compose" and ("up" in args or "start" in args):
            if state["upFails"]:
                return 1, PRIVATE[0], PRIVATE[0]
            if state["portTaken"]:
                # Docker 29: a start of the same container after this one runs it without its published ports.
                change(portTaken=state["portTaken"] - 1, poisoned="start" in args)
                return 1, "", "port is already allocated"
            change(exists=True, running=True, project=args[args.index("--project-name") + 1],
                   files=args[args.index("-f") + 1], unpublished="start" in args and state["poisoned"])
            # The real core writes its owner token at its first start.
            token = root / "aira" / "data" / "standalone" / "owner.token"
            if not token.exists():
                token.parent.mkdir(mode=0o700, exist_ok=True)
                token.write_text(TOKEN + "\n")
                token.chmod(0o600)
        elif args[1] == "compose" and "stop" in args:
            change(running=False)
        elif args[1] == "inspect":
            fmt = args[args.index("--format") + 1]
            if state.get("inspectFails") and state["inspectFails"] in fmt:
                return 1, "", PRIVATE[0]
            if "State.Status" in fmt:
                ports = {} if state["unpublished"] else {
                    f"{inner}/tcp": [{"HostIp": "127.0.0.1", "HostPort": str(port)}]
                    for inner, port in zip((9890, 9881), state["ports"])}
                out = json.dumps({"state": "running" if state["running"] else "exited", "ports": ports})
            elif "PortBindings" in fmt:
                out = json.dumps({f"{inner}/tcp": [{"HostIp": "127.0.0.1", "HostPort": str(port)}]
                                  for inner, port in zip((9890, 9881), state.get("bound", state["ports"]))})
            else:
                out = state.get("image", IMAGE) if "Image" in fmt else "unless-stopped"
        else:
            code = 1
        return code, out, PRIVATE[0]

    def plan(args, home, manifest):
        state = fake()
        record(["plan"])
        if state["planRefuses"]:
            raise prereq_error("image_unsupported", "The installed image has no managed WhatsApp runtime.",
                               "Run aira update.")
        return {"report": install.observe(home, manifest, strict=True),
                "bundle": {"id": "b" * 64, "revision": "1" * 40, "files": {"bridge.js": ""}},
                "treeId": None, "identity": ["fixture"],
                "unchanged": (state["prepared"] or state["linked"])
                and state["runtime"].get("container", "running") == "running"
                and state["runtime"].get("imageCurrent", True)}

    def apply(home, manifest, planned):
        record(["apply"])
        if fake()["applyFails"] == "interrupt":
            raise KeyboardInterrupt
        if fake()["applyFails"]:
            raise operational_error("service_start_failed", "The WhatsApp runtime did not start.", "start",
                                    "Run aira doctor.")
        (home / "whatsapp").mkdir(exist_ok=True)
        change(prepared=True)

    def status(home, manifest):
        state = fake()
        if state["statusFails"]:
            raise operational_error("docker_unreachable", "Docker state could not be verified.", "plan",
                                    "Run aira doctor.", retryable=True)
        done = state["prepared"] or state["linked"]
        detail = {"stage": "installed" if done else "absent", "container": "running" if done else "absent",
                  "imageCurrent": True if done else None,
                  "core": {"state": "ready" if state["linked"] else "awaiting_scan" if done else "unavailable",
                           "reason": None, "online": True if state["linked"] else None}}
        return None, {**detail, **state["runtime"]}

    speed = float(os.environ.get("AIRA_TEST_SPEED", "1"))
    now = [0.0]

    def wait(seconds):
        key = start.prompt.read_key(0, 0.02)
        if key is None:
            now[0] += seconds * speed
        return key

    def clock():
        return now[0] + fake()["ahead"]

    real = start.run_start
    real_free = install.port_free

    def port_free(port):
        taken = fake()["taken"]
        return real_free(port) if taken is None else port not in taken

    def scan(exclude, preferred, attempted=()):
        # The fixture's two ports, or its spare pair once a port was tried.
        state, index = fake(), int(preferred != 9890)
        return state["spare"][index] if state["ports"][index] in attempted else state["ports"][index]

    real_log = main.operations.log_event

    def held_log(*args, **kwargs):
        # The last thing before the report: the test closes the terminal here.
        if os.environ.get("AIRA_TEST_HOLD_LOG"):
            (root / "logging").write_text("")
            while not (root / "closed").exists():
                time.sleep(0.02)
        return real_log(*args, **kwargs)

    with patch.object(compose, "run", run), \
         patch.object(main.operations, "log_event", held_log), \
         patch.object(install, "detect_hermes", return_value=("not_detected", "Hermes is not detected.")), \
         patch.object(install, "_scan", scan), patch.object(install, "port_free", port_free), \
         patch.object(install.shutil, "disk_usage", return_value=SimpleNamespace(free=10 * 1024 ** 3)), \
         patch.object(whatsapp, "plan", plan), patch.object(whatsapp, "apply", apply), \
         patch.object(whatsapp, "_status", status), \
         patch.object(start, "run_start", lambda *a: real(*a, clock=clock, wait=wait)):
        return main.main(argv, repo_root=str(REPO))


# The fake core.

def progress(model=False, whatsapp=False, chat=False, reply="none", state="open"):
    done = {"model": model, "whatsapp": whatsapp, "chat": chat, "reply": reply}
    first = next((n for n in ("model", "whatsapp", "chat") if not done[n]), "reply" if reply == "none" else "confirm")
    return {"schemaVersion": 1, "state": state, "completedBy": "owner" if state == "complete" else None,
            "milestones": done, "next": None if state == "complete" else first}


class Core:
    def __init__(self, changed=lambda value: None):
        self.changed, self.authenticated = changed, []
        self.progress, self.raw, self.status, self.posts = progress(), None, 200, []
        core = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def answer(self, status, body):
                data = body if isinstance(body, bytes) else json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                if self.headers.get("X-TolongAI-Token"):
                    core.authenticated.append(("GET", self.path))
                health = {"status": "ready", "installationMode": "standalone", "schemaVersion": 1,
                          "configuration": "configured", "account": PRIVATE[1], "name": PRIVATE[2]}
                if self.path == "/overview":
                    return self.answer(200, b"<html></html>")
                if self.path.startswith("/owner-api/") and self.headers.get("X-TolongAI-Token") != TOKEN:
                    return self.answer(401, {"error": "unauthorized"})
                if self.path == "/owner-api/core/setup":
                    return self.answer(core.status, core.progress if core.raw is None else core.raw)
                return self.answer(200, health)

            def do_POST(self):
                body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                core.authenticated.append(("POST", self.path))
                core.posts.append((self.path, body))
                if core.progress["next"] != "confirm":
                    return self.answer(409, {"error": "setup_incomplete"})
                core.progress = progress(True, True, True, core.progress["milestones"]["reply"], "complete")
                return self.answer(200, core.progress)

        self.servers = [ThreadingHTTPServer(("127.0.0.1", 0), Handler) for _ in range(2)]
        for server in self.servers:
            threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
        self.ports = [s.server_address[1] for s in self.servers]

    @property
    def progress(self):
        return self._progress

    @progress.setter
    def progress(self, value):
        self._progress = value
        self.changed(value)

    def close(self):
        for server in self.servers:
            server.shutdown()
            server.server_close()


class Terminal:
    """One `aira start` on a real pseudo-terminal."""

    def __init__(self, case, argv, env):
        self.case, self.raw, self.mark = case, b"", 0
        self.master, self.slave = os.openpty()
        fcntl.ioctl(self.slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 60, 0, 0))
        self.before = termios.tcgetattr(self.slave)
        self.process = subprocess.Popen([sys.executable, __file__, "--child", str(case.root), *argv], env=env,
                                        stdin=self.slave, stdout=self.slave, stderr=self.slave, cwd=str(REPO),
                                        start_new_session=True)
        case.addCleanup(self.close)

    def close(self):
        if self.process.poll() is None:
            self.process.kill()
            self.process.wait()
        for fd in (self.master, self.slave):
            with contextlib.suppress(OSError):
                os.close(fd)

    @property
    def text(self):
        return re.sub(r"\x1b\[[0-9;]*[A-Za-z]", "", self.raw.decode("utf-8", "replace")).replace("\r", "")

    def read(self, timeout):
        if not select.select([self.master], [], [], timeout)[0]:
            return False
        self.raw += os.read(self.master, 4096)
        return True

    def expect(self, needle):
        deadline = time.monotonic() + 15
        while (found := self.text.find(needle, self.mark)) < 0:
            if time.monotonic() > deadline or (not self.read(0.05) and self.process.poll() is not None
                                               and not self.read(0.05)):
                self.case.fail(f"never printed {needle!r}:\n{self.text}")
        self.mark = found + len(needle)

    def ask(self, question, *keys):
        self.expect(question)
        self.expect("Enter chooses")
        self.send(*keys)

    def waiting(self):
        self.expect("Press Esc to pause.")

    def send(self, *keys):
        for key in keys:
            os.write(self.master, key)
            # A lone Esc is told apart from a sequence by the pause after it.
            if key == ESC:
                time.sleep(0.15)

    def finish(self):
        deadline = time.monotonic() + 15
        while self.process.poll() is None:
            if time.monotonic() > deadline:
                self.case.fail(f"still running:\n{self.text}")
            self.read(0.02)
        while self.read(0.02):
            pass
        self.case.assertEqual(termios.tcgetattr(self.slave), self.before, "terminal mode not restored")
        self.case.check_output(self.text)
        return self.process.returncode


class Base(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="aira-start-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.home = self.root / "aira"
        self.core = Core(lambda value: self.fake(linked=value["milestones"]["whatsapp"]))
        self.addCleanup(self.core.close)
        self.env = {"HOME": str(self.root), "PATH": os.environ.get("PATH", ""), "TERM": "xterm",
                    "TMPDIR": tempfile.gettempdir(), "PYTHONDONTWRITEBYTECODE": "1",
                    "XDG_CONFIG_HOME": str(self.root / "config"), "XDG_STATE_HOME": str(self.root / "state")}
        self.fake(docker="ok", exists=False, running=False, project="", ports=self.core.ports, upFails=False,
                  prepared=False, planRefuses=False, applyFails=False, linked=False, runtime={}, statusFails=False,
                  files="", ahead=0, taken=None, spare=self.core.ports, portTaken=0, poisoned=False,
                  unpublished=False)

    def fake(self, **values):
        path = self.root / "fake.json"
        old = json.loads(path.read_text()) if path.exists() else {}
        temporary = self.root / "fake.tmp"
        temporary.write_text(json.dumps({**old, **values}))
        temporary.replace(path)

    def private(self, path, text):
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        path.write_text(text)
        path.chmod(0o600)

    def installed(self, *, running=True, mode="standalone", stage="installed", **milestones):
        self.home.mkdir(mode=0o700)
        self.private(self.home / "compose.yml", "services: {}\n")
        self.private(self.home / "config.yml", "gateway: {}\n")
        self.private(self.home / ".env", "AIRA_INSTALL_MODE=%s\nAIRA_SITE_PORT=%d\nAIRA_PORT=%d\n" % (
            mode, *self.core.ports))
        self.private(self.home / "data" / "standalone" / "owner.token", TOKEN + "\n")
        install.write_manifest(self.home, install.Manifest(
            installId="d" * 32, mode=mode, project="aira-fixture", uid=os.geteuid(), gid=os.getegid(), stage=stage,
            imageId=IMAGE, sitePort=self.core.ports[0], corePort=self.core.ports[1]))
        self.fake(exists=True, running=running, project="aira-fixture")
        self.core.progress = progress(**milestones)

    def record(self, state):
        self.private(self.home / "data" / "standalone" / "setup.json", json.dumps(
            {"schemaVersion": 1, "state": state, "completedBy": "owner" if state == "complete" else None,
             "at": "2026-12-30T00:00:00.000Z"}) + "\n")

    def start(self, *flags, speed=1, **env):
        return Terminal(self, ["--home", str(self.home), "start", *flags],
                        {**self.env, "AIRA_TEST_SPEED": str(speed), **env})

    def report(self, *flags):
        """A run without a terminal."""
        done = subprocess.run([sys.executable, __file__, "--child", str(self.root), "--home", str(self.home),
                               "start", *flags], env=self.env, cwd=str(REPO), stdin=subprocess.DEVNULL,
                              capture_output=True, text=True, timeout=30)
        self.check_output(done.stdout + done.stderr)
        return done.returncode, done.stdout, done.stderr

    def json_report(self, *flags):
        code, out, _ = self.report("--json", *flags)
        return code, json.loads(out)

    def check_output(self, text):
        log = self.root / "state" / "aira" / "operations.jsonl"
        logged = log.read_text() if log.exists() else ""
        for secret in PRIVATE:
            self.assertNotIn(secret, text + logged)
        self.assertNotIn(TOKEN, logged)
        self.assertEqual(text.count(TOKEN), text.count("#token=" + TOKEN), "token outside the sign-in link")
        self.assertNotIn("Traceback", text)
        for line in text.splitlines():
            # A path, address or command that the owner copies stays in one piece.
            copied = "://" in line or str(self.root) in line or line.lstrip().startswith(("ssh ", "{"))
            if not copied:
                self.assertLessEqual(len(line), 60, repr(line))

    def calls(self):
        path = self.root / "calls.log"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def changes(self):
        return [c for c in self.calls() if set(c) & set(CHANGING)]

    def tree(self):
        """Everything but the fake's own files and the redacted operation log."""
        return {str(p.relative_to(self.root)): p.read_bytes() if p.is_file() else None
                for p in sorted(self.root.rglob("*"))
                if p.name not in ("fake.json", "calls.log") and p.relative_to(self.root).parts[0] != "state"}


class StepTests(unittest.TestCase):
    """The pure function over every combination, impossible ones included."""

    def test_every_snapshot(self):
        progresses = [None] + [
            {"state": state, "milestones": dict(zip(("model", "whatsapp", "chat", "reply"), values))}
            for state in ("open", "complete")
            for values in itertools.product((False, True), (False, True), (False, True), ("none", "generated", "sent"))]
        seen = 0
        for computer, installation, service, done, runtime in itertools.product(
                (False, True), ("not_installed", "installing", "installed", "repair_required"),
                ("starting", "running", "stopped", "unhealthy"), progresses,
                (None, "absent", "prepared", "stopped", "outdated", "installed", "linked_unapproved", "expired",
                 "ended", "offline", "ready", "hermes_attached")):
            snapshot = {"computer": computer, "installation": installation, "service": service, "progress": done,
                        "runtime": runtime}
            seen += 1
            finished = installation != "not_installed" and done is not None and done["state"] == "complete"
            up = installation == "installed" and service == "running"
            if not finished and ((up and done is None) or
                                 (computer and installation == "installed" and service in ("starting", "unhealthy"))):
                with self.assertRaises(CommandError) as caught:
                    start.compute(snapshot)
                self.assertEqual((caught.exception.code, caught.exception.exit_code), ("service_unavailable", 1))
                continue
            view = start.compute(snapshot)
            self.assertEqual(set(view), {"step", "completed", "next"})
            step, completed = view["step"], view["completed"]
            if finished:
                self.assertEqual((step, completed), ("complete", list(STEPS)), snapshot)
                self.assertEqual(view["next"], "aira dashboard" if service == "running" else "aira doctor")
                continue
            truth = {"computer": computer or up, "install": up}
            for name in ("model", "whatsapp", "chat"):
                truth[name] = up and done["milestones"][name]
            # Before any reply, a managed runtime that cannot receive leaves Link WhatsApp unfinished.
            if up and done["milestones"]["reply"] == "none" and runtime not in (None, "ready", "hermes_attached"):
                truth["whatsapp"] = False
            truth["reply"] = False
            self.assertEqual(step, next(n for n in STEPS if not truth[n]), snapshot)
            self.assertEqual(completed, [n for n in STEPS if truth[n]], snapshot)
            self.assertNotIn(step, completed)
            self.assertTrue(view["next"])
            if step == "whatsapp":
                expected = {"offline": "aira doctor",
                            **dict.fromkeys(("hermes_attached", "installed", "linked_unapproved", "expired",
                                             "ended", "ready"), "System > Service Health")}.get(
                                                 runtime, "aira whatsapp prepare --apply")
                self.assertEqual(view["next"], expected, snapshot)
            if step == "chat" and runtime == "hermes_attached":
                self.assertEqual(view["next"], "Chats > Access", snapshot)
        self.assertEqual(seen, 2 * 4 * 4 * 49 * 12)

    def test_progress_is_validated_strictly(self):
        good = progress(True, False, True, "generated")
        self.assertEqual(start.parse_progress(good),
                         {"state": "open", "milestones": good["milestones"]})
        self.assertIsNotNone(start.parse_progress(progress(state="complete")))
        bad = [None, [], {}, {**good, "extra": 1}, {**good, "schemaVersion": True}, {**good, "schemaVersion": 2},
               {**good, "state": "done"}, {**good, "completedBy": "owner"}, {**good, "next": "chat"},
               {**good, "next": None}, {**progress(state="complete"), "completedBy": None},
               {**good, "milestones": {**good["milestones"], "model": 1}},
               {**good, "milestones": {**good["milestones"], "reply": "seen"}},
               {**good, "milestones": {"model": True}}, {**good, "milestones": None}]
        for value in bad:
            self.assertIsNone(start.parse_progress(value), value)


class HintTests(unittest.TestCase):
    def guide(self, home):
        return start.Guide(SimpleNamespace(home=home), "op", None, None, None)

    def test_a_hint_that_is_copied_takes_no_punctuation_with_the_path(self):
        said = self.guide("/srv/aira")._hint("Run aira doctor, then aira start.")
        self.assertEqual(said, "Run aira doctor --home /srv/aira then aira start --home /srv/aira")
        said = self.guide("/srv/aira")._hint(install.recreate_recovery(Path("/srv/aira"), "aira-fixture"))
        self.assertEqual(said.split("\n")[0].split("run ")[1], "aira start --home /srv/aira")

    def test_observation_warnings_keep_the_chosen_directory(self):
        guide = self.guide("/srv/aira")
        guide.report = {"warnings": ["The Hermes route is unverified; run aira doctor."]}
        self.assertEqual(guide._observed()[2], ["The Hermes route is unverified; run aira doctor --home /srv/aira"])

    def test_the_command_that_turns_updates_off_names_the_installation_once(self):
        guide = self.guide("/srv/aira")
        command = "Turn that off with: aira update off"
        for said in (command, command + " --home /srv/aira"):
            self.assertEqual(guide._hint(said), command + " --home /srv/aira")

    def test_the_resume_command_keeps_the_opt_out(self):
        guide = start.Guide(SimpleNamespace(home="/srv/aira", auto_update=False), "op", None, None, None)
        self.assertEqual(guide.resume, "aira start --no-auto-update --home /srv/aira")

    def test_a_path_with_quotes_and_spaces_stays_on_one_line(self):
        home = "/srv/a long folder name/it's here/and some more words/aira"
        command = "aira doctor --home " + shlex.quote(home)
        lines = start.prompt.wrap("To find the cause of this problem you can run " + command + " now")
        self.assertIn(command, "\n".join(lines))


class JourneyTests(Base):
    def test_from_nothing_to_a_confirmed_reply(self):
        run = self.start(SSH_CONNECTION="198.51.100.7 52344 100.64.0.10 22")
        run.ask("Show the installation plan?", ENTER)
        for word in ("Directory:", "Image:", "Ports:", "Disk:", "does not update itself"):
            run.expect(word)
        run.ask("Install AIRA now?", DOWN, ENTER)
        run.expect("AIRA is installed and running.")
        run.expect("Anthropic")
        run.ask("Open the model page?", ENTER)
        run.expect("ssh -N")
        run.expect("#token=" + TOKEN)
        run.waiting()
        said = " ".join(run.text.split())
        # The model page has no spend limit control: the limit is set with the provider.
        self.assertIn("Set a spend limit with the provider, on the provider's own site.", said)
        self.assertIn("In System, Host Settings: enter the model ID, for an OpenAI-compatible service the API "
                      "endpoint, then the key.", said)
        self.assertNotIn("set the spend limit", said)
        self.assertNotIn("on the same page", said)
        self.core.progress = progress(True)
        run.ask("Show the WhatsApp runtime plan?", ENTER)
        run.expect("Project:")
        run.ask("Prepare and start the WhatsApp runtime?", DOWN, ENTER)
        run.expect("Service Health")
        run.waiting()
        self.core.progress = progress(True, True)
        run.expect("stays silent")
        run.expect("sends nothing")
        run.waiting()
        self.core.progress = progress(True, True, True)
        run.expect("Send a new message")
        run.waiting()
        self.core.progress = progress(True, True, True, "sent")
        run.expect("WhatsApp accepted it")
        run.ask("Did the reply arrive", DOWN, ENTER)
        run.expect("Setup is finished.")
        self.assertEqual(run.finish(), 0, run.text)
        self.assertEqual(self.core.posts, [("/owner-api/core/setup/confirm", b"{}")])
        self.assertEqual(run.text.count("#token="), 1)
        self.assertEqual(sum("apply" in c for c in self.calls()), 1)
        self.assertEqual(sum(c[1] == "compose" and "up" in c for c in self.calls() if len(c) > 1), 1)
        # A repeated run repeats nothing.
        before = self.tree()
        calls = len(self.changes())
        again = self.start()
        again.expect("Setup is finished.")
        self.assertEqual(again.finish(), 0)
        self.assertEqual((self.tree(), len(self.changes()), len(self.core.posts)), (before, calls, 1))

    def refuse(self, *script):
        before = self.tree()
        for keys in script:
            run = self.start()
            keys(run)
            run.expect("Resume with: aira start")
            self.assertEqual(run.finish(), 0, run.text)
            self.assertEqual(self.tree(), before)
            self.assertEqual(self.changes(), [])

    def test_only_the_explicit_choice_installs(self):
        def to_plan(*keys):
            def script(run):
                run.ask("Show the installation plan?", ENTER)
                run.ask("Install AIRA now?", *keys)
            return script

        def back(*keys):
            def script(run):
                to_plan(*keys)(run)
                run.ask("Show the installation plan?", ESC)
            return script

        self.refuse(
            lambda run: run.ask("Show the installation plan?", ESC),
            lambda run: run.ask("Show the installation plan?", CTRL_C),
            lambda run: run.ask("Show the installation plan?", DOWN, ENTER),
            back(ENTER),
            back(UP, UP, ENTER),
            back(LEFT, RIGHT, b"y", b"i", b" ", ENTER),
            back(DOWN, UP, ENTER),
            back(ESC),
            to_plan(DOWN, CTRL_C))

    def test_only_the_explicit_choice_prepares(self):
        self.installed(model=True)

        def to_plan(*keys):
            def script(run):
                run.ask("Show the WhatsApp runtime plan?", ENTER)
                run.ask("Prepare and start the WhatsApp runtime?", *keys)
            return script

        def back(*keys):
            def script(run):
                to_plan(*keys)(run)
                run.ask("Show the WhatsApp runtime plan?", ESC)
            return script

        self.refuse(back(ENTER), back(UP, ENTER), back(ESC), to_plan(DOWN, CTRL_C))

    def test_resumes_at_each_step(self):
        self.installed()
        for milestones, question in (({}, "Open the model page?"), ({"model": True}, "Show the WhatsApp runtime plan?"),
                                     ({"model": True, "whatsapp": True}, None),
                                     ({"model": True, "whatsapp": True, "chat": True}, None)):
            self.core.progress = progress(**milestones)
            for key in (ESC, CTRL_C):
                run = self.start()
                if question:
                    run.ask(question, key)
                else:
                    run.waiting()
                    run.send(key)
                run.expect("Resume with: aira start")
                self.assertEqual(run.finish(), 0, run.text)
        self.assertEqual((self.changes(), self.core.posts), ([], []))

    def test_ctrl_c_pauses_also_when_the_caller_ignored_it(self):
        # A script that starts commands in the background hands them an ignored SIGINT.
        self.installed()
        inherited = signal.signal(signal.SIGINT, signal.SIG_IGN)
        try:
            run = self.start()
        finally:
            signal.signal(signal.SIGINT, inherited)
        run.ask("Open the model page?", CTRL_C)
        run.expect("Resume with: aira start")
        self.assertEqual(run.finish(), 0, run.text)

    def test_sigterm_restores_the_terminal_at_a_question_and_while_waiting(self):
        self.installed()
        run = self.start()
        run.ask("Open the model page?")
        self.assertNotEqual(termios.tcgetattr(run.slave), run.before)
        run.process.send_signal(signal.SIGTERM)
        run.expect("Resume with: aira start")
        self.assertEqual(run.finish(), 0)
        self.core.progress = progress(True, True)
        for number in (signal.SIGTERM, signal.SIGHUP):
            run = self.start()
            run.waiting()
            run.process.send_signal(number)
            run.expect("Resume with: aira start")
            self.assertEqual(run.finish(), 0)

    def test_a_signal_just_before_the_wait_for_a_key_is_not_lost(self):
        # Python runs a handler only between two steps of its own. A signal that lands right before an endless wait
        # would stay unseen until the next key, so no single wait may be endless.
        waits = []

        def select_once(read, _write, _error, timeout):
            waits.append(timeout)
            return ([], [], []) if len(waits) < 3 else (read, [], [])
        reader, writer = os.pipe()
        self.addCleanup(os.close, reader)
        self.addCleanup(os.close, writer)
        os.write(writer, b"\r")
        with patch.object(prompt.select, "select", select_once):
            self.assertEqual(prompt.read_key(reader), "enter")
        self.assertEqual(len(waits), 3)
        self.assertTrue(all(wait is not None and wait <= 1 for wait in waits), waits)

    def test_a_question_cannot_be_suspended_in_single_key_mode(self):
        self.installed()
        run = self.start()
        run.ask("Open the model page?")
        self.assertNotEqual(run.before[6][termios.VSUSP], b"\x00")
        self.assertEqual(termios.tcgetattr(run.slave)[6][termios.VSUSP], b"\x00")
        # The key then arrives like any other one, and answers nothing.
        run.send(b"\x1a", ESC)
        run.expect("Resume with: aira start")
        self.assertEqual(run.finish(), 0)

    def test_ten_minutes_without_a_change_pause(self):
        self.installed(model=True, whatsapp=True)
        run = self.start(speed=100)
        run.expect("No change for ten minutes.")
        run.expect("Resume with: aira start")
        self.assertEqual(run.finish(), 0)

    def test_no_reply_arrived_changes_nothing(self):
        self.installed(model=True, whatsapp=True, chat=True, reply="sent")
        run = self.start()
        run.ask("Did the reply arrive", ENTER)
        run.expect("aira doctor")
        run.expect("aira logs --component gateway")
        self.assertEqual(run.finish(), 0)
        self.assertEqual((self.core.posts, self.changes()), ([], []))

    def test_generated_without_sent_shows_the_help_after_two_minutes(self):
        self.installed(model=True, whatsapp=True, chat=True, reply="generated")
        run = self.start(speed=30)
        run.expect("has not confirmed it")
        run.waiting()
        run.expect("aira logs --component gateway")
        run.ask("Did the reply arrive", ESC)
        self.assertEqual(run.finish(), 0)
        self.assertEqual(self.core.posts, [])

    def test_the_browser_opener_never_gets_the_link(self):
        self.installed()
        opened = self.root / "opened"
        opener = self.root / "bin" / "xdg-open"
        opener.parent.mkdir()
        opener.write_text(f"#!/bin/sh\necho \"$@\" >> '{opened}'\n")
        opener.chmod(0o700)
        for flags, expected in ((("--no-open",), None), ((), f"http://127.0.0.1:{self.core.ports[0]}/overview\n")):
            run = self.start(*flags, DISPLAY=":0", PATH=f"{opener.parent}:{os.environ.get('PATH', '')}")
            run.ask("Open the model page?", ENTER)
            run.expect("#token=" + TOKEN)
            run.waiting()
            run.send(ESC)
            self.assertEqual(run.finish(), 0, run.text)
            self.assertEqual(opened.read_text() if opened.exists() else None, expected)

    def test_no_color(self):
        self.installed()
        plain = self.start(NO_COLOR="1")
        plain.ask("Open the model page?", DOWN, UP, ESC)
        self.assertEqual(plain.finish(), 0)
        self.assertNotRegex(plain.raw.decode(), r"\x1b\[[0-9;]*m")
        self.assertIn("> Open the Model Page", plain.text)
        self.assertIn("  Pause", plain.text)


class BoundaryTests(Base):
    def test_finished_setup_stays_finished_also_while_the_service_is_down(self):
        self.installed(running=False)
        self.record("complete")
        before = self.tree()
        for docker in ("ok", "missing"):
            self.fake(docker=docker)
            run = self.start()
            run.expect("Setup is finished.")
            run.expect("aira doctor")
            self.assertEqual(run.finish(), 0, run.text)
        self.assertEqual((self.tree(), self.changes()), (before, []))

    def test_an_unfinished_record_leaves_the_installation_as_the_step(self):
        self.installed(running=False)
        self.record("open")
        code, result = self.json_report()
        self.assertEqual((code, result["start"]["step"]), (0, "install"), result)

    def test_stopped_installation_is_started_only_on_consent(self):
        self.installed(running=False)
        run = self.start()
        run.ask("Show the installation plan?", ENTER)
        run.ask("Install AIRA now?", DOWN, ENTER)
        run.ask("Open the model page?", ESC)
        self.assertEqual(run.finish(), 0)
        self.assertEqual(sum("start" in c for c in self.calls() if len(c) > 1 and c[1] == "compose"), 1)

    def test_host_managed_is_refused_before_any_question(self):
        self.installed(mode="legacy")
        self.private(self.root / ".hermes" / "brain" / ".site-token", "synthetic-legacy-token")
        before = self.tree()
        run = self.start()
        self.assertEqual(run.finish(), 4)
        self.assertIn("standalone_required", run.text)
        self.assertNotIn("Enter chooses", run.text)
        self.assertEqual((self.tree(), self.changes()), (before, []))

    def test_attached_profile(self):
        self.installed(model=True, whatsapp=True)
        self.private(self.home / "data" / "standalone" / "hermes.json", '{"schemaVersion": 1, "state": "connected"}')
        run = self.start()
        run.expect("stays silent")
        run.waiting()
        run.send(ESC)
        self.assertEqual(run.finish(), 0)
        self.core.progress = progress(True)
        run = self.start()
        run.expect("aira attach-hermes")
        self.assertEqual(run.finish(), 0)
        said = " ".join(run.text.split())
        self.assertIn("In System, Service Health, under Hermes Route, run the commands shown there", said)
        self.assertIn("Next: System > Service Health", said)
        code, result = self.json_report()
        self.assertEqual((code, result["start"]["next"]), (0, "System > Service Health"))
        self.assertEqual([c for c in self.calls() if c[0] in ("plan", "apply")], [])

    def test_blocked_computer(self):
        self.fake(docker="missing")
        run = self.start()
        self.assertEqual(run.finish(), 3, run.text)
        self.assertIn("docker_missing", run.text)
        self.assertNotIn("Enter chooses", run.text)
        code, result = self.json_report()
        self.assertEqual((code, result["error"]["code"], result["start"]["step"]), (3, "docker_missing", "computer"))
        self.assertEqual(result["start"]["completed"], [])
        self.fake(docker="ok")
        self.home.mkdir(mode=0o700)
        (self.home / "unrelated").write_text("x")
        code, result = self.json_report()
        self.assertEqual((code, result["error"]["code"]), (3, "install_ambiguous"))
        self.assertFalse((self.home / "install.json").exists())

    def test_occupied_port_keeps_its_code_and_asks_nothing_to_change(self):
        # A prepared installation whose saved ports are taken: here the fake core's own.
        self.installed(running=False, stage="prepared")
        before = self.tree()
        run = self.start()
        run.ask("Show the installation plan?", ENTER)
        self.assertEqual(run.finish(), 4, run.text)
        self.assertIn("port_conflict", run.text)
        self.assertEqual((self.tree(), self.changes()), (before, []))

    def test_failed_installation_keeps_its_code(self):
        self.fake(upFails=True)
        run = self.start()
        run.ask("Show the installation plan?", ENTER)
        run.ask("Install AIRA now?", DOWN, ENTER)
        self.assertEqual(run.finish(), 1, run.text)
        self.assertIn("service_start_failed", run.text)

    def test_failed_preparation_keeps_its_code(self):
        self.installed(model=True)
        self.fake(applyFails=True)
        run = self.start()
        run.ask("Show the WhatsApp runtime plan?", ENTER)
        run.ask("Prepare and start the WhatsApp runtime?", DOWN, ENTER)
        self.assertEqual(run.finish(), 1, run.text)
        self.assertIn("service_start_failed", run.text)
        self.fake(planRefuses=True)
        run = self.start()
        self.assertEqual(run.finish(), 3, run.text)
        self.assertIn("image_unsupported", run.text)

    def test_an_interrupted_preparation_follows_that_commands_rules(self):
        self.installed(model=True)
        self.fake(applyFails="interrupt")
        run = self.start()
        run.ask("Show the WhatsApp runtime plan?", ENTER)
        run.ask("Prepare and start the WhatsApp runtime?", DOWN, ENTER)
        self.assertEqual(run.finish(), 1, run.text)
        self.assertIn("operation_interrupted", run.text)

    def test_unreadable_progress_is_never_a_step(self):
        self.installed()
        for status, raw in ((500, None), (401, None), (503, {"error": "setup_unavailable"}), (200, b"not json"),
                            (200, {**progress(), "name": PRIVATE[2]})):
            self.core.status, self.core.raw = status, raw
            code, result = self.json_report()
            self.assertEqual((code, result["error"]["code"]), (1, "service_unavailable"), (status, raw))
            self.assertNotIn("start", result)
        run = self.start()
        self.assertEqual(run.finish(), 1)
        self.assertIn("service_unavailable", run.text)
        self.assertNotIn("Enter chooses", run.text)

    def test_core_down(self):
        self.installed()
        self.private(self.home / "data" / "standalone" / "owner.token", "cd" * 32 + "\n")
        code, result = self.json_report()
        self.assertEqual((code, result["error"]["code"]), (1, "service_unavailable"), result)
        self.assertEqual(self.changes(), [])

    def test_a_short_outage_while_waiting_is_tolerated_and_a_long_one_is_not(self):
        self.installed(model=True, whatsapp=True)
        run = self.start()
        run.waiting()
        self.core.status = 500
        time.sleep(0.2)
        self.core.status = 200
        self.core.progress = progress(True, True, True)
        run.expect("Send a new message")
        run.waiting()
        self.core.status = 500
        self.assertEqual(run.finish(), 1, run.text)
        self.assertIn("service_unavailable", run.text)

    def test_without_a_terminal_it_asks_and_changes_nothing(self):
        for prepare, step, upcoming in (
                (lambda: None, "install", "aira setup"),
                (lambda: self.installed(), "model", "System > Host Settings"),):
            prepare()
            before = self.tree()
            for flags in ((), ("--json",), ("--non-interactive",)):
                code, out, err = self.report(*flags)
                self.assertEqual(code, 0, out + err)
                self.assertNotIn("Enter chooses", out + err)
                self.assertNotIn(TOKEN, out + err)
                self.assertIn(upcoming, out)
            _, result = self.json_report()
            self.assertEqual((result["command"], result["start"]["step"], result["start"]["paused"]),
                             ("start", step, False))
            self.assertEqual((self.tree(), self.changes(), self.core.posts), (before, [], []))
        run = self.start("--non-interactive")
        self.assertEqual(run.finish(), 0)
        self.assertNotIn("Enter chooses", run.text)

    def test_parser_and_bundle(self):
        with contextlib.redirect_stdout(io.StringIO()):
            args = main.build_parser().parse_args(["start", "--no-open"])
        self.assertEqual((args.command, args.no_open, args.yes, args.image), ("start", True, False, None))
        # An installed launcher carries the new modules.
        with patch.dict(os.environ, {"HOME": str(self.root)}):
            target, _, _ = launcher.install_runtime(REPO)
        for name in ("start.py", "prompt.py"):
            self.assertTrue((target / "cli" / name).is_file())

class ReviewTests(Base):
    """The review findings of issue 611."""

    def plan_shown(self, run):
        run.ask("Show the installation plan?", ENTER)
        run.expect("Install AIRA now?")

    def install_now(self, run):
        run.expect("Enter chooses")
        run.send(DOWN, ENTER)

    def manifest(self, home=None):
        path = (home or self.home) / "install.json"
        return json.loads(path.read_text()) if path.exists() else None

    def spare(self):
        other = Core()
        self.addCleanup(other.close)
        return other

    def test_a_port_that_changed_after_the_plan_asks_again(self):
        other = self.spare()
        run = self.start()
        self.plan_shown(run)
        self.fake(ports=other.ports)
        self.install_now(run)
        run.expect("The plan changed")
        run.ask("Show the installation plan?", ENTER)
        run.expect(f"dashboard {other.ports[0]}")
        self.assertEqual((self.manifest(), self.changes()), (None, []))
        run.ask("Install AIRA now?", ESC)
        run.ask("Show the installation plan?", ESC)
        self.assertEqual(run.finish(), 0)

    def test_a_port_retry_is_shown_and_approved_before_it_starts(self):
        other = self.spare()
        self.fake(portTaken=1, spare=other.ports, taken=[])
        run = self.start()
        self.plan_shown(run)
        self.install_now(run)
        run.expect("The plan changed")
        self.assertEqual(sum("up" in c for c in self.calls()), 1)
        self.fake(taken=self.core.ports, ports=other.ports)
        run.ask("Show the installation plan?", ENTER)
        run.expect(f"dashboard {other.ports[0]}")
        run.ask("Install AIRA now?", DOWN, ENTER)
        run.expect("AIRA is installed and running.")
        run.ask("Open the model page?", ESC)
        self.assertEqual(run.finish(), 0, run.text)
        self.assertEqual(self.manifest()["sitePort"], other.ports[0])

    def test_a_declined_port_retry_saves_no_new_port(self):
        other = self.spare()
        self.fake(portTaken=1, spare=other.ports, taken=[])
        run = self.start()
        self.plan_shown(run)
        self.install_now(run)
        run.expect("The plan changed")
        self.fake(taken=self.core.ports, ports=other.ports)
        run.ask("Show the installation plan?", ENTER)
        run.expect(f"dashboard {other.ports[0]}")
        run.ask("Install AIRA now?", ESC)
        run.ask("Show the installation plan?", ESC)
        self.assertEqual(run.finish(), 0, run.text)
        saved = compose.parse_env_file(self.home / ".env")
        self.assertEqual((int(saved["AIRA_SITE_PORT"]), int(saved["AIRA_PORT"])), tuple(self.core.ports))
        # The owner chose no port, so a later run proposes free ones and still saves nothing before consent.
        before = self.tree()
        run = self.start()
        run.ask("Show the installation plan?", ENTER)
        run.expect(f"dashboard {other.ports[0]}")
        run.expect("Install AIRA now?")
        self.assertEqual(self.tree(), before)
        self.install_now(run)
        run.expect("AIRA is installed and running.")
        run.ask("Open the model page?", ESC)
        self.assertEqual(run.finish(), 0, run.text)
        self.assertEqual(self.manifest()["sitePort"], other.ports[0])

    def test_a_running_unfinished_installation_must_run_the_planned_image(self):
        self.installed(stage="prepared")
        self.fake(image="sha256:" + "b" * 64)
        run = self.start()
        run.ask("Show the installation plan?", ENTER)
        run.ask("Install AIRA now?", DOWN, ENTER)
        self.assertEqual(run.finish(), 4, run.text)
        self.assertIn("repair_required", run.text)
        self.assertEqual(self.manifest()["stage"], "prepared")
        self.assertEqual(self.changes(), [])

    def test_the_installation_plan_names_the_update_for_the_chosen_directory(self):
        run = self.start()
        self.plan_shown(run)
        self.assertIn("aira update --home " + shlex.quote(str(self.home)), run.text)
        run.send(ESC)
        run.ask("Show the installation plan?", ESC)
        self.assertEqual(run.finish(), 0, run.text)

    def test_hints_keep_the_chosen_directory(self):
        self.installed(model=True, whatsapp=True, chat=True, reply="sent")
        run = self.start()
        run.ask("Did the reply arrive", ENTER)
        self.assertEqual(run.finish(), 0, run.text)
        option = " --home " + shlex.quote(str(self.home))
        self.assertNotIn("aira doctor --home " + shlex.quote(str(self.home)) + ".", run.text)
        for command in ("aira doctor", "aira logs --component gateway"):
            self.assertIn(command + option, run.text)
        self.assertIn("Next: aira doctor" + option, run.text)
        self.runtime(online=False)
        self.core.progress = progress(True, True, True)
        _, result = self.json_report()
        self.assertEqual(result["start"]["next"], "aira doctor" + option)

    def test_a_recovery_keeps_the_chosen_directory(self):
        self.installed(model=True)
        self.fake(statusFails=True)
        _, result = self.json_report()
        self.assertEqual(result["error"]["recovery"], "Run aira doctor --home " + shlex.quote(str(self.home)))

    def test_the_model_step_names_the_endpoint_before_the_key_and_the_prices(self):
        self.installed()
        run = self.start()
        run.ask("Open the model page?", ENTER)
        run.waiting()
        run.send(ESC)
        self.assertEqual(run.finish(), 0, run.text)
        said = " ".join(run.text.split())
        self.assertLess(said.index("the API endpoint, then the key"), said.index("save and apply"))
        self.assertLess(said.index("token prices"), said.index("save and apply"))

    def test_the_reviewed_directory_is_the_one_installed(self):
        other = self.root / "other"
        run = Terminal(self, ["start"], {**self.env, "AIRA_TEST_SPEED": "1",
                                         "XDG_DATA_HOME": str(self.root / "data")})
        self.plan_shown(run)
        shown = re.search(r"Directory:\n +(\S+)", run.text)[1]
        self.private(other / "compose.yml", "services: {}\n")
        self.private(other / "config.yml", "gateway: {}\n")
        self.private(other / ".env", "AIRA_INSTALL_MODE=standalone\n")
        self.private(self.root / "config" / "aira" / "cli.json", json.dumps({"version": 1, "home": str(other)}))
        self.install_now(run)
        run.expect("AIRA is installed and running.")
        run.ask("Open the model page?", ESC)
        self.assertEqual(run.finish(), 0)
        self.assertEqual(self.manifest(Path(shown))["stage"], "installed")
        self.assertIsNone(self.manifest(other))

    def test_an_installation_that_appeared_after_the_plan_asks_again(self):
        run = self.start()
        self.plan_shown(run)
        self.installed(running=False)
        before = self.tree()
        self.install_now(run)
        run.expect("The plan changed")
        # Only the deployment lock was taken to compare.
        self.assertEqual((self.tree(), self.changes()), ({**before, "aira/deploy.lock": b""}, []))
        run.ask("Show the installation plan?", ESC)
        self.assertEqual(run.finish(), 0)

    def test_a_copy_never_reaches_the_original_with_a_credential(self):
        self.installed(model=True, whatsapp=True, chat=True, reply="sent")
        # The running project is that of another directory: this one is a copy of it.
        self.fake(files=str(self.root / "original" / "compose.yml"))
        code, result = self.json_report()
        self.assertEqual((code, result["error"]["code"]), (4, "standalone_required"), result)
        self.assertIn(f"exactly {self.home / 'compose.yml'}", result["error"]["message"])
        self.assertIn("move it back", result["error"]["recovery"])
        run = self.start()
        self.assertEqual(run.finish(), 4, run.text)
        self.assertEqual((self.core.authenticated, self.changes()), ([], []))

    def test_an_original_that_appeared_after_the_plan_is_never_set_up(self):
        self.installed(running=False)
        self.fake(exists=False)
        run = self.start()
        self.plan_shown(run)
        self.fake(exists=True, running=True, files=str(self.root / "original" / "compose.yml"))
        self.install_now(run)
        run.expect("The plan changed")
        self.assertEqual(run.finish(), 4, run.text)
        self.assertIn("standalone_required", run.text)
        self.assertEqual((self.core.authenticated, self.changes()), ([], []))

    def test_ownership_is_proved_again_before_the_confirmation(self):
        self.installed(model=True, whatsapp=True, chat=True, reply="sent")
        run = self.start()
        run.ask("Did the reply arrive")
        self.fake(files=str(self.root / "original" / "compose.yml"))
        del self.core.authenticated[:]
        run.send(DOWN, ENTER)
        self.assertEqual(run.finish(), 4, run.text)
        self.assertEqual((self.core.authenticated, self.core.posts), ([], []))

    def runtime(self, **values):
        core = {"state": "ready", "reason": None, "online": True}
        core.update({name: values.pop(name) for name in tuple(values) if name in core})
        self.fake(runtime={"stage": "installed", "container": "running", "imageCurrent": True, "core": core,
                           **values})

    def test_each_runtime_state_has_its_own_instruction_and_never_sends_to_whatsapp(self):
        self.installed(model=True, whatsapp=True)
        for values, said, upcoming in (
                ({"container": "stopped"}, "runtime is stopped", "aira whatsapp prepare --apply"),
                ({"imageCurrent": False}, "older AIRA image", "aira whatsapp prepare --apply"),
                ({"state": "awaiting_scan"}, "scan the code", "System > Service Health"),
                ({"state": "linked_unapproved"}, "press Confirm", "System > Service Health"),
                ({"state": "expired"}, "code expired", "System > Service Health"),
                ({"state": "failed"}, "press New Code", "System > Service Health"),
                ({"online": False}, "not connected", "aira doctor")):
            with self.subTest(values):
                self.runtime(**values)
                code, result = self.json_report()
                command = upcoming + (" --home " + shlex.quote(str(self.home)) if upcoming.startswith("aira") else "")
                self.assertEqual((code, result["start"]["step"], result["start"]["next"]),
                                 (0, "whatsapp", command), result)
                run = self.start()
                if upcoming.startswith("aira whatsapp"):
                    run.ask("Show the WhatsApp runtime plan?", ESC)
                else:
                    run.waiting()
                    run.send(ESC)
                self.assertEqual(run.finish(), 0, run.text)
                self.assertIn(said, " ".join(run.text.split()))
                self.assertNotIn("Send a ", run.text)

    def test_a_runtime_that_stops_during_a_wait_is_named(self):
        self.installed(model=True, whatsapp=True)
        run = self.start()
        run.expect("stays silent")
        run.waiting()
        self.runtime(container="stopped")
        run.expect("runtime is stopped")
        run.ask("Show the WhatsApp runtime plan?", ESC)
        self.assertEqual(run.finish(), 0, run.text)

    def test_an_unreadable_runtime_is_not_an_unprepared_one(self):
        self.installed(model=True)
        self.fake(statusFails=True)
        code, result = self.json_report()
        self.assertEqual((code, result.get("error", {}).get("code")), (1, "docker_unreachable"), result)
        run = self.start()
        self.assertEqual(run.finish(), 1, run.text)
        self.assertNotIn("Enter chooses", run.text)

    def test_an_attached_profile_is_sent_to_the_chats_access_tab(self):
        self.installed(model=True, whatsapp=True)
        self.private(self.home / "data" / "standalone" / "hermes.json", '{"schemaVersion": 1, "state": "connected"}')
        _, result = self.json_report()
        self.assertEqual(result["start"]["next"], "Chats > Access")
        run = self.start()
        run.waiting()
        run.send(ESC)
        self.assertEqual(run.finish(), 0)
        said = " ".join(run.text.split())
        self.assertIn("Access tab", said)
        self.assertIn("Turn replies on", said)
        self.assertNotIn("Requests", said)

    def test_the_new_message_instruction_covers_the_cutoff_of_an_approval(self):
        self.installed(model=True, whatsapp=True, chat=True)
        run = self.start()
        run.waiting()
        run.send(ESC)
        self.assertEqual(run.finish(), 0)
        self.assertIn("If no reply comes within a minute, send one more.", " ".join(run.text.split()))

    def test_the_reply_help_needs_a_successful_fresh_reading(self):
        self.installed(model=True, whatsapp=True, chat=True, reply="generated")
        run = self.start(speed=0.001)
        run.waiting()
        self.fake(ahead=100)
        time.sleep(0.3)
        self.core.status = 500
        time.sleep(0.3)
        self.fake(ahead=125)
        time.sleep(0.6)
        while run.read(0.05):
            pass
        self.assertNotIn("still has not confirmed", run.text)
        self.core.status = 200
        run.expect("still has not confirmed")
        run.ask("Did the reply arrive", ESC)
        self.assertEqual(run.finish(), 0)

    def test_the_two_minutes_start_again_after_another_state(self):
        self.installed(model=True, whatsapp=True, chat=True, reply="generated")
        run = self.start(speed=0.001)
        run.waiting()
        self.core.progress = progress(True, True, False)
        run.expect("stays silent")
        run.waiting()
        self.fake(ahead=200)
        self.core.progress = progress(True, True, True, "generated")
        run.expect("has not confirmed it yet")
        run.waiting()
        run.send(ESC)
        self.assertEqual(run.finish(), 0)
        self.assertNotIn("still has not confirmed", run.text)

    def test_a_refused_image_reference_is_never_printed(self):
        self.installed(running=False, stage="prepared")
        self.private(self.home / ".env", "AIRA_INSTALL_MODE=standalone\n"
                     "AIRA_IMAGE=user:SENTINEL-CHILD-OUTPUT@registry.invalid/aira\n")
        before = self.tree()
        run = self.start()
        run.ask("Show the installation plan?", ENTER)
        self.assertEqual(run.finish(), 4, run.text)
        self.assertIn("config_invalid", run.text)
        self.assertEqual((self.tree(), self.changes()), (before, []))

    def hang_up(self, ready, **env):
        """Close the terminal under a run. Returns its exit code and what it wrote to stderr, a pipe."""
        master, slave = os.openpty()
        process = subprocess.Popen(
            [sys.executable, __file__, "--child", str(self.root), "--home", str(self.home), "start"],
            env={**self.env, **env}, stdin=slave, stdout=slave, stderr=subprocess.PIPE, cwd=str(REPO),
            start_new_session=True)
        os.close(slave)
        try:
            seen = b""
            while ready not in seen:
                self.assertTrue(select.select([master], [], [], 15)[0], seen)
                seen += os.read(master, 4096)
            os.close(master)
            _, err = process.communicate(timeout=15)
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()
        return process.returncode, err.decode()

    def test_a_closed_terminal_pauses_without_a_traceback(self):
        self.installed()
        for ready in (b"Enter chooses", b"Press Esc to pause."):
            if ready.startswith(b"Press"):
                self.core.progress = progress(True, True)
            # With the terminal as the controlling one a SIGHUP arrives, without it only the failing reads and writes.
            for env in ({}, {"AIRA_TEST_NO_CTTY": "1"}):
                with self.subTest(ready=ready, env=env):
                    self.assertEqual(self.hang_up(ready, **env), (0, ""))

    def test_an_invalid_offline_record_completes_nothing(self):
        self.installed(running=False)
        good = {"schemaVersion": 1, "state": "complete", "completedBy": "owner", "at": "2026-12-30T00:00:00.000Z"}
        for bad in ({"schemaVersion": True}, {"at": "yesterday"}, {"at": 5}, {"at": "2026-13-30T00:00:00Z"},
                    {"at": "2026-12-30"}):
            with self.subTest(bad):
                self.private(self.home / "data" / "standalone" / "setup.json", json.dumps({**good, **bad}))
                _, result = self.json_report()
                self.assertEqual(result["start"]["step"], "install", result)

    def test_a_refused_directory_is_a_computer_check(self):
        (self.root / "x").mkdir()
        self.home = self.root / "x" / ".." / "aira"
        code, result = self.json_report()
        self.assertEqual((code, result["error"]["code"], result.get("start", {}).get("step")),
                         (3, "path_unwritable", "computer"), result)

    def test_the_quit_key_cannot_leave_single_key_mode(self):
        self.installed()
        run = self.start()
        run.ask("Open the model page?")
        self.assertNotEqual(run.before[6][termios.VQUIT], b"\x00")
        self.assertEqual(termios.tcgetattr(run.slave)[6][termios.VQUIT], b"\x00")
        run.send(b"\x1c", ESC)
        run.expect("Resume with: aira start")
        self.assertEqual(run.finish(), 0)

    def test_the_runtime_plan_names_what_was_reviewed(self):
        self.installed(model=True)
        run = self.start()
        run.ask("Show the WhatsApp runtime plan?", ENTER)
        run.ask("Prepare and start the WhatsApp runtime?", ESC)
        for words in ("Image: sha256:aaaaaaaaaaaa", "Bundle: bbbbbbbbbbbb", "Revision: " + "1" * 40, "bridge.js"):
            self.assertIn(words, run.text)
        run.ask("Show the WhatsApp runtime plan?", ESC)
        self.assertEqual(run.finish(), 0)

    def test_a_container_without_its_ports_is_not_repeated_but_explained(self):
        self.installed(running=False)
        # The saved ports are taken for the first start only.
        self.fake(portTaken=1)
        remedy = "up -d --force-recreate --pull never aira"
        for attempt, (code, error) in enumerate(((4, "port_conflict"), (1, "health_timeout"),
                                                 (4, "repair_required"))):
            run = self.start()
            if attempt < 2:
                self.plan_shown(run)
                self.install_now(run)
            self.assertEqual(run.finish(), code, run.text)
            self.assertIn(error, run.text)
            if attempt:
                self.assertIn(remedy, run.text)
        self.assertNotIn("Enter chooses", run.text)
        self.assertEqual(sum("start" in c for c in self.calls() if c[1:2] == ["compose"]), 2)


class ClosingReviewTests(Base):
    """The closing review of issue 611."""

    plan_shown = ReviewTests.plan_shown
    install_now = ReviewTests.install_now
    spare = ReviewTests.spare
    runtime = ReviewTests.runtime

    def started(self):
        return [c for c in self.calls() if c[1:2] == ["compose"] and ("start" in c or "up" in c)]

    def refused_start(self, code, *, exit_code=4, **fake):
        self.installed(running=False)
        run = self.start()
        self.plan_shown(run)
        # What differs, differs when the setup looks under its lock.
        self.fake(**fake)
        before = self.tree()
        self.install_now(run)
        self.assertEqual(run.finish(), exit_code, run.text)
        self.assertIn(code, run.text)
        self.assertEqual(self.started(), [])
        self.assertEqual(self.tree(), {**before, "aira/deploy.lock": b""})
        return run

    def test_a_container_with_another_image_is_never_started(self):
        run = self.refused_start("repair_required", image="sha256:" + "f" * 64)
        self.assertIn("aira update", run.text)

    def test_a_container_with_other_ports_is_never_started(self):
        run = self.refused_start("repair_required", bound=[1, 2])
        self.assertIn("up -d --force-recreate --pull never aira", run.text)

    def test_a_container_without_port_bindings_gets_the_recreate_instruction(self):
        run = self.refused_start("repair_required", bound=[])
        self.assertIn("up -d --force-recreate --pull never aira", run.text)

    def test_a_container_that_cannot_be_inspected_is_never_started(self):
        self.refused_start("docker_unreachable", exit_code=1, inspectFails="Image")

    def test_a_failed_ownership_check_under_the_lock_stops_the_run(self):
        for index, failure in enumerate((1, "timeout")):
            with self.subTest(failure):
                self.home = self.root / "aira"
                if not index:
                    self.installed(running=False)
                self.fake(exists=False, files="")
                run = self.start()
                self.plan_shown(run)
                self.fake(exists=True, running=False, files=str(self.root / "original" / "compose.yml"),
                          lsFails=failure)
                self.install_now(run)
                self.assertEqual(run.finish(), 1, run.text)
                self.assertIn("docker_unreachable", run.text)
                self.assertEqual((self.started(), self.core.authenticated), ([], []))

    def appeared(self, files):
        run = self.start()
        self.plan_shown(run)
        self.home.mkdir(mode=0o700)
        for name, text in files.items():
            self.private(self.home / name, text)
        self.private(self.root / ".hermes" / "brain" / ".site-token", "synthetic-legacy-token")
        self.fake(exists=True, project="aira-fixture", taken=[])
        before = self.tree()
        self.install_now(run)
        self.assertNotEqual(run.finish(), 0, run.text)
        self.assertEqual((self.started(), self.core.authenticated), ([], []))
        self.assertEqual(self.tree(), {**before, "aira/deploy.lock": b""})
        return run

    def legacy_env(self):
        return "AIRA_SITE_BIND=127.0.0.1\nAIRA_SITE_PORT=%d\nAIRA_PORT=%d\n" % tuple(self.core.ports)

    def test_a_deployment_without_a_manifest_is_never_adopted(self):
        run = self.appeared({"compose.yml": "services: {}\n", "config.yml": "gateway: {}\n", ".env": self.legacy_env()})
        self.assertIn("standalone_required", run.text)

    def test_files_that_appeared_while_the_setup_waited_for_the_lock_are_left_alone(self):
        run = self.start()
        self.plan_shown(run)
        self.home.mkdir(mode=0o700)
        self.fake(taken=[])
        with install.DeployLock(self.home):
            self.install_now(run)
            time.sleep(1.5)
            self.private(self.home / "compose.yml", "services: {}\n")
            self.private(self.home / ".env", self.legacy_env())
            before = self.tree()
        self.assertNotEqual(run.finish(), 0, run.text)
        self.assertIn("install_ambiguous", run.text)
        self.assertEqual((self.tree(), self.started()), (before, []))

    def reply_question(self):
        self.installed(model=True, whatsapp=True, chat=True, reply="sent")
        run = self.start()
        run.ask("Did the reply arrive")
        del self.core.authenticated[:]
        return run

    def replace(self, **values):
        path = self.home / "install.json"
        self.private(path, json.dumps({**json.loads(path.read_text()), "installId": "e" * 32, **values}))

    def test_an_answer_for_a_removed_installation_is_dropped(self):
        run = self.reply_question()
        shutil.rmtree(self.home)
        run.send(DOWN, ENTER)
        run.expect("so nothing was done")
        run.ask("Show the installation plan?", ESC)
        self.assertEqual(run.finish(), 0, run.text)
        self.assertNotIn("KeyError", run.text)
        self.assertEqual(self.core.posts, [])

    def test_an_answer_for_a_replaced_installation_confirms_nothing(self):
        run = self.reply_question()
        self.replace()
        run.send(DOWN, ENTER)
        run.expect("so nothing was done")
        run.ask("Did the reply arrive", ESC)
        self.assertEqual(run.finish(), 0, run.text)
        self.assertEqual(self.core.posts, [])

    def test_no_link_for_an_installation_replaced_during_the_question(self):
        self.installed()
        other = self.spare()
        run = self.start()
        run.ask("Open the model page?")
        self.private(self.home / ".env", "AIRA_INSTALL_MODE=standalone\n")
        self.replace(sitePort=other.ports[0], corePort=other.ports[1])
        self.fake(ports=other.ports)
        run.send(ENTER)
        run.expect("so nothing was done")
        self.assertNotIn("#token=", run.text)
        run.ask("Open the model page?", ENTER)
        run.expect(f"http://127.0.0.1:{other.ports[0]}/app/#token=")
        run.waiting()
        run.send(ESC)
        self.assertEqual(run.finish(), 0, run.text)
        self.assertNotIn(f":{self.core.ports[0]}/app/", run.text)

    def test_no_link_when_the_step_changed_during_the_question(self):
        self.installed()
        run = self.start()
        run.ask("Open the model page?")
        self.core.progress = progress(True)
        run.send(ENTER)
        run.expect("so nothing was done")
        run.ask("Show the WhatsApp runtime plan?", ESC)
        self.assertEqual(run.finish(), 0, run.text)
        self.assertNotIn("#token=", run.text)

    def test_a_failed_port_lookup_is_not_a_lost_port(self):
        self.installed()
        for fake in ({"portFails": True}, {"unpublished": True, "inspectFails": "State.Status"}):
            with self.subTest(fake):
                self.fake(portFails=False, unpublished=False, inspectFails="")
                self.fake(**fake)
                code, result = self.json_report()
                self.assertEqual((code, result["error"]["code"]), (1, "service_unavailable"), result)
                self.assertNotIn("force-recreate", json.dumps(result))

    def test_each_state_before_the_scan_names_its_own_button(self):
        self.installed(model=True, whatsapp=True)
        for state, said in (("absent", "press Check Again, then Show Code"), ("prepared", "press Show Code, then scan"),
                            ("awaiting_scan", "scan the code")):
            with self.subTest(state):
                self.runtime(state=state)
                run = self.start()
                run.waiting()
                run.send(ESC)
                self.assertEqual(run.finish(), 0, run.text)
                shown = " ".join(run.text.split())
                self.assertIn(said, shown)
                self.assertEqual("Show Code" in shown, state != "awaiting_scan")

    def test_an_unknown_online_value_is_unreadable(self):
        self.installed(model=True, whatsapp=True)
        self.runtime(online=None)
        code, result = self.json_report()
        self.assertEqual((code, result.get("error", {}).get("code")), (1, "service_unavailable"), result)

    def test_an_earlier_step_does_not_show_a_stopped_runtime_as_done(self):
        self.installed(whatsapp=True)
        self.runtime(container="stopped")
        _, result = self.json_report()
        self.assertEqual((result["start"]["step"], result["start"]["completed"]), ("model", ["computer", "install"]))

    def test_a_record_time_outside_the_cores_schema_completes_nothing(self):
        self.installed(running=False)
        for at, step in (("2026-12-30T00:00:99Z", "install"), ("2026-12-30T00:00Z", "install"),
                         ("2026-12-30T24:00:00Z", "install"), ("2026-02-29T00:00:00Z", "install"),
                         ("2026-12-30T00:00:00Z", "complete")):
            with self.subTest(at):
                self.private(self.home / "data" / "standalone" / "setup.json", json.dumps(
                    {"schemaVersion": 1, "state": "complete", "completedBy": "owner", "at": at}))
                _, result = self.json_report()
                self.assertEqual(result["start"]["step"], step, result)

    def test_a_terminal_that_closes_before_the_report_changes_nothing(self):
        self.installed()
        # With the terminal as the controlling one a SIGHUP arrives, without it only the failing writes.
        for env in ({}, {"AIRA_TEST_NO_CTTY": "1"}):
            with self.subTest(env=env):
                for name in ("logging", "closed"):
                    (self.root / name).unlink(missing_ok=True)
                master, slave = os.openpty()
                process = subprocess.Popen(
                    [sys.executable, __file__, "--child", str(self.root), "--home", str(self.home), "start"],
                    env={**self.env, **env, "AIRA_TEST_HOLD_LOG": "1"}, stdin=slave, stdout=slave,
                    stderr=subprocess.PIPE, cwd=str(REPO), start_new_session=True)
                os.close(slave)
                try:
                    seen = b""
                    while b"Enter chooses" not in seen:
                        self.assertTrue(select.select([master], [], [], 15)[0], seen)
                        seen += os.read(master, 4096)
                    os.write(master, ESC)
                    deadline = time.monotonic() + 15
                    while not (self.root / "logging").exists():
                        self.assertLess(time.monotonic(), deadline)
                        time.sleep(0.02)
                    os.close(master)
                    (self.root / "closed").write_text("")
                    _, err = process.communicate(timeout=15)
                finally:
                    if process.poll() is None:
                        process.kill()
                        process.wait()
                self.assertEqual((process.returncode, err.decode()), (0, ""))

    def test_the_resume_command_keeps_a_chosen_home(self):
        self.home = self.root / "my aira"
        command = "aira start --home " + shlex.quote(str(self.home))
        _, result = self.json_report()
        self.assertEqual(result["start"]["next"], "aira setup --home " + shlex.quote(str(self.home)))
        run = self.start()
        run.ask("Show the installation plan?", ESC)
        self.assertEqual(run.finish(), 0, run.text)
        self.assertIn(f"Resume with: {command}\n", run.text)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--child"]:
        sys.exit(_child(sys.argv[2], sys.argv[3:]))
    unittest.main()
