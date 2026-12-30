"""Pure rules of the public installation path check: allowlisted output, guide commands and expected results.

tests/install/public_path.py runs them; tests/cli/test_public_path.py covers them. No Docker, no network.
"""

from __future__ import annotations

import re
import shlex

SHELL_FENCES = ("", "sh", "bash", "zsh", "shell", "console")
TAG_RE = re.compile(r"^v(\d+)\.(\d+)\.(\d+)$")
MARK_RE = re.compile(r"\*\*Not in (v\d+\.\d+\.\d+):\*\*((?:(?:\s|,|\band\b)*`[a-z][a-z-]*`)+)\.")
# Every value that may enter the report or the log. Anything else is written as "other".
SAFE_RE = re.compile("|".join((
    r"sha256:[0-9a-f]{64}", r"[0-9a-f]{12}|[0-9a-f]{40}|[0-9a-f]{64}", r"v\d+\.\d+(\.\d+)?|\d+\.\d+\.\d+",
    r"-?\d{1,6}", r"\d+\.\d+|x86_64|aarch64",
    r"[a-z][a-z_-]{0,39}", r"[A-Z][A-Za-z]{1,30}(Error|Exit|Expired|Exception)",
    r"linux/(amd64|arm64)",
    r"aira-[0-9a-f]{16}([-_][a-z0-9_-]{1,40})?", r"aira-public-path-(bad|next)[-:][0-9a-f]{12}",
    r"aira-standalone-[0-9a-f]{12}:(prev|next)-[0-9a-f]{12}",
    r"ghcr\.io/tolonglabs/aira(:(v\d+\.\d+\.\d+|stable)|@sha256:[0-9a-f]{64})")))


def safe(value) -> str:
    if value is None or isinstance(value, bool):
        return str(value).lower()
    if isinstance(value, (list, tuple, set)):
        return "[" + ",".join(safe(item) for item in value) + "]"
    text = str(value)
    return text if SAFE_RE.fullmatch(text) else "other"


def note(code: str, **values) -> str:
    """One observation: a fixed code from this file and allowlisted values."""
    return " ".join([code, *(f"{key}={safe(value)}" for key, value in values.items())])


class Stop(Exception):
    def __init__(self, code: str, **values):
        self.observed = note(code, **values)
        super().__init__(self.observed)


class Fail(Stop):
    pass


class Blocked(Stop):
    pass


def code_snippets(text: str) -> list[str]:
    """Command lines of the shell blocks, then the inline code spans."""
    lines, prose, fence, pending = [], [], None, ""
    for line in text.splitlines():
        if line.lstrip().startswith("```"):
            fence = line.strip()[3:].strip() if fence is None else None
        elif fence is None:
            prose.append(line)
        elif fence in SHELL_FENCES:
            pending += line.strip()
            if pending.endswith("\\"):
                pending = pending[:-1] + " "
            else:
                lines.append(pending)
                pending = ""
    if fence is not None:
        raise Fail("unclosed_code_fence")
    # A code span may wrap over two prose lines.
    return lines + [" ".join(span.split()) for span in re.findall(r"`([^`]+)`", "\n".join(prose))]


def shell_commands(text: str) -> list[list[str]]:
    commands = []
    for snippet in code_snippets(text):
        lexer = shlex.shlex(snippet, posix=True, punctuation_chars=";&|")
        lexer.whitespace_split = True
        try:
            words = list(lexer)
        except ValueError:
            raise Fail("unreadable_command") from None
        current: list[str] = []
        for word in [*words, ";"]:
            if word and not word.strip(";&|"):
                if current:
                    commands.append(current)
                current = []
            elif current or not (word in ("$", "sudo") or re.match(r"[A-Z_]+=", word)):
                current.append(word)
    return commands


def guide_commands(text: str) -> list[list[str]]:
    """Arguments of every `aira` command. A bare path mention has none and is not a command."""
    found = [argv[1:] for argv in shell_commands(text)
             if argv[0] in ("aira", "./aira") or argv[0].endswith("/bin/aira")]
    return [argv for index, argv in enumerate(found) if argv and argv not in found[:index]]


def clone_branches(text: str) -> list[str | None]:
    """The branch of every documented clone of this repository."""
    return [argv[argv.index("--branch") + 1] if "--branch" in argv[:-1] else None for argv in shell_commands(text)
            if argv[:2] == ["git", "clone"] and any("tolonglabs/aira" in word.lower() for word in argv)]


def quick_start(readme: str) -> str:
    match = re.search(r"^### Quick Setup$(.*?)^### Try The Simulator", readme, re.M | re.S)
    if not match:
        raise Fail("no_quick_start")
    return match.group(1)


def unreleased(text: str, release: str) -> set[str]:
    """Commands named in a `**Not in <release>:** ...` sentence."""
    return {name for tag, names in MARK_RE.findall(text) if tag == release
            for name in re.findall(r"`([a-z-]+)`", names)}


