"""A single-choice terminal prompt, standard library only (docs/trd/guided-start.md#terminal-behavior)."""

from __future__ import annotations

import contextlib
import os
import re
import select
import signal
import sys
import termios
import textwrap
import tty

WIDTH = 60
# How long the bytes of an escape sequence may lag behind its first byte. A lone Esc is silent for longer.
ESCAPE_WAIT_S = 0.1
STOP_SIGNALS = (signal.SIGTERM, signal.SIGHUP)
HOME_COMMAND = re.compile(r"\baira [a-z]+(?: (?:prepare|remove|status|--[a-z]+|gateway))*? --home "
                          r"""(?:'[^']*'|"[^"]*"|[^\s'"])+""")


class Stopped(BaseException):
    """A signal or a closed terminal ends the run. Like KeyboardInterrupt, no `except Exception` catches it."""


def wrap(text: str, indent: str = "") -> list[str]:
    """Lines of at most 60 columns. A path, address, command word or command with `--home` is never broken."""
    held = HOME_COMMAND.sub(lambda found: found[0].replace(" ", "\0"), text)
    lines = textwrap.wrap(held, WIDTH, initial_indent=indent, subsequent_indent=indent,
                          break_long_words=False, break_on_hyphens=False)
    return [line.replace("\0", " ") for line in lines] or [""]


def release_lost_terminal() -> bool:
    """A terminal that has closed takes no more output: what would go to it goes nowhere, so nothing fails on it.
    True when a stream was lost."""
    lost = False
    for stream in (sys.stdout, sys.stderr):
        poll = select.poll()
        poll.register(stream.fileno(), select.POLLOUT)
        if any(events & (select.POLLHUP | select.POLLERR) for _, events in poll.poll(0)):
            null = os.open(os.devnull, os.O_WRONLY)
            os.dup2(null, stream.fileno())
            os.close(null)
            lost = True
    return lost


def hold_hangup() -> None:
    """For the last lines of a run: a terminal that closes from here on ends nothing."""
    signal.signal(signal.SIGHUP, signal.SIG_IGN)


def final_report(write_report) -> None:
    """Write and flush a run's last lines. A terminal that has closed, or closes now, takes none of them."""
    release_lost_terminal()
    try:
        write_report()
        sys.stdout.flush()
        sys.stderr.flush()
    except OSError:
        if not release_lost_terminal():
            raise


def _lost(error):
    release_lost_terminal()
    raise Stopped() from error


def write(text: str) -> None:
    try:
        sys.stdout.write(text)
        sys.stdout.flush()
    except OSError as error:
        _lost(error)


def say(text: str = "", indent: str = "") -> None:
    write("\n".join(wrap(text, indent)) + "\n")


def _stop(number, frame):
    raise Stopped()


@contextlib.contextmanager
def _handlers(handler):
    saved = [(number, signal.signal(number, handler)) for number in STOP_SIGNALS]
    try:
        yield
    finally:
        for number, previous in saved:
            signal.signal(number, previous)


@contextlib.contextmanager
def stop_signals():
    """SIGTERM and SIGHUP unwind the stack, so every `finally` restores the terminal.

    Ctrl+C raises KeyboardInterrupt also when the caller handed this process an ignored SIGINT.
    """
    interrupt = signal.signal(signal.SIGINT, signal.default_int_handler)
    try:
        with _handlers(_stop):
            yield
    finally:
        signal.signal(signal.SIGINT, interrupt)


def default_signals():
    """The signal behavior of any other command, for the time another command's action runs."""
    return _handlers(signal.SIG_DFL)


@contextlib.contextmanager
def keys_mode(fd: int):
    """Single keys without echo. Ctrl+C stays a signal. Keys typed earlier are discarded and answer nothing."""
    try:
        saved = termios.tcgetattr(fd)
    except termios.error as error:
        _lost(error)
    try:
        try:
            tty.setcbreak(fd, termios.TCSAFLUSH)
            # A suspended process would come back without this mode, and SIGQUIT would end it without restoring it, so
            # Ctrl+Z and Ctrl+\\ are keys like any other here.
            mode = termios.tcgetattr(fd)
            mode[6][termios.VSUSP] = mode[6][termios.VQUIT] = b"\x00"
            termios.tcsetattr(fd, termios.TCSADRAIN, mode)
        except termios.error as error:
            _lost(error)
        yield
    finally:
        # A terminal that has hung up has no mode left to restore.
        with contextlib.suppress(termios.error):
            termios.tcsetattr(fd, termios.TCSADRAIN, saved)


def _byte(fd: int, timeout: float | None) -> bytes | None:
    if not select.select([fd], [], [], timeout)[0]:
        return None
    try:
        value = os.read(fd, 1)
    except OSError as error:
        _lost(error)
    if not value:
        raise Stopped()
    return value


def read_key(fd: int, timeout: float | None = None) -> str | None:
    """`up`, `down`, `enter`, `esc` or `other`; None when no key came in time."""
    first = _byte(fd, timeout)
    if first is None:
        return None
    if first in (b"\r", b"\n"):
        return "enter"
    if first == b"\x03":
        raise KeyboardInterrupt
    if first != b"\x1b":
        return "other"
    second = _byte(fd, ESCAPE_WAIT_S)
    if second is None or second == b"\x1b":
        return "esc"
    if second not in (b"[", b"O"):
        return "other"
    sequence = b""
    while (value := _byte(fd, ESCAPE_WAIT_S)) is not None:
        sequence += value
        if 0x40 <= value[0] <= 0x7E:
            break
    return {b"A": "up", b"B": "down"}.get(sequence, "other")


def _draw(choices, selected: int) -> None:
    color = "" if os.environ.get("NO_COLOR") else "\x1b[36m"
    for index, label in enumerate(choices):
        line = ("> " if index == selected else "  ") + label
        if color and index == selected:
            line = color + line + "\x1b[0m"
        write("\r\x1b[2K" + line + "\n")


def choose(question: str, choices: list[str], *, back: bool = False) -> int | None:
    """Ask one question. The first choice is highlighted and the highlight never wraps around. None means Esc."""
    fd = sys.stdin.fileno()
    selected = 0
    with keys_mode(fd):
        say()
        say(question)
        _draw(choices, selected)
        say(f"Up/Down move, Enter chooses, Esc {'goes back' if back else 'pauses'}.")
        while True:
            key = read_key(fd)
            if key == "enter":
                return selected
            if key == "esc":
                return None
            moved = max(0, min(len(choices) - 1, selected + {"up": -1, "down": 1}.get(key, 0)))
            if moved != selected:
                selected = moved
                # Over the choices and the hint, which stays.
                write(f"\x1b[{len(choices) + 1}A")
                _draw(choices, selected)
                write("\x1b[1B\r")
