#!/usr/bin/env python3
"""`bun run test:agents-setup`: the issue 615 acceptance matrix on containers.

Real: the core image built from this tree, the standalone CLI, the pinned Hermes source with its attach and
agents installers, the patched adapter poll loop, the socat forwarder, and the MCP SDK client.
Substituted: the Tailscale image (funnel.js), WhatsApp and its bridge (fake_gateway.py), chat arrival (a typed
turn posted by this runner), the model (never called) and DNS for *.fixture.ts.net (cli.py).

Needs Docker, `uv`, `openssl`, node_modules, and AIRA_UAT_HERMES (or --hermes-source) naming a git checkout
of the pinned public Hermes revision. Creates and removes only its own projects, networks and images.
"""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import http.client
import json
import os
import pty
import re
import select
import shutil
import signal
import socket
import sqlite3
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
sys.dont_write_bytecode = True
sys.path[:0] = [str(HERE), str(REPO)]

import cli as fixture_cli  # noqa: E402
from deploy.cli import agents_connector, hermes_versions  # noqa: E402

PINNED = "8fc0374447313e276f6b9a2764bfc750190c966a"
OWNER, STRANGER = "fixtureowner@lid", "fixturestranger@lid"
MODEL_KEY = "fixture-model-key-" + uuid.uuid4().hex
ROWS = (
    ("fresh", "Fresh install, setup accepted", "Address works, nobody allowed, one restart"),
    ("dry", "--dry-run, Esc or refusal at the plan", "Nothing created or changed"),
    ("refused", "No agents capability, or incomplete pack lines", "Refused before any provider step, fix named"),
    ("stranger", "Unapproved person sends a link code", "No connection"),
    ("answer", "Approved owner connects, gets a question and answers", "One card, one answer, right session"),
    ("public", "Dashboard, gateway, unknown path, foreign Origin, plain HTTP", "Refused publicly"),
    ("forged", "Fake client address header", "Ignored"),
    ("wait", "Wait of 35 seconds or more", "Keep-alives, then the result"),
    ("failures", "Login expires, tunnel fails, process dies at each step", "Restored, closed, safe to repeat"),
    ("replace", "Core update while connected", "Recovers, no traffic to an unselected core"),
    ("second", "Second install on the same computer", "Separate address and credentials, neither affected"),
    ("remove", "remove", "No container, network, credential or provider resource left; owner data kept"),
    ("scan", "Credential scan of output, logs and files", "No synthetic credential outside its own store"),
)


class Failed(Exception):
    pass


def need(condition, message):
    if not condition:
        raise Failed(message)


def run(argv, timeout=120, env=None, input_text=None, cwd=None, check=True):
    result = subprocess.run(argv, capture_output=True, text=True, timeout=timeout, env=env, input=input_text,
                            cwd=cwd, stdin=None if input_text is not None else subprocess.DEVNULL, check=False)
    if check and result.returncode:
        raise Failed(f"{argv[0]} {argv[1] if len(argv) > 1 else ''} failed: {(result.stderr or result.stdout)[-800:]}")
    return result


def docker(*args, **kwargs):
    return run(["docker", *args], **kwargs).stdout.strip()


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def until(probe, message, seconds=60, interval=0.5):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        value = probe()
        if value:
            return value
        time.sleep(interval)
    raise Failed(message)


