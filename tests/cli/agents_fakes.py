"""A synthetic host for `aira agents`: no Docker, network, provider, gateway or real install."""

from __future__ import annotations

import contextlib
import hashlib
import io
import json
import os
import uuid
from dataclasses import asdict
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from deploy.cli import agents_cli, agents_connector, compose, install, standalone_agents
from deploy.cli.main import build_parser

REPO = Path(__file__).resolve().parents[2]
PARENT = "00000000-0000-4000-8000-000000000001"
ROUTE = "00000000-0000-4000-8000-000000000002"
IMAGE = "sha256:" + "a" * 64
ADAPTER = "gateway/platforms/whatsapp.py"
# Synthetic credentials. None of them may reach any output or journal.
SECRETS = ("synthetic-gateway-token-" + "1" * 40, "synthetic-owner-token-" + "2" * 40,
           "https://login.tailscale.com/a/synthetic-sign-in-3333", "synthetic-node-key-4444",
           "synthetic-bridge-state-5555")
AGENTS = b"# agents\n"


class Killed(BaseException):
    """The process dies: no handler in the command may run."""


def fake_patch():
    def restore(body):
        if not body.endswith(AGENTS):
            raise ValueError("not patched")
        return body[: -len(AGENTS)]

    def digest(common, helper):
        return hashlib.sha256(common + b"\0" + helper).hexdigest()

    return SimpleNamespace(
        ADAPTER=ADAPTER, patch_adapter=lambda body: body + AGENTS, restore_adapter=restore,
        verified_helper_digest=digest, helper_digest=digest,
        classify_adapter=lambda body: "patched" if body.endswith(AGENTS) else "photo")


def write(path, text, mode=0o600):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    path.write_text(text)
    path.chmod(mode)


def make_install(root, name="install", install_id="ab" * 16, project="aira-fixture", core_port=19881):
    root = Path(root).resolve()
    home, hermes = root / name, root / (name + "-hermes")
    home.mkdir(mode=0o700)
    manifest = install.Manifest(installId=install_id, project=project, imageId=IMAGE, sitePort=core_port + 9,
                                corePort=core_port, uid=1000, gid=1000, stage="installed")
    write(home / "install.json", json.dumps(asdict(manifest)))
    old = (REPO / "deploy/standalone.compose.yml").read_text()
    write(home / "compose.yml", "".join(line for line in old.splitlines(True) if "AIRA_AGENTS" not in line))
    write(home / ".env", "AIRA_INSTALL_MODE=standalone\nAIRA_IMAGE=fixture\nAIRA_VERSION=one\n")
    write(home / "config.yml", (REPO / "config.yml").read_text(), 0o644)
    write(home / "data/standalone/gateway.token", SECRETS[0] + "\n")
    write(home / "data/standalone/owner.token", SECRETS[1] + "\n")
    source = hermes / "hermes-agent"
    write(source / ADAPTER, "# synthetic photo-generation adapter\n", 0o644)
    write(source / "venv/bin/python", "", 0o700)
    write(source / "venv/bin/hermes", "", 0o700)
    write(home / "data/standalone/attach-host.json", json.dumps(
        {"schemaVersion": 2, "adapterVersion": "hermes-v0.23.4", "profile": "default", "routeId": PARENT,
         "sourceDir": str(source), "hermesHome": str(hermes), "capabilities": ["text"]}))
    return home


