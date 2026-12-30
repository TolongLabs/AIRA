#!/usr/bin/env python3
"""AIRA's own patches to the pinned gateway (docs/trd/system.md#gateway-patches).

The gateway's older patches are applied by the reapply script that lives with the old core. This script holds the
patches AIRA owns: the new `sticker-media-type` and `reply-to-bot-ids`, the four edits that had no entry anywhere, and two removals. Run it
after the old script, on the same tree:

    deploy/gateway/patches.py --hermes-agent ~/.hermes-staging/hermes-agent --check
    deploy/gateway/patches.py --hermes-agent ~/.hermes-staging/hermes-agent
    deploy/gateway/patches.py --hermes-agent PATH --only sticker-media-type

The legacy-photo, agents-first and bridge-mentions patches are opt-in (--only NAME).
Install all three for agent delivery. Install the pinned gateway/aira_legacy_photo.py
helper first and gateway/aira_agents.py before either agent patch.

Rules, the same as the old script's:

- Anchor-based. Every anchor must be found exactly once before anything is written, or the patch stops and says so.
- Idempotent. A patch whose mark is already in place is reported as applied and left alone.
- Verified. The file is backed up, edited, syntax-checked and tested. A failed check restores the backup.

A removal is applied when its mark is absent. Standard library only, for the gateway's Python 3.11.
"""

from __future__ import annotations

import argparse
import hashlib
import shutil
import subprocess
import sys
from datetime import datetime
from pathlib import Path

BRIDGE = "scripts/whatsapp-bridge"
ADAPTER = "plugins/platforms/whatsapp/adapter.py"
PHOTO_PIN = "26e0b1c12c2bbc2d1ef4640df18abff2d737445a"
PHOTO_BRIDGE = BRIDGE + "/bridge_helpers.js"
PHOTO_FILES = (ADAPTER, PHOTO_BRIDGE, "gateway/run.py", "gateway/platforms/base.py",
               "gateway/platforms/whatsapp_common.py", BRIDGE + "/bridge.js", BRIDGE + "/package-lock.json")
# Exact public pin and observed owner-patched source. Do not accept merely
# similar anchors (or mix files from different reviewed baselines). Bridge
# send behavior and the runner authorization callback are part of this pin.
PHOTO_BASELINES = (
    ("46d547f9cee9d8cf9c0f8b2409e180eae710daf1283f2a6fa0507b0b03d287ac",
     "84c6d36d68b203b0f2867022319e87484d417b06bf342e9704777c124a81236a",
     "4f28e30bdc426e175e1acd8bd64df7239e617e7afca1f800f408bddbc7296097",
     "67826f5556415cfa9d61cdba1a897cf5b01e3c94b5d4bd3ed395c10d15f54840",
     "2205d4b3287b18fb318fd066b792c4d9e2e0311b1e6ffd0bf948fc85471570ca",
     "9e1c4745da7d385a56fe3e48ff510e94f577ccd4cd01daa66c02d69267226185",
     "346391bab09f6e264e454d776c4461fc3b112ab1038b76e308b9d2c78d29119d"),
    ("5f9e9a289880ed1b4c837817b57969431d1a0307ea002a25af4a7d7f78824efa",
     "b49304c1a25f59302cfdad36a10e24577cf50085e0f942d8e782b71b2e4ae9bd",
     "9af6fdf3b913e030b79f873f590226ab72014b5593662a1d32013a9324a69ec8",
     "85193f527765c7bff19e9b2f9f6a5a11cdd5ba1007c1b2665c4e8836c582c590",
     "0b330327ad60c09123fea087eb7389a141db20ca88aa77de8a5a769d2efdcbca",
     "e816773e1f60ee9687af265caaae9b32ec424f3dd799dcd9506a1589f7fb4564",
     "346391bab09f6e264e454d776c4461fc3b112ab1038b76e308b9d2c78d29119d"),
)

PHOTO_POLL_FIND = '''    async def _poll_messages(self) -> None:
        """Poll the bridge for incoming messages."""
        import aiohttp

        while self._running:
'''
PHOTO_POLL_REPLACE = '''    async def _poll_messages(self) -> None:
        """Keep the photo recovery worker inside the native poll lifecycle."""
        try:
            await self._aira_photo_poll_messages()
        finally:
            helper = getattr(self, "_aira_photo_helper", None)
            if helper is not None:
                await helper.stop()

    async def _aira_photo_poll_messages(self) -> None:
        """Poll the bridge for incoming messages."""
        import aiohttp
        # [aira] legacy-photo: install dormant; recover only the selected owner route.
        try:
            from gateway import aira_legacy_photo as _photo
            _photo.start(self)
        except Exception:
            _photo = None

        while self._running:
'''
PHOTO_EVENT_FIND = '''                                asyncio.create_task(self._send_read_receipt(msg_data))
                                if'''
PHOTO_EVENT_REPLACE = '''                                asyncio.create_task(self._send_read_receipt(msg_data))
                                # Preserve individual MID before any adapter batching.
                                if _photo is not None:
                                    if await _photo.consume(self, event):
                                        continue
                                else:
                                    from hermes_constants import get_hermes_home
                                    if (any(key in os.environ for key in ("AIRA_PHOTO_ROUTE_ID", "AIRA_PHOTO_PROFILE", "AIRA_PHOTO_TOKEN_FILE"))
                                            or (Path(get_hermes_home()) / "aira-photo-journal.json").exists()):
                                        continue
                                if'''
PHOTO_STOP_FIND = '''        # doesn't race us and report the intentional termination as fatal.
        self._shutting_down = True
'''
PHOTO_STOP_REPLACE = '''        # doesn't race us and report the intentional termination as fatal.
        # [aira] legacy-photo: settle/cancel the adapter's worker before transport shutdown.
        self._shutting_down = True
        _photo_helper = getattr(self, "_aira_photo_helper", None)
        if _photo_helper is not None:
            await _photo_helper.stop()
'''
PHOTO_BUBBLE_FIND = '''        except Exception as e:
            return SendResult(success=False, error=str(e))

    async def send_poll(
        self,
        chat_id: str,
'''
PHOTO_BUBBLE_REPLACE = '''        except Exception as e:
            return SendResult(success=False, error=str(e))

    async def _aira_photo_send_bubble(self, chat_id: str, content: str) -> SendResult | None:
        """Send one already-rendered trusted bubble without Hermes formatting or retry."""
        if not self._running or not self._http_session or await self._check_managed_bridge_exit():
            return None  # definite refusal before calling the bridge
        if not content or len(content.encode("utf-16-le")) // 2 > min(4095, self._outgoing_chunk_limit()):
            return None
        try:
            import aiohttp
            async with self._http_session.post(
                f"http://127.0.0.1:{self._bridge_port}/send",
                json={"chatId": to_whatsapp_jid(chat_id), "message": content},
                timeout=aiohttp.ClientTimeout(total=30),
            ) as resp:
                if resp.status == 200:
                    data = await resp.json()
                    ids = data.get("messageIds")
                    if data.get("success") is False or (ids is not None and ids != [data.get("messageId")]):
                        return SendResult(success=False)
                    return SendResult(success=True, message_id=data.get("messageId"))
        except Exception:
            pass
        return SendResult(success=False)

    async def send_poll(
        self,
        chat_id: str,
'''
# The legacy runner normally executes this hook after adapter batching. Extract its exact
# pinned body into one method so the native-event preflight and ordinary runner share the
# same skip/rewrite/allow semantics; there is no parallel policy implementation.
PHOTO_RUNNER = "gateway/run.py"
PHOTO_BASE = "gateway/platforms/base.py"
PHOTO_RUNNER_HOOK_FIND = '''        # Fire pre_gateway_dispatch plugin hook for user-originated messages.
        # Plugins receive the MessageEvent and may return a dict influencing flow:
        #   {"action": "skip",    "reason": ...}    -> drop (no reply, plugin handled)
        #   {"action": "rewrite", "text":  ...}     -> replace event.text, continue
        #   {"action": "allow"}   /   None          -> normal dispatch
        # Hook runs BEFORE auth so plugins can handle unauthorized senders
        # (e.g. customer handover ingest) without triggering the pairing flow.
        if not is_internal:
            try:
                from hermes_cli.lifecycle import invoke_hook as _invoke_hook
                _hook_results = _invoke_hook(
                    "pre_gateway_dispatch",
                    event=event,
                    gateway=self,
                    # getattr: bare-runner tests build GatewayRunner via
                    # object.__new__ without __init__ (pitfall #17), and the
                    # hook must not fail dispatch over a missing attribute.
                    session_store=getattr(self, "session_store", None),
                )
            except Exception as _hook_exc:
                logger.warning("pre_gateway_dispatch invocation failed: %s", _hook_exc)
                _hook_results = []

            for _result in _hook_results:
                if not isinstance(_result, dict):
                    continue
                _action = _result.get("action")
                if _action == "skip":
                    logger.info(
                        "pre_gateway_dispatch skip: reason=%s platform=%s chat=%s",
                        _result.get("reason"),
                        source.platform.value if source.platform else "unknown",
                        source.chat_id or "unknown",
                    )
                    return None
                if _action == "rewrite":
                    _new_text = _result.get("text")
                    if isinstance(_new_text, str):
                        event = dataclasses.replace(event, text=_new_text)
                        source = event.source
                    break
                if _action == "allow":
                    break

'''
PHOTO_RUNNER_HOOK_REPLACE = '''        # [aira] legacy-photo: an individual preflight must not run the hooks twice.
        if not is_internal and not getattr(event, "_aira_photo_hooks_checked", False):
            event, _ = self._aira_photo_dispatch_hooks(event)
            if event is None:
                return None
            source = event.source

'''
PHOTO_RUNNER_HANDLE_FIND = '    async def _handle_message(self, event: MessageEvent) -> Optional[str]:\n'
PHOTO_RUNNER_HANDLE_REPLACE = '''    def _aira_photo_dispatch_hooks(self, event):
        source = event.source
        is_internal = bool(getattr(event, "internal", False))
        hook_ok = True
''' + PHOTO_RUNNER_HOOK_FIND.replace(
    "                _hook_results = []\n", "                _hook_results = []\n                hook_ok = False\n"
).replace("                    return None\n", "                    return None, hook_ok\n") + '''        return event, hook_ok

    def _aira_photo_preflight(self, event):
        # Selected independent WhatsApp profile only. The ordinary runner retains
        # startup restore, unauthorized pairing, and all non-native paths.
        source = getattr(event, "source", None)
        if (source is None or source.platform != Platform.WHATSAPP or getattr(event, "internal", False)
                or getattr(getattr(self, "config", None), "multiplex_profiles", False)
                or getattr(self, "_startup_restore_in_progress", False)
                or not self._is_user_authorized(source)):
            return "defer"
        try:
            from gateway.platforms.base import coerce_plaintext_gateway_command
            trial = dataclasses.replace(event)
            coerce_plaintext_gateway_command(trial)
            if trial.text != event.text:
                return "defer"
            key = self._session_key_for_source(source)
            state = self._peek_session_state(key)
            from tools import clarify_gateway, slash_confirm
            from tools.approval import has_blocking_approval
            if ((state is not None and state.persistent.update_prompt_pending)
                    or clarify_gateway.get_pending_for_session(key, include_choice_prompts=True) is not None
                    or slash_confirm.get_pending(key) or has_blocking_approval(key)):
                return "defer"
            from gateway.session_context import reset_session_vars
            reset_session_vars()
            self._scale_to_zero_note_real_inbound()
        except Exception:
            return "defer"
        original_text = event.text
        handled, hook_ok = self._aira_photo_dispatch_hooks(event)
        if handled is None:
            return "skip"
        # Stock rewrite only replaces text. Preserve the normal rewritten value
        # for an ordinary pass and mark the exact event before it may be merged.
        event.text = handled.text
        event._aira_photo_hooks_checked = True
        # The owner noslash hook may add the non-command word joiner. An arbitrary
        # semantic rewrite is not member-authored photo evidence.
        unchanged = event.text == original_text or (isinstance(original_text, str) and event.text == "\\u2060" + original_text)
        return "eligible" if hook_ok and unchanged and self._is_user_authorized(event.source) else "defer"

    async def _handle_message(
        self, event: MessageEvent
    ) -> Optional[str]:
'''
PHOTO_BASE_EVENT_FIND = '''    raw_message: Any = None
    message_id: Optional[str] = None
'''
PHOTO_BASE_EVENT_REPLACE = '''    raw_message: Any = None
    # [aira] legacy-photo: this individual native event already ran the runner hooks.
    _aira_photo_hooks_checked: bool = field(default=False, kw_only=True)
    message_id: Optional[str] = None
'''
PHOTO_BASE_MERGE_FIND = '''    existing = pending_messages.get(session_key)
    if existing:
        existing_is_photo = getattr(existing, "message_type", None) == MessageType.PHOTO
'''
PHOTO_BASE_MERGE_REPLACE = '''    existing = pending_messages.get(session_key)
    if existing:
        # A mixed preflight/unpreflight merge must retain the ordinary hook path.
        existing._aira_photo_hooks_checked = (getattr(existing, "_aira_photo_hooks_checked", False)
                                               and getattr(event, "_aira_photo_hooks_checked", False))
        existing_is_photo = getattr(existing, "message_type", None) == MessageType.PHOTO
'''
PHOTO_ADAPTER_MERGE_FIND = '''            self._pending_text_batches[key] = event
        else:
            if event.text:
'''
PHOTO_ADAPTER_MERGE_REPLACE = '''            self._pending_text_batches[key] = event
        else:
            existing._aira_photo_hooks_checked = (getattr(existing, "_aira_photo_hooks_checked", False)
                                                   and getattr(event, "_aira_photo_hooks_checked", False))
            if event.text:
'''

