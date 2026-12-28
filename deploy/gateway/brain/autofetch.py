"""AIRA's brain.autofetch: a group's or DM's post links answered with their media (docs/trd/system.md#autofetch).

The adapter's autofetch hook hands every group message to `offer`, regardless of
the mention gate, and every authorized DM the gate passes with `accepted=True`. In a
chat whose chats.json entry has `autofetch: true`, a message
with a link goes to the core, which reads the post links and answers the files
to send. This module sends them, in order, through the adapter, then any failure
notice the core wrote (docs/trd/media-pipelines.md#failure-notice) as one text.

Nothing here keeps or logs the text, a link, the sender or the chat. A failure
is silent and does not affect normal replies. No function raises.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import stat
import urllib.request as _urlreq
from pathlib import Path

from brain import chatflags

LOG = logging.getLogger("aira.autofetch")

CORE_TIMEOUT = 90.0
DEFAULT_CORE_URL = "http://127.0.0.1:9881"
_LINK = re.compile(r"https?://", re.I)
MAX_NOTICE = 1000

_locks: dict[str, asyncio.Lock] = {}
_tasks: set = set()


def core_url() -> str:
    """The core's address: AIRA_CORE_URL, or the loopback port the gateway already calls. Never raises."""
    try:
        raw = str(os.environ.get("AIRA_CORE_URL") or "").strip().rstrip("/")
        return raw if re.fullmatch(r"http://(?:127[.]0[.]0[.]1|localhost):[0-9]{1,5}", raw) else DEFAULT_CORE_URL
    except Exception:
        return DEFAULT_CORE_URL


