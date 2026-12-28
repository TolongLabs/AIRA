"""AIRA's brain.context: forward group messages to the core for context chaining (docs/trd/system.md#group-context).

For a group chat whose chats.json entry has `context: true`, `offer` hands each
message to a per-chat ordered worker that posts it to `{core_url()}/v1/aira/context`.
Addressed messages mark their place in order with empty text and name.

Nothing here keeps or logs message text, sender names or ids. A failure or full
queue drops the copy silently and never affects normal replies. No function raises.
"""

from __future__ import annotations

import asyncio
import json
import logging
import urllib.request as _urlreq
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

from brain import chatflags
from brain.autofetch import authorize_core, core_url

LOG = logging.getLogger("aira.context")

CORE_TIMEOUT = 3.0
MAX_QUEUE = 50
MAX_TEXT = 4000
MAX_NAME = 40

_queues: dict[str, deque[dict]] = {}
_workers: dict[str, asyncio.Task] = {}
# Its own small pool, so a hung core never holds the gateway's shared worker threads.
_executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="aira-context")


def _truthy(value) -> bool:
    try:
        if isinstance(value, str):
            return value.strip().lower() in ("true", "1", "yes")
        return bool(value)
    except Exception:
        return False


def _is_ignored_chat(chat: str) -> bool:
    low = chat.lower()
    return "@broadcast" in low or "status@" in low


def _build_payload(data, *, addressed: bool) -> dict | None:
    """Build the core payload for a wanted group message, else None. Never raises."""
    try:
        if not isinstance(data, dict) or not _truthy(data.get("isGroup")):
            return None
        if _truthy(data.get("fromMe")) or _truthy(data.get("fromOwner")):
            return None
        key = data.get("readReceiptKey")
        if isinstance(key, dict) and (
            _truthy(key.get("fromMe")) or _is_ignored_chat(str(key.get("remoteJid") or ""))
        ):
            return None
        chat = str(data.get("chatId") or "").strip()
        if not chat or _is_ignored_chat(chat) or not chatflags.context_on(chat):
            return None
        mid = str(data.get("messageId") or "").strip()
        sender = str(data.get("senderId") or "").strip()
        if not mid or not sender:
            return None

        is_addressed = bool(addressed)
        if is_addressed:
            name = ""
            text = ""
        else:
            raw_text = str(data.get("body") or "")
            stripped = raw_text.lstrip()
            if not stripped or stripped.startswith("/"):
                return None
            text = raw_text[:MAX_TEXT]
            # A name longer than the gateway's group prefix allows is not sent at all, never cut, so the core stores
            # only names an addressed message could also carry.
            raw_name = str(data.get("senderName") or "")
            name = raw_name if len(raw_name) <= MAX_NAME else ""

        return {
            "chat": chat,
            "sender": sender,
            "mid": mid,
            "name": name,
            "text": text,
            "addressed": is_addressed,
            "receivedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        }
    except Exception:
        return None


def _post_context(payload: dict, *, timeout: float = CORE_TIMEOUT, opener=None) -> bool:
    """Post one context payload to the core. Never raises."""
    try:
        request = _urlreq.Request(
            f"{core_url()}/v1/aira/context",
            data=json.dumps(payload).encode("utf-8"),
            method="POST",
            headers={"content-type": "application/json"},
        )
        authorize_core(request)
        with (opener or _urlreq.urlopen)(request, timeout=timeout) as response:
            response.read(1024)
        return True
    except Exception as exc:
        try:
            LOG.warning("context core request failed: error=%s", type(exc).__name__)
        except Exception:
            pass
        return False


async def _drain(chat: str) -> None:
    clean = False
    try:
        loop = asyncio.get_running_loop()
        while True:
            queue = _queues.get(chat)
            if not queue:
                clean = True
                break
            payload = queue.popleft()
            # A failed post drops the rest, so no later message is kept out of order or long after it was sent.
            if not await loop.run_in_executor(_executor, _post_context, payload):
                break
    except Exception:
        pass
    finally:
        queue = _queues.get(chat)
        if not clean or not queue:
            _queues.pop(chat, None)
        if _workers.get(chat) is asyncio.current_task():
            _workers.pop(chat, None)


def offer(data, *, addressed: bool) -> None:
    """Queue one group message for ordered delivery to the core.

    Returns at once; the work runs in a per-chat task. Never raises.
    """
    try:
        payload = _build_payload(data, addressed=addressed)
        if payload is None:
            return
        loop = asyncio.get_running_loop()
        chat = payload["chat"]
        queue = _queues.get(chat)
        if queue is None:
            queue = deque(maxlen=MAX_QUEUE)
            _queues[chat] = queue
        queue.append(payload)
        worker = _workers.get(chat)
        if worker is None or worker.done():
            try:
                _workers[chat] = loop.create_task(_drain(chat))
            except BaseException:
                _queues.pop(chat, None)
                raise
    except Exception as exc:
        try:
            LOG.warning("context offer failed: error=%s", type(exc).__name__)
        except Exception:
            pass