PHOTO_ORIGIN_FIND = '''    nativeType,
    nativeMetadata,
    mediaUrls,
'''
PHOTO_ORIGIN_REPLACE = '''    nativeType,
    // [aira] legacy-photo: preserve original authored text before synthetic
    // media notes, quote attachment promotion and Python scope stamping.
    airaPhotoOrigin: (() => {
      const fromMe = msg.key?.fromMe;
      const score = contextInfo?.forwardingScore;
      const flag = contextInfo?.isForwarded;
      const forwardingKnown = (flag === undefined || flag === null || typeof flag === 'boolean')
        && (score === undefined || score === null || (Number.isSafeInteger(score) && score >= 0));
      const forwarded = flag === true || (Number.isSafeInteger(score) && score > 0);
      const quoted = hasQuotedMessage;
      const completeQuote = quoted || !(quotedMessageId || quotedParticipant || quotedRemoteJid);
      const textTypes = ['conversation', 'extendedTextMessage'];
      const direct = msg.message === messageContent
        && Object.keys(messageContent).every(key => textTypes.includes(key) || key === 'messageContextInfo')
        && textTypes.filter(key => messageContent[key] !== undefined && messageContent[key] !== null).length === 1;
      const ownText = nativeType === 'conversation' ? messageContent.conversation
        : nativeType === 'extendedTextMessage' ? messageContent.extendedTextMessage?.text : '';
      const authored = fromMe === false && direct && forwardingKnown && !forwarded && completeQuote
        && typeof ownText === 'string' && ownText.length > 0
        && (nativeType === 'conversation' || nativeType === 'extendedTextMessage');
      const provenance = authored ? 'authored'
        : forwarded ? 'forwarded'
        : nativeType === 'audioMessage' || nativeType === 'pttMessage' ? 'transcript'
        : quoted ? 'quoted' : 'unknown';
      return { text: authored ? ownText : '', provenance, fromMe: typeof fromMe === 'boolean' ? fromMe : null,
        forwarded: forwardingKnown ? forwarded : null, quoted };
    })(),
    nativeMetadata,
    mediaUrls,
'''
PHOTO_ORIGIN_TEST = '''
import { extractBridgeEvent, mediaPayloadForFile } from "./scripts/whatsapp-bridge/bridge_helpers.js";
import assert from "node:assert/strict";
const base = {chatId: "fixture-chat@lid", senderId: "fixture-member@lid", senderNumber: "fixture", botIds: []};
const event = await extractBridgeEvent({...base, msg: {
  key: {id: "fixture-mid", fromMe: false, remoteJid: base.chatId},
  message: {conversation: "/photo fixture"}
}});
assert.equal(event.airaPhotoOrigin.provenance, "authored");
assert.equal(event.airaPhotoOrigin.text, "/photo fixture");
const image = mediaPayloadForFile({buffer: Buffer.from("fixture"), filePath: "photo.png", mediaType: "image"});
assert.equal(image.mimetype, "image/png");
assert.equal(image.image.toString(), "fixture");
'''

STICKER_TEST = '''import asyncio
from plugins.platforms.whatsapp.adapter import WhatsAppAdapter
adapter = object.__new__(WhatsAppAdapter)
seen = []
async def fake(chat_id, path, kind, caption=None, *rest):
    seen.append((kind, caption))
adapter._send_media_to_bridge = fake
for path in ("/data/characters/x/stickers/a.webp", "/data/pictures/a.webp", "/data/stickers/a.png"):
    asyncio.run(adapter.send_image_file("chat", path, "words"))
assert seen == [("sticker", None), ("image", "words"), ("image", "words")], seen
'''


REPLY_TEST = '''from gateway.platforms.whatsapp_common import WhatsAppBehaviorMixin as M
m = object.__new__(M)
bots = ["1234:12@s.whatsapp.net", "9876:3@lid"]
assert m._message_is_reply_to_bot({"quotedParticipant": "9876@lid", "botIds": bots})
assert m._message_is_reply_to_bot({"quotedParticipant": "1234@s.whatsapp.net", "botIds": bots})
assert m._message_is_reply_to_bot({"quotedParticipant": "9876:3@lid", "botIds": bots})
assert not m._message_is_reply_to_bot({"quotedParticipant": "5555@lid", "botIds": bots})
assert not m._message_is_reply_to_bot({"quotedParticipant": "", "botIds": bots})
assert not m._message_is_reply_to_bot({"quotedParticipant": "9876@lid", "botIds": []})
'''


VOICE_FROM_CORE_TEST = '''import json, os, sys, tempfile
from pathlib import Path
sys.path.insert(0, str(Path(os.path.expanduser(os.environ.get("HERMES_HOME", "~/.hermes"))) / "scripts"))
from brain import chatflags
with tempfile.TemporaryDirectory() as d:
    (Path(d) / "gateway").mkdir()
    (Path(d) / "gateway" / "chats.json").write_text(
        json.dumps({"version": 1, "chats": {"0000000000@lid": {"voice": "all", "reactions": True}}}),
        encoding="utf-8",
    )
    os.environ["AIRA_HOST_DATA_DIR"] = d
    assert chatflags.voice_mode("0000000000@lid") == "all"
    assert chatflags.voice_mode("1234567890@s.whatsapp.net") == "off"
'''


