"""Terminal questions and the styled form, standard library only (docs/trd/guided-start.md#terminal-behavior)."""

from __future__ import annotations

import contextlib
import os
import re
import select
import signal
import sys
import termios
import textwrap
import threading
import time
import tty
import unicodedata

WIDTH = 60
# How long the bytes of an escape sequence may lag behind its first byte. A lone Esc is silent for longer.
ESCAPE_WAIT_S = 0.1
SIGNAL_LOOK_S = 0.5
STOP_SIGNALS = (signal.SIGTERM, signal.SIGHUP)
HOME_COMMAND = re.compile(r"\baira [a-z]+(?: (?:prepare|remove|status|--[a-z]+|gateway))*? --home "
                          r"""(?:'[^']*'|"[^"]*"|[^\s'"])+|"""
                          r"\baira [a-z-]+(?: [a-z-]+)?(?: --(?!home\b)[a-z-]+)+(?! --home)\b")


class Stopped(BaseException):
    """A signal or a closed terminal ends the run. Like KeyboardInterrupt, no `except Exception` catches it."""


def wrap(text: str, indent: str = "", width: int = WIDTH) -> list[str]:
    """Lines of at most `width` columns. A path, address, command word or command with options is never broken."""
    held = HOME_COMMAND.sub(lambda found: found[0].replace(" ", "\0"), text)
    lines = textwrap.wrap(held, width, initial_indent=indent, subsequent_indent=indent,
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


def _put(text: str) -> None:
    try:
        sys.stdout.write(text)
        sys.stdout.flush()
    except OSError as error:
        _lost(error)


# The styled form

CYAN, GREEN, RED, YELLOW, BOLD, DIM = "36", "32", "31", "33", "1", "2"
RAIL = "\x1b[2m│\x1b[0m"
DONE, CURRENT, WAITING, FAILED, NOTICE = "✓", "◆", "○", "✖", "▲"
FRAMES = "◐◓◑◒"
ESCAPES = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
BANNER = ("▄▀█ █ █▀█ ▄▀█", "█▀█ █ █▀▄ █▀█")


class _Screen:
    """What the styled form has drawn: the rows so far, and the one line that moves."""

    def __init__(self):
        self.plain = False
        self.rows = 0
        self.lock = threading.RLock()
        self.spinning = None


_screen = _Screen()


def force_plain(plain: bool) -> None:
    """JSON and unattended output are never styled, also on a terminal."""
    _screen.plain = plain


def styled() -> bool:
    """Whether this terminal gets the styled form. Any doubt gives the plain one."""
    if _screen.plain or os.environ.get("NO_COLOR") or os.environ.get("AIRA_PLAIN"):
        return False
    if os.environ.get("TERM", "dumb") in ("dumb", "linux"):
        return False
    # Python itself sets LC_CTYPE to C.UTF-8 when no locale is set, which says nothing about the terminal.
    names = [os.environ.get(name, "") for name in ("LC_ALL", "LC_CTYPE", "LANG")]
    locale = next((name for name in (names[0], "" if names[1] == "C.UTF-8" else names[1], names[2]) if name), "")
    if not re.search(r"utf-?8", locale, re.I) or "utf" not in (getattr(sys.stdout, "encoding", None) or "").lower():
        return False
    try:
        return sys.stdin.isatty() and sys.stdout.isatty() and sys.stderr.isatty() and _size().columns >= WIDTH
    except (AttributeError, OSError, ValueError):
        return False


def _size():
    return os.get_terminal_size(sys.stdout.fileno())


def paint(code: str, text: str) -> str:
    return f"\x1b[{code}m{text}\x1b[0m"


def _inner() -> int:
    """The columns that prose may use beside the rail."""
    return min(_size().columns, 80) - 3


def write(text: str) -> None:
    if not styled():
        _put(text)
        return
    with _screen.lock:
        columns = _size().columns
        for line in text.split("\n")[:-1]:
            _screen.rows += max(1, -(-_cells(ESCAPES.sub("", line)) // columns))
        _put(("\r\x1b[2K" if _screen.spinning else "") + text)


def _cells(text: str) -> int:
    """The columns that a terminal gives a text."""
    return sum(0 if unicodedata.combining(char) else 2 if unicodedata.east_asian_width(char) in "WF" else 1
               for char in text)


def _place() -> tuple[int, int]:
    return _screen.rows, _size().columns


def _erase(place) -> bool:
    """Take back everything since `place`. Not when it has left the screen or its lines were wrapped anew."""
    rows, size = _screen.rows - place[0], _size()
    if size.columns != place[1] or rows >= size.lines:
        return False
    if rows:
        _put(f"\r\x1b[{rows}A\x1b[J")
    _screen.rows = place[0]
    return True


def say(text: str = "", indent: str = "") -> None:
    if styled():
        write("".join(RAIL + ("  " + line if line else "") + "\n" for line in wrap(text, indent, _inner())))
    else:
        write("\n".join(wrap(text, indent)) + "\n")


def copy(line: str) -> None:
    """An address or a command that is copied as a whole: never broken, and without the rail beside it."""
    write((line.strip() if styled() else line) + "\n")


def mark(sign: str, text: str, note: str = "") -> None:
    """One line with a sign of its own on the rail."""
    color = {DONE: GREEN, CURRENT: CYAN, FAILED: RED, NOTICE: YELLOW}.get(sign, DIM)
    first, *rest = wrap(text, "", _inner())
    write(f"{paint(color, sign)}  {paint(BOLD, first) if sign == CURRENT else first}"
          + (paint(DIM, f"  {note}") if note else "") + "\n" + "".join(f"{RAIL}  {line}\n" for line in rest))


def banner(text: str) -> None:
    if styled():
        write(f"\n{paint(CYAN, BANNER[0])}\n{paint(CYAN, BANNER[1])}   {text}\n\n")


def open_step(titles: list[str], done: list[str], title: str):
    """Head one step. Returns what `close_step` needs to fold it into one line."""
    number = titles.index(title) + 1
    if not styled():
        say()
        say(f"Step {number} of {len(titles)}: {title}")
        return None
    place = _place()
    trail = " ".join(CURRENT if name == title else DONE if name in done else WAITING for name in titles)
    mark(CURRENT, title, f"step {number} of {len(titles)}  {trail}")
    return place


def close_step(place, title: str, note: str) -> None:
    if styled():
        if place:
            _erase(place)
        mark(DONE, title, note)
        say()


def show_plan(rows: list[tuple[str, str]], notes: tuple = (), title: str = "Plan") -> None:
    """The framed summary of what a change will do. Values stay whole, so the frame has no right side."""
    say()
    if not styled():
        say(title)
        for label, value in rows:
            if label == "Directory":
                say("Directory:", "  ")
                say(value, "    ")
            else:
                say(f"{label}: {value}", "  ")
        for note in notes:
            say(note)
        return
    inner, column = _inner(), max(len(label) for label, _ in rows) + 2
    write(f"{RAIL}  {paint(DIM, '╭')} {paint(BOLD, title)} {paint(DIM, '─' * (inner - len(title) - 4))}\n")
    for label, value in rows:
        for index, line in enumerate(wrap(value, "", inner - column - 2)):
            write(f"{RAIL}  {paint(DIM, '│')} {paint(DIM, ('' if index else label).ljust(column))}{line}\n")
    write(f"{RAIL}  {paint(DIM, '╰' + '─' * (inner - 2))}\n")
    for note in notes:
        say(note)


def waiting(text: str):
    """The line of a wait: it moves in the styled form and leaves nothing behind."""
    if not styled():
        say(text)
    return task(text)


def _spin(stop: threading.Event) -> None:
    for index in range(1 << 30):
        with _screen.lock:
            if stop.is_set() or not _screen.spinning:
                return
            took = int(time.monotonic() - _screen.spinning[1])
            try:
                label = _screen.spinning[0][:max(10, _size().columns - 12)]
                sys.stdout.write(f"\r\x1b[2K{paint(CYAN, FRAMES[index % len(FRAMES)])}  {label}"
                                 + (paint(DIM, f"  {took} s") if took >= 3 else ""))
                sys.stdout.flush()
            except (OSError, ValueError):
                return  # The terminal is gone. The run finds out at its next own line.
        if stop.wait(0.12):
            return


class Task:
    failed = False


@contextlib.contextmanager
def task(text: str, done: str = ""):
    """A moving line for work that takes long, with a clear end line. Without `done` it leaves nothing behind."""
    result = Task()
    if not styled():
        yield result
        return
    began, stop = time.monotonic(), threading.Event()
    _screen.spinning = [text, began]
    thread = threading.Thread(target=_spin, args=(stop,), daemon=True)
    thread.start()
    try:
        yield result
    except BaseException:
        result.failed = True
        raise
    finally:
        with _screen.lock:
            label, _screen.spinning = _screen.spinning[0], None
            stop.set()
        thread.join()
        took = int(time.monotonic() - began)
        # A terminal that is gone must not hide how the work itself ended.
        with contextlib.suppress(Stopped):
            _put("\r\x1b[2K")
            if done and result.failed:
                mark(NOTICE, f"Not finished: {label}")
            elif done:
                mark(DONE, done, f"{took} s" if took >= 3 else "")


def progressed(message: str) -> bool:
    """Whether the styled form has shown this progress message. A terminal that is gone does not end the work."""
    if not styled():
        return False
    if _screen.spinning:
        _screen.spinning[0] = message
    else:
        with contextlib.suppress(Stopped):
            mark(WAITING, message)
    return True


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
    # A signal that lands right before the wait is seen only after it, so an endless wait goes in short slices.
    while not select.select([fd], [], [], SIGNAL_LOOK_S if timeout is None else timeout)[0]:
        if timeout is not None:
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


def _draw(choices, selected: int, fancy: bool) -> None:
    for index, label in enumerate(choices):
        if fancy:
            line = f"{RAIL}  " + (paint(CYAN, "●") + " " + paint(BOLD, label) if index == selected
                                 else paint(DIM, "○ " + label))
        else:
            line = ("> " if index == selected else "  ") + label
        _put("\r\x1b[2K" + line + "\n")
    if fancy:
        _screen.rows += len(choices)


def choose(question: str, choices: list[str], *, back: bool = False, pause: str = "pauses") -> int | None:
    """Ask one question. The first choice is highlighted and the highlight never wraps around. None means Esc."""
    fd = sys.stdin.fileno()
    selected, fancy = 0, styled()
    with keys_mode(fd):
        say()
        place = _place() if fancy else None
        if fancy:
            write("".join(f"{RAIL}  {paint(BOLD, line)}\n" for line in wrap(question, "", _inner())))
        else:
            say(question)
        _draw(choices, selected, fancy)
        hint = f"Up/Down move, Enter chooses, Esc {'goes back' if back else pause}."
        if fancy:
            write(f"{RAIL}  {paint(DIM, hint)}\n")
        else:
            say(hint)
        while True:
            key = read_key(fd)
            if key in ("enter", "esc"):
                answer = selected if key == "enter" else None
                if fancy and styled() and _erase(place):
                    said = choices[selected] if key == "enter" else \
                        "Go Back" if back else "Pause" if pause == "pauses" else "Cancel"
                    say(question)
                    write(f"{RAIL}  {paint(CYAN, '›')} {said}\n")
                return answer
            moved = max(0, min(len(choices) - 1, selected + {"up": -1, "down": 1}.get(key, 0)))
            if moved != selected:
                selected = moved
                # Over the choices and the hint, which stays.
                _put(f"\x1b[{len(choices) + 1}A")
                if fancy:
                    _screen.rows -= len(choices)
                _draw(choices, selected, fancy)
                _put("\x1b[1B\r")


@contextlib.contextmanager
def stop_as_interrupt():
    """For a question of a single command: a signal restores the terminal and then ends it as Ctrl+C does."""
    try:
        with stop_signals():
            yield
    except Stopped:
        release_lost_terminal()
        raise KeyboardInterrupt from None


def confirm(question: str, verb: str) -> bool:
    """The styled question before a change of a single command. The safe choice is first."""
    with stop_as_interrupt():
        return choose(question, ["Change Nothing", verb], pause="changes nothing") == 1
