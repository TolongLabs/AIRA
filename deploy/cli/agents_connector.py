"""The connector Compose project, the provider sign-in state and the public address checks.

Covers docs/trd/agents.md#guided-setup. Every external effect goes through ``Host`` so tests replace it.
"""

from __future__ import annotations

import http.client
import ipaddress
import json
import os
import re
import secrets
import socket
import ssl
import struct
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

from . import agents_owner, compose, configure, install, standalone_agents
from .result import CommandError, conflict_error, operational_error

PROVIDER_TAG = "tag:aira-agents"
SIGN_IN_PREFIX = "https://login.tailscale.com/"
AUTH_WAIT_S = 600
SETTLE_S = 300
SETTLE_INTERVAL_S = 5
METADATA_PATH = "/.well-known/oauth-protected-resource/mcp"
PUBLIC_RESOLVER = "1.1.1.1"


class Host:
    """The real host: Docker, the selected core, the gateway, public HTTPS and the owner terminal."""

    def docker(self, args, timeout_s=60):
        env = {k: v for k, v in os.environ.items() if not k.startswith(("AIRA_", "COMPOSE_", "TS_"))}
        code, out, _ = compose.run(["docker", *args], timeout_s=timeout_s, env=env)
        return code, out

    def platform(self):
        install.check_native_platform()

    def owns_project(self, home, manifest):
        """Only the Compose file proves whose a project is: a copy carries the original's name."""
        return install._project(Path(home), manifest, strict=True) == manifest.project

    def owns_core(self, home, manifest):
        """Whether the ports of this manifest are published by the running core container of this home."""
        try:
            if not self.owns_project(home, manifest):
                return False
            container = compose.container_id(Path(home), manifest.project, strict=True)
            live = compose.live_bindings(container) if container else None
        except (compose.RunError, CommandError):
            return False
        return bool(live) and all(live.get(target, (None, None))[1] == port
                                  for target, port in ((9881, manifest.corePort), (9890, manifest.sitePort)))

    def _prove(self, home, manifest):
        if not manifest or not self.owns_core(home, manifest):
            raise operational_error("service_unverified", "The running core could not be proved to be this install's.",
                                    "discover", "Run aira doctor.")

    def select(self, home):
        self._prove(home, install.read_manifest(Path(home)))
        return configure.selected_api(home)

    def owner(self, selection, method, path, body=None):
        status, parsed, kind = configure.api_request(selection, method, path, body,
                                                     response_limit=1024 * 1024)
        return (status if kind == "ok" else -1), parsed

    def core_health(self, manifest, home, deadline_s=60):
        """The authenticated owner health body of a ready core of this home, or None."""
        if not self.owns_core(home, manifest):  # No token goes to a port that someone else may hold.
            return None
        if compose.probe_core(manifest.corePort, deadline_s=deadline_s)[0] != "ready":
            return None
        token = install.read_owner_token(Path(home) / "data/standalone/owner.token")
        ok, body = compose.probe_owner_standalone(manifest.sitePort, token, deadline_s=deadline_s)
        return body if ok else None

    def core_post(self, manifest, home, body):
        if not self.owns_core(home, manifest):
            return -1, None
        token = install.read_owner_token(Path(home) / "data/standalone/gateway.token")
        status, data, kind = compose.http_request(
            f"http://127.0.0.1:{manifest.corePort}/v1/aira/agents/attach", 10,
            {"Authorization": "Bearer " + token, "Content-Type": "application/json"}, "POST",
            json.dumps(body, separators=(",", ":")).encode(), response_limit=4096)
        if kind != "ok":
            return -1, None
        try:
            return status, json.loads(data)
        except (ValueError, UnicodeError):
            return status, None

    def adapter(self, core_post):
        return standalone_agents.Effects(core_post)

    def fetch(self, method, url, headers=None, public=False):
        """One request with no redirect or proxy. Returns (status, location), or None when unreachable."""
        parsed = urlsplit(url)
        secure = parsed.scheme == "https"
        try:
            address = public_address(parsed.hostname) if public else parsed.hostname
            port = parsed.port or (443 if secure else 80)
            raw = socket.create_connection((address, port), timeout=15)
            connection = http.client.HTTPConnection(parsed.hostname, port, timeout=15)
            connection.sock = (ssl.create_default_context().wrap_socket(raw, server_hostname=parsed.hostname)
                               if secure else raw)
            try:
                sent = {"Host": parsed.netloc, **(headers or {})}
                connection.request(method, parsed.path or "/", headers=sent)
                response = connection.getresponse()
                response.read(65536)
                return response.status, response.getheader("Location", "")
            finally:
                connection.close()
        except (OSError, ValueError, http.client.HTTPException):
            return None

    def port_free(self, port):
        return install.port_free(port)

    def sleep(self, seconds):
        time.sleep(seconds)

    def monotonic(self):
        return time.monotonic()

    def interactive(self):
        return sys.stdin.isatty() and sys.stderr.isatty()

    def ask(self, prompt):
        """One line from the owner, or None on Esc, end of input or Ctrl-C."""
        sys.stderr.write(prompt)
        sys.stderr.flush()
        try:
            line = sys.stdin.readline()
        except KeyboardInterrupt:
            return None
        return None if not line or "\x1b" in line else line.strip()

    def say(self, message):
        sys.stderr.write(message + "\n")