NAME_CALL_FROM_CORE_TEST = '''import json, os, sys, tempfile
from pathlib import Path
sys.path.insert(0, str(Path(os.path.expanduser(os.environ.get("HERMES_HOME", "~/.hermes"))) / "scripts"))
from brain import chatflags
from gateway.platforms.whatsapp_common import WhatsAppBehaviorMixin as M
with tempfile.TemporaryDirectory() as d:
    (Path(d) / "gateway").mkdir()
    (Path(d) / "gateway" / "chats.json").write_text(
        json.dumps({
            "version": 1,
            "chats": {
                "0000000000@g.us": {"names": ["Taiga"]},
                "12345678901@g.us": {"free": True},
            },
        }),
        encoding="utf-8",
    )
    os.environ["AIRA_HOST_DATA_DIR"] = d
    assert chatflags.names("0000000000@g.us") == ["Taiga"]
    assert chatflags.names("123456789012@g.us") == []
    assert chatflags.free("12345678901@g.us") is True
    assert chatflags.free("0000000000@g.us") is False
    m = object.__new__(M)
    m._mention_patterns = []
    m._is_broadcast_chat = lambda _: False
    m._is_group_allowed = lambda _: True
    m._whatsapp_free_response_chats = lambda: set()
    m._whatsapp_require_mention = lambda: True
    m._message_is_reply_to_bot = lambda _: False
    m._message_mentions_bot = lambda _: False
    assert m._message_matches_mention_patterns({"chatId": "0000000000@g.us", "body": "TAIGA, hi"})
    assert not m._message_matches_mention_patterns({"chatId": "0000000000@g.us", "body": "taigabox"})
    assert m._should_process_message({"chatId": "0000000000@g.us", "isGroup": True, "body": "hey taiga!"})
    assert not m._should_process_message({"chatId": "0000000000@g.us", "isGroup": True, "body": "hello"})
    assert m._should_process_message({"chatId": "12345678901@g.us", "isGroup": True, "body": "hello"})
    assert not m._should_process_message({"chatId": "123456789012@g.us", "isGroup": True, "body": "taiga"})
'''


PASSIVE_REACTIONS_TEST = '''import sys, types
from gateway.platforms.whatsapp_common import WhatsAppBehaviorMixin as M
seen = []
fake_brain = types.ModuleType("brain")
fake_reactions = types.ModuleType("brain.reactions")
fake_reactions.react_to = lambda data: seen.append(data)
fake_brain.reactions = fake_reactions
sys.modules["brain"] = fake_brain
sys.modules["brain.reactions"] = fake_reactions
m = object.__new__(M)
m._mention_patterns = []
m._is_broadcast_chat = lambda _: False
m._is_group_allowed = lambda _: True
m._whatsapp_free_response_chats = lambda: set()
m._whatsapp_require_mention = lambda: True
m._message_is_reply_to_bot = lambda _: False
m._message_mentions_bot = lambda _: False
m._message_matches_mention_patterns = lambda d: "wakeword" in str(d.get("body") or "").lower()
unaddressed = {"chatId": "0000000000@g.us", "isGroup": True, "body": "making ramen"}
addressed = {"chatId": "12345678901@g.us", "isGroup": True, "body": "hey wakeword"}
assert m._should_process_message(unaddressed) is False
assert seen == [unaddressed]
assert m._should_process_message(addressed) is True
assert seen == [unaddressed]
def boom(_data):
    raise RuntimeError("boom")
fake_reactions.react_to = boom
assert m._should_process_message(unaddressed) is False
'''

AUTOFETCH_TEST = '''import ast, sys, types
tree = ast.parse(open(sys.argv[1], encoding="utf-8").read())
fn = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "_aira_autofetch")
scope = {}
exec(compile(ast.Module(body=[fn], type_ignores=[]), "adapter", "exec"), scope)
fake_brain = types.ModuleType("brain")
fake = types.ModuleType("brain.autofetch")
fake.offer = lambda adapter, data: None
fake_brain.autofetch = fake
sys.modules["brain"] = fake_brain
sys.modules["brain.autofetch"] = fake
assert scope["_aira_autofetch"]() is fake
'''

DM_AUTOFETCH_TEST = r'''import ast, sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock
tree = ast.parse(Path(sys.argv[1]).read_text(encoding="utf-8"))
# Execute the installed hook between event construction and return, in isolation from adapter imports and I/O.
body = next(n.body for n in ast.walk(tree) if isinstance(n, ast.Try)
            and any(isinstance(s, ast.Assign) and "MessageEvent(" in ast.unparse(s.value) for s in n.body)
            and any(isinstance(s, ast.Try) and "_is_sender_authorized" in ast.unparse(s) for s in n.body))
event, hook, ret = body[-3:]
assert isinstance(event, ast.Assign) and "MessageEvent(" in ast.unparse(event.value)
assert isinstance(hook, ast.Try) and isinstance(ret, ast.Return) and ast.unparse(ret.value) == ast.unparse(event.targets[0])
compiled = compile(ast.Module(body=[hook], type_ignores=[]), "adapter", "exec")
source = SimpleNamespace(user_id="synthetic-user", chat_id="synthetic-chat", chat_type="dm")
adapter, helper = Mock(), Mock()
data = {"isGroup": False}
scope = {"self": adapter, "data": data, "source": source, "_aira_autofetch": lambda: helper}
for authorized in (False, None, True):
    adapter._is_sender_authorized.return_value = authorized
    exec(compiled, scope)
    if authorized:
        helper.offer.assert_called_once_with(adapter, data, accepted=True)
    else:
        helper.offer.assert_not_called()
adapter._is_sender_authorized.assert_called_with(source.user_id, "dm", source.chat_id)
helper.reset_mock()
source.chat_type = "group"
exec(compiled, scope)
helper.offer.assert_not_called()
source.chat_type = "dm"
helper.offer.side_effect = TypeError("old helper")
exec(compiled, scope)
'''

GROUP_AUTOFETCH_TEST = r'''import ast, asyncio, sys
from unittest.mock import Mock
tree = ast.parse(open(sys.argv[1], encoding="utf-8").read())
fn = next(n for n in ast.walk(tree) if isinstance(n, ast.AsyncFunctionDef) and n.name == "_build_message_event")
# Execute the inbound gate without the rest of the event builder's I/O.
try_body = next(s.body for s in fn.body if isinstance(s, ast.Try))
stop = next(i for i, s in enumerate(try_body) if "not should_process" in ast.unparse(s))
fn.body = try_body[:stop + 1] + ast.parse("return data").body
fn.args.args[1].annotation = None
fn.returns = None
helper, adapter = Mock(), Mock()
scope = {"_aira_autofetch": lambda: helper}
exec(compile(ast.fix_missing_locations(ast.Module(body=[fn], type_ignores=[])), "adapter", "exec"), scope)
for group in (True, False):
    for addressed in (True, False):
        helper.reset_mock()
        adapter._should_process_message.return_value = addressed
        data = {"isGroup": group, "body": "https://x.com/example/status/1"}
        assert asyncio.run(scope[fn.name](adapter, data)) == (data if addressed else None)
        if group:
            helper.offer.assert_called_once()
            assert helper.offer.call_args.args == (adapter, data)
            # autofetch-addressed, applied on top, adds the gate's decision.
            assert helper.offer.call_args.kwargs in ({}, {"addressed": addressed})
        else:
            helper.offer.assert_not_called()
helper.offer.side_effect = RuntimeError("unavailable")
adapter._should_process_message.return_value = True
data = {"isGroup": True}
assert asyncio.run(scope[fn.name](adapter, data)) == data
'''

AUTOFETCH_ADDRESSED_V1_FIND = '''                    if _af is not None:
                        _af.offer(self, data)
                except Exception:
                    pass
'''
AUTOFETCH_ADDRESSED_V1_REPLACE = '''                    if _af is not None:
                        # [aira] autofetch-addressed: the gate's decision lets the core explain a failed link.
                        _af.offer(self, data, addressed=bool(should_process))
                except Exception:
                    pass
'''

ADDRESSED_AUTOFETCH_TEST = GROUP_AUTOFETCH_TEST.replace(
    'assert helper.offer.call_args.kwargs in ({}, {"addressed": addressed})',
    'assert helper.offer.call_args.kwargs == {"addressed": addressed}',
) + r'''
# An older helper without the argument still gets the plain call.
def old_offer(adapter_, data_, **kwargs):
    if kwargs:
        raise TypeError("unexpected keyword argument")
    old_offer.calls.append((adapter_, data_))
old_offer.calls = []
helper.offer.side_effect = old_offer
adapter._should_process_message.return_value = False
data = {"isGroup": True, "body": "https://x.com/example/status/1"}
assert asyncio.run(scope[fn.name](adapter, data)) is None
assert old_offer.calls == [(adapter, data)]
'''

