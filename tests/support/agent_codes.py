"""What the real gateway helper does with each spelling. JSON on stdin and stdout, for agents-codes.test.ts."""
import json
import sys
from types import SimpleNamespace

from deploy.gateway import aira_agents as agents

BOT = "fixture-bot@lid"


def judge(row):
    chat = "fixture@g.us" if row["group"] else "owner@lid"
    body = row["text"]
    message = {"body": body, "messageId": "fixture", "chatId": chat, "senderId": "owner@lid", "isGroup": row["group"],
               "fromOwner": False, "nativeType": "extendedTextMessage", "quotedMessageId": "notice",
               "hasQuotedMessage": True, "botIds": [BOT], "mentionedIds": [BOT] if row["proven"] else [],
               "readReceiptKey": {"fromMe": False, "id": "fixture"},
               "airaPhotoOrigin": {"fromMe": False, "quoted": True, "text": body, "provenance": "authored",
                                   "forwarded": False}}
    adapter = SimpleNamespace(_is_sender_authorized=lambda *_: True)
    event = agents._event(adapter, message)
    # Released: a reply to a notice goes to the chat model, without the core seeing it.
    return {"released": not agents._private(message), "text": event["text"] if event else ""}


json.dump([judge(row) for row in json.load(sys.stdin)], sys.stdout)
