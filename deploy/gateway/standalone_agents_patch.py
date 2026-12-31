"""Exact public v0.23.4 agents insertion on top of the exact photo-generation native adapter.

Covers ``docs/trd/agents.md#standalone-transport``. Standard library only. The helper pair installed beside
the patched adapter is ``aira_agents.py`` (unchanged) and ``standalone_agents_adapter.py``, installed as
``gateway/aira_agents_transport.py``.
"""

from __future__ import annotations

import hashlib
from typing import Literal

from . import standalone_photo_patch

VERSION = standalone_photo_patch.VERSION
SOURCE_REVISION = standalone_photo_patch.SOURCE_REVISION
ADAPTER = standalone_photo_patch.ADAPTER
VERIFIED_HELPER_DIGESTS = (
    "5b1a9ae69948993180e591abfb4115a8e2adfc59581343d492efdfb5b80ffc06",  # v1.9.0
    "5e85c55c2e12f7045ccb9480568ebb35fdb7375ca72f9be6aa8a1467bbca6626",
)

FETCH = b'''                        for msg_data in await resp.json():
'''
FETCH_AGENTS = b'''                        # AIRA: agents-first, before transcription, batching and Hermes.
                        _aira_messages = await resp.json()
                        try:
                            from gateway import aira_agents_transport as _aira_agents_transport
                            _aira_messages = await _aira_agents_transport.before_hermes(self, _aira_messages)
                        except Exception:
                            _aira_messages = self._aira_agents_offline(_aira_messages)
                        for msg_data in _aira_messages:
'''
ATTACH = b'''        self._poll_task = asyncio.create_task(self._poll_messages())
'''
ATTACH_AGENTS = b'''        # AIRA: standalone agents delivery for this bridge session.
        try:
            from gateway.aira_agents_transport import start as _aira_start_agents
            _aira_start_agents(self)
        except Exception:
            logger.warning("aira.adapter.agents_start_unavailable")
''' + ATTACH
STOP = b'''        if not self._bridge_process:
            print(f"[{self.name}] Disconnecting (external bridge left running)")
'''
STOP_AGENTS = b'''        # AIRA: stop agents delivery before the bridge goes away.
        try:
            from gateway.aira_agents_transport import stop as _aira_stop_agents
            await _aira_stop_agents(self)
        except Exception:
            logger.warning("aira.adapter.agents_stop_unavailable")
''' + STOP
METHOD = b'''    async def disconnect(self) -> None:
'''


def _replace(body, before, after):
    if body.count(before) != 1:
        raise ValueError("agents patch anchor mismatch")
    return body.replace(before, after, 1)


# Self-contained: no helper may be importable here. It drops every code in a DM, as patches.AGENTS_FALLBACK does, and
# also every command, styled or not. A quoted bot message is held in a marked chat, also in a group.
FALLBACK = rb'''    def _aira_agents_offline(self, messages):
        import json

        try:
            rows = json.loads((Path(self._profile_home) / "aira-agents-chats.json").read_text("utf-8"))
            if not isinstance(rows, list):
                raise ValueError
            marked = set()
            for row in rows:
                if (not isinstance(row["id"], str) or not row["id"] or type(row["on"]) is not bool
                        or not isinstance(row["outage"], str)):
                    raise ValueError
                marked.add(row["id"])
        except FileNotFoundError:
            marked = set()  # no card was ever sent
        except Exception:
            marked = None  # unreadable: every chat may hold a card
        if getattr(self, "_aira_agents_unsaved", False):
            marked = None  # newer marks could not be saved

        command = re.compile(r"/dev(?=$| |[.,!?;:](?= |$))", re.I | re.ASCII)
        login = re.compile(r"(?:link|yes|no) +(?=[a-z0-9]*[0-9])[a-z0-9]{4}", re.I | re.ASCII)
        confirm = re.compile(r"(?:send|cancel) +[a-z][0-9]", re.I | re.ASCII)
        # What JavaScript calls white space.
        space = dict.fromkeys(map(ord, "\t\n\x0b\x0c\r \xa0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff"
                                  + "".join(map(chr, range(0x2000, 0x200b)))), " ")

        def identities(values):
            ids = set()
            for value in values if isinstance(values, list) else []:
                if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9@._:+-]{1,256}", value.strip()):
                    match = re.fullmatch(r"([A-Za-z0-9._+-]+)(?:[:@][0-9]+)?@(lid|s\.whatsapp\.net)", value.strip())
                    if match:
                        ids.add(f"{match[1]}@{match[2]}")
            return ids

        def held(m):
            if not isinstance(m, dict):
                return False
            chat, body = m.get("chatId"), m.get("body")
            group = bool(m.get("isGroup")) or isinstance(chat, str) and chat.endswith("@g.us")
            participant = m.get("quotedParticipant")
            if ((marked is None or (isinstance(chat, str) and chat in marked)) and m.get("quotedMessageId")
                    and (not participant or identities(m.get("botIds")) & identities([participant]))):
                return True
            if group or not isinstance(body, str):
                return False
            for text in (body, body.translate(str.maketrans("", "", "`*_~"))):
                text = text.translate(space).strip(" ")
                # A code too, whatever the saved mark says: a newer poll may have enabled this chat.
                if command.match(text) or confirm.fullmatch(text) or login.fullmatch(text):
                    return True
            return False

        ordinary = [m for m in messages if not held(m)]
        if len(ordinary) != len(messages):
            logging.getLogger(__name__).warning("Dropped %d held agent events", len(messages) - len(ordinary))
        return ordinary

'''


def _edits():
    return ((FETCH, FETCH_AGENTS), (ATTACH, ATTACH_AGENTS), (STOP, STOP_AGENTS), (METHOD, FALLBACK + METHOD))


def patch_adapter(body: bytes) -> bytes:
    """Apply only to the exact photo-generation adapter. Raises ValueError otherwise."""
    standalone_photo_patch.restore_adapter(body)  # raises unless these are the exact photo bytes
    for before, after in _edits():
        body = _replace(body, before, after)
    return body


def restore_adapter(body: bytes) -> bytes:
    """Exact inverse of patch_adapter."""
    original = body
    for before, after in reversed(_edits()):
        original = _replace(original, after, before)
    if patch_adapter(original) != body:
        raise ValueError("foreign agents adapter")
    return original


def classify_adapter(body: bytes) -> Literal["photo", "patched", "unsupported"]:
    for kind, check in (("patched", restore_adapter), ("photo", standalone_photo_patch.restore_adapter)):
        try:
            check(body)
            return kind
        except ValueError:
            pass
    return "unsupported"


def helper_digest(common: bytes, helper: bytes) -> str:
    return hashlib.sha256(common + b"\0" + helper).hexdigest()


def verified_helper_digest(common: bytes, helper: bytes) -> str:
    digest = helper_digest(common, helper)
    if digest not in VERIFIED_HELPER_DIGESTS:
        raise ValueError("unverified agents helper pair")
    return digest
