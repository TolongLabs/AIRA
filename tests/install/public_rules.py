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


def read_markdown(text: str, strict: str | None = None) -> list[tuple[tuple[str, ...], str | None, list[str]]]:
    """The one reader of both documents: (headings above, fence language or None for prose, lines).

    Fenced lines stay verbatim; comments are dropped only outside fences. A code block that it cannot read fails,
    and so does an indented one under the `strict` heading. Elsewhere indented lines are read as commands.
    """
    parts, headings, comment, fence = [], [], False, None
    for line in text.splitlines():
        if fence:
            marker, indent, block = fence
            end = line.strip()
            if end.startswith(marker) and not end.strip(marker[0]):
                fence = None
            else:
                block.append(line if line[:indent].strip() else line[indent:])
            continue
        shown = ""
        while line:
            before, found, line = line.partition("-->" if comment else "<!--")
            shown += "" if comment else before
            if found and not comment and shown.count("`") % 2:
                raise Fail("unreadable_code_span")  # A reader sees a comment mark quoted as code.
            comment = comment != bool(found)
        quote = re.match(r" {0,3}(?:> ?)+", shown)
        rest = shown[quote.end():] if quote else shown
        indented = bool(rest.strip()) and rest.startswith(("    ", "\t"))
        opener = re.match(r"( {0,3})(`{3,}|~{3,})([^`]*)$", rest)
        if re.search(r"<(pre|code)\b", rest, re.I) or (quote and (indented or opener)) \
                or (indented and (strict in headings or rest.lstrip().startswith(("```", "~~~")))):
            raise Fail("unreadable_code_block")
        if opener:
            block = []
            parts.append((tuple(headings), opener.group(3).strip(), block))
            fence = (opener.group(2), len(opener.group(1)), block)
            continue
        if title := re.match(r"(#{1,6}) ", rest):
            level = len(title.group(1))
            headings = [h for h in headings if len(h) - len(h.lstrip("#")) < level] + [rest.rstrip()]
        parts.append((tuple(headings), "" if indented else None, [rest.strip() if indented else shown]))
    if fence or comment:
        raise Fail("unclosed_code_fence")
    return parts


def prose(parts) -> str:
    return "\n".join(lines[0] for _, language, lines in parts if language is None)


def shell_commands(text: str, strict: str | None = None) -> list[list[str]]:
    """Every command of every code block, whatever its language, and of every inline code span."""
    parts, snippets = read_markdown(text, strict), []
    for _, language, lines in parts:
        if language is not None:
            snippets += "\n".join(lines).replace("\\\n", " ").splitlines()
    # A code span may wrap over two lines of its paragraph. A stray backtick would shift every later pair.
    for paragraph in re.split(r"\n[ \t]*\n", prose(parts)):
        if paragraph.count("`") % 2:
            raise Fail("unreadable_code_span")
        snippets += [" ".join(span.split()) for span in re.findall(r"`([^`]+)`", paragraph)]
    commands = []
    for snippet in snippets:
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
            else:
                current.append(word)
    return commands


def guide_commands(text: str, strict: str | None = None) -> list[list[str]]:
    """The arguments after any path whose base name is `aira`. A bare path mention has none."""
    found = []
    for words in shell_commands(text, strict):
        if words[0][0] in "├└│":  # A drawing of a folder tree.
            continue
        at = next((i for i, word in enumerate(words) if word.rsplit("/", 1)[-1] == "aira"), None)
        if at is not None and words[at + 1:] and words[at + 1:] not in found:
            found.append(words[at + 1:])
    return found


def clone_branches(text: str, strict: str | None = None) -> list[str | None]:
    """The branch of every documented clone of this repository."""
    return [argv[argv.index("--branch") + 1] if "--branch" in argv[:-1] else None
            for argv in shell_commands(text, strict)
            if ("git", "clone") in zip(argv, argv[1:]) and any("tolonglabs/aira" in word.lower() for word in argv)]


def unreleased(text: str, release: str) -> set[str]:
    """Commands named in a `**Not in <release>:** ...` sentence that a reader sees."""
    return {name for tag, names in MARK_RE.findall(prose(read_markdown(text))) if tag == release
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


def install_block(text: str, heading: str, section: str) -> list[str]:
    """The lines of the first code block under the heading; empty unless it is a shell block."""
    for headings, language, lines in read_markdown(text, section):
        if language is not None and headings and headings[-1] == heading:
            return [line.rstrip() for line in lines if line.strip()] if language in SHELL_FENCES else []
    return []


def check_documents(guide: str, readme: str, release: str, url: str, judge) -> tuple[int, set[str]]:
    """Both whole documents. Returns the number of commands judged and the guide's exempt names."""
    fresh = [f"git clone --branch {release} {url}", "cd AIRA", "./aira setup"]
    guide_section, readme_section = "## Install and Open the Dashboard", "## Getting Started"
    wrong = [name for name, text, heading, section in (("guide", guide, guide_section, guide_section),
                                                       ("readme", readme, "### Quick Setup", readme_section))
             if install_block(text, heading, section) != fresh]
    if wrong:
        raise Fail("fresh_install_block_differs", documents=wrong, release=release)
    in_readme, readme_clones = guide_commands(readme, readme_section), clone_branches(readme, readme_section)
    in_guide, guide_clones = guide_commands(guide, guide_section), clone_branches(guide, guide_section)
    if any(branch != release for branch in readme_clones) \
            or any(branch not in (release, "vX.Y.Z") for branch in guide_clones):
        raise Fail("documented_clone_is_not_the_release", branches=guide_clones + readme_clones, release=release)
    marked = unreleased(guide, release)
    if not in_guide or not in_readme:
        raise Fail("no_documented_commands")
    check_guide(in_readme, set(), judge)  # The README has no exemption.
    check_guide(in_guide, marked, judge)
    return len(in_guide) + len(in_readme), marked


def expect(command: str, code: int, envelope: dict, *, exit: int = 0, error: str | None = None,
           cause: str | None = None, stage: str | None = None, service: str | None = None) -> None:
    """Assert one launcher result: exit, outcome, error code, recorded rollback cause and service state.

    A result that describes a running service must also describe a complete installation.
    """
    failure = envelope.get("error") or {}
    recorded = re.match(r"Update failed \(([a-z_]+)\);", str(failure.get("message", "")))
    got = {"exit": code, "outcome": envelope.get("outcome"), "error": failure.get("code")}
    want = {"exit": exit, "outcome": "error" if error else "ok", "error": error}
    for key, wanted, value in (("cause", cause, recorded and recorded.group(1)), ("stage", stage, failure.get("stage")),
                               ("state", service, (envelope.get("state") or {}).get("service")),
                               ("installation", "installed" if service == "running" else None,
                                (envelope.get("state") or {}).get("installation"))):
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