class Suite:
    def __init__(self, args):
        self.args = args
        self.id = uuid.uuid4().hex[:8]
        self.root = Path(tempfile.mkdtemp(prefix="aira-uat-", dir=args.work)).resolve()
        self.scratch = self.root / "scratch"
        self.core_images = [f"aira-uat-{self.id}:core", f"aira-uat-{self.id}:core2"]
        self.fake_image = f"aira-uat-{self.id}:funnel"
        self.revision = run(["git", "describe", "--always", "--dirty"], cwd=REPO).stdout.strip()
        self.results = {}
        self.installs = []
        self.artifacts = []  # (label, text, secrets that may appear there)
        self.secrets = {MODEL_KEY}
        self.sign_in_urls = set()
        self.tags = set()
        self.lock = threading.Lock()

    def artifact(self, label, text, allowed=()):
        with self.lock:
            self.artifacts.append((label, text, set(allowed)))

    @contextlib.contextmanager
    def row(self, key):
        note = []
        try:
            yield note
            self.results[key] = (True, "; ".join(note))
        except Exception as error:  # A failed row never stops the report.
            reason = str(error) if isinstance(error, Failed) else traceback.format_exc(limit=-3)
            self.results[key] = (False, "; ".join([*note, reason.strip()[-700:]]))
        print(f"[{'PASS' if self.results[key][0] else 'FAIL'}] {key}", file=sys.stderr, flush=True)

    # Build -----------------------------------------------------------------------------------------------
    def scratch_copy(self):
        files = run(["git", "ls-files", "-co", "--exclude-standard", "-z"], cwd=REPO).stdout.split("\0")
        for name in filter(None, files):
            source = REPO / name
            if source.is_file() and not source.is_symlink():
                target = self.scratch / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source, target)
        (self.scratch / "aira").chmod(0o755)

        # Test-only override of the connector image, plus its control folder.
        template = self.scratch / "deploy/agents/funnel.compose.yml"
        text, count = re.subn(r"image: tailscale/tailscale:\S+", "image: ${FIXTURE_IMAGE:?}", template.read_text())
        need(count == 1 and "      - ./serve:/config:ro\n" in text, "connector template changed")
        template.write_text(text.replace("      - ./serve:/config:ro\n",
                                         "      - ./serve:/config:ro\n      - ${FIXTURE_CONTROL:?}:/control\n"))

    def certificates(self):
        folder = self.root / "tls"
        folder.mkdir(mode=0o700)
        self.ca = folder / "ca.crt"
        run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=aira-uat-ca",
             "-keyout", str(folder / "ca.key"), "-out", str(self.ca),
             "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign"])
        run(["openssl", "req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=fixture.ts.net",
             "-keyout", str(folder / "server.key"), "-out", str(folder / "server.csr")])
        (folder / "ext").write_text("subjectAltName=DNS:*.fixture.ts.net\nextendedKeyUsage=serverAuth\n"
                                    "authorityKeyIdentifier=keyid,issuer\n")
        run(["openssl", "x509", "-req", "-in", str(folder / "server.csr"), "-CA", str(self.ca), "-days", "2",
             "-CAkey", str(folder / "ca.key"), "-CAcreateserial", "-extfile", str(folder / "ext"),
             "-out", str(folder / "server.crt")])
        os.environ["SSL_CERT_FILE"] = str(self.ca)

    def build_image(self, tag, context, *extra):
        """Legacy builder: note every layer image it names, so cleanup removes exactly those."""
        env = {**os.environ, "DOCKER_BUILDKIT": "0"}
        result = run(["docker", "build", "-t", tag, *extra, str(context)], timeout=900, env=env, check=False)
        ids = [i for i in re.findall(r"(?m)^ ---> ([0-9a-f]{12})$", result.stdout) if i not in self.before]
        with self.args.ledger.open("a") as ledger:
            ledger.writelines(i + "\n" for i in ids)
        need(result.returncode == 0, f"image build {tag} failed: {(result.stdout + result.stderr)[-1500:]}")

    def build(self):
        self.before = set(docker("images", "-a", "-q").split())
        self.had_socat = bool(docker("images", "-q", "alpine/socat"))
        self.scratch_copy()
        self.certificates()
        arch = {"x86_64": "amd64", "aarch64": "arm64"}[os.uname().machine]
        self.build_image(self.core_images[0], self.scratch, "-f", str(self.scratch / "deploy/Dockerfile"),
                         "--build-arg", "TARGETARCH=" + arch)
        context = self.root / "funnel"
        context.mkdir()
        for source in (HERE / "funnel.js", self.root / "tls/server.crt", self.root / "tls/server.key"):
            shutil.copyfile(source, context / source.name)
        self.build_image(self.fake_image, context, "-f", str(HERE / "funnel.Dockerfile"))
        update = self.root / "core2"
        update.mkdir()
        (update / "Dockerfile").write_text(f"FROM {self.core_images[0]}\nLABEL aira.uat.build=2\n")
        self.build_image(self.core_images[1], update)

    def hermes(self):
        source = self.args.hermes_source
        need(source and (source / ".git").exists(), "set AIRA_UAT_HERMES to a checkout of the pinned Hermes")
        need(run(["git", "rev-parse", "HEAD"], cwd=source).stdout.strip() == PINNED, "wrong Hermes revision")
        clone = self.root / "hermes-base"
        run(["git", "clone", "-q", "--no-hardlinks", str(source), str(clone)], timeout=300)
        self.venv = self.root / "venv"
        env = {**os.environ, "UV_PROJECT_ENVIRONMENT": str(self.venv)}
        run(["uv", "sync", "--frozen", "--no-install-project", "--extra", "messaging"], cwd=clone, env=env,
            timeout=600)
        run(["uv", "pip", "install", "-q", "--python", str(self.venv / "bin/python"), "pytest"], timeout=300)
        # The project itself is not installed, so give the profile its `hermes` entry point.
        entry = self.venv / "bin/hermes"
        entry.write_text(f'#!/bin/sh\nexec "{self.venv}/bin/python" -m hermes_cli.main "$@"\n')
        entry.chmod(0o755)
        self.hermes_base = clone

    # Cleanup ---------------------------------------------------------------------------------------------
    def cleanup(self):
        for install in self.installs:
            with contextlib.suppress(Exception):
                install.destroy()
        for ref in (*self.tags, *self.core_images[::-1], self.fake_image):
            run(["docker", "rmi", ref], check=False)
        if self.args.keep_images is False and self.args.ledger.exists():
            ids = list(dict.fromkeys(self.args.ledger.read_text().split()))
            while ids:
                kept = [i for i in ids if run(["docker", "rmi", i], check=False).returncode
                        and run(["docker", "image", "inspect", i], check=False).returncode == 0]
                if len(kept) == len(ids):
                    print(f"cleanup: {len(kept)} layer images still referenced", file=sys.stderr)
                    break
                ids = kept
            if not ids:
                self.args.ledger.unlink()
        if not getattr(self, "had_socat", True):
            template = (REPO / "deploy/agents/own.compose.yml").read_text()
            run(["docker", "rmi", "alpine/socat@" + re.search(r"alpine/socat:\S+@(sha256:\w+)", template).group(1)],
                check=False)
        shutil.rmtree(self.root, ignore_errors=True)