class FakeHost:
    def __init__(self, *homes):
        self.homes = {str(home): home for home in homes}
        self.projects = {}  # name -> {"file": str, "running": bool}
        self.networks = {install.read_manifest(home).project + "_default":
                         install.read_manifest(home).project for home in homes}
        self.applied = {}  # core project -> config.yml text the core started with
        for home in homes:
            self.applied[install.read_manifest(home).project] = (home / "config.yml").read_text()
        self.held = set()  # core projects with the agents capability
        self.calls, self.said, self.answers = [], [], []
        self.fail = {}  # point -> exception to raise once
        self.leaks = {}  # public path -> status
        self.packs = {"example": True}
        self.gateway_running = False
        self.left_running = False  # Whether the owner leaves the gateway running between commands.
        self.obeys = {"start", "stop"}  # What the owner does when a command asks.
        self.tty = True
        self.signed_in = True
        self.caps = {"funnel", "https"}
        self.busy_ports = set()
        self.header_trusted = True
        self.rate = 0
        self.clock = 0.0
        # Which home's compose file each core project runs from. A copy of a home carries the same project name.
        self.core_owner = {install.read_manifest(home).project: home for home in homes}
        self.stray = []  # Changes a home made to a core project that is not its own.
        self.logged_out = set()
        self.logout_fails = self.start_fails = False
        self.opened = []

    def owns_project(self, home, manifest):
        self.point("observe")
        return self.core_owner.get(manifest.project) == Path(home)

    def owns_core(self, home, manifest):
        return self.owns_project(home, manifest)

    def point(self, name):
        if name in self.fail:
            raise self.fail.pop(name)

    def home_of(self, project):
        return next(h for h in self.homes.values() if install.read_manifest(h).project == project)

    def platform(self):
        self.point("platform")

    def docker(self, args, timeout_s=60):
        self.calls.append(list(args))
        if args[:2] == ["image", "inspect"]:
            return 0, IMAGE + "\n"
        if args[:2] == ["network", "ls"]:
            return 0, "\n".join(self.networks) + "\n"
        if args[:2] == ["network", "inspect"]:
            return (0, self.networks[args[-1]] + "\n") if args[-1] in self.networks else (1, "")
        if args[:2] == ["compose", "ls"]:
            return 0, json.dumps([{"Name": name, "ConfigFiles": p["file"],
                                   "Status": "running(2)" if p["running"] else "exited(2)"}
                                  for name, p in self.projects.items()])
        assert args[0] == "compose", args
        name = args[args.index("--project-name") + 1]
        directory = args[args.index("--project-directory") + 1]
        verb = args[args.index("--project-name") + 2]
        if name.endswith("-agents") and not all((Path(directory) / f).is_file() for f in ("compose.yml", ".env")):
            return 1, ""  # Compose reads both for every verb, `down` included.
        if not name.endswith("-agents"):
            assert verb in ("up", "restart") and args[-1] == "aira", args
            if self.core_owner.get(name) != Path(directory):
                self.stray.append(("restart", directory))
            self.point("restart")
            self.applied[name] = (Path(directory) / "config.yml").read_text()
            return 0, ""
        if verb == "up":
            only = args[-1] == "connector"  # Started again, only to sign out.
            if only and self.start_fails:
                return 1, ""
            self.projects[name] = {"file": directory + "/compose.yml", "running": True}
            self.networks[name + "_edge"] = name
            state = Path(directory) / "state"
            if state.is_dir():
                (state / "node.json").write_text(SECRETS[3])
            if not only:
                self.logged_out.discard(name)
                self.point("connect")
        elif verb == "exec" and "logout" in args:
            self.point("logout")
            if self.logout_fails:
                return 1, ""
            self.logged_out.add(name)
        elif verb == "stop":
            self.point("stop")
            self.projects[name]["running"] = False
        elif verb == "down":
            self.point("down")
            self.projects.pop(name, None)
            self.networks.pop(name + "_edge", None)
        elif verb == "exec" and "status" in args:
            self.point("status")
            signed_in = self.signed_in and name not in self.logged_out
            state = "Running" if signed_in else "NeedsLogin"
            host = (Path(directory) / ".env").read_text().split("AIRA_AGENTS_HOSTNAME=")[1].split()[0]
            return 0, json.dumps({
                "BackendState": state, "AuthURL": "" if signed_in else SECRETS[2],
                "PrivateNodeKey": SECRETS[3],
                "Self": {"DNSName": host + ".fixture.ts.net.", "Tags": ["tag:aira-agents"],
                         "CapMap": {cap: None for cap in self.caps}},
                "CurrentTailnet": {"Name": "fixture-tailnet"}})
        return 0, ""

    def select(self, home):
        return {"home": Path(home)}

    def enabled(self, home):
        return "\nagents:\n  enabled: 'on'" in self.applied[install.read_manifest(home).project]

    def core_health(self, manifest, home, deadline_s=60):
        self.point("health")
        if not self.owns_core(home, manifest):
            return None
        held = manifest.project in self.held and self.gateway_running  # Only a polling gateway holds it.
        body = {"capabilities": {"agents": held}}
        if self.enabled(Path(home)) and not held:
            body["agentsReason"] = "agents_transport_missing"
        return body

    def core_post(self, manifest, home, body):
        receipt = Path(home) / "data/standalone/hermes-agents.json"
        if body["action"] == "connect":
            self.held.add(manifest.project)
            write(receipt, json.dumps({"schemaVersion": 1, "routeId": ROUTE, "parentRouteId": body["parentRouteId"]}))
            self.point("attach")
            return 200, {"schemaVersion": 1, "agents": {"routeId": ROUTE, "profile": body["profile"]}}
        self.point("disconnect")
        assert body["routeId"] == ROUTE
        self.held.discard(manifest.project)
        write(receipt, json.dumps({"schemaVersion": 1, "state": "disconnected"}))
        return 200, {"schemaVersion": 1, "agents": None}

    def adapter(self, core_post):
        effects = standalone_agents.Effects(core_post)
        effects.running = lambda loc: self.gateway_running
        effects.parent = lambda args: {"photoOverlay": True}
        return effects

    def owner(self, selection, method, path, body=None):
        self.calls.append(["owner", method, path, body])
        if path.endswith("/characters"):
            return 200, {"characters": [{"id": pack} for pack in self.packs]}
        if path.endswith("/studio"):
            ok = self.packs[path.split("/")[-2]]
            return 200, {"lines": {"agents": {"hello": "x"}} if ok else {}}
        assert path.endswith("/agents") and method == "GET", (method, path)
        if not self.gateway_running:
            return 503, {"error": "agents_transport_missing"}
        return 200, {"status": {"listener": True}, "people": []}

    def fetch(self, method, url, headers=None, public=False):
        self.point("test")
        scheme, rest = url.split("://", 1)
        netloc, path = rest.split("/", 1)
        path = "/" + path
        if scheme == "http":
            return None
        up = any(p["running"] for p in self.projects.values())
        if not up or not any(self.enabled(h) for h in self.homes.values()):
            return None
        if path.startswith("/owner-api/") and path not in self.leaks:
            return 404, ""
        if path in self.leaks:
            return self.leaks[path], ""
        if path == "/mcp":
            return (403 if (headers or {}).get("Origin") else 401), ""
        if path == agents_connector.METADATA_PATH:
            self.rate += 1
            trusted = not self.header_trusted and headers
            return (429 if self.rate > 60 and not trusted else 200), ""
        return 404, ""

    def port_free(self, port):
        return port not in self.busy_ports

    def sleep(self, seconds):
        self.clock += seconds

    def monotonic(self):
        self.clock += 0.01
        return self.clock

    def interactive(self):
        return self.tty

    def ask(self, prompt):
        self.calls.append(["ask", prompt])
        return self.answers.pop(0) if self.answers else None

    def say(self, message):
        self.said.append(message)
        for verb in self.obeys:
            if f"gateway {verb}\n" in message:
                self.point("gateway_" + verb)
                self.gateway_running = verb == "start"

    def open_url(self, url):
        self.opened.append(url)