GROUP_CONTEXT_TEST = r'''import ast, asyncio, sys, types
from unittest.mock import Mock
tree = ast.parse(open(sys.argv[1], encoding="utf-8").read())
fn = next(n for n in ast.walk(tree) if isinstance(n, ast.AsyncFunctionDef) and n.name == "_build_message_event")
# Execute the inbound gate without the rest of the event builder's I/O.
try_body = next(s.body for s in fn.body if isinstance(s, ast.Try))
stop = next(i for i, s in enumerate(try_body) if "not should_process" in ast.unparse(s))
fn.body = try_body[:stop + 1] + ast.parse("return data").body
fn.args.args[1].annotation = None
fn.returns = None
helper, adapter = Mock(), Mock()
fake_brain = types.ModuleType("brain")
fake_brain.context = helper
prev_brain, prev_ctx = sys.modules.get("brain"), sys.modules.get("brain.context")
sys.modules["brain"] = fake_brain
sys.modules["brain.context"] = helper
try:
    scope = {"_aira_autofetch": lambda: None}
    exec(compile(ast.fix_missing_locations(ast.Module(body=[fn], type_ignores=[])), "adapter", "exec"), scope)
    for group in (True, False):
        for addressed in (True, False):
            helper.reset_mock()
            adapter._should_process_message.return_value = addressed
            data = {"isGroup": group, "body": "hello"}
            assert asyncio.run(scope[fn.name](adapter, data)) == (data if addressed else None)
            if group:
                helper.offer.assert_called_once_with(data, addressed=addressed)
            else:
                helper.offer.assert_not_called()
    helper.offer.side_effect = RuntimeError("unavailable")
    adapter._should_process_message.return_value = True
    data = {"isGroup": True}
    assert asyncio.run(scope[fn.name](adapter, data)) == data
finally:
    if prev_brain is None:
        sys.modules.pop("brain", None)
    else:
        sys.modules["brain"] = prev_brain
    if prev_ctx is None:
        sys.modules.pop("brain.context", None)
    else:
        sys.modules["brain.context"] = prev_ctx
'''


ORDINARY_FINAL = '''                    result = await delivery_adapter._send_with_retry(
                        chat_id=event.source.chat_id,
                        content=text_content,
                        reply_to=_reply_anchor,
                        metadata=_final_thread_metadata,
                    )
'''
ORDINARY_POST = '''                async with self._http_session.post(
                    f"http://127.0.0.1:{self._bridge_port}/send",
                    json=payload,
'''
ORDINARY_RESPONSE = '''                        last_message_id = data.get("messageId")
                        if last_message_id:
'''
ORDINARY_BRIDGE = '''      messageId: messageIds[messageIds.length - 1],
      messageIds,
'''


def _ordinary_revision(photo):
    """Keep the previous reversible patch definition for an exact in-place upgrade."""
    previous = photo.copy()
    edits = []
    for before, after in previous["edits"]:
        if before == PHOTO_RUNNER_HANDLE_FIND:
            after = after.replace("        event.text = handled.text\n",
                "        event._aira_ordinary_unmodified = handled is event and handled.text == original_text\n"
                "        event.text = handled.text\n")
        elif before in (PHOTO_BASE_MERGE_FIND, PHOTO_ADAPTER_MERGE_FIND):
            indent = "        " if before == PHOTO_BASE_MERGE_FIND else "            "
            anchor = indent + "existing._aira_photo_hooks_checked ="
            after = after.replace(anchor, indent + "existing._aira_ordinary_pass = None\n"
                + indent + "event._aira_ordinary_pass = None\n" + anchor)
        edits.append((before, after))
    edits.extend([
        (ORDINARY_FINAL, '''                    from contextlib import nullcontext
                    _passed = getattr(event, "_aira_ordinary_pass", None)
                    with (_passed.final_send(event, delivery_adapter, text_content)
                          if _passed is not None and not is_ephemeral_response and delivery_adapter is self
                          else nullcontext()):
''' + "".join("    " + line for line in ORDINARY_FINAL.splitlines(keepends=True))),
        (ORDINARY_POST, '''                _observer = getattr(self, "_aira_photo_helper", None)
                _start = getattr(_observer, "ordinary_attempt", None)
                _attempt = _start(self, content, chunks, idx, payload) if _start else None
''' + ORDINARY_POST.replace("                    json=payload,", "                    # Hash only the submitted native body.\n                    json=payload,")),
        (ORDINARY_RESPONSE, '''                        last_message_id = data.get("messageId")
                        if _attempt is not None:
                            _observer.ordinary_success(_attempt, data)
                        if last_message_id:
'''),
        (ORDINARY_BRIDGE, '''      messageId: messageIds[messageIds.length - 1],
      // [aira] legacy-photo: attest to the exact text of one successful bot-mode native send.
      airaExactBotText: WHATSAPP_MODE === 'bot' && chunks.length === 1
        && chunks[0] === message && messageIds.length === 1,
      messageIds,
'''),
    ])
    bridge = BRIDGE + "/bridge.js"
    photo.update(previous=previous, edits=tuple(edits),
                 targets=[*previous["targets"], PHOTO_BASE, ADAPTER, ADAPTER, bridge],
                 syntax_by_target={**previous["syntax_by_target"], bridge: ["node", "--check", "{target}"]})


# Keep this self-contained. Neither gateway helper may be importable during an outage.
AGENTS_FALLBACK = r'''    @staticmethod
    def _aira_offline(messages):
        import json

        try:
            path = Path(os.environ.get("HERMES_HOME", "~/.hermes")).expanduser() / "aira-agents-chats.json"
            rows = json.loads(path.read_text("utf-8"))
            if not isinstance(rows, list):
                raise ValueError
            marks = {}
            for row in rows:
                if (not isinstance(row["id"], str) or not row["id"] or type(row["on"]) is not bool
                        or not isinstance(row["outage"], str)):
                    raise ValueError
                marks[row["id"]] = row["on"]
        except FileNotFoundError:
            marks = {}  # No poll has been answered: only sign-in codes are held.
        except Exception:
            marks = None

        _COMMAND = re.compile(r"/dev(?=$|\s|[.,!?;:](?=\s|$))", re.I)
        login = re.compile(r"(?:link|yes|no)\s+(?=[a-z0-9]*[0-9])[a-z0-9]{4}", re.I | re.ASCII)
        confirm = re.compile(r"(?:send|cancel)\s+[a-z][0-9]", re.I | re.ASCII)
        # What JavaScript calls white space. The core's login parser also ignores the style marks.
        spaces = dict.fromkeys(map(ord, "\t\n\x0b\x0c\r \xa0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff"
                                   + "".join(map(chr, range(0x2000, 0x200b)))), " ")
        style = str.maketrans("", "", "`*_~")

        def identities(values):
            ids = set()
            if isinstance(values, list):
                for value in values:
                    if isinstance(value, str) and len(value.strip()) <= 256:
                        match = re.fullmatch(r"([A-Za-z0-9._+-]+)(?:[:@][0-9]+)?@(lid|s\.whatsapp\.net)", value.strip())
                        if match:
                            ids.add(f"{match[1]}@{match[2]}")
            return ids

        def _aira_maybe_agent(m):
            chat = m.get("chatId") if isinstance(m, dict) else None
            if not isinstance(chat, str):
                return False
            body = m.get("body")
            code = (m.get("isGroup") is False and isinstance(body, str)
                    and bool(login.fullmatch(body.translate(style).translate(spaces).strip(" "))))
            # A newer poll may have enabled this chat: hold a code unless its saved mark says agents are off.
            if code and (marks is None or marks.get(chat) is not False):
                return True
            if marks is not None and chat not in marks:
                return False
            bots = identities(m.get("botIds"))
            participant = m.get("quotedParticipant")
            if m.get("quotedMessageId") and (not participant or bots & identities([participant])):
                return True
            if not isinstance(body, str) or (marks is not None and not marks[chat]):
                return False
            text = body.strip()
            if m.get("isGroup") is True:
                # Match the photo helper's verified address removal and stock projection.
                cleaned = stock = body
                mentioned = identities(m.get("mentionedIds"))
                for bot in sorted(bots):
                    bare = re.escape(bot.split("@", 1)[0])
                    stock = re.sub(rf"@{bare}\b[,:\-]*\s*", "", stock)
                    if bot in mentioned:
                        # Hold an addressed command even if another mention prevents full proof.
                        if _COMMAND.match(re.sub(rf"^@{bare}(?:[,:-]+\s*|\s+)", "", text)):
                            return True
                        cleaned = re.sub(rf"(?<!\S)@{bare}(?=$|\s|[,.!?;，。！？；]|[:\-](?=\s|$))[,:\-]*\s*", "", cleaned)
                if cleaned.strip() and "@" not in cleaned and cleaned.strip() == stock.strip():
                    text = cleaned.strip()
            return bool(_COMMAND.match(text) or confirm.fullmatch(text))

        ordinary = [m for m in messages if not _aira_maybe_agent(m)]
        if len(ordinary) != len(messages):
            logging.getLogger(__name__).warning("Dropped %d held agent events", len(messages) - len(ordinary))
        return ordinary

'''

# The offline filter's lines that changed, as (released, current), to upgrade an attached gateway in place.
AGENTS_CODE_LINES = (
    (r'''        except FileNotFoundError:
            return messages
        except Exception:
            marks = None
''',
     r'''        except FileNotFoundError:
            marks = {}  # No poll has been answered: only sign-in codes are held.
        except Exception:
            marks = None
'''),
    (r'''        confirm = re.compile(r"(?:send|cancel)\s+[a-z][0-9]", re.I | re.ASCII)

        def identities''',
     r'''        confirm = re.compile(r"(?:send|cancel)\s+[a-z][0-9]", re.I | re.ASCII)
        # What JavaScript calls white space. The core's login parser also ignores the style marks.
        spaces = dict.fromkeys(map(ord, "\t\n\x0b\x0c\r \xa0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff"
                                   + "".join(map(chr, range(0x2000, 0x200b)))), " ")
        style = str.maketrans("", "", "`*_~")

        def identities'''),
    (r'''            if not isinstance(chat, str) or (marks is not None and chat not in marks):
                return False
            bots''',
     r'''            if not isinstance(chat, str):
                return False
            body = m.get("body")
            code = (m.get("isGroup") is False and isinstance(body, str)
                    and bool(login.fullmatch(body.translate(style).translate(spaces).strip(" "))))
            # A newer poll may have enabled this chat: hold a code unless its saved mark says agents are off.
            if code and (marks is None or marks.get(chat) is not False):
                return True
            if marks is not None and chat not in marks:
                return False
            bots'''),
    (r'''                return True
            body = m.get("body")
            if not isinstance(body, str)''',
     r'''                return True
            if not isinstance(body, str)'''),
    (r'''            return bool(_COMMAND.match(text) or confirm.fullmatch(text)
                        or (m.get("isGroup") is False and login.fullmatch(text)))
''',
     r'''            return bool(_COMMAND.match(text) or confirm.fullmatch(text))
'''),
)

