"""Exercise the legacy photo recipient against a synthetic loopback core."""
import asyncio
import base64
import json
import sys
import time
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from uuid import uuid4

from deploy.gateway.legacy_photo import LegacyPhoto, _config


def member_event(*, chat, sender, kind, mid, text):
    if kind not in ("group", "dm") or not isinstance(text, str):
        raise ValueError
    group = kind == "group"
    body = f"@fixture-bot {text}" if group else text
    raw = {
        "chatId": chat, "senderId": sender, "messageId": mid, "timestamp": int(time.time()),
        "isGroup": group, "fromOwner": False, "body": body, "hasQuotedMessage": False,
        "nativeType": "extendedTextMessage" if group else "conversation",
        "readReceiptKey": {"id": mid, "fromMe": False},
        "airaPhotoOrigin": {"text": body, "provenance": "authored", "fromMe": False,
                            "forwarded": False, "quoted": False},
    }
    if group:
        raw.update(botIds=["fixture-bot@12@lid"], mentionedIds=["fixture-bot@lid"])
    source = SimpleNamespace(platform=SimpleNamespace(value="whatsapp"), chat_id=chat, user_id=sender,
                             chat_type=kind, profile=None, is_bot=False, user_id_alt=None)
    return SimpleNamespace(source=source, message_id=mid, raw_message=raw, text=text,
                           reply_to_message_id=None, reply_to_text=None, reply_to_is_own_message=False)


class Recipient:
    def __init__(self):
        self.calls = []

    def _is_sender_authorized(self, sender, kind, chat):
        return True

    def _outgoing_chunk_limit(self):
        return 4095

    def record(self, **call):
        self.calls.append(call)
        return SimpleNamespace(success=True, message_id=f"fixture-{uuid4().hex}")

    async def _aira_photo_send_bubble(self, chat, text):
        return self.record(kind="text", chat=chat, text=text)

    async def send_image_file(self, chat, path):
        data = base64.b64encode(Path(path).read_bytes()).decode("ascii")
        return self.record(kind="image", chat=chat, base64=data)


async def run(event):
    if _config()["profile"] != "default":
        raise ValueError
    recipient = Recipient()
    with TemporaryDirectory() as home:
        helper = LegacyPhoto(recipient, home)
        if not await helper.handle(event):
            if not helper.path.exists() or helper.records or recipient.calls:
                raise RuntimeError
            return dict(owned=False, calls=[], replayed=False)

        record, = helper.records.values()
        while "binding" in record:
            await helper.advance()
            record, = helper.records.values()
            if "binding" in record:
                await asyncio.sleep(0.2)

        count = len(recipient.calls)
        replay = LegacyPhoto(recipient, home)
        if not await replay.handle(event):
            raise RuntimeError
        await replay.advance()
        if replay.records != helper.records or len(recipient.calls) != count:
            raise RuntimeError
        return dict(owned=True, calls=recipient.calls, replayed=True)


if __name__ == "__main__":
    try:
        event = member_event(**json.load(sys.stdin))
        result = asyncio.run(asyncio.wait_for(run(event), timeout=65))
    except Exception:
        sys.exit("Synthetic photo recipient failed")
    print(json.dumps(result, separators=(",", ":")))
