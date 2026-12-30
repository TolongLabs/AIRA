"""TEST ONLY launcher for the scratch CLI. Production code has no test branch.

It resolves the fixture's ``*.fixture.ts.net`` names to the fake connector container, shortens the settle
wait, and kills the process after a named step when asked. Everything else is the CLI as it ships.
"""
import ast
import ipaddress
import os
import re
import signal
import socket
import subprocess
import sys
from pathlib import Path

SUFFIX = ".fixture.ts.net"
# A globally routable documentation-like address, so the CLI does not ask a public resolver. Never dialled.
SENTINEL = "192.175.48.1"


def container_ip(device):
    """The fake connector whose hostname is ``device``."""
    ids = subprocess.run(["docker", "ps", "-q", "--filter", "label=com.docker.compose.service=connector"],
                         capture_output=True, text=True, check=True).stdout.split()
    for ident in ids:
        out = subprocess.run(["docker", "inspect", "-f",
                              "{{.Config.Hostname}} {{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", ident],
                             capture_output=True, text=True, check=False).stdout.split()
        if len(out) == 2 and out[0] == device:
            return str(ipaddress.ip_address(out[1]))
    raise OSError("no fixture connector")


def install_resolver():
    lookup, connect = socket.getaddrinfo, socket.create_connection
    last = {}

    def getaddrinfo(host, port, *args, **kwargs):
        if isinstance(host, str) and host.endswith(SUFFIX):
            last["device"] = host[: -len(SUFFIX)]
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (SENTINEL, port))]
        return lookup(host, port, *args, **kwargs)

    def create_connection(address, *args, **kwargs):
        if address[0] == SENTINEL:
            address = (container_ip(last["device"]), address[1])
        return connect(address, *args, **kwargs)

    socket.getaddrinfo, socket.create_connection = getaddrinfo, create_connection


def die_after(owner, name, before=False):
    original = getattr(owner, name)

    def wrapped(*args, **kwargs):
        if before:
            os.kill(os.getpid(), signal.SIGKILL)
        original(*args, **kwargs)
        os.kill(os.getpid(), signal.SIGKILL)

    setattr(owner, name, wrapped)


def installed_runtime():
    """The bundle that the installed `aira` runs, or None before `aira setup`."""
    shim = Path.home() / ".local/bin/aira"
    if not shim.is_file():
        return None
    return ast.literal_eval(re.search(r"sys\.path\.insert\(0, (.+)\)\n", shim.read_text()).group(1))


def main(scratch, argv):
    sys.dont_write_bytecode = True
    runtime = installed_runtime()
    sys.path.insert(0, runtime or os.path.join(scratch, "deploy"))
    from cli import agents_connector, agents_setup, main as cli_main, standalone_agents

    install_resolver()
    agents_connector.SETTLE_S = 20
    agents_setup.GATEWAY_WAIT_S = 120
    point = os.environ.get("FIXTURE_DIE_AT")
    if point == "attach":
        die_after(standalone_agents, "attach")
    elif point == "connect":
        die_after(agents_connector.Connector, "up")
    elif point == "config":
        die_after(agents_setup, "core_restart")
    elif point == "test":
        die_after(agents_connector, "test_public", before=True)
    return cli_main.main(argv, repo_root=None if runtime else scratch)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2:]))