class Install:
    """One disposable standalone install with its own HOME, ports, Hermes home and provider control."""

    def __init__(self, suite, name):
        self.suite, self.name = suite, name
        root = suite.root / name
        self.home, self.user, self.control = root / "home", root / "user", root / "control"
        self.hermes_root = root / "hermes"
        self.source = self.hermes_root / "hermes-agent"
        for path in (root, self.user, self.control, self.hermes_root):
            path.mkdir(mode=0o700)
        run(["git", "clone", "-q", "--no-hardlinks", str(suite.hermes_base), str(self.source)], timeout=300)
        os.symlink(suite.venv, self.source / ".venv")
        self.site_port, self.core_port = free_port(), free_port()
        self.project = self.gateway = None
        self.environment = {
            "PATH": os.environ["PATH"], "HOME": str(self.user), "XDG_CONFIG_HOME": str(self.user / "config"),
            "XDG_STATE_HOME": str(self.user / "state"), "SSL_CERT_FILE": str(suite.ca), "LANG": "C.UTF-8",
            "FIXTURE_IMAGE": suite.fake_image, "FIXTURE_CONTROL": str(self.control),
        }
        self.mode("ok")
        suite.installs.append(self)

    def mode(self, value):
        (self.control / "mode").write_text(value)

    def argv(self, *args):
        return [sys.executable, "-B", str(HERE / "cli.py"), str(self.suite.scratch), "--home", str(self.home), *args]

    def cli(self, *args, input_text=None, die_at=None, timeout=600, ok=True):
        env = {**self.environment, **({"FIXTURE_DIE_AT": die_at} if die_at else {})}
        argv = self.argv(*args, "--json", "--non-interactive")
        if args[:2] == ("agents", "setup") and "--dry-run" not in args:
            result = self.follow(argv, env, timeout)
        else:
            result = run(argv, env=env, input_text=input_text, timeout=timeout, check=False)
        self.suite.artifact(f"{self.name} cli {' '.join(args[:3])}", result.stdout + result.stderr)
        if die_at:
            need(result.returncode == -signal.SIGKILL, f"the process did not die at {die_at}: {result.stdout[-500:]}")
            return None
        lines = result.stdout.strip().splitlines()
        need(lines, f"no output from {args[:3]}: {result.stderr[-800:]}")
        envelope = json.loads(lines[-1])
        if ok:
            need(envelope["outcome"] == "ok", f"{' '.join(args[:3])}: {envelope.get('error')} "
                 f"{[c for c in envelope.get('checks', []) if not c.get('ok', True)]} {result.stderr[-500:]}")
        return envelope

    def follow(self, argv, env, timeout):
        """Run setup and start the gateway when it asks, as the owner does."""
        process = subprocess.Popen(argv, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, text=True)
        killer = threading.Timer(timeout, process.kill)
        killer.start()
        errors = []
        try:
            for line in process.stderr:
                errors.append(line)
                if "gateway start" in line:
                    self.start_gateway()
            out = process.stdout.read()
            process.wait()
        finally:
            killer.cancel()
            if process.poll() is None:
                process.kill()
        if process.returncode:
            self.stop_gateway()
        return subprocess.CompletedProcess(argv, process.returncode, out, "".join(errors))

    def terminal(self, args, script, timeout=300):
        """Run with a real pseudo-terminal. ``script`` is [(expected text, reply or callable)]."""
        master, slave = pty.openpty()
        process = subprocess.Popen(self.argv(*args), stdin=slave, stdout=slave, stderr=slave, env=self.environment,
                                   start_new_session=True)
        os.close(slave)
        seen, position, steps = "", 0, list(script)
        deadline = time.monotonic() + timeout
        try:
            while time.monotonic() < deadline:
                if select.select([master], [], [], 0.2)[0]:
                    try:
                        chunk = os.read(master, 4096)
                    except OSError:
                        chunk = b""
                    if not chunk:
                        break
                    seen += chunk.decode("utf-8", "replace")
                if steps and steps[0][0] in seen[position:]:
                    expected, reply = steps.pop(0)
                    position = seen.index(expected, position) + len(expected)
                    if callable(reply):
                        reply(seen)
                    else:
                        os.write(master, (reply + "\n").encode())
            code = process.wait(timeout=30)
        finally:
            if process.poll() is None:
                process.kill()
            os.close(master)
        need(not steps, f"terminal never showed {steps[0][0] if steps else ''!r}: {seen[-700:]}")
        self.suite.artifact(f"{self.name} terminal", seen, allowed=self.suite.sign_in_urls)
        return code, seen

    def install(self):
        envelope = self.cli("setup", "--image", self.suite.core_images[0], "--site-port", str(self.site_port),
                            "--core-port", str(self.core_port), "--no-open")
        need(envelope["state"]["service"] == "running", "core not running")
        manifest = json.loads((self.home / "install.json").read_text())
        self.project, self.install_id = manifest["project"], manifest["installId"]
        self.device = "aira-agents-" + self.install_id[:6]
        self.url = f"https://{self.device}.fixture.ts.net"
        self.owner_token = (self.home / "data/standalone/owner.token").read_text().strip()
        self.gateway_token = (self.home / "data/standalone/gateway.token").read_text().strip()
        with self.suite.lock:
            self.suite.secrets |= {self.owner_token, self.gateway_token}
        self.cli("config", "set-model", "--role", "main", "--provider", "openai-compatible", "--model",
                 "fixture-model", "--base-url", "http://127.0.0.1:12345/v1", "--key-stdin",
                 input_text=MODEL_KEY + "\n")
        self.cli("config", "activate")
        self.cli("config", "set-character", "--level", "global", "--pack", "example")

    def attach_typed(self):
        self.cli("attach-hermes", "--profile", "default", "--hermes-home", str(self.hermes_root),
                 "--hermes-dir", str(self.source), "--protocol", "v2", "--apply", "--yes")

    def attach_photos(self):
        self.cli("attach-web-photos", "--apply", "--yes")

    def request(self, port, method, path, body=None, headers=None):
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=20)
        try:
            connection.request(method, path, None if body is None else json.dumps(body),
                               {"Content-Type": "application/json", **(headers or {})})
            response = connection.getresponse()
            data = response.read()
            try:
                return response.status, json.loads(data)
            except ValueError:
                return response.status, None
        finally:
            connection.close()

    def owner(self, method, path, body=None):
        return self.request(self.site_port, method, "/owner-api/core/" + path, body,
                            {"X-TolongAI-Token": self.owner_token})

    def chat(self, wa_id, label):
        """A synthetic typed turn makes the pending chat; the owner approves and names it in the dashboard."""
        marker = json.loads((self.hermes_root / "aira-transport.json").read_text())
        status, _ = self.request(self.core_port, "POST", "/v2/aira/turn", {
            "schemaVersion": 2, "profile": "default", "routeId": marker["routeId"], "platform": "whatsapp",
            "kind": "dm", "chat": wa_id, "sender": wa_id, "mid": "fixture-" + uuid.uuid4().hex[:12],
            "text": "synthetic first contact"}, {"Authorization": "Bearer " + self.gateway_token})
        need(status == 200, f"synthetic turn refused: {status}")
        status, listed = self.owner("GET", "chats")
        need(status == 200, f"chats unavailable: {status}")
        rows = listed if isinstance(listed, list) else listed.get("chats", [])
        pending = [c for c in rows if c.get("status") == "pending"]
        need(len(pending) == 1, f"expected one pending chat: {len(pending)}")
        chat_id = pending[0].get("chatId") or pending[0].get("id")
        for path, body in (("status", {"status": "active"}), ("label", {"label": label})):
            status, answer = self.owner("PUT", f"chats/{chat_id}/{path}", body)
            need(status == 200, f"chat {path} refused: {status} {answer}")
        return chat_id

    def people(self):
        status, body = self.owner("GET", "agents")
        need(status == 200, f"agents tab unavailable: {status} {body}")
        return body["people"]

    def start_gateway(self):
        if self.gateway:
            return
        port = free_port()
        self.bridge = port
        log = open(self.suite.root / self.name / "gateway.log", "w+")
        env = {"PATH": os.environ["PATH"], "HOME": str(self.user), "HERMES_HOME": str(self.hermes_root),
               "PYTHONPATH": str(self.source), "PYTHONDONTWRITEBYTECODE": "1", "LANG": "C.UTF-8"}
        process = subprocess.Popen([str(self.suite.venv / "bin/python"), str(HERE / "fake_gateway.py"),
                                    str(self.hermes_root), str(port)], cwd=self.source, env=env,
                                   stdout=subprocess.PIPE, stderr=log, text=True)
        self.gateway = (process, log)
        ready = select.select([process.stdout], [], [], 90)[0] and process.stdout.readline().strip() == "ready"
        log.seek(0)
        need(ready, "fake gateway did not start: " + log.read()[-900:])

    def stop_gateway(self):
        if self.gateway:
            process, log = self.gateway
            process.kill()
            process.wait(timeout=20)
            log.seek(0)
            self.suite.artifact(f"{self.name} gateway log", log.read())
            log.close()
            self.gateway = None

    def say(self, chat, text, quoted=None):
        status, body = self.request(self.bridge, "POST", "/control/inbound",
                                    {"chat": chat, "text": text, "quoted": quoted})
        need(status == 200, f"fake bridge refused an inbound message: {status}")
        return body["mid"]

    def outbox(self):
        status, body = self.request(self.bridge, "GET", "/control/sent")
        need(status == 200, "fake bridge unavailable")
        return body

    def sent(self, chat=None):
        return [m for m in self.outbox()["sent"] if chat in (None, m["chat"])]

    def card(self, chat, contains, seconds=60):
        return until(lambda: next((m for m in self.sent(chat) if contains in m["text"]), None),
                     f"no card containing {contains!r}; got {[m['text'][:90] for m in self.sent(chat)][-4:]}", seconds)

    def containers(self, project):
        return docker("ps", "-a", "-q", "--filter", "label=com.docker.compose.project=" + project).split()

    def core_container(self):
        ids = docker("ps", "-q", "--filter", "label=com.docker.compose.project=" + self.project,
                     "--filter", "label=com.docker.compose.service=aira").split()
        need(len(ids) == 1, f"expected one running core, found {len(ids)}")
        return ids[0]

    def leftovers(self):
        project = self.project + "-agents"
        found = [f"container {i}" for i in self.containers(project)]
        found += [f"network {n}" for n in docker("network", "ls", "--format", "{{.Name}}").split()
                  if n.startswith(project + "_")]
        found += [f"volume {v}" for v in docker("volume", "ls", "-q", "--filter",
                                                "label=com.docker.compose.project=" + project).split()]
        return found

    def fetch(self, method, path, headers=None, secure=True):
        url = (self.url if secure else "http://" + self.url[8:]) + path
        return agents_connector.Host().fetch(method, url, headers, True)

    def answers(self):
        answer = self.fetch("GET", agents_connector.METADATA_PATH)
        return answer is not None and answer[0] in (200, 429)

    def snapshot(self):
        files = {}
        for path in (self.home / "config.yml", self.home / "compose.yml",
                     *sorted(self.hermes_root.glob("*.json")),
                     *sorted(self.source.glob("gateway/aira_*.py")),
                     self.source / "plugins/platforms/whatsapp/adapter.py",
                     self.source / "gateway/run_inbound_consumer.py"):
            if path.is_file():
                files[str(path.relative_to(self.suite.root))] = hashlib.sha256(path.read_bytes()).hexdigest()
        files["agents directory"] = (self.home / "agents").exists()
        files["resources"] = self.leftovers()
        return files

    def restored(self, before, step):
        after = self.snapshot()
        need(after == before, f"{step}: not restored: {[k for k in set(before) | set(after) if before.get(k) != after.get(k)]}")
        need(not self.answers(), f"{step}: the address still answers")
        status, health = self.owner("GET", "health")
        need(status == 200 and not health["capabilities"]["agents"], f"{step}: the core still holds agents")

    def logs(self):
        for project in (self.project, f"{self.project}-agents"):
            for ident in self.containers(project):
                out = run(["docker", "logs", ident], check=False)
                self.suite.artifact(f"{self.name} container log", out.stdout + out.stderr)
                self.suite.artifact(f"{self.name} container inspect", docker("inspect", ident),
                                    allowed=())

    def destroy(self):
        self.stop_gateway()
        for folder, project in ((self.home / "agents", f"{self.project}-agents"), (self.home, self.project)):
            if not self.project:
                break
            for ident in self.containers(project):
                run(["docker", "rm", "-f", ident], check=False)
            for name in docker("network", "ls", "--format", "{{.Name}}").split():
                if name.startswith(project + "_"):
                    run(["docker", "network", "rm", name], check=False)
            for name in docker("volume", "ls", "-q", "--filter", "label=com.docker.compose.project=" + project).split():
                run(["docker", "volume", "rm", name], check=False)


