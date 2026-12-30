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

from deploy.cli import compose, install, launcher, main, start, whatsapp  # noqa: E402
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
    if os.isatty(0):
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
            out = "linux/" + compose.normalize_arch(platform.machine())
        elif args[1:3] == ["compose", "ls"]:
            out = json.dumps([{"Name": state["project"], "ConfigFiles": str(root / "aira" / "compose.yml")}]
                             if state["exists"] else [])
        elif args[1] == "compose" and "ps" in args:
            out = json.dumps([{"ID": "c" * 64, "State": "running" if state["running"] else "exited"}]
                             if state["exists"] else [])
        elif args[1] == "compose" and "port" in args:
            out = f"127.0.0.1:{state['ports'][0 if args[-1] == '9890' else 1]}"
        elif args[1] == "compose" and ("up" in args or "start" in args):
            if state["upFails"]:
                return 1, PRIVATE[0], PRIVATE[0]
            change(exists=True, running=True, project=args[args.index("--project-name") + 1])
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
            if "PortBindings" in fmt:
                out = json.dumps({f"{inner}/tcp": [{"HostIp": "127.0.0.1", "HostPort": str(port)}]
                                  for inner, port in zip((9890, 9881), state["ports"])})
            else:
                out = IMAGE if "Image" in fmt else "unless-stopped"
        else:
            code = 1
        return code, out, PRIVATE[0]

    def plan(args, home, manifest):
        state = fake()
        record(["plan"])
        if state["planRefuses"]:
            raise prereq_error("image_unsupported", "The installed image has no managed WhatsApp runtime.",
                               "Run aira update.")
        return {"report": None, "bundle": {"id": "b" * 64, "revision": "1" * 40, "files": {"bridge.js": ""}},
                "treeId": None, "unchanged": state["prepared"], "identity": ["fixture"]}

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
        done = fake()["prepared"]
        return None, {"stage": "installed" if done else "absent", "container": "running" if done else None}

    speed = float(os.environ.get("AIRA_TEST_SPEED", "1"))
    now = [0.0]

    def wait(seconds):
        key = start.prompt.read_key(0, 0.02)
        if key is None:
            now[0] += seconds * speed
        return key

    real = start.run_start
    ports = fake()["ports"]
    with patch.object(compose, "run", run), \
         patch.object(install, "detect_hermes", return_value=("not_detected", "Hermes is not detected.")), \
         patch.object(install, "_scan", lambda exclude, preferred, attempted=(): ports[preferred != 9890]), \
         patch.object(install.shutil, "disk_usage", return_value=SimpleNamespace(free=10 * 1024 ** 3)), \
         patch.object(whatsapp, "plan", plan), patch.object(whatsapp, "apply", apply), \
         patch.object(whatsapp, "_status", status), \
         patch.object(start, "run_start", lambda *a: real(*a, clock=lambda: now[0], wait=wait)):
        return main.main(argv, repo_root=str(REPO))


# The fake core.

def progress(model=False, whatsapp=False, chat=False, reply="none", state="open"):
    done = {"model": model, "whatsapp": whatsapp, "chat": chat, "reply": reply}
    first = next((n for n in ("model", "whatsapp", "chat") if not done[n]), "reply" if reply == "none" else "confirm")
    return {"schemaVersion": 1, "state": state, "completedBy": "owner" if state == "complete" else None,
            "milestones": done, "next": None if state == "complete" else first}


class Core:
    def __init__(self):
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
                core.posts.append((self.path, body))
                if core.progress["next"] != "confirm":
                    return self.answer(409, {"error": "setup_incomplete"})
                core.progress = progress(True, True, True, core.progress["milestones"]["reply"], "complete")
                return self.answer(200, core.progress)

        self.servers = [ThreadingHTTPServer(("127.0.0.1", 0), Handler) for _ in range(2)]
        for server in self.servers:
            threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
        self.ports = [s.server_address[1] for s in self.servers]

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
        self.core = Core()
        self.addCleanup(self.core.close)
        self.env = {"HOME": str(self.root), "PATH": os.environ.get("PATH", ""), "TERM": "xterm",
                    "TMPDIR": tempfile.gettempdir(), "PYTHONDONTWRITEBYTECODE": "1",
                    "XDG_CONFIG_HOME": str(self.root / "config"), "XDG_STATE_HOME": str(self.root / "state")}
        self.fake(docker="ok", exists=False, running=False, project="", ports=self.core.ports, upFails=False,
                  prepared=False, planRefuses=False, applyFails=False)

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
                (None, "absent", "prepared", "installed", "hermes_attached")):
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
            truth["reply"] = False
            self.assertEqual(step, next(n for n in STEPS if not truth[n]), snapshot)
            self.assertEqual(completed, [n for n in STEPS if truth[n]], snapshot)
            self.assertNotIn(step, completed)
            self.assertTrue(view["next"])
            if step == "whatsapp":
                expected = {"hermes_attached": "aira attach-hermes",
                            "installed": "System > Service Health"}.get(runtime, "aira whatsapp prepare --apply")
                self.assertEqual(view["next"], expected, snapshot)
        self.assertEqual(seen, 2 * 4 * 4 * 49 * 5)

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
        self.assertIn("In System, Host Settings: enter the key, save and apply.", said)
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
        colored = self.start()
        colored.ask("Open the model page?", ESC)
        self.assertEqual(colored.finish(), 0)
        self.assertRegex(colored.raw.decode(), r"\x1b\[3[0-7]m")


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
        code, result = self.json_report()
        self.assertEqual((code, result["start"]["next"]), (0, "aira attach-hermes"))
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


if __name__ == "__main__":
    if sys.argv[1:2] == ["--child"]:
        sys.exit(_child(sys.argv[2], sys.argv[3:]))
    unittest.main()
