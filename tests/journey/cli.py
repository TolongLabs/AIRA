"""The journey's two Python entries (docs/trd/guided-start.md#synthetic-journey).

`pty ARGV...` runs `child ARGV...` on a new pseudo-terminal of 60 columns, relays it over its own pipes, and reports on
stderr whether the terminal mode came back. `child ARGV...` is `aira` from this checkout with the simulated parts in
place: the bundle download, the package install, the candidate image and, on request, the clock.
"""
import fcntl
import ipaddress
import json
import os
import select
import shutil
import signal
import struct
import subprocess
import sys
import termios
import time
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]


def pty(argv):
    master, slave = os.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 60, 0, 0))
    before = termios.tcgetattr(slave)
    child = subprocess.Popen([sys.executable, __file__, "child", *argv], stdin=slave, stdout=slave, stderr=slave,
                             cwd=str(REPO), start_new_session=True)
    signal.signal(signal.SIGTERM, lambda *_: (child.kill(), sys.exit(143)))
    inputs = [0, master]
    while True:
        ready = select.select(inputs, [], [], 0.05)[0]
        if 0 in ready:
            keys = os.read(0, 1024)
            if keys:
                os.write(master, keys)
            else:
                inputs.remove(0)
        if master in ready:
            os.write(1, os.read(master, 4096))
        elif child.poll() is not None:
            break
    restored = termios.tcgetattr(slave) == before
    sys.stderr.write(json.dumps({"exit": child.returncode, "restored": restored}) + "\n")
    return child.returncode


def guard():
    """Refuse and record what would leave the host: a socket beyond loopback, a pull, a browser."""
    log = Path(os.environ["AIRA_JOURNEY_VIOLATIONS"])

    def refuse(what):
        with open(log, "a") as handle:
            handle.write(what + "\n")
        raise RuntimeError("journey: an outside request was refused")

    def hook(event, args):
        if event == "socket.connect" and isinstance(args[1], tuple):
            if not ipaddress.ip_address(args[1][0]).is_loopback:
                refuse("connect")
        elif event == "socket.getaddrinfo" and args[0] not in (None, "127.0.0.1", "::1", "localhost"):
            refuse("lookup")
        elif event == "subprocess.Popen":
            words = [str(word) for word in args[1]]
            if words[1:2] == ["pull"] or words[0].endswith("xdg-open"):
                refuse(" ".join(words[:2]))

    sys.addaudithook(hook)


def child(argv):
    if os.isatty(0):
        fcntl.ioctl(0, termios.TIOCSCTTY, 0)
    sys.path.insert(0, str(REPO))
    from deploy.cli import compose, main, start, whatsapp

    fixture = Path(os.environ["AIRA_BRIDGE_FIXTURE"])
    fake = (REPO / "tests" / "journey" / "fake-baileys.mjs").read_text()

    def download(url):
        return (fixture / url.rsplit("/", 1)[1]).read_bytes()

    def install_packages(manifest, staging):
        shutil.copytree(fixture / "node_modules", staging / "node_modules", symlinks=True)
        library = staging / "node_modules" / "@whiskeysockets" / "baileys"
        shutil.rmtree(library)
        library.mkdir()
        (library / "package.json").write_text('{"type":"module","exports":"./index.mjs"}\n')
        (library / "index.mjs").write_text(fake)

    whatsapp.download = download
    whatsapp._install_packages = install_packages
    image = os.environ.get("AIRA_JOURNEY_IMAGE")
    if image:
        # The candidate stands for the stable release. A new installation takes it as `--image` would, without a pull.
        compose.default_image_ref = lambda: image
    clock_file = os.environ.get("AIRA_JOURNEY_CLOCK")
    real = start.run_start

    def run_start(args, op, open_dashboard):
        if image and not (Path(args.home) / "compose.yml").exists():
            args.image = image

        def clock():
            ahead = Path(clock_file).read_text() if clock_file and os.path.exists(clock_file) else ""
            return time.monotonic() + float(ahead or 0)

        return real(args, op, open_dashboard, clock=clock)

    start.run_start = run_start
    guard()
    return main.main(argv, repo_root=str(REPO))


if __name__ == "__main__":
    sys.exit({"pty": pty, "child": child}[sys.argv[1]](sys.argv[2:]))