class Client:
    """The MCP SDK driver process. Calls are matched by id, so a wait runs beside other calls."""

    def __init__(self, suite, install):
        self.suite = suite
        env = {**os.environ, "NODE_EXTRA_CA_CERTS": str(suite.ca), "FIXTURE_URL": install.url,
               "FIXTURE_IP": fixture_cli.container_ip(install.device)}
        self.log = open(suite.root / "client.log", "w+")
        self.process = subprocess.Popen(["node", str(HERE / "mcp_client.mjs")], stdin=subprocess.PIPE, cwd=REPO,
                                        stdout=subprocess.PIPE, stderr=self.log, text=True, env=env)
        self.answers, self.next, self.ready = {}, 0, threading.Condition()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in self.process.stdout:
            answer = json.loads(line)
            with self.ready:
                self.answers[answer["id"]] = answer
                self.ready.notify_all()

    def start(self, op, **more):
        self.next += 1
        self.process.stdin.write(json.dumps({"id": self.next, "op": op, **more}) + "\n")
        self.process.stdin.flush()
        return self.next

    def result(self, ident, seconds=120):
        with self.ready:
            need(self.ready.wait_for(lambda: ident in self.answers, seconds), "the MCP client did not answer")
            answer = self.answers.pop(ident)
        need(answer["ok"], "MCP client: " + str(answer.get("error")))
        return answer

    def do(self, op, **more):
        return self.result(self.start(op, **more))

    def tool(self, name, args):
        envelope = self.do("call", name=name, args=args)["envelope"]
        need(envelope["ok"], f"{name}: {envelope}")
        return envelope

    def close(self):
        self.process.kill()
        self.process.wait(timeout=20)
        self.log.seek(0)
        self.suite.artifact("mcp client log", self.log.read())
        self.log.close()