AGENTS_FETCH = '''                        messages = await resp.json()
                        for msg_data in messages:
'''
AGENTS_FIRST = '''                        messages = await resp.json()
                        # [aira] agents-first v2: before context, autofetch, batching and Hermes.
                        try:
                            from gateway import aira_agents as _agents
                            messages = await _agents.before_hermes(self, messages)
                        except Exception:
                            messages = self._aira_offline(messages)
                        for msg_data in messages:
'''
AGENTS_STOP = '''        if self._bridge_process:
            try:
                try:
                    _terminate_bridge_process(self._bridge_process, force=False)
'''
AGENTS_CANCEL = '''        worker = getattr(getattr(self, "_aira_agents", None), "worker", None)
        if worker is not None:
            worker.cancel()
            await asyncio.gather(worker, return_exceptions=True)
        self._aira_bridge_mentions = False
        if self._bridge_process:
            # The worker has released the transport.
            try:
                try:
                    _terminate_bridge_process(self._bridge_process, force=False)
'''


def _health_edit(indent, preceding):
    prefix = " " * indent
    start = prefix + "self._poll_task = asyncio.create_task(self._poll_messages())"
    anchor = prefix + preceding + "\n"
    return (anchor + start, anchor + prefix + 'self._aira_bridge_mentions = data.get("airaMentions") is True\n' + start)


def _code_revision(agents):
    """The released agents-first overlay, whose offline filter let formatted sign-in codes through."""
    edits = []
    for before, after in agents["edits"]:
        after = after.replace("[aira] agents-first v2:", "[aira] agents-first:")
        for released, current in AGENTS_CODE_LINES:
            after = after.replace(current, released)
        edits.append((before, after))
    agents["previous"] = dict(agents, present="[aira] agents-first:", edits=tuple(edits),
                              targets=[ADAPTER] * len(edits))


