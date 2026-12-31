"""Owner sign-in: the dashboard address, the SSH tunnel and a sign-in link (docs/trd/deployment.md#owner-sign-in)."""

from __future__ import annotations

import getpass
import ipaddress
import json
import os
import re
import secrets
import socket
from pathlib import Path
from urllib.parse import urlsplit

from . import compose, install
from .result import CommandError, conflict_error, operational_error

# What the dashboard accepts from a sign-in link (site/src/lib/sign-in.ts).
LINK_TOKEN = re.compile(r"[A-Za-z0-9_-]{8,128}")


def token_usable(path: Path, standalone: bool) -> bool:
    try:
        token = install.read_owner_token(path, standalone=standalone)
    except CommandError:
        return False
    return bool(LINK_TOKEN.fullmatch(token))


def new_owner_token(path: Path) -> str:
    """Write a new 64-hex owner token to `path` (0600, temp file then rename) and return it."""
    token = secrets.token_hex(32)
    install.atomic_write_text(path, token + "\n", mode=0o600)
    return token


def _refuse_pending_settings(home: Path) -> None:
    """A pending host settings edit is signed with the legacy token; a new token would strand it."""
    state = home / ".dashboard-settings" / "state.json"
    if not state.exists():
        return
    try:
        phase = json.loads(state.read_text(encoding="utf-8")).get("phase")
    except (OSError, ValueError, AttributeError):
        phase = None
    if phase != "restored":
        raise conflict_error("settings_pending", "A dashboard settings change is not finished yet.", stage="login",
                             recovery="Apply or discard it on the dashboard, then run aira login --new.")


def replace_owner_token(home: Path, manifest, path: Path, dashboard: dict, standalone: bool) -> str:
    """Write a new owner token and prove it. The caller holds the deploy lock."""
    try:
        # Before anything changes: a copy would restart the original's core and send it the new token.
        project = install._project(home, manifest)
        install.prove_home(home, manifest, project)
    except compose.RunError as exc:
        raise operational_error("docker_unreachable", "Docker state could not be verified.", "login",
                                "Run aira doctor, then aira login --new again.") from exc
    if standalone:
        old = path.read_text(encoding="utf-8") if path.is_file() and not path.is_symlink() else None
        token = new_owner_token(path)
        # The standalone core reads its owner token at start-up.
        try:
            code, _, _ = compose.compose_run(home, project, ["restart", "aira"],
                                             timeout_s=compose.COMPOSE_START_TIMEOUT_S)
        except compose.RunError:
            code = -1
        # A timed-out restart may still have started AIRA with the new token: prove it before rolling back.
        if code != 0 and not compose.probe_owner_standalone(dashboard["port"], token)[0]:
            if old is not None:
                install.atomic_write_text(path, old, mode=0o600)
            raise operational_error("owner_auth_failed", "AIRA could not restart, so the old owner token stays.",
                                    "login", "Run aira doctor, then aira login --new again.")
        ok = compose.probe_owner_standalone(dashboard["port"], token)[0]
    else:
        _refuse_pending_settings(home)
        token = new_owner_token(path)
        # The legacy owner service reads the file on every check, so the new token works at once.
        ok = compose.probe_owner_legacy(dashboard["url"].rsplit("/overview", 1)[0], token)
    if not ok:
        raise operational_error("owner_auth_failed",
                                "The new owner token is saved but the dashboard did not accept it.",
                                "login", f"Run aira doctor. The token is in {path}.")
    return token


def _is_loopback(host: str) -> bool:
    bare = host.strip("[]")
    if bare == "localhost":
        return True
    try:
        return ipaddress.ip_address(bare).is_loopback
    except ValueError:
        return False


def tunnel_command(site_url: str, ssh_connection: str | None, user: str) -> str | None:
    """The laptop-side tunnel for a loopback site seen over SSH, forwarding the same port on both ends."""
    parts = urlsplit(site_url)
    if not parts.hostname or not _is_loopback(parts.hostname) or not ssh_connection:
        return None
    fields = ssh_connection.split()
    if len(fields) != 4 or not fields[3].isdigit():
        return None
    server, server_port = fields[2], fields[3]
    try:
        ipaddress.ip_address(server)
    except ValueError:
        return None
    port = parts.port
    target = f"[{parts.hostname}]" if ":" in parts.hostname else parts.hostname
    via = "" if server_port == "22" else f" -p {server_port}"
    return f"ssh -N -o ExitOnForwardFailure=yes -L {port}:{target}:{port}{via} {user}@{server}"


def sign_in_url(site_url: str) -> str:
    """The site's /app/ path. Every dashboard entry serves it, and it keeps a fragment across its redirect."""
    parts = urlsplit(site_url)
    return f"{parts.scheme}://{parts.netloc}/app/"


def sign_in_lines(site_url: str, token: str, token_file: Path, *, ssh_connection: str | None, user: str,
                  host_name: str, new: bool) -> list[str]:
    """What `aira login` prints, in order. The token appears only in the link's fragment."""
    tunnel = tunnel_command(site_url, ssh_connection, user)
    port = urlsplit(site_url).port
    app = sign_in_url(site_url)
    lines = [f"AIRA dashboard on {host_name}", ""]
    if new:
        lines += ["A new owner token is ready. Every signed-in browser must sign in again.", ""]
    step = 1
    if tunnel:
        lines += [f"{step}. On your computer, run this and leave it open:", f"   {tunnel}",
                  f"   If port {port} is busy on your computer, change the first {port} here and in the link.",
                  "   If that address does not work from your computer, use the host name you normally ssh to.", ""]
        step += 1
    lines += [f"{step}. Open this link in your browser to sign in:", f"   {app}#token={token}", ""]
    lines += [
        "The link holds your owner token. Do not share it.",
        f"After you sign in, {app} opens the dashboard.",
        f"Token file: {token_file}",
        "New token: aira login --new",
    ]
    return lines


def owner_link(home: Path, manifest, report: dict, new: bool = False) -> tuple[list[str], Path]:
    """The lines of `aira login` for this session, and the token file. The caller has an interactive owner TTY and a
    dashboard."""
    dashboard = report["dashboard"]
    standalone = report.get("mode") == "standalone"
    path = home / "data" / "standalone" / "owner.token" if standalone else install.legacy_token_file()
    if new:
        with install.DeployLock(home):
            token = replace_owner_token(home, manifest, path, dashboard, standalone)
    else:
        token = install.read_owner_token(path, standalone=standalone)
        if not LINK_TOKEN.fullmatch(token):
            raise operational_error("owner_auth_failed", "The owner token has characters a sign-in link cannot carry.",
                                    "login", "Run aira login --new to make a new one.")
    lines = sign_in_lines(dashboard["url"], token, path, ssh_connection=os.environ.get("SSH_CONNECTION"),
                          user=getpass.getuser(), host_name=socket.gethostname(), new=new)
    return lines, path