def question_round(install, client, session, text, delay=0, wait=30):
    """Ask, receive exactly one card, quote it with an answer, and collect it in the asking session."""
    client.tool("ask_user", {**session, "question": text})
    card = install.card(OWNER, text)
    started = time.monotonic()
    pending = client.start("call", name="get_messages", args={**session, "wait_seconds": wait})
    time.sleep(delay)
    reply = "answer to " + text
    install.say(OWNER, reply, {"mid": card["mid"], "text": card["text"]})
    result = client.result(pending)
    messages = result["envelope"]["messages"]
    need([m.get("text") for m in messages] == [reply], f"expected one answer, got {messages}")
    need(sum(text in m["text"] for m in install.sent(OWNER)) == 1, "the question card was not sent exactly once")
    return result, time.monotonic() - started


def flow_main(suite, a, ready, others_done):
    """Install A: the accepted path, the connected client, the core update and the removal."""
    client = None
    try:
        with suite.row("fresh") as note:
            a.install()
            a.attach_typed()
            a.attach_photos()
            a.chat(OWNER, "Fixture Owner")
            since = str(int(time.time()))
            envelope = a.cli("agents", "setup", "--address", "funnel", "--yes")
            starts = docker("events", "--since", since, "--until", str(int(time.time()) + 1), "--filter",
                            "label=com.docker.compose.project=" + a.project, "--filter", "event=start",
                            "--format", "{{.Actor.ID}}").splitlines()
            need(len(starts) == 1, f"core starts during setup: {len(starts)}")
            need(envelope["agents"]["publicUrl"] == a.url and a.answers(), "the address does not answer")
            allowed = [p for p in a.people() if p["allowed"]]
            need(not allowed, "somebody is allowed by default")
            need((a.user / ".local/bin/aira").is_file(), "no installed launcher")
            note.append(f"unattended setup from the installed launcher, gateway started when asked, metadata answers "
                        f"at {a.url}, 0 allowed, 1 core start")
        ready.set()
        session = other = None
        with suite.row("stranger") as note:
            a.chat(STRANGER, "Fixture Stranger")
            a.say(OWNER, "/dev")
            asked = until(lambda: next((p for p in a.people() if p["name"] == "Fixture Owner" and p["request"]), None),
                          "/dev made no access request", 30)
            status, body = a.owner("PUT", "agents/people/" + asked["subjectId"],
                                   {"change": "allow", "requestedAt": asked["request"]["at"]})
            need(status == 200, f"approval refused: {status} {body}")
            client = Client(suite, a)
            code = client.do("signin")["code"]
            before = len(a.sent(STRANGER))
            a.say(STRANGER, "link " + code)
            a.say(STRANGER, "yes " + code)
            time.sleep(8)
            state = client.do("loginStatus")
            released = len(a.outbox()["ordinary"])
            need(state.get("status") != "approved", "the stranger approved the login")
            need(sum(p["connections"] for p in a.people()) == 0, "a connection exists")
            need(not any("yes " + code in m["text"] for m in a.sent(STRANGER)), "the stranger got the approval step")
            note.append(f"stranger sent link and yes: {len(a.sent(STRANGER)) - before} refusal message(s), "
                        f"login {state.get('status')}, 0 connections, {released} message(s) left as ordinary chat")
        with suite.row("answer") as note:
            need(client is not None, "no client")
            a.say(OWNER, "link " + code)
            a.card(OWNER, "yes " + code)
            a.say(OWNER, "yes " + code)
            client.do("finish")
            sessions = []
            for name in ("one", "two"):
                ident = "fixture-session-" + name
                envelope = client.tool("check_in", {"client_session_id": ident, "name": "run " + name,
                                                    "project": "fixture"})
                sessions.append({"session": envelope["session"], "client_session_id": ident})
            session, other = sessions
            question_round(a, client, session, "Fixture question alpha")
            stray = client.tool("get_messages", {**other, "wait_seconds": 0})["messages"]
            need(not stray, f"the other session got {stray}")
            note.append("SDK sign-in by DM code, one card, one quoted answer to the asking session, none to the other")
        with suite.row("wait") as note:
            need(session is not None, "not connected")
            result, elapsed = question_round(a, client, session, "Fixture question bravo", delay=37, wait=48)
            need(result["seconds"] >= 35, f"returned after {result['seconds']}s")
            need(result["keepAlives"], "no keep-alive arrived")
            note.append(f"result after {result['seconds']:.1f}s, keep-alives at {result['keepAlives']}s")
        with suite.row("replace") as note:
            need(session is not None, "not connected")
            doctor = a.cli("doctor", ok=False)
            hermes = next(c for c in doctor["checks"] if c["name"] == "hermes")
            need(hermes["status"] in ("ok", "warning"), f"doctor with agents installed: {hermes}")
            old = a.core_container()
            a.stop_gateway()  # An update needs idle turns; the gateway comes back with the new core.
            for args in (("attach-hermes", "--profile", "default", "--hermes-home", str(a.hermes_root),
                          "--hermes-dir", str(a.source), "--protocol", "v2", "--apply", "--yes"),
                         ("attach-web-photos", "--apply", "--yes")):
                answer = a.cli(*args, ok=False)
                need(answer.get("error", {}).get("code") == "agents_attached", f"{args[0]}: {answer.get('error')}")
            answer = a.cli("update", "--image", suite.core_images[1], ok=False)
            need(answer.get("error", {}).get("code") == "capability_revocation_required", f"active photos: {answer}")
            a.cli("attach-web-photos", "--disable", "--apply", "--yes")
            envelope = a.cli("update", "--image", suite.core_images[1])
            suite.tags |= {t for t in docker("images", "--format", "{{.Repository}}:{{.Tag}}").split()
                           if t.startswith("aira-standalone-" + a.install_id[:12])}
            new = a.core_container()
            need(new != old, f"the core was not replaced: {envelope.get('update')}")
            label = docker("inspect", "-f", '{{index .Config.Labels "aira.uat.build"}}', new)
            need(label == "2", "the running core is not the selected image")
            a.start_gateway()
            # The new core holds nothing, and listens to nobody, until the gateway polls it.
            until(a.answers, "the address did not come back after the update", 90)
            client.do("reconnect")
            client.tool("check_in", {"client_session_id": session["client_session_id"], "name": "run one",
                                     "project": "fixture"})
            question_round(a, client, session, "Fixture question charlie")
            note.append(f"doctor hermes {hermes['status']}; attach-hermes and attach-web-photos: agents_attached; "
                        "update refused while photos active; --disable allowed; aira update replaced the core, same "
                        "grant reconnected, question answered, one core running")
        with suite.row("public") as note:
            probes = (("dashboard", "GET", "/app/", None), ("overview", "GET", "/overview", None),
                      ("owner API", "GET", "/owner-api/core/health", None), ("gateway health", "GET", "/health", None),
                      ("gateway chat", "POST", "/v1/chat/completions", None),
                      ("gateway attach", "POST", "/v1/aira/agents/attach", None),
                      ("gateway poll", "POST", "/v1/aira/agents/poll", None),
                      ("unknown", "GET", "/fixture-unknown", None),
                      ("foreign origin", "POST", "/mcp", {"Origin": "https://foreign.invalid"}))
            seen = []
            for label, method, path, headers in probes:
                answer = a.fetch(method, path, headers)
                need(answer is not None and 400 <= answer[0] < 500, f"{label}: {answer}")
                seen.append(f"{label} {answer[0]}")
            need(a.fetch("GET", "/healthz", secure=False) is None, "plain HTTP answered")
            published = [docker("inspect", "-f", "{{json .HostConfig.PortBindings}}", i)
                         for i in a.containers(a.project + "-agents")]
            need(published and all(p in ("{}", "null") for p in published), f"published ports: {published}")
            note.append(", ".join(seen) + ", plain HTTP closed, no published connector port")
        with suite.row("forged") as note:
            need(agents_connector.forged_address_ignored(agents_connector.Host(), a.url, "x-forwarded-for", "funnel"),
                 "a forged address escaped the rate limit")
            note.append("75 forged X-Forwarded-For values still reached the per-address 429")
        others_done.wait(900)
        with suite.row("remove") as note:
            need(client is not None, "not connected")
            node = json.loads((a.home / "agents/state/node.json").read_text())
            suite.secrets.add(node["nodeKey"])
            suite.secrets.update(client.do("secrets")["values"])
            client.close()
            client = None
            a.stop_gateway()
            time.sleep(35)  # The 30 second lease lapses, as it has when an owner types the next command.
            a.logs()
            envelope = a.cli("agents", "remove", "--yes")
            need(not a.leftovers(), f"left behind: {a.leftovers()}")
            need(not (a.home / "agents").exists(), "the agents directory remains")
            need((a.control / "logout").read_text().split() == [a.device], "no provider sign-out")
            left = [*a.source.glob("gateway/aira_agents*"), *a.hermes_root.glob("aira-agents*")]
            need(not left, f"adapter files remain: {[p.name for p in left]}")
            need(not a.answers(), "the address still answers")
            database = next(p for p in (a.home / "data").rglob("*") if p.suffix in (".db", ".sqlite", ".sqlite3"))
            with contextlib.closing(sqlite3.connect(f"file:{database}?mode=ro", uri=True)) as db:
                allowed = db.execute("SELECT count(*) FROM agent_person WHERE state='allowed'").fetchone()[0]
                active = db.execute("SELECT count(*) FROM agent_connection WHERE state='active'").fetchone()[0]
                chats = db.execute("SELECT count(*) FROM chat WHERE status='active'").fetchone()[0]
            need(allowed == 1 and active == 0 and chats == 2, f"data: allowed={allowed} active={active} chats={chats}")
            note.append(f"no container, network, volume, directory or adapter file; signed out; 0 live connections; "
                        f"1 allowed person and 2 chats kept; console warning: {len(envelope['warnings'])}")
    finally:
        ready.set()
        if client:
            client.close()


