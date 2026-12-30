"""Pure rules of the public installation path check: allowlisted output, releases and expected results.

tests/install/public_path.py runs them; tests/cli/test_public_path.py covers them. No Docker, no network.
"""

from __future__ import annotations

import re

TAG_RE = re.compile(r"^v(\d+)\.(\d+)\.(\d+)$")
# Every value that may enter the report or the log. Anything else is written as "other".
SAFE_RE = re.compile("|".join((
    r"sha256:[0-9a-f]{64}", r"[0-9a-f]{12}|[0-9a-f]{40}|[0-9a-f]{64}", r"v\d+\.\d+(\.\d+)?|\d+\.\d+\.\d+",
    r"-?\d{1,6}", r"\d+\.\d+|x86_64|aarch64",
    r"[a-z][a-z_-]{0,39}", r"[A-Z][A-Za-z]{1,30}(Error|Exit|Expired|Exception)",
    r"linux/(amd64|arm64)",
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


def expect(command: str, code: int, envelope: dict, *, exit: int = 0, error: str | None = None,
           cause: str | None = None, stage: str | None = None, service: str | None = None) -> None:
    """Assert one launcher result: exit, outcome, error code, recorded rollback cause and service state.

    A result that reports a running service must also report a complete installation, expected or not.
    """
    failure = envelope.get("error") or {}
    recorded = re.match(r"Update failed \(([a-z_]+)\);", str(failure.get("message", "")))
    state = envelope.get("state") or {}
    got = {"exit": code, "outcome": envelope.get("outcome"), "error": failure.get("code")}
    want = {"exit": exit, "outcome": "error" if error else "ok", "error": error}
    for key, wanted, value in (("cause", cause, recorded and recorded.group(1)), ("stage", stage, failure.get("stage")),
                               ("state", service, state.get("service")),
                               ("installation", "installed" if state.get("service") == "running" else None,
                                state.get("installation"))):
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