def patches() -> list[dict]:
    """Every patch, in the order it is applied. Paths are relative to the gateway tree."""
    py = ["{python}", "-m", "py_compile", "{target}"]
    node = ["node", "--check", "{target}"]
    registry = [
        {
            "name": "sticker-media-type",
            "target": ADAPTER,
            "present": "[aira] sticker-media-type",
            "edits": (('''        """Send a local image file natively via bridge."""
        return await self._send_media_to_bridge(chat_id, image_path, "image", caption)
''',
                       '''        """Send a local image file natively via bridge."""
        # [aira] sticker-media-type: a .webp under a stickers/ folder goes to the
        # bridge as a sticker, which WhatsApp shows as a native sticker. Any other
        # image is sent as before. A sticker carries no caption.
        _parts = os.path.normpath(str(image_path)).split(os.sep)
        if str(image_path).lower().endswith(".webp") and "stickers" in _parts[:-1]:
            return await self._send_media_to_bridge(chat_id, image_path, "sticker", None)
        return await self._send_media_to_bridge(chat_id, image_path, "image", caption)
'''),),
            "syntax": py,
            "tests": [["{python}", "-c", STICKER_TEST]],
            "cwd": ".",
            "why": "a pack sticker reached the chat as a photo, not as a sticker",
        },
        {
            "name": "reply-to-bot-ids",
            "target": "gateway/platforms/whatsapp_common.py",
            "present": "[aira] reply-to-bot-ids",
            "edits": (('''        quoted_participant = self._normalize_whatsapp_id(data.get("quotedParticipant"))
        if not quoted_participant:
            return False
        return quoted_participant in self._bot_ids_from_message(data)
''',
                       '''        quoted_participant = self._normalize_whatsapp_id(data.get("quotedParticipant"))
        if not quoted_participant:
            return False
        # [aira] reply-to-bot-ids: the bridge keeps a device suffix on the bot's own ids, which normalising turns
        # into 1234@12@lid, while a quote names the bot as 1234@lid. Compare the user part only, as the mention
        # check does, so a reply to the bot in a group reaches the bot.
        def _bare(value):
            return str(value).split("@", 1)[0].split(":", 1)[0]

        return _bare(quoted_participant) in {_bare(b) for b in self._bot_ids_from_message(data) if b}
'''),),
            "syntax": py,
            "tests": [["{python}", "-c", REPLY_TEST]],
            "cwd": ".",
            "why": "a reply to the bot in a group was not seen as addressed to it, so the bot never answered",
        },
        {
            "name": "cron-tick-10s",
            "target": "gateway/run.py",
            "present": "[aira] cron-tick-10s",
            "edits": (
        ('''    if isinstance(cron_provider, InProcessCronScheduler):
        cron_start_kwargs["can_dispatch"] = lambda: not (
''',
         '''    if isinstance(cron_provider, InProcessCronScheduler):
        # [aira] cron-tick-10s: AIRA's reminders are one-time jobs; a 60 s tick made them up to a minute late.
        cron_start_kwargs["interval"] = 10
        cron_start_kwargs["can_dispatch"] = lambda: not (
'''),
    ),
            "syntax": py,
            "tests": [],
            "cwd": ".",
            "why": "the in-process cron ticker polled every 60 s, so a reminder could fire up to a minute late",
        },
        {
            "name": "aira-edit-jitter",
            "target": "gateway/stream_consumer.py",
            "present": "[aira-jitter]",
            "edits": (
        ('''
logger = logging.getLogger("gateway.stream_consumer")

# Sentinel to signal the stream is complete
_DONE = object()
_NEW_SEGMENT = object()
''',
         '''
logger = logging.getLogger("gateway.stream_consumer")



def _aira_jittered_interval(base):  # [aira-jitter]
    """Uniform jitter around the configured edit interval.

    Range comes from AIRA_EDIT_MIN / AIRA_EDIT_MAX (seconds). Defaults to
    2.5-3.0s: still visibly progressive, but no two gaps are identical, so the
    edit stream does not read as a metronome to WhatsApp's classifiers.
    """
    import os as _os
    import random as _random
    try:
        lo = float(_os.environ.get("AIRA_EDIT_MIN", "2.5"))
        hi = float(_os.environ.get("AIRA_EDIT_MAX", "3.0"))
    except ValueError:
        lo, hi = 2.5, 3.0
    if hi < lo:
        lo, hi = hi, lo
    if lo <= 0:
        return base
    return _random.uniform(lo, hi)

# Sentinel to signal the stream is complete
_DONE = object()
_NEW_SEGMENT = object()
'''),
        ('''        # the stream task through a longer flood cooldown before retrying.
        self._max_fallback_flood_retry_seconds = 5.0
        self._flood_strikes = 0         # Consecutive flood-control edit failures
        self._current_edit_interval = self.cfg.edit_interval  # Adaptive backoff
        self._final_response_sent = False
        # Set when the final response content was sent to the user via
        # streaming, even if the final edit (cursor removal etc.)
''',
         '''        # the stream task through a longer flood cooldown before retrying.
        self._max_fallback_flood_retry_seconds = 5.0
        self._flood_strikes = 0         # Consecutive flood-control edit failures
        self._current_edit_interval = _aira_jittered_interval(
            self.cfg.edit_interval)  # [aira-jitter]
        self._final_response_sent = False
        # Set when the final response content was sent to the user via
        # streaming, even if the final edit (cursor removal etc.)
'''),
        ('''                            self._last_sent_text = text
                        # Successful edit — reset flood strike counter
                        self._flood_strikes = 0
                        return True
                    else:
                        immediate_final_fallback = False
''',
         '''                            self._last_sent_text = text
                        # Successful edit — reset flood strike counter
                        self._flood_strikes = 0
                        self._current_edit_interval = _aira_jittered_interval(
                            self.cfg.edit_interval)  # [aira-jitter]
                        return True
                    else:
                        immediate_final_fallback = False
'''),
    ),
            "syntax": py,
            "tests": [["{python}", "-m", "pytest", "tests/gateway/test_stream_consumer.py", "-q"]],
            "cwd": ".",
            "why": "streamed edits went out at one fixed interval",
        },
        {
            "name": "inbound-sticker-as-photo",
            "target": ADAPTER,
            "present": "A WhatsApp sticker is a WebP image, so it belongs on the PHOTO",
            "edits": (
        ('''            if media_type in {"location", "live_location"}:
                msg_type = MessageType.LOCATION
            elif media_type == "sticker":
                msg_type = MessageType.STICKER
            elif data.get("hasMedia"):
                if "image" in media_type:
                    msg_type = MessageType.PHOTO
''',
         '''            if media_type in {"location", "live_location"}:
                msg_type = MessageType.LOCATION
            elif media_type == "sticker":
                # A WhatsApp sticker is a WebP image, so it belongs on the PHOTO
                # path — that is the branch that records the real MIME in
                # media_types, and vision picks attachments by MIME, not by
                # message type.
                #
                # MessageType.STICKER is produced by three adapters and consumed
                # by none, so a sticker matched no branch below and ended up as
                # media_types=["unknown"]. _event_media_is_image rejects that, so
                # the sticker was never sent to vision and the turn was described
                # to the agent as "a document ... a binary format such as PDF or
                # DOCX ... extract the document's text yourself". For a sticker.
                # It deflected because that is what it was told it had.
                msg_type = MessageType.PHOTO
            elif data.get("hasMedia"):
                if "image" in media_type:
                    msg_type = MessageType.PHOTO
'''),
    ),
            "syntax": py,
            "tests": [],
            "cwd": ".",
            "why": "a sticker a member sent was described to the model as an unreadable document",
        },
        {
            "name": "standalone-send-trim",
            "target": ADAPTER,
            "present": "_outgoing = text.strip()",
            "edits": (
        ('''            # 1) Text first (skip the /send call when this chunk is media-only
            #    or when the text is delivered as the media caption instead).
            if text.strip() and not media_caption:
                async with session.post(
                    f"http://localhost:{bridge_port}/send",
                    json={"chatId": normalized_chat_id, "message": text},
''',
         '''            # 1) Text first (skip the /send call when this chunk is media-only
            #    or when the text is delivered as the media caption instead).
            if text.strip() and not media_caption:
                # Guard the boundary, not just the producers. This condition
                # already tested `text.strip()` while sending the RAW text, so
                # any leading blank lines upstream went straight to the phone and
                # cost two lines of screen on every message.
                #
                # The router has a tidy() that exists for this, but several
                # early-return paths bypass it, and leading whitespace in a chat
                # bubble is never intentional — so it is normalised here, at the
                # last point before the wire, where no future leak can get past.
                # Logged when it fires so the upstream producer is identifiable
                # instead of merely suppressed.
                _outgoing = text.strip()
                if _outgoing != text:
                    print("[whatsapp] trimmed whitespace before send: "
                          f"{len(text) - len(_outgoing)} char(s), "
                          f"leading={text[:6]!r}", flush=True)
                text = _outgoing
                async with session.post(
                    f"http://localhost:{bridge_port}/send",
                    json={"chatId": normalized_chat_id, "message": text},
'''),
    ),
            "syntax": py,
            "tests": [],
            "cwd": ".",
            "why": "a standalone send carried leading blank lines to the phone",
        },
        {
            "name": "view-once-v2-extension",
            "target": BRIDGE + "/bridge_helpers.js",
            "present": "viewOnceMessageV2Extension",
            "edits": (
        ('''  if (content.ephemeralMessage?.message) return content.ephemeralMessage.message;
  if (content.viewOnceMessage?.message) return content.viewOnceMessage.message;
  if (content.viewOnceMessageV2?.message) return content.viewOnceMessageV2.message;
  if (content.documentWithCaptionMessage?.message) return content.documentWithCaptionMessage.message;
  if (content.templateMessage?.hydratedTemplate) return content.templateMessage.hydratedTemplate;
  if (content.buttonsMessage) return content.buttonsMessage;
''',
         '''  if (content.ephemeralMessage?.message) return content.ephemeralMessage.message;
  if (content.viewOnceMessage?.message) return content.viewOnceMessage.message;
  if (content.viewOnceMessageV2?.message) return content.viewOnceMessageV2.message;
  if (content.viewOnceMessageV2Extension?.message) return content.viewOnceMessageV2Extension.message;
  if (content.documentWithCaptionMessage?.message) return content.documentWithCaptionMessage.message;
  if (content.templateMessage?.hydratedTemplate) return content.templateMessage.hydratedTemplate;
  if (content.buttonsMessage) return content.buttonsMessage;
'''),
    ),
            "syntax": node,
            "tests": [["node", "bridge.native.test.mjs"], ["node", "bridge.aira.test.mjs"]],
            "cwd": BRIDGE,
            "why": "a view-once message in the newer wrapper arrived empty",
        },
        {
            "name": "remove-aira-trace",
            "target": BRIDGE + "/bridge.js",
            "absent": "[aira-trace]",
            "edits": (
        ("  next();\n});\n\n// [aira-trace] log every outbound call so message fragmentation can be measured\napp.use((req, res, next) => {\n  if (req.method === 'POST' && (req.path === '/send' || req.path === '/edit')) {\n    const b = req.body || {};\n    const len = (b.message || '').length;\n    try {\n      appendFileSync('/tmp/aira-bridge-trace.log', JSON.stringify({\n        path: req.path, len,\n        messageId: b.messageId || null,\n        head: (b.message || '').slice(0, 40).replace(/\\n/g, '\\\\n'),\n        t: Date.now(),\n      }) + '\\n');\n    } catch (e) {}\n  }\n  next();\n});\n\n// Poll for new messages (long-poll style)\napp.get('/messages', (req, res) => {\n  const msgs = messageQueue.splice(0, messageQueue.length);\n",
         '''  next();
});

// Poll for new messages (long-poll style)
app.get('/messages', (req, res) => {
  const msgs = messageQueue.splice(0, messageQueue.length);
'''),
    ),
            "syntax": node,
            "tests": [["node", "bridge.native.test.mjs"], ["node", "bridge.aira.test.mjs"]],
            "cwd": BRIDGE,
            "why": "the bridge wrote the start of every outgoing message to /tmp",
        },
        {
            "name": "remove-reply-prefix-test",
            "target": "tests/gateway/test_reply_to_injection.py",
            "absent": "That quote is NOT the request",
            "edits": (
        ('''    )

    assert result is not None
    # The pointer now follows their words instead of preceding them. Prepended,
    # it put up to 500 chars of a DIFFERENT, older message at the top of the turn
    # and the agent answered THAT — a quoted reminder request got answered while
    # the typed "translate this" underneath it was ignored. The disambiguation
    # this test protects is unchanged; only the order and the labelling moved.
    assert result.startswith("What's the best time to go?")
    assert '"Japan is great for culture, food, and efficiency."' in result
    assert "That quote is NOT the request" in result

@pytest.mark.asyncio
async def test_reply_prefix_still_injected_when_text_in_history():
''',
         '''    )

    assert result is not None
    assert result.startswith(
        '[Replying to: "Japan is great for culture, food, and efficiency."]'
    )
    assert result.endswith("What's the best time to go?")


@pytest.mark.asyncio
async def test_reply_prefix_still_injected_when_text_in_history():
'''),
        ('''    )

    assert result is not None
    assert result.startswith("What's the best time to go?")
    assert quoted in result
    assert "That quote is NOT the request" in result


''',
         '''    )

    assert result is not None
    assert result.startswith(f'[Replying to: "{quoted}"]')
    assert result.endswith("What's the best time to go?")


'''),
    ),
            "syntax": py,
            "tests": [["{python}", "-m", "pytest", "tests/gateway/test_reply_to_injection.py", "-q"]],
            "cwd": ".",
            "why": "the test expected a quote order the gateway no longer writes, and failed",
        },
        {
            "name": "voice-from-core",
            "target": "gateway/run.py",
            "targets": ("gateway/run.py", "gateway/platforms/base.py"),
            "present": "[aira] voice-from-core",
            "edits": (
        ('''        chat_id = event.source.chat_id
        voice_key = self._voice_key(event.source.platform, chat_id)
        voice_mode = self._voice_mode.get(voice_key)
        is_voice_input = (event.message_type == MessageType.VOICE)
''',
         '''        chat_id = event.source.chat_id
        voice_key = self._voice_key(event.source.platform, chat_id)
        voice_mode = self._voice_mode.get(voice_key)
        # [aira] voice-from-core: WhatsApp voice mode comes from the core's chats.json.
        if str(getattr(event.source.platform, "value", event.source.platform) or "").lower() == "whatsapp":
            try:
                from brain import chatflags
                voice_mode = chatflags.voice_mode(chat_id)
            except Exception:
                voice_mode = "off"
        is_voice_input = (event.message_type == MessageType.VOICE)
'''),
        ('''        if chat_id in self._auto_tts_enabled_chats:
''',
         '''        # [aira] voice-from-core: WhatsApp auto-TTS follows the core's chats.json.
        if str(getattr(getattr(self, "platform", None), "value", getattr(self, "platform", None)) or "").lower() == "whatsapp":
            try:
                from brain import chatflags
                return chatflags.voice_mode(chat_id) == "all"
            except Exception:
                return False
        elif chat_id in self._auto_tts_enabled_chats:
'''),
    ),
            "syntax": py,
            "tests": [["{python}", "-c", VOICE_FROM_CORE_TEST]],
            "cwd": ".",
            "why": "WhatsApp voice mode was stored in gateway state instead of following the core's chats.json",
        },
        {
            "name": "name-call-from-core",
            "target": "gateway/platforms/whatsapp_common.py",
            "present": "[aira] name-call-from-core",
            "edits": (
        ('''    def _message_matches_mention_patterns(self, data: Dict[str, Any]) -> bool:
        if not self._mention_patterns:
            return False
        body = str(data.get("body") or "")
        return any(pattern.search(body) for pattern in self._mention_patterns)
''',
         '''    def _message_matches_mention_patterns(self, data: Dict[str, Any]) -> bool:
        body = str(data.get("body") or "")
        if self._mention_patterns and any(pattern.search(body) for pattern in self._mention_patterns):
            return True
        # [aira] name-call-from-core: also wake on the chat's own name-call names from chats.json.
        chat_id = str(data.get("chatId") or "")
        if not chat_id or not body:
            return False
        try:
            from brain import chatflags
            chat_names = chatflags.names(chat_id)
        except Exception:
            return False
        return any(
            name and re.search(rf"(?<![^\\W_]){re.escape(name)}(?![^\\W_])", body, re.IGNORECASE)
            for name in chat_names
        )
'''),
        ('''        # Group messages: check mention / free-response settings
        chat_id = str(data.get("chatId") or "")
        if chat_id in self._whatsapp_free_response_chats():
            return True
        if not self._whatsapp_require_mention():
            return True
''',
         '''        # Group messages: check mention / free-response settings
        chat_id = str(data.get("chatId") or "")
        if chat_id in self._whatsapp_free_response_chats():
            return True
        # [aira] name-call-from-core: wake on every message in a group with free: true in chats.json.
        try:
            from brain import chatflags
            if chatflags.free(chat_id):
                return True
        except Exception:
            pass
        if not self._whatsapp_require_mention():
            return True
'''),
    ),
            "syntax": py,
            "tests": [["{python}", "-c", NAME_CALL_FROM_CORE_TEST]],
            "cwd": ".",
            "why": "per-chat name-call names and free-response groups live in the core's chats.json",
        },
        {
            "name": "name-call-only-from-core",
            "target": "gateway/platforms/whatsapp_common.py",
            "present": "[aira] name-call-only-from-core",
            "edits": (
        ('''        if self._mention_patterns and any(pattern.search(body) for pattern in self._mention_patterns):
            return True
        # [aira] name-call-from-core:''',
         '''        # [aira] name-call-only-from-core: the global patterns no longer wake a WhatsApp chat. Only the names the
        # core lists for a chat with name call on do, so a chat with it off never shows typing for a name.
        # [aira] name-call-from-core:'''),
    ),
            "syntax": py,
            "tests": [],
            "cwd": ".",
            "why": "the global name patterns woke every group, so a chat with name call off showed typing and sent nothing",
        },
        {
            "name": "passive-reactions",
            "target": "gateway/platforms/whatsapp_common.py",
            "present": "[aira] passive-reactions",
            "edits": (
        ('''        if self._message_is_reply_to_bot(data):
            return True
        if self._message_mentions_bot(data):
            return True
        return self._message_matches_mention_patterns(data)
''',
         '''        if self._message_is_reply_to_bot(data):
            return True
        if self._message_mentions_bot(data):
            return True
        # [aira] passive-reactions: unaddressed group messages still reach brain.reactions.
        if self._message_matches_mention_patterns(data):
            return True
        try:
            from brain import reactions
            reactions.react_to(data)
        except Exception:
            pass
        return False
'''),
    ),
            "syntax": py,
            "tests": [["{python}", "-c", PASSIVE_REACTIONS_TEST]],
            "cwd": ".",
            "why": "unaddressed group messages never reached brain.reactions",
        },
        {
            "name": "autofetch-from-core",
            "target": ADAPTER,
            "present": "[aira] autofetch-from-core",
            "edits": (('''        import importlib
        return importlib.import_module("hermes_plugins.social.autofetch")
''',
                       '''        # [aira] autofetch-from-core: the core reads the post links and
        # brain.autofetch sends their media (docs/trd/system.md#autofetch).
        import importlib
        return importlib.import_module("brain.autofetch")
'''),),
            "syntax": py,
            "tests": [["{python}", "-c", AUTOFETCH_TEST, "{target}"]],
            "cwd": ".",
            "why": "the old core's plugin sent a Threads avatar and one image of six",
        },
        {
            "name": "autofetch-dm",
            "target": ADAPTER,
            "present": "[aira] autofetch-dm",
            "edits": (('''            return MessageEvent(
                text=body,
                message_type=msg_type,
                source=source,
                raw_message=data,
                message_id=data.get("messageId"),
                media_urls=cached_urls,
                media_types=media_types,
                metadata=metadata,
                reply_to_message_id=reply_to_message_id,
                reply_to_text=reply_to_text,
                reply_to_author_id=reply_to_author_id,
                reply_to_is_own_message=reply_to_is_own_message,
            )
''',
                       '''            _aira_event = MessageEvent(
                text=body,
                message_type=msg_type,
                source=source,
                raw_message=data,
                message_id=data.get("messageId"),
                media_urls=cached_urls,
                media_types=media_types,
                metadata=metadata,
                reply_to_message_id=reply_to_message_id,
                reply_to_text=reply_to_text,
                reply_to_author_id=reply_to_author_id,
                reply_to_is_own_message=reply_to_is_own_message,
            )
            # [aira] autofetch-dm: an accepted DM is offered once its event is built and the adapter authorizes its
            # sender. A legacy, missing or failing helper never stops the reply.
            try:
                _af = _aira_autofetch()
                if (
                    _af is not None
                    and source.chat_type == "dm"
                    and self._is_sender_authorized(source.user_id, source.chat_type, source.chat_id) is True
                ):
                    _af.offer(self, data, accepted=True)
            except Exception:
                pass
            return _aira_event
'''),),
            "syntax": py,
            "tests": [["{python}", "-c", DM_AUTOFETCH_TEST, "{target}"]],
            "cwd": ".",
            "why": "an accepted DM never reached brain.autofetch; only dropped group messages were offered",
        },
        {
            "name": "autofetch-all-groups",
            "target": ADAPTER,
            "present": "[aira] autofetch-all-groups",
            "edits": (('''            if not self._should_process_message(data):
                # [aira] Group auto-fetch: see plugins/social/autofetch.py in
                # the Waifu repo. Offered in memory, still dropped here.
                _af = _aira_autofetch()
                if _af is not None:
                    _af.offer(self, data)
                return None
''',
                       '''            should_process = self._should_process_message(data)
            # [aira] autofetch-all-groups: offer once regardless of the mention gate's reply decision.
            if data.get("isGroup"):
                try:
                    _af = _aira_autofetch()
                    if _af is not None:
                        _af.offer(self, data)
                except Exception:
                    pass
            if not should_process:
                return None
'''),),
            "syntax": py,
            "tests": [["{python}", "-c", GROUP_AUTOFETCH_TEST, "{target}"]],
            "cwd": ".",
            "why": "addressed group messages skipped autofetch even when the chat opted in",
        },
        {
            "name": "context-from-core",
            "target": ADAPTER,
            "present": "[aira] context-from-core",
            "edits": (('''            if not should_process:
                return None
''',
                       '''            # [aira] context-from-core: forward group messages to brain.context with the gate decision.
            if data.get("isGroup"):
                try:
                    from brain import context as _aira_context
                    _aira_context.offer(data, addressed=bool(should_process))
                except Exception:
                    pass
            if not should_process:
                # [aira] context-from-core: the reply gate is unchanged.
                return None
'''),),
            "syntax": py,
            "tests": [["{python}", "-c", GROUP_CONTEXT_TEST, "{target}"]],
            "cwd": ".",
            "why": "unaddressed group messages were dropped before the core could record them for context chaining",
        },
        {
            "name": "autofetch-addressed",
            "target": ADAPTER,
            "present": "[aira] autofetch-addressed v2",
            # The first version, without the older-helper fallback, is upgraded in place.
            "previous": {
                "present": "[aira] autofetch-addressed:",
                "targets": [ADAPTER],
                "edits": ((AUTOFETCH_ADDRESSED_V1_FIND, AUTOFETCH_ADDRESSED_V1_REPLACE),),
            },
            "edits": (('''                    if _af is not None:
                        _af.offer(self, data)
                except Exception:
                    pass
''',
                       '''                    if _af is not None:
                        # [aira] autofetch-addressed v2: the gate's decision lets the core explain a failed link.
                        try:
                            _af.offer(self, data, addressed=bool(should_process))
                        except TypeError:
                            # An older brain.autofetch takes no gate decision: keep plain autofetch working.
                            _af.offer(self, data)
                except Exception:
                    pass
'''),),
            "syntax": py,
            "tests": [["{python}", "-c", ADDRESSED_AUTOFETCH_TEST, "{target}"]],
            "cwd": ".",
            "why": "a group link that sent nothing was never explained, because the core could not tell whether the message addressed AIRA",
        },
        {
            "name": "agents-first",
            "target": ADAPTER,
            "present": "[aira] agents-first v2:",
            "edits": ((AGENTS_FETCH, AGENTS_FIRST),
                      (AGENTS_STOP, AGENTS_CANCEL),
                      ('    async def disconnect(self) -> None:\n',
                       AGENTS_FALLBACK + '    async def disconnect(self) -> None:  # stop agent delivery too\n'),
                      _health_edit(36, "self._http_session = aiohttp.ClientSession()"),
                      _health_edit(12, "# Start message polling task")),
            "syntax": py,
            "tests": [],
            "cwd": ".",
            "opt_in": True,
            "why": "agent messages must leave the raw poll before ordinary processing",
        },
        {
            "name": "bridge-mentions",
            "target": BRIDGE + "/bridge.js",
            "present": "[aira] bridge-mentions:",
            "edits": (("""        messageStore,
      });
      const sent = await sendWithTimeout(chatId, payload, options);
""", """        messageStore,
      });
      // [aira] bridge-mentions: keep the original payload and quote options for ordinary sends.
      if (Array.isArray(req.body.mentions)) payload.mentions = req.body.mentions;
      const sent = await sendWithTimeout(chatId, payload, options);
"""),
                      ("""    scriptHash: SCRIPT_HASH,
    sendReadReceipts: SEND_READ_RECEIPTS,
""", """    scriptHash: SCRIPT_HASH,
    airaMentions: true,
    sendReadReceipts: SEND_READ_RECEIPTS,
""")),
            "syntax": node,
            "tests": [],
            "cwd": ".",
            "opt_in": True,
            "why": "native agent deliveries can mention the requester",
        },
        {
            "name": "legacy-photo",
            "target": ADAPTER,
            "targets": [ADAPTER] * 5 + [PHOTO_BRIDGE, PHOTO_RUNNER, PHOTO_RUNNER, PHOTO_BASE, PHOTO_BASE],
            "present": "[aira] legacy-photo:",
            "edits": ((PHOTO_POLL_FIND, PHOTO_POLL_REPLACE),
                      (PHOTO_EVENT_FIND, PHOTO_EVENT_REPLACE),
                      (PHOTO_STOP_FIND, PHOTO_STOP_REPLACE),
                      (PHOTO_BUBBLE_FIND, PHOTO_BUBBLE_REPLACE),
                      (PHOTO_ADAPTER_MERGE_FIND, PHOTO_ADAPTER_MERGE_REPLACE),
                      (PHOTO_ORIGIN_FIND, PHOTO_ORIGIN_REPLACE),
                      (PHOTO_RUNNER_HOOK_FIND, PHOTO_RUNNER_HOOK_REPLACE),
                      (PHOTO_RUNNER_HANDLE_FIND, PHOTO_RUNNER_HANDLE_REPLACE),
                      (PHOTO_BASE_EVENT_FIND, PHOTO_BASE_EVENT_REPLACE),
                      (PHOTO_BASE_MERGE_FIND, PHOTO_BASE_MERGE_REPLACE)),
            "syntax": ["{python}", "-S", "-m", "py_compile", "{target}"],
            "syntax_by_target": {PHOTO_BRIDGE: node},
            "tests": [["node", "--input-type=module", "-e", PHOTO_ORIGIN_TEST]],
            "cwd": ".",
            "photo_pin": True,
            "opt_in": True,
            "why": "one admitted native event owns its photo claim before Hermes can merge or answer it",
        },
    ]
    _ordinary_revision(registry[-1])
    _code_revision(next(p for p in registry if p["name"] == "agents-first"))
    return registry