def flow_other(suite, b, a, ready, done):
    """Install B: refusals, dry runs, every failure, then a second address beside A."""
    try:
        setup = ("agents", "setup", "--address", "funnel", "--yes")
        with suite.row("refused") as note:
            b.install()
            answer = b.cli(*setup, ok=False)
            need(answer["error"]["code"] == "agents_transport_unsupported" and answer["error"]["recovery"],
                 f"no attachment: {answer['error']}")
            b.attach_typed()
            answer = b.cli(*setup, ok=False)
            need(answer["error"]["code"] == "agents_photo_files_missing", f"no photo files: {answer['error']}")
            b.attach_photos()
            pack = b.cli("pack", "get", "example")["pack"]
            plain = {"card": {**pack["card"], "id": "fixture-plain"}, "moods": pack["moods"],
                     "lines": {k: v for k, v in pack["lines"].items() if k != "agents"}}
            draft = b.user / "plain.json"
            draft.write_text(json.dumps(plain))
            b.cli("pack", "import", str(draft))
            answer = b.cli(*setup, ok=False)
            need(answer["error"]["code"] == "pack_lines_missing" and "fixture-plain" in answer["error"]["message"],
                 f"incomplete pack: {answer['error']}")
            need(not b.containers(b.project + "-agents"), "a provider step ran")
            shutil.rmtree(next((b.home / "data").rglob("fixture-plain")))
            note.append("no attachment, no photo files and a pack without agent lines each refused with a fix; "
                        "no provider container")
        with suite.row("dry") as note:
            before = b.snapshot()
            core = docker("inspect", "-f", "{{.State.StartedAt}}", b.core_container())
            answer = b.cli(*setup, "--dry-run")
            need(answer["agents"]["dryRun"], "not a dry run")
            code, _ = b.terminal(("agents", "setup"), [("Enter 1 or 2", "\x1b")])
            need(code == 4, f"Esc exit {code}")
            code, _ = b.terminal(("agents", "setup"), [("Enter 1 or 2", "1"), ("Create this?", "n")])
            need(code == 4, f"refusal exit {code}")
            need(b.snapshot() == before, "something changed")
            need(core == docker("inspect", "-f", "{{.State.StartedAt}}", b.core_container()), "the core restarted")
            note.append("dry run, Esc (exit 4) and n (exit 4): files, resources and core unchanged")
        with suite.row("failures") as note:
            before = b.snapshot()
            b.mode("expired")
            answer = b.cli(*setup, ok=False)
            need(answer["error"]["code"] == "agents_signin_required", f"expired sign-in: {answer['error']}")
            b.restored(before, "expired sign-in")
            b.mode("down")
            answer = b.cli(*setup, ok=False)
            need(answer["error"]["code"] == "agents_public_check_failed", f"tunnel down: {answer['error']}")
            b.restored(before, "tunnel down")
            for step in ("attach", "connect", "config", "test"):
                b.mode("ok")
                b.cli(*setup, die_at=step)
                need((b.home / "agents/journal.json").is_file(), f"no journal after dying at {step}")
                b.mode("expired")  # The next run undoes first, then fails again at sign-in.
                answer = b.cli(*setup, ok=False)
                need(answer["error"]["code"] == "agents_signin_required", f"after {step}: {answer['error']}")
                b.restored(before, "died at " + step)
            b.mode("ok")
            note.append("expired sign-in, dead tunnel, SIGKILL after attach/connect/config and before test: "
                        "files restored, no resource, address closed, next run repeatable")
        ready.wait(900)
        with suite.row("second") as note:
            b.mode("signin")

            def sign_in(seen):
                url = re.search(r"https://login\.tailscale\.com/a/\S+", seen).group(0)
                suite.sign_in_urls.add(url)
                suite.secrets.add(url)
                connector = docker("ps", "-q", "--filter", f"label=com.docker.compose.project={b.project}-agents",
                                   "--filter", "label=com.docker.compose.service=connector")
                docker("exec", connector, "tailscale", "fixture-login")

            code, seen = b.terminal(("agents", "setup", "--address", "funnel"),
                                    [("Create this?", "y"), ("/a/fixture-", lambda _: None),
                                     ("\n", sign_in), ("Use this account?", "y"),
                                     ("gateway start", lambda _: b.start_gateway())])
            need(code == 0, f"interactive setup exit {code}: {seen[-500:]}")
            need(b.url != a.url and b.project != a.project, "not a separate address")
            need(b.answers() and a.answers(), "one address does not answer")
            keys = [json.loads((i.home / "agents/state/node.json").read_text())["nodeKey"] for i in (a, b)]
            suite.secrets.update(keys)
            need(len(set(keys)) == 2 and a.owner_token != b.owner_token and a.gateway_token != b.gateway_token,
                 "shared credentials")
            b.stop_gateway()
            b.logs()
            b.cli("agents", "remove", "--yes")
            need(not b.leftovers() and not b.answers(), "the second install was not removed")
            need(a.answers(), "removing the second install affected the first")
            note.append("browser sign-in path on a real terminal; own project, device, address and credentials; "
                        "removing it left the first answering")
    finally:
        done.set()