def public_address(hostname):
    """The address the public reaches. A tailnet or private answer from this host is not that address."""
    answers = [entry[4][0] for entry in socket.getaddrinfo(hostname, 443, type=socket.SOCK_STREAM)]
    for answer in answers:
        if ipaddress.ip_address(answer).is_global:
            return answer
    # MagicDNS on this host answers with the tailnet address, so ask a public resolver for the A record.
    ident = secrets.token_bytes(2)
    name = b"".join(bytes([len(part)]) + part.encode("idna") for part in hostname.rstrip(".").split("."))
    query = ident + struct.pack(">HHHHH", 0x0100, 1, 0, 0, 0) + name + b"\0" + struct.pack(">HH", 1, 1)
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.settimeout(5)
        sock.sendto(query, (PUBLIC_RESOLVER, 53))
        reply = sock.recv(1500)
    if reply[:2] != ident:
        raise OSError("unexpected resolver reply")
    for match in re.finditer(rb"\x00\x01\x00\x01....\x00\x04(....)", reply[len(query):], re.DOTALL):
        address = ipaddress.ip_address(match.group(1))
        if address.is_global:
            return str(address)
    raise OSError("no public address yet")


class Connector:
    """The separate project ``<core project>-agents`` under ``<home>/agents``."""

    def __init__(self, host, home, manifest, address, port=9884):
        self.host, self.address, self.port = host, address, port
        self.home = Path(home)
        self.directory = self.home / "agents"
        self.project = manifest.project + "-agents"
        self.core_project = manifest.project
        self.core_network = manifest.project + "_default"
        self.device = "aira-agents-" + manifest.installId[:6]
        self.uid, self.gid = os.getuid(), os.getgid()

    def _compose(self, *args, timeout_s=60):
        return self.host.docker(
            ["compose", "--project-directory", str(self.directory), "--env-file", str(self.directory / ".env"),
             "-f", str(self.directory / "compose.yml"), "--project-name", self.project, *args], timeout_s)

    def project_state(self):
        """``absent``, ``ours`` (with whether anything runs) or ``foreign``. No clear answer is a RunError."""
        code, out = self.host.docker(["compose", "ls", "--all", "--format", "json"], 30)
        if code != 0:
            raise compose.RunError("unreachable")
        for entry in compose.listing(out, ("Name", "ConfigFiles", "Status"), "Name"):
            if entry["Name"] == self.project:
                files = [f.strip() for f in entry["ConfigFiles"].split(",")]
                if files != [str(self.directory / "compose.yml")]:
                    return "foreign", False
                return "ours", any(not part.strip().startswith(("exited", "created", "dead"))
                                   for part in entry["Status"].lower().split(","))
        return "absent", False

    def network_exists(self, name):
        code, out = self.host.docker(["network", "ls", "--format", "{{.Name}}"], 30)
        if code != 0:
            raise compose.RunError("unreachable")
        return name in out.split()

    def core_network_owned(self):
        code, out = self.host.docker(
            ["network", "inspect", "--format", '{{index .Labels "com.docker.compose.project"}}',
             self.core_network], 30)
        return code == 0 and out.strip() == self.core_project

    def write_files(self, record):
        templates = Path(__file__).resolve().parents[1] / "agents"
        env = (f"AIRA_CORE_NETWORK={self.core_network}\nAIRA_AGENTS_HOSTNAME={self.device}\n"
               f"AIRA_AGENTS_UID={self.uid}\nAIRA_AGENTS_GID={self.gid}\nAIRA_AGENTS_PORT={self.port}\n")
        funnel = self.address == "funnel"
        # compose.yml last: where it exists, `down` has all it reads.
        bodies = {".env": env}
        if funnel:
            bodies["serve/serve.json"] = (templates / "serve.json").read_text(encoding="utf-8")
        bodies["compose.yml"] = (templates / f"{self.address}.compose.yml").read_text(encoding="utf-8")
        agents_owner.write_files(self.home, record, bodies, ("state", "serve") if funnel else ())

    def up(self):
        code, _ = self._compose("up", "-d", timeout_s=600)
        if code != 0:
            raise operational_error("agents_connector_failed", "The connector project could not start.", "connect",
                                    "Check Docker and registry access, then run aira agents setup.", retryable=True)

    def status(self):
        """Selected, non-secret provider fields, or None when tailscaled does not answer."""
        code, out = self._compose("exec", "-T", "connector", "tailscale", "--socket=/tmp/tailscaled.sock",
                                  "status", "--json", timeout_s=30)
        try:
            raw = json.loads(out) if code == 0 else None
            me = raw.get("Self") or {}
            if not isinstance(raw.get("BackendState"), str):
                return None  # JSON without a state is no answer.
            return {
                "state": raw.get("BackendState"), "authUrl": raw.get("AuthURL") or "",
                "dnsName": str(me.get("DNSName") or "").rstrip("."), "tags": me.get("Tags") or [],
                "caps": set(me.get("CapMap") or {}) | set(me.get("Capabilities") or []),
                "tailnet": str((raw.get("CurrentTailnet") or {}).get("Name") or ""),
            }
        except (ValueError, TypeError, AttributeError):
            return None

    def sign_in(self, interactive):
        """Wait for the owner's browser sign-in. The link goes to the terminal only."""
        deadline = self.host.monotonic() + AUTH_WAIT_S
        shown = False
        while self.host.monotonic() < deadline:
            status = self.status()
            if status and status["state"] == "Running" and status["dnsName"]:
                return status
            if status and status["state"] == "NeedsLogin":
                if not interactive:
                    raise conflict_error("agents_signin_required", "A Tailscale sign-in is needed.", stage="connect",
                                         recovery="Run aira agents setup in an interactive terminal.")
                url = status["authUrl"]
                if not shown and url.startswith(SIGN_IN_PREFIX):
                    # Printed only: an argument of an opener is readable by every process on this host.
                    self.host.say("Sign in to Tailscale in your browser:\n  " + url)
                    shown = True
            self.host.sleep(3)
        raise operational_error("agents_signin_timeout", "The Tailscale sign-in did not finish.", "connect",
                                "Check the tag policy and HTTPS certificates shown in the plan, then retry.",
                                retryable=True)

    def _stop(self):
        code, _ = self._compose("stop", timeout_s=90)
        if code != 0:
            raise operational_error("agents_close_failed", "The connector could not stop.", "close")

    def _sign_out(self):
        """``out``, ``never`` (no sign-in to end), ``failed`` (it refused) or ``unstartable`` (it never answered)."""
        status = None
        for _ in range(10):  # A connector that just started answers after a moment.
            status = self.status() or status
            if status and status["state"] in ("Running", "NeedsLogin"):
                break
            self.host.sleep(3)
        if status is None:
            return "unstartable"
        if status["state"] == "NeedsLogin":
            return "never"
        code, _ = self._compose("exec", "-T", "connector", "tailscale", "--socket=/tmp/tailscaled.sock", "logout",
                                timeout_s=60)
        if code == 0:
            return "out"
        status = self.status()
        return "never" if status and status["state"] == "NeedsLogin" else "failed"

    def close(self, signed_out=False):
        """Close the public address, and sign the device out while its credential is there.

        Returns ``out``, ``never``, ``failed`` or ``unstartable``. Raises when the address may still be open.
        """
        state, running = self.project_state()
        if state == "foreign":
            # This install made a project of this name, so a moved home can leave the address open.
            raise operational_error("agents_close_failed", "A project of this name runs from another directory.",
                                    "close", f"Check the Compose project {self.project} and stop it yourself.")
        credential = self.directory / "state"
        needed = (self.address == "funnel" and not signed_out and credential.is_dir() and any(credential.iterdir()))
        outcome, started = "never", False
        try:
            if needed:
                if not running:  # The connector alone: without the forwarder it reaches nothing.
                    started = True
                    try:
                        running = self._compose("up", "-d", "--no-deps", "connector", timeout_s=120)[0] == 0
                    except compose.RunError:
                        running = False
                try:
                    outcome = self._sign_out() if running else "unstartable"
                except compose.RunError:
                    outcome = "failed"
        finally:  # Whatever the sign-out did, the address is closed.
            if state == "ours" or started:
                self._stop()
        return outcome

    def down(self):
        state, _ = self.project_state()
        if state == "foreign":
            return
        if all((self.directory / name).is_file() for name in ("compose.yml", ".env")):
            code, _ = self._compose("down", "--volumes", timeout_s=120)
            if code != 0:
                raise operational_error("agents_remove_failed", "The connector project could not be removed.",
                                        "remove")
        elif state == "ours" or self.network_exists(self.project + "_edge"):
            raise operational_error("agents_remove_failed", "The connector project's files are gone.", "remove",
                                    f"Remove the Compose project {self.project} yourself.")