def _argv(cmd: list[str], tree: Path, target: Path, python: str) -> list[str]:
    return [part.replace("{python}", python).replace("{target}", str(target)) for part in cmd]


def is_applied(patch: dict, text: str) -> bool:
    if "present" in patch:
        return patch["present"] in text
    return patch["absent"] not in text


def photo_originals(files, photo=None):
    """Undo only complete, byte-exact overlays before hashing the seven sources."""
    originals = files.copy()
    names = ("context-from-core", "autofetch-addressed", "agents-first", "bridge-mentions")
    overlays = [p for p in patches() if p["name"] in names]
    overlays += [p["previous"] for p in overlays if p["name"] == "agents-first"]
    if photo is not None:
        overlays.append(photo)
    for overlay in overlays:
        targets = overlay.get("targets") or [overlay["target"]] * len(overlay["edits"])
        if not any(overlay["present"].encode() in originals[rel] for rel in targets):
            continue
        for rel, (before, after) in reversed(list(zip(targets, overlay["edits"]))):
            if originals[rel].count(after.encode()) != 1:
                raise ValueError("incomplete gateway overlay")
            originals[rel] = originals[rel].replace(after.encode(), before.encode(), 1)
    return originals


def photo_hashes(files):
    return tuple(hashlib.sha256(files[rel]).hexdigest() for rel in PHOTO_FILES)