def run(host, home, *argv, op=None):
    """Run one `agents` command as main() would. Returns (envelope, all visible output)."""
    op = op or uuid.uuid4().hex
    host.rate = 0  # A new run is a new rate-limit window.
    host.gateway_running = host.left_running
    args = build_parser().parse_args(["--home", str(home), *argv])
    args.repo_root = str(REPO)
    out, err = io.StringIO(), io.StringIO()
    with patch.object(standalone_agents, "patch_module", fake_patch), \
            contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        result = agents_cli.run_agents(args, op, host)
    visible = "\n".join([json.dumps(result), out.getvalue(), err.getvalue(), *host.said])
    return result, visible


def killed_at(host, home, number, argv):
    """Run a command that dies before its ``number``th write, delete, container change or core call."""
    count, dead, inside = [0], [False], [False]

    def effect(real, outside=False):
        def wrapped(*args, **kwargs):
            if inside[0]:
                return real(*args, **kwargs)
            count[0] += 1
            if dead[0] or count[0] == number:
                dead[0] = True
                raise Killed()
            inside[0] = outside  # Another process does this work, so it is not killed half way.
            try:
                return real(*args, **kwargs)
            finally:
                inside[0] = False
        return wrapped

    docker, post = host.docker, host.core_post
    change = effect(docker)
    host.docker = lambda args, timeout_s=60: (
        change if {"up", "stop", "down", "restart", "exec"} & set(args) else docker)(args, timeout_s)
    host.core_post = effect(post, outside=True)
    try:
        with patch.object(os, "replace", effect(os.replace)), patch.object(os, "unlink", effect(os.unlink)), \
                patch.object(os, "rmdir", effect(os.rmdir)), patch.object(os, "mkdir", effect(os.mkdir)):
            run(host, home, *argv)
    except Killed:
        pass
    finally:
        host.docker, host.core_post = docker, post
    return dead[0]


def snapshot(home):
    """Every file of the install and its Hermes checkout, without locks and private backups."""
    result = {}
    for root in (home, home.parent / (home.name + "-hermes")):
        for path in sorted(root.rglob("*")):
            relative = str(path.relative_to(root.parent))
            if "attach-backups" in relative or path.name in ("deploy.lock", ".aira-attach.lock"):
                continue
            if path.is_file() and path.name != "hermes-agents.json":
                result[relative] = path.read_bytes()
    return result