def _refused(answer):
    return answer is not None and 400 <= answer[0] < 500


def public_checks(host, public_url, client_header, address):
    """Run the public probes with nobody allowed. Returns [(name, ok, leaked)]."""
    public = address == "funnel"

    def get(method, path, headers=None, base=public_url):
        return host.fetch(method, base + path, headers, public)

    first = get("GET", METADATA_PATH)
    results = [("metadata_answers", first is not None and first[0] == 200, False)]
    if not results[0][1]:
        return results
    for name, method, path, headers in (
        ("dashboard_refused", "GET", "/app/", None),
        ("dashboard_refused", "GET", "/overview", None),
        ("owner_api_refused", "GET", "/owner-api/core/health", None),
        ("gateway_refused", "GET", "/health", None),
        ("gateway_refused", "POST", "/v1/chat/completions", None),
        ("gateway_refused", "POST", "/v1/aira/agents/attach", None),
        ("unknown_refused", "GET", "/aira-unknown-path", None),
        ("foreign_origin_refused", "POST", "/mcp", {"Origin": "https://foreign.invalid"}),
    ):
        answer = get(method, path, headers)
        leaked = answer is not None and answer[0] < 400
        refused = answer is not None and answer[0] == 403 if headers else _refused(answer)
        if name == "owner_api_refused":  # An API that asks for a token is an API that is reachable.
            refused = answer is not None and answer[0] == 404
            leaked = answer is not None and answer[0] < 500 and not refused
        results.append((name, refused, leaked))
    plain = get("GET", "/healthz", base="http://" + urlsplit(public_url).netloc)
    safe = plain is None or _refused(plain) or (300 <= plain[0] < 400 and plain[1].startswith("https://"))
    results.append(("plain_http_refused", safe, not safe and plain[0] < 300))
    return results