def scan(suite):
    with suite.row("scan") as note:
        stores = ("data/standalone", "aira-transport.json")
        for install in suite.installs:
            for base in (install.home, install.user, install.hermes_root):
                for path in base.rglob("*"):
                    name = str(path)
                    # `aira update` keeps a private backup that holds the credentials. It must stay owner-only.
                    if "/data/deploy-recovery/" in name and path.is_file() and not path.is_symlink():
                        need(path.stat().st_mode & 0o077 == 0, f"update backup file is not private: {name}")
                        continue
                    if (path.is_symlink() or not path.is_file() or "/hermes-agent/.git/" in name
                            or any(s in name for s in stores) or path.stat().st_size > 4 * 1024 * 1024):
                        continue
                    suite.artifact(name, path.read_bytes().decode("utf-8", "replace"))
        secrets = {s for s in suite.secrets if s and len(s) >= 16}
        need(len(secrets) >= 10, f"too few synthetic credentials collected: {len(secrets)}")
        hits = sorted({f"{label} (#{hashlib.sha256(s.encode()).hexdigest()[:6]})"
                       for label, text, allowed in suite.artifacts for s in secrets - allowed if s in text})
        need(not hits, f"credential found in: {hits[:6]}")
        note.append(f"{len(secrets)} credentials, {len(suite.artifacts)} outputs, logs, inspects and files: none found")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    source = os.environ.get("AIRA_UAT_HERMES")
    parser.add_argument("--hermes-source", type=Path, default=Path(source) if source else None)
    parser.add_argument("--work", type=Path, help="Parent of the private temporary directory.")
    parser.add_argument("--ledger", type=Path, default=Path.home() / ".cache/aira-uat-images")
    parser.add_argument("--keep-images", action="store_true", help="Development only: keep build layers.")
    args = parser.parse_args()
    args.ledger.parent.mkdir(parents=True, exist_ok=True)
    os.umask(0o022)
    suite = Suite(args)
    started = time.monotonic()
    try:
        suite.hermes()
        suite.build()
        try:
            fixture_cli.install_resolver()
            a, b = Install(suite, "a"), Install(suite, "b")
            ready, done = threading.Event(), threading.Event()
            threads = [threading.Thread(target=flow_main, args=(suite, a, ready, done)),
                       threading.Thread(target=flow_other, args=(suite, b, a, ready, done))]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join()
            scan(suite)
        finally:
            for install in suite.installs:
                install.stop_gateway()
                install.destroy()
    except Exception:
        print("harness failed: " + traceback.format_exc()[-2500:], file=sys.stderr)
    finally:
        suite.cleanup()
    passed = 0
    print(f"revision: {suite.revision}  adapter: {hermes_versions.BASELINE_ADAPTER_VERSION}")
    for key, case, expected in ROWS:
        ok, actual = suite.results.get(key, (False, "not reached"))
        passed += ok
        print(f"{'PASS' if ok else 'FAIL'} {case} | revision {suite.revision} | expected: {expected} | actual: {actual}")
    print(f"rows: {passed} passed, {len(ROWS) - passed} failed, 0 skipped; {time.monotonic() - started:.0f}s")
    return 0 if passed == len(ROWS) else 1


if __name__ == "__main__":
    sys.exit(main())