def gateway_token() -> str:
    """Read the key provided by the core without following a directory or file link."""
    root = os.environ.get("AIRA_HOST_DATA_DIR", "").strip()
    if not root:
        return ""
    try:
        folder = os.open(Path(root) / "agents", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            info = os.fstat(folder)
            if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
                return ""
            fd = os.open("gateway.token", os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=folder)
        finally:
            os.close(folder)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o600:
                return ""
            key = os.read(fd, 66).decode("ascii")
            return key.strip() if re.fullmatch(r"[0-9a-f]{64}\n", key) else ""
        finally:
            os.close(fd)
    except (OSError, UnicodeError):
        return ""


def authorize_core(request) -> None:
    """Keep the private bearer on the original loopback hop."""
    key = gateway_token()
    if key:
        request.add_unredirected_header("Authorization", "Bearer " + key)


def _truthy(value) -> bool:
    try:
        if isinstance(value, str):
            return value.strip().lower() in ("true", "1", "yes")
        return bool(value)
    except Exception:
        return False


def wanted(data, *, accepted: bool = False) -> str | None:
    """The chat id when this message goes to the core, else None. Never raises.

    The group path (accepted False) takes only group messages, independent of the mention gate. The accepted
    path takes only DMs it passed, so a message is offered by one path only and a dropped DM is never offered.
    """
    try:
        if not isinstance(data, dict) or _truthy(data.get("isGroup")) == accepted:
            return None
        if _truthy(data.get("fromMe")) or _truthy(data.get("fromOwner")):
            return None
        chat = str(data.get("chatId") or "").strip()
        if not chat or not chatflags.autofetch_on(chat):
            return None
        if not _LINK.search(str(data.get("body") or "")):
            return None
        return chat
    except Exception:
        return None


def ask_core(chat: str, text: str, *, timeout: float = CORE_TIMEOUT, opener=None) -> tuple[list[dict], str | None]:
    """The ordered files and the delivery key. Never raises."""
    media, key, _notice = ask_core_full(chat, text, timeout=timeout, opener=opener)
    return media, key


def _notice_of(data) -> str | None:
    notice = data.get("notice") if isinstance(data, dict) else None
    if not isinstance(notice, str) or not notice.strip():
        return None
    return notice.strip()[:MAX_NOTICE]


def ask_core_full(
    chat: str,
    text: str,
    *,
    mid: str | None = None,
    addressed: bool | None = None,
    timeout: float = CORE_TIMEOUT,
    opener=None,
) -> tuple[list[dict], str | None, str | None]:
    """The ordered files, the delivery key and any failure notice. Never raises."""
    try:
        body: dict = {"chat": chat, "text": text}
        # Only a known gate decision is sent: without it the core writes no notice.
        if isinstance(addressed, bool) and mid:
            body["mid"] = mid
            body["addressed"] = addressed
        request = _urlreq.Request(
            f"{core_url()}/v1/aira/autofetch",
            data=json.dumps(body).encode("utf-8"),
            method="POST",
            headers={"content-type": "application/json"},
        )
        authorize_core(request)
        with (opener or _urlreq.urlopen)(request, timeout=timeout) as response:
            data = json.loads(response.read().decode("utf-8"))
        items = data.get("media") if isinstance(data, dict) else None
        media = []
        for item in items if isinstance(items, list) else []:
            if not isinstance(item, dict):
                continue
            kind, path = item.get("kind"), item.get("path")
            if kind in ("image", "video") and isinstance(path, str) and path:
                media.append({"kind": kind, "path": path})
        key = data.get("deliveryKey") if isinstance(data, dict) else None
        notice = _notice_of(data)
        if not isinstance(items, list) or not isinstance(key, str) or len(key) != 36 or len(media) != len(items):
            return [], None, notice
        return media, key, notice
    except Exception as exc:
        try:
            LOG.warning("autofetch core request failed: error=%s", type(exc).__name__)
        except Exception:
            pass
        return [], None, None


def _delivery(action: str, body: dict) -> bool:
    try:
        request = _urlreq.Request(
            f"{core_url()}/v1/aira/autofetch/{action}",
            data=json.dumps(body).encode("utf-8"),
            method="POST",
            headers={"content-type": "application/json"},
        )
        authorize_core(request)
        with _urlreq.urlopen(request, timeout=5.0) as response:
            return json.loads(response.read(1024)).get("accepted") is True
    except Exception:
        LOG.warning("autofetch delivery record failed: phase=%s", action)
        return False


async def send_all(adapter, chat: str, media: list[dict]) -> list[bool]:
    """Return adapter outcomes in the core's slot order."""
    outcomes = []
    for item in media:
        try:
            send = adapter.send_video if item.get("kind") == "video" else adapter.send_image_file
            result = await send(chat, item["path"])
            outcomes.append(bool(getattr(result, "success", False)))
        except Exception as exc:
            outcomes.append(False)
            try:
                LOG.warning("autofetch send failed: error=%s", type(exc).__name__)
            except Exception:
                pass
    return outcomes


async def send_notice(adapter, chat: str, notice: str, mid: str | None) -> bool:
    """Send the failure notice once as text, replying to the member's message when possible. Never raises."""
    try:
        result = await (adapter.send(chat, notice, reply_to=mid) if mid else adapter.send(chat, notice))
        return bool(getattr(result, "success", False))
    except Exception as exc:
        try:
            LOG.warning("autofetch notice send failed: error=%s", type(exc).__name__)
        except Exception:
            pass
        return False


async def _run(adapter, chat: str, text: str, mid: str | None = None, addressed: bool | None = None) -> None:
    # One job per chat at a time, so a burst of links arrives in order.
    lock = _locks.setdefault(chat, asyncio.Lock())
    async with lock:
        media, key, notice = await asyncio.to_thread(ask_core_full, chat, text, mid=mid, addressed=addressed)
        if media and key and await asyncio.to_thread(_delivery, "claim", {"key": key}):
            outcomes = await send_all(adapter, chat, media)
            # The core accepts one completion per claim, so a retry after a refused connection is safe.
            for delay in (0, 1, 2):
                await asyncio.sleep(delay)
                if await asyncio.to_thread(_delivery, "complete", {"key": key, "outcomes": outcomes}):
                    break
            LOG.info("autofetch sent %d of %d", sum(outcomes), len(outcomes))
        if notice:
            await send_notice(adapter, chat, notice, mid)


def offer(adapter, data, *, accepted: bool = False, addressed: bool | None = None) -> None:
    """A group message regardless of the mention gate, or a DM it passed when `accepted`.

    `addressed` is the group reply gate's decision when the adapter knows it; only then may the core
    answer a failure notice. Returns at once; the work runs as a task. Never raises.
    """
    try:
        chat = wanted(data, accepted=accepted)
        if chat is None:
            return
        mid = str(data.get("messageId") or "").strip() or None
        # A DM the gate accepted is addressed; a group message carries the gate's own decision when known.
        gate = True if accepted else (addressed if isinstance(addressed, bool) else None)
        task = asyncio.get_running_loop().create_task(
            _run(adapter, chat, str(data.get("body") or ""), mid, gate)
        )
        _tasks.add(task)
        task.add_done_callback(_tasks.discard)
    except Exception as exc:
        try:
            LOG.warning("autofetch offer failed: error=%s", type(exc).__name__)
        except Exception:
            pass