def forged_address_ignored(host, public_url, client_header, address):
    """The core allows 60 metadata reads a minute for each address. A trusted forged header would escape it."""
    for number in range(75):
        forged = f"203.0.113.{number + 1}"
        headers = {"X-Forwarded-For": forged, **({client_header: forged} if client_header else {})}
        answer = host.fetch("GET", public_url + METADATA_PATH, headers, address == "funnel")
        if answer and answer[0] == 429:
            return True
    return False


def test_public(host, public_url, client_header, address):
    """Retry while a new address settles. A route that answers when it must not fails at once."""
    deadline = host.monotonic() + SETTLE_S
    while True:
        results = public_checks(host, public_url, client_header, address)
        failed = [name for name, ok, _ in results if not ok]
        if not failed:
            break
        if any(leaked for _, _, leaked in results) or host.monotonic() >= deadline:
            raise operational_error("agents_public_check_failed",
                                    "The public address failed the check: " + failed[0] + ".", "test",
                                    "Check the address, its proxy rules and certificate, then retry.")
        host.sleep(SETTLE_INTERVAL_S)
    if not forged_address_ignored(host, public_url, client_header, address):
        raise operational_error("agents_public_check_failed", "A forged client address changed the rate limit.",
                                "test", "The proxy must replace the client address header, never append to it.")
    return [name for name, _, _ in results] + ["forged_client_address_ignored"]