def subcommand(argv: list[str]) -> str | None:
    """The word the parser takes as the command: the first that is neither a flag nor the value of --home."""
    words = iter(argv)
    for word in words:
        if word == "--home":
            next(words, None)
        elif not word.startswith("-"):
            return word
    return None


def check_guide(commands: list[list[str]], marked: set[str], judge) -> None:
    """Every command parses in the release, except the marked ones, which must not."""
    refused, stale = [], []
    for argv, accepted in zip(commands, judge(commands), strict=True):
        name = subcommand(argv)
        if name in marked and accepted:
            stale.append(name)
        elif name not in marked and not accepted:
            refused.append(name or "options")
    if refused or stale:
        raise Fail("guide_differs_from_release", refused=refused, marked_but_released=stale)


def install_block(text: str, heading: str) -> list[str]:
    """The lines of the first code block a reader sees under the heading; empty unless it is a shell block."""
    lines, found, fence = [], False, None
    for line in re.sub(r"<!--.*?-->", "", text, flags=re.S).splitlines():
        if line.lstrip().startswith(("```", "~~~")):
            if fence is not None and found:
                return lines
            fence = line.strip()[3:].strip() if fence is None else None
            if found and fence not in SHELL_FENCES:
                return []
        elif fence is None and line.startswith("#"):
            if found:
                return []
            found = line == heading
        elif found and fence is not None and line.strip():
            lines.append(line.strip())
    return []


def check_documents(guide: str, readme: str, release: str, url: str, judge) -> tuple[int, set[str]]:
    """What a new user would copy. Returns the number of commands judged and the guide's exempt names."""
    fresh = [f"git clone --branch {release} {url}", "cd AIRA", "./aira setup"]
    wrong = [name for name, text, heading in (("guide", guide, "## Install and Open the Dashboard"),
                                              ("readme", readme, "### Quick Setup"))
             if install_block(text, heading) != fresh]
    if wrong:
        raise Fail("fresh_install_block_differs", documents=wrong, release=release)
    quick = quick_start(readme)
    branches = clone_branches(guide) + clone_branches(quick)
    if any(branch != release for branch in clone_branches(quick)) \
            or any(branch not in (release, "vX.Y.Z") for branch in branches):
        raise Fail("documented_clone_is_not_the_release", branches=branches, release=release)
    marked = unreleased(guide, release)
    in_guide, in_quick = guide_commands(guide), guide_commands(quick)
    if not in_guide or not in_quick:
        raise Fail("no_documented_commands")
    check_guide(in_quick, set(), judge)  # The quick start has no exemption.
    check_guide(in_guide, marked, judge)
    return len(in_guide) + len(in_quick), marked


def expect(command: str, code: int, envelope: dict, *, exit: int = 0, error: str | None = None,
           cause: str | None = None, stage: str | None = None, service: str | None = None,
           installation: str | None = None) -> None:
    """Assert one launcher result: exit, outcome, error code, recorded rollback cause and service state."""
    failure = envelope.get("error") or {}
    recorded = re.match(r"Update failed \(([a-z_]+)\);", str(failure.get("message", "")))
    got = {"exit": code, "outcome": envelope.get("outcome"), "error": failure.get("code")}
    want = {"exit": exit, "outcome": "error" if error else "ok", "error": error}
    for key, wanted, value in (("cause", cause, recorded and recorded.group(1)), ("stage", stage, failure.get("stage")),
                               ("state", service, (envelope.get("state") or {}).get("service")),
                               ("installation", installation, (envelope.get("state") or {}).get("installation"))):
        if wanted:
            want[key], got[key] = wanted, value
    if got != want:
        blocked = code == 3 or got["error"] in ("image_pull_failed", "persistence_degraded")
        raise (Blocked if blocked else Fail)("unexpected_result", command=command, **got)


def minor_tag(tag: str) -> str:
    match = TAG_RE.fullmatch(tag)
    if not match:
        raise Fail("not_a_release_tag", tag=tag)
    return f"v{match.group(1)}.{match.group(2)}"


def previous_release(tag: str, tags: list[str]) -> str | None:
    def key(value):
        return tuple(int(part) for part in TAG_RE.fullmatch(value).groups())
    older = [t for t in tags if TAG_RE.fullmatch(t) and key(t) < key(tag)]
    return max(older, key=key) if older else None


def compare_digests(tag: str, digests: dict[str, str]) -> str | None:
    """None when <tag>, <major.minor> and stable name one digest; otherwise the failure code."""
    want = digests.get(tag)
    if not want:
        return "no_published_digest"
    if digests.get("stable") != want:
        return "stable_is_stale"
    if digests.get(minor_tag(tag)) != want:
        return "minor_tag_differs"
    return None