def _photo_source_supported(patch, tree, texts):
    """Compare the reviewed files, reconstructing originals only for a fully applied patch."""
    try:
        head = subprocess.check_output(["git", "-C", str(tree), "rev-parse", "HEAD"],
                                       text=True, stderr=subprocess.DEVNULL).strip()
        if head != PHOTO_PIN:
            return False
        helper = tree / "gateway/aira_legacy_photo.py"
        if helper.resolve() != helper or helper.read_bytes() != Path(__file__).with_name("legacy_photo.py").read_bytes():
            return False
        files = {}
        for rel in PHOTO_FILES:
            path = tree / rel
            if path.resolve() != path:
                return False
            files[rel] = texts[rel].encode("utf-8") if rel in texts else path.read_bytes()
        return photo_hashes(photo_originals(files, patch)) in PHOTO_BASELINES
    except (OSError, subprocess.SubprocessError, ValueError):
        return False


def _agent_source_supported(tree, texts):
    """Require both reviewed helpers and a supported tree in either photo revision."""
    helper = tree / "gateway/aira_agents.py"
    try:
        if helper.resolve() != helper or helper.read_bytes() != Path(__file__).with_name("aira_agents.py").read_bytes():
            return False
    except OSError:
        return False
    current = next(p for p in patches() if p["name"] == "legacy-photo")
    return any(_photo_source_supported(photo, tree, texts) for photo in (current, current["previous"]))


def apply_patch(patch: dict, tree: Path, *, check_only: bool, python: str) -> bool:
    """Applies one patch. True when it is in place afterwards."""
    name = patch["name"]
    edit_targets = list(patch.get("targets") or [patch["target"]] * len(patch["edits"]))
    unique_rels = list(dict.fromkeys(edit_targets))
    files = {rel: tree / rel for rel in unique_rels}
    for rel, target in files.items():
        if not target.exists():
            print(f"  {name}: TARGET MISSING: {target}")
            return False
        if patch.get("photo_pin") and target.resolve() != target:
            print(f"  {name}: UNSUPPORTED (indirect source file)")
            return False
    exact_bytes = patch.get("photo_pin") or name in ("agents-first", "bridge-mentions", "context-from-core")
    try:
        texts = {rel: target.read_text(encoding="utf-8") if not exact_bytes
                 else target.read_bytes().decode("utf-8") for rel, target in files.items()}
    except (OSError, UnicodeError):
        print(f"  {name}: UNSUPPORTED (unreadable source)")
        return False
    previous = patch.get("previous")
    if previous:
        old = {rel: texts[rel] for rel in previous["targets"]}
        if all(is_applied(previous, body) for body in old.values()) and (
            not previous.get("photo_pin") or _photo_source_supported(previous, tree, old)
        ):
            for rel, (before, after) in reversed(list(zip(previous["targets"], previous["edits"]))):
                texts[rel] = texts[rel].replace(after, before, 1)
    if name in ("agents-first", "bridge-mentions") and not _agent_source_supported(tree, texts):
        print(f"  {name}: UNSUPPORTED (source pin, reviewed files or helper differs)")
        return False
    if patch.get("photo_pin") and not _photo_source_supported(patch, tree, texts):
        print(f"  {name}: UNSUPPORTED (source pin, reviewed files or helper differs)")
        return False
    if all(is_applied(patch, texts[rel]) for rel in unique_rels):
        if name in ("agents-first", "bridge-mentions") and any(
            texts[rel].count(after) != 1 for rel, (_, after) in zip(edit_targets, patch["edits"])
        ):
            print(f"  {name}: UNSUPPORTED (incomplete overlay)")
            return False
        print(f"  {name}: already applied")
        return True
    print(f"  {name}: ABSENT ({patch['why']})")
    if check_only:
        return False

    # Every anchor is checked before anything is written: a partial edit neither works nor looks broken.
    for i, (rel, (find, _)) in enumerate(zip(edit_targets, patch["edits"]), 1):
        count = texts[rel].count(find)
        if count != 1:
            print(f"  {name}: ABORT: anchor {i} found {count} times, expected 1. "
                  f"Upstream changed {files[rel].name}; re-derive this patch by hand. Nothing was written.")
            return False

    stamp = f".bak-{datetime.now():%Y%m%d-%H%M%S-%f}"
    backups = {}
    outs = dict(texts)
    for rel, target in files.items():
        backup = target.with_name(target.name + stamp)
        shutil.copy2(target, backup)
        backups[rel] = backup
    for rel, (find, replace) in zip(edit_targets, patch["edits"]):
        outs[rel] = outs[rel].replace(find, replace, 1)
    for rel, target in files.items():
        target.write_text(outs[rel], encoding="utf-8")

    def revert(reason: str) -> bool:
        for rel, target in files.items():
            shutil.copy2(backups[rel], target)
        backup_names = ", ".join(b.name for b in backups.values())
        print(f"  {name}: FAILED ({reason}), restored from {backup_names}")
        return False

    cwd = tree / patch["cwd"]
    syntax_cmds = [_argv(patch.get("syntax_by_target", {}).get(rel, patch["syntax"]),
                         tree, files[rel], python) for rel in unique_rels]
    test_cmds = [_argv(cmd, tree, files[unique_rels[0]], python) for cmd in patch["tests"]]
    for argv in [*syntax_cmds, *test_cmds]:
        try:
            run = subprocess.run(argv, cwd=cwd, capture_output=True, text=True, timeout=300)
        except (OSError, subprocess.TimeoutExpired) as error:
            return revert(f"{argv[0]}: {error}")
        if run.returncode != 0:
            tail = (run.stdout + run.stderr).strip().splitlines()[-3:]
            return revert(" | ".join(tail) or f"exit {run.returncode}")
    backup_names = ", ".join(b.name for b in backups.values())
    print(f"  {name}: applied, syntax and tests OK (backup {backup_names})")
    return True


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--hermes-agent", metavar="PATH", required=True, type=Path,
                        help="the gateway tree to patch, for example ~/.hermes-staging/hermes-agent")
    parser.add_argument("--check", action="store_true", help="report only")
    parser.add_argument("--only", metavar="NAME", help="apply one patch")
    parser.add_argument("--python", default=None,
                        help="the interpreter for checks and tests (default: the tree's venv, else this one)")
    args = parser.parse_args(argv)
    tree = args.hermes_agent.expanduser().resolve()
    if not (tree / "gateway").is_dir():
        print(f"not a gateway tree: {tree}")
        return 2
    venv = tree / "venv" / "bin" / "python"
    python = args.python or (str(venv) if venv.exists() else sys.executable)
    chosen = [p for p in patches() if args.only == p["name"]
              or (args.only is None and not p.get("opt_in"))]
    if not chosen:
        print(f"no patch named {args.only}")
        return 2
    print(f"{tree}:")
    results = [apply_patch(p, tree, check_only=args.check, python=python) for p in chosen]
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
