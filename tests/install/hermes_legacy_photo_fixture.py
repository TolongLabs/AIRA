"""Installed legacy Hermes native photo boundary; no live account or model."""
import asyncio
import base64
import copy
import hashlib
import json
import os
import subprocess
import tempfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import aiohttp
from aiohttp import web
import pytest

from tests.gateway.test_whatsapp_formatting import _make_adapter
from gateway import aira_legacy_photo
from gateway.config import Platform
from gateway.platforms.base import MessageEvent, merge_pending_message_event
from gateway.run import GatewayRunner
from gateway.session import SessionSource

ROUTE = "12345678-1234-4123-8123-123456789abc"
TOKEN = "synthetic-owner-fixture-token"
IMAGE = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGOUbLjDwMDAxMDAwMDAAAAQ4wF5F9HjJgAAAABJRU5ErkJggg==")

JPEG = base64.b64decode("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDLooor7g+LP//Z")

STICKER = base64.b64decode("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v89WQAA")

def native_events():
    """Run the installed bridge extraction code on generated native structures."""
    program = r"""
import { extractBridgeEvent } from "./scripts/whatsapp-bridge/bridge_helpers.js";
const member = "fixture-member@lid", chat = "fixture-chat@lid", group = "fixture-group@g.us", bot = "fixture-bot@lid";
const make = async (id, message, options = {}) => {
  const fromMe = options.fromMe ?? false;
  const chatId = options.group ? group : chat;
  const sender = options.sender || member;
  const raw = await extractBridgeEvent({msg: {key: {id, fromMe, remoteJid: chatId, participant: sender}, message, messageTimestamp: 1796240000},
    chatId, senderId: sender, senderNumber: "fixture", botIds: [options.group ? "fixture-bot@12@lid" : bot], isGroup: !!options.group});
  raw.fromOwner = fromMe;
  return raw;
};
const values = [
  await make("photo", {conversation: "/photo fixture"}),
  await make("group", {extendedTextMessage: {text: "/photo fixture @fixture-bot", contextInfo: {mentionedJid: [bot]}}}, {group: true}),
  await make("not-addressed", {conversation: "fourth"}, {group: true}),
  await make("forwarded", {extendedTextMessage: {text: "/photo forwarded", contextInfo: {isForwarded: true, forwardingScore: 1}}}),
  await make("quoted", {extendedTextMessage: {text: "show me", contextInfo: {stanzaId: "fixture-quote", participant: bot, quotedMessage: {conversation: "fixture subject"}}}}),
  await make("owner", {conversation: "/photo owner"}, {fromMe: true}),
  await make("wrapped", {ephemeralMessage: {message: {conversation: "/photo wrapped"}}}),
  await make("voice", {audioMessage: {ptt: true, mimetype: "audio/ogg"}}),
  await make("unauthorized", {conversation: "/photo denied"}, {sender: "fixture-denied@lid"}),
  await make("group-leading", {extendedTextMessage: {text: "@fixture-bot: where did the driver finish?", contextInfo: {mentionedJid: [bot]}}}, {group: true}),
  await make("group-unverified", {conversation: "/photo fixture @fixture-bot"}, {group: true}),
];
console.log(JSON.stringify(values));
"""
    return json.loads(subprocess.check_output(["node", "--input-type=module", "-e", program], text=True))


def test_installed_bridge_proves_only_direct_authored_body():
    photo, group, _, forwarded, quoted, owner, wrapped, voice, *_ = native_events()
    assert photo["airaPhotoOrigin"] == {"text": "/photo fixture", "provenance": "authored", "fromMe": False,
                                       "forwarded": False, "quoted": False}
    assert photo["timestamp"] == 1796240000
    assert group["airaPhotoOrigin"]["provenance"] == "authored"
    assert forwarded["airaPhotoOrigin"]["provenance"] == "forwarded"
    assert forwarded["airaPhotoOrigin"]["text"] == ""
    assert quoted["airaPhotoOrigin"]["quoted"] is True
    assert quoted["airaPhotoOrigin"]["text"] == "show me"
    assert owner["airaPhotoOrigin"]["fromMe"] is True
    assert wrapped["airaPhotoOrigin"]["provenance"] == "unknown"
    assert voice["airaPhotoOrigin"]["provenance"] == "transcript"


def test_installed_native_image_payload_types_and_bytes():
    script = """
import { mediaPayloadForFile } from "./scripts/whatsapp-bridge/bridge_helpers.js";
const data = JSON.parse(process.argv[1]);
const result = data.map(({base64, filename}) => {
  const payload = mediaPayloadForFile({buffer: Buffer.from(base64, "base64"), filePath: filename, mediaType: "image"});
  return {mime: payload.mimetype, base64: payload.image.toString("base64"), document: !!payload.document};
});
console.log(JSON.stringify(result));
"""
    images = [base64.b64encode(data).decode() for data in (IMAGE, JPEG)]
    inputs = [{"base64": data, "filename": name} for data, name in zip(images, ("photo.png", "photo.jpg"))]
    result = json.loads(subprocess.check_output(["node", "--input-type=module", "-e", script, json.dumps(inputs)], text=True))
    assert result == [{"mime": mime, "base64": data, "document": False}
                      for mime, data in zip(("image/png", "image/jpeg"), images)]


@pytest.mark.asyncio
@pytest.mark.parametrize("with_sticker", [False, True])
async def test_installed_poll_admission_and_native_image_effect(tmp_path, monkeypatch, with_sticker):
    events = native_events()
    # Actual adapter receives normalized bridge events; only loopback transports are fake.
    queue = list(events)
    wire, native, ordinary, acks, claims, files = [], [], [], [], set(), []
    sent_text = {}
    prepared = {"photo", "group"}
    hook_events = []
    def hook(_name, *, event, **_kwargs):
        hook_events.append(event.message_id)
        if event.message_id == "photo":
            # Owner noslash's exact non-command rewrite preserves raw authored text.
            return [{"action": "rewrite", "text": "\u2060" + event.text}]
        if event.message_id == "plugin-mid":
            return [{"action": "rewrite", "text": "ordinary rewritten fixture"}]
        if event.message_id == "plugin-skip":
            return [{"action": "skip", "reason": "fixture hook handled it"}]
        return []
    monkeypatch.setattr("hermes_cli.lifecycle.invoke_hook", hook)
    monkeypatch.setattr("hermes_constants.get_hermes_home", lambda: tmp_path)
    monkeypatch.setenv("WHATSAPP_MODE", "bot")
    monkeypatch.setenv("WHATSAPP_ALLOW_ALL_USERS", "true")
    monkeypatch.setenv("WHATSAPP_REQUIRE_MENTION", "true")
    monkeypatch.setenv("AIRA_PHOTO_ROUTE_ID", ROUTE)
    monkeypatch.setenv("AIRA_PHOTO_PROFILE", "default")
    token = tmp_path / "credential"
    token.write_text(TOKEN)
    token.chmod(0o600)
    monkeypatch.setenv("AIRA_PHOTO_TOKEN_FILE", str(token))

    async def inbox(_request):
        result = list(queue)
        queue.clear()
        return web.json_response(result)

    async def send(request):
        body = await request.json()
        if request.path == "/send-media":
            path = Path(body["filePath"])
            if path.suffix == ".webp":
                assert with_sticker and body["mediaType"] == "sticker"
                assert path.parent.name == "stickers" and path.name == "selected.webp"
                assert path.read_bytes() == STICKER
                assert path.stat().st_mode & 0o777 == 0o600
                assert path.parent.stat().st_mode & 0o777 == 0o700
                files.append(path)
                native.append(("sticker", body["chatId"], hashlib.sha256(STICKER).hexdigest()))
                return web.json_response({"messageId": "fixture-native-sticker"} if body["chatId"] == events[0]["chatId"] else {})
            expected = IMAGE if body["chatId"] == events[0]["chatId"] else JPEG
            assert body["mediaType"] == "image" and path.suffix == (".png" if expected == IMAGE else ".jpg")
            assert path.read_bytes() == expected
            assert path.stat().st_mode & 0o777 == 0o600
            assert path.parent.stat().st_mode & 0o777 == 0o700
            files.append(path)
            native.append(("image", body["chatId"], hashlib.sha256(path.read_bytes()).hexdigest()))
            # Group records an actual call but loses native evidence.
            return web.json_response({"messageId": "fixture-native-id"} if body["chatId"] == events[0]["chatId"] else {})
        native.append(("text", body["chatId"], body["message"]))
        native_id = f"fixture-native-text-{len(native)}"
        sent_text.setdefault(body["chatId"], []).append((native_id, body["message"]))
        return web.json_response({"messageId": native_id, "messageIds": [native_id]})

    def descriptor(mid, kind):
        return {"id": mid + "-" + kind, "kind": kind}

    async def core(request):
        assert request.headers["Authorization"] == "Bearer " + TOKEN
        body = await request.json()
        action = request.match_info["action"]
        wire.append((action, body))
        assert body["schemaVersion"] == 3 and body["routeId"] == ROUTE and body["profile"] == "default"
        if action == "ingress":
            assert body["eventAtMs"] == 1796240000000
        mid = body["mid"]
        if action in ("ingress", "resume"):
            if mid not in prepared:
                return web.json_response({"schemaVersion": 3, "disposition": "pass", "phase": "final", "deliveries": []})
            done = any(entry["mid"] == mid and entry["id"] == mid + "-image" for entry in acks)
            return web.json_response({"schemaVersion": 3, "disposition": "owned", "phase": "final" if done else "prepared",
                "deliveries": [descriptor(mid, "text" if done else "image")]})
        if action == "claim":
            assert body["id"] not in claims
            claims.add(body["id"])
            if body["id"].endswith("-image"):
                data = IMAGE if mid == "photo" else JPEG
                delivery = {**descriptor(mid, "image"), "mime": "image/png" if mid == "photo" else "image/jpeg",
                            "sha256": hashlib.sha256(data).hexdigest(), "base64": base64.b64encode(data).decode()}
            else:
                delivery = {**descriptor(mid, "text"), "bubbles": ["fourth", "Photo sent." if mid == "photo" else "Photo confirmation unavailable."]}
                if with_sticker:
                    delivery["sticker"] = {"sha256": hashlib.sha256(STICKER).hexdigest(), "base64": base64.b64encode(STICKER).decode()}
            return web.json_response({"schemaVersion": 3, "delivery": delivery})
        assert action == "ack"
        acks.append(body)
        return web.json_response({"schemaVersion": 3, "accepted": True})

    app = web.Application()
    app.router.add_get("/messages", inbox)
    app.router.add_post("/send-media", send)
    app.router.add_post("/send", send)
    app.router.add_post("/v3/aira/photo/{action}", core)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    port = runner.addresses[0][1]
    monkeypatch.setenv("AIRA_CORE_URL", f"http://127.0.0.1:{port}")
    adapter = _make_adapter()
    owner_runner = object.__new__(GatewayRunner)
    owner_runner.config = SimpleNamespace(multiplex_profiles=False)
    owner_runner._is_user_authorized = lambda s: s.user_id != "fixture-denied@lid"
    owner_runner._scale_to_zero_note_real_inbound = lambda: None
    owner_runner._session_key_for_source = lambda _source: "fixture-session"
    owner_runner._peek_session_state = lambda _key: None
    adapter.set_message_handler(owner_runner._handle_message)
    adapter._bridge_port = port
    adapter._shutting_down = False
    # The stock test helper uses __new__, so initialize the reviewed owner's
    # additional batching fields that are normally set in adapter.__init__.
    adapter._pending_text_batches = {}
    adapter._pending_text_batch_tasks = {}
    adapter._check_managed_bridge_exit = AsyncMock(return_value=None)
    adapter._send_read_receipt = AsyncMock()
    adapter._scope_stamp = True
    ordinary_events = {}
    def ordinary_event(event):
        ordinary.append(event.message_id)
        ordinary_events[event.message_id] = event
    adapter._enqueue_text_event = ordinary_event
    adapter.handle_message = AsyncMock(side_effect=ordinary_event)
    adapter.set_authorization_check(lambda user, *_args: user != "fixture-denied@lid")
    adapter._session_path = tmp_path
    adapter._release_platform_lock = Mock()
    adapter._mark_disconnected = Mock(side_effect=lambda: setattr(adapter, "_running", False))
    try:
        async with aiohttp.ClientSession() as session:
            adapter._http_session = session
            task = adapter._poll_task = asyncio.create_task(adapter._poll_messages())
            try:
                async def wait_finished():
                    while len(acks) < 4 or not {"forwarded", "quoted", "owner", "wrapped", "voice", "unauthorized",
                                               "group-leading", "group-unverified"}.issubset(ordinary):
                        await asyncio.sleep(0.025)
                await asyncio.wait_for(wait_finished(), 12)
                queue.extend([events[0], events[1]])
                await asyncio.sleep(1.3)
                # Saturation prevents new v3 grants without losing ordinary
                # events, and the original uncertain/owned MIDs stay consumed.
                cap = {**events[0], "messageId": "cap-mid",
                       "readReceiptKey": {**events[0]["readReceiptKey"], "id": "cap-mid"}}
                with monkeypatch.context() as bounded:
                    bounded.setattr(aira_legacy_photo, "MAX_EVENTS", 2)
                    queue.extend([cap, events[0]])
                    await asyncio.sleep(1.3)
                    assert "cap-mid" in ordinary
                    assert not any(body["mid"] == "cap-mid" for _, body in wire)
                # A substantive rewrite preserves the ordinary path, not photo authority.
                raw = {**events[0], "messageId": "plugin-mid",
                       "readReceiptKey": {**events[0]["readReceiptKey"], "id": "plugin-mid"}}
                skipped = {**raw, "messageId": "plugin-skip",
                           "readReceiptKey": {**raw["readReceiptKey"], "id": "plugin-skip"}}
                queue.extend([raw, skipped, events[0]])
                await asyncio.sleep(1.3)
                assert "plugin-mid" in ordinary
                assert "plugin-skip" not in ordinary
                assert ordinary_events["plugin-mid"].text == "ordinary rewritten fixture"
                assert ordinary_events["plugin-mid"]._aira_photo_hooks_checked
                assert not any(body["mid"] in ("plugin-mid", "plugin-skip") for _, body in wire)
                assert hook_events.count("photo") == 1 and hook_events.count("group") == 1
                assert hook_events.count("plugin-mid") == 1 and hook_events.count("plugin-skip") == 1
                # Exercise the stock runner entry on a marked ordinary group event. It rechecks authorization
                # but must not invoke the already-consumed plugin hook a second time.
                old_auth = owner_runner._is_user_authorized
                owner_runner._is_user_authorized = lambda _source: False
                try:
                    assert await owner_runner._handle_message(ordinary_events["group-leading"]) is None
                finally:
                    owner_runner._is_user_authorized = old_auth
                assert hook_events.count("group-leading") == 1
                for key in aira_legacy_photo.CONFIG_KEYS:
                    monkeypatch.delenv(key)
                queue.append({**raw, "messageId": "plugin-dormant",
                              "readReceiptKey": {**raw["readReceiptKey"], "id": "plugin-dormant"}})
                queue.append(events[0])  # consumed tombstone survives deactivation
                await asyncio.sleep(1.3)
            finally:
                await adapter.disconnect()
                assert task.done() and adapter._aira_photo_helper.task is None
    finally:
        await runner.cleanup()
    assert ordinary == ["forwarded", "quoted", "owner", "wrapped", "voice", "unauthorized",
                        "group-leading", "group-unverified", "cap-mid", "plugin-mid", "plugin-dormant"]
    assert len([item for item in native if item[0] == "image"]) == 2
    assert {item[1] for item in native if item[0] == "image"} == {events[0]["chatId"], events[1]["chatId"]}
    assert {item[2] for item in native if item[0] == "image"} == {hashlib.sha256(data).hexdigest() for data in (IMAGE, JPEG)}
    assert [item[2] for item in native if item[:2] == ("text", events[0]["chatId"])] == ["fourth", "Photo sent."]
    assert [item[2] for item in native if item[:2] == ("text", events[1]["chatId"])] == ["fourth", "Photo confirmation unavailable."]
    for chat in (events[0]["chatId"], events[1]["chatId"]):
        assert [kind for kind, candidate, _ in native if candidate == chat] == ["image", "text", "text"] + (["sticker"] if with_sticker else [])
    assert {item["mid"]: item["outcome"] for item in acks if item["id"].endswith("-text")} == {
        "photo": "confirmed", "group": "unknown" if with_sticker else "confirmed"}
    assert all("nativeId" not in item for item in acks if item["id"].endswith("-text"))
    for item in acks:
        if item["id"].endswith("-text") and item["outcome"] == "confirmed":
            assert item["textReceipts"] == [
                {"nativeMid": native_id, "bubbleIndex": index, "textSha256": hashlib.sha256(text.encode("utf-8")).hexdigest()}
                for index, (native_id, text) in enumerate(sent_text[item["chat"]])]
        else:
            assert "textReceipts" not in item
    assert all(not path.exists() and not path.parent.exists() for path in files)
    assert {item["mid"]: item["outcome"] for item in acks if item["id"].endswith("-image")} == {"photo": "confirmed", "group": "unknown"}
    ingress = {body["mid"]: body for action, body in wire if action == "ingress"}
    assert ingress["photo"]["text"] == "/photo fixture" and ingress["photo"]["provenance"] == "authored"
    assert ingress["group"]["text"] == "/photo fixture" and ingress["group"]["provenance"] == "authored"
    assert ingress["group-leading"]["text"] == "where did the driver finish?"
    assert ingress["group-leading"]["provenance"] == "authored"
    assert ingress["group-unverified"]["provenance"] == "unknown" and ingress["group-unverified"]["text"] == ""
    assert ingress["forwarded"]["text"] == "" and ingress["forwarded"]["provenance"] == "forwarded"
    assert ingress["quoted"]["quote"] == {"text": "fixture subject", "id": "fixture-quote", "ofAira": True}
    assert ingress["wrapped"]["provenance"] == "unknown"
    assert ingress["voice"]["provenance"] == "transcript"
    assert not {"owner", "not-addressed", "unauthorized"} & ingress.keys()


@pytest.mark.asyncio
async def test_installed_stopped_bridge_is_definite_text_preflight_refusal():
    adapter = _make_adapter()
    adapter._running = False
    assert await adapter._aira_photo_send_bubble("fixture-chat@lid", "fixture") is None


def test_installed_preflight_defers_operational_prompts_and_preserves_mixed_batch_hooks(monkeypatch):
    owner = object.__new__(GatewayRunner)
    owner.config = SimpleNamespace(multiplex_profiles=False)
    owner._is_user_authorized = lambda _source: True
    owner._session_key_for_source = lambda _source: "fixture-session"
    owner._peek_session_state = lambda _key: SimpleNamespace(persistent=SimpleNamespace(update_prompt_pending=True))
    owner._scale_to_zero_note_real_inbound = lambda: None
    hooks = Mock(return_value=[])
    monkeypatch.setattr("hermes_cli.lifecycle.invoke_hook", hooks)
    source = SessionSource(platform=Platform.WHATSAPP, chat_id="fixture-group@g.us", user_id="fixture-member@lid", chat_type="group")
    first = MessageEvent(text="yes", source=source, message_id="fixture-first")
    assert owner._aira_photo_preflight(first) == "defer"
    assert not first._aira_photo_hooks_checked and hooks.call_count == 0
    owner._peek_session_state = lambda _key: None
    assert owner._aira_photo_preflight(first) == "eligible"
    assert first._aira_photo_hooks_checked and hooks.call_count == 1
    second = MessageEvent(text="another event", source=source, message_id="fixture-second")
    queued = {"fixture-session": first}
    merge_pending_message_event(queued, "fixture-session", second, merge_text=True)
    assert not queued["fixture-session"]._aira_photo_hooks_checked


@pytest.mark.asyncio
async def test_installed_poll_cancellation_also_stops_recovery_worker(tmp_path, monkeypatch):
    polled = asyncio.Event()

    async def inbox(_request):
        polled.set()
        return web.json_response([])

    app = web.Application()
    app.router.add_get("/messages", inbox)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    monkeypatch.setattr("hermes_constants.get_hermes_home", lambda: tmp_path)
    monkeypatch.setenv("AIRA_PHOTO_ROUTE_ID", ROUTE)  # partial configuration: no native effect
    adapter = _make_adapter()
    adapter._bridge_port = runner.addresses[0][1]
    adapter._shutting_down = False
    adapter._check_managed_bridge_exit = AsyncMock(return_value=None)
    try:
        async with aiohttp.ClientSession() as session:
            adapter._http_session = session
            task = asyncio.create_task(adapter._poll_messages())
            await asyncio.wait_for(polled.wait(), 2)
            await asyncio.sleep(0.05)  # cancel during the outer polling interval
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            helper = adapter._aira_photo_helper
            try:
                assert helper.task is None
            finally:
                await helper.stop()  # even a failing fixture must not leak a task
    finally:
        await runner.cleanup()


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["confirmed", "base-merge", "adapter-merge", "rewrite", "wire-ambiguous",
                                  "no-native-id", "bridge-split", "wrong-mode", "late-edit", "no-pass",
                                  "sticker", "two-bubbles", "copied-event"])
async def test_ordinary_reply_and_receipt_are_independent(tmp_path, monkeypatch, case):
    from gateway.config import PlatformConfig
    from plugins.platforms.whatsapp.adapter import WhatsAppAdapter

    source_text = "**Fixture** " + "🌱" * 685
    native_text = "*Fixture* " + "🌱" * 685
    answer = source_text
    native, receipts, stickers = [], [], []
    wire_native = []
    sticker_dir = tempfile.TemporaryDirectory(prefix="aira-sticker-")
    if case == "sticker":
        root = Path(sticker_dir.name) / "stickers"
        root.mkdir()
        filler = 760 - len(source_text + "\nMEDIA:" + str(root) + "/.webp")
        sticker = root / ("x" * filler + ".webp")
        sticker.write_bytes(STICKER)
        answer += "\nMEDIA:" + str(sticker)
        assert len(answer) == 760 and len(native_text) == 695
    split_bubbles = False
    if case == "two-bubbles":
        source_text, native_text = "**First** bubble.", "*First* bubble."
        answer = source_text + "\n\u2063\nSecond bubble."

    async def core(request):
        assert request.headers["Authorization"] == "Bearer " + TOKEN
        body = await request.json()
        if request.match_info["action"] == "ingress":
            assert body["provenance"] == "authored"
            return web.json_response({"schemaVersion": 3, "disposition": "pass", "phase": "final", "deliveries": []})
        assert request.match_info["action"] == "ordinary-text-receipt"
        receipts.append(body)
        return web.Response(status=503)

    async def send(request):
        body = await request.json()
        native.append(body)
        mid = "fixture-bubble" if len(native) == 1 else "fixture-second-bubble"
        mode = os.environ["WHATSAPP_MODE"]
        wire = json.loads(subprocess.check_output(["node", os.environ["AIRA_FIXTURE_BRIDGE"], "--wire"],
            input=json.dumps({"mode": mode, "body": body, "ids": [] if case == "no-native-id" else [mid]}), text=True))
        wire_native.extend(wire["calls"])
        evidence = wire["response"]
        if case == "wire-ambiguous":
            evidence.pop("airaExactBotText", None)
        if case == "bridge-split":
            evidence["messageIds"] = ["other", mid]
        return web.json_response(evidence)

    async def media(request):
        body = await request.json()
        assert case == "sticker" and body["mediaType"] == "sticker" and Path(body["filePath"]).read_bytes() == STICKER
        stickers.append(body)
        return web.json_response({"success": True, "messageId": "fixture-sticker"})

    app = web.Application()
    app.router.add_post("/send", send)
    app.router.add_post("/send-media", media)
    app.router.add_post("/v3/aira/photo/{action}", core)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    port = runner.addresses[0][1]
    token = tmp_path / "credential"
    token.write_text(TOKEN)
    token.chmod(0o600)
    monkeypatch.setenv("AIRA_CORE_URL", f"http://127.0.0.1:{port}")
    monkeypatch.setenv("AIRA_PHOTO_ROUTE_ID", ROUTE)
    monkeypatch.setenv("AIRA_PHOTO_PROFILE", "default")
    monkeypatch.setenv("AIRA_PHOTO_TOKEN_FILE", str(token))
    monkeypatch.setenv("WHATSAPP_MODE", "self-chat" if case == "wrong-mode" else "bot")
    monkeypatch.setenv("WHATSAPP_ALLOW_ALL_USERS", "true")
    monkeypatch.setattr("hermes_constants.get_hermes_home", lambda: tmp_path)
    # Even a rewrite to the same bytes must not be mistaken for a clean admission.
    def hooks(_name, *, event, **_kwargs):
        return [{"action": "rewrite", "text": event.text}] if case == "rewrite" else []
    monkeypatch.setattr("hermes_cli.lifecycle.invoke_hook", hooks)
    adapter = WhatsAppAdapter(PlatformConfig(enabled=True, extra={"dm_policy": "open", "bridge_port": port}))
    adapter._running = True
    adapter._check_managed_bridge_exit = AsyncMock(return_value=None)
    adapter.set_authorization_check(lambda *_args: True)

    class FixtureRunner(GatewayRunner):
        async def answer(self, event):
            return answer

    owner = object.__new__(FixtureRunner)
    owner.config = SimpleNamespace(multiplex_profiles=False)
    owner._is_user_authorized = lambda source: True
    owner._session_key_for_source = lambda source: "fixture-session"
    owner._peek_session_state = lambda key: None
    owner._scale_to_zero_note_real_inbound = lambda: None
    adapter.set_message_handler(owner.answer)
    try:
        async with aiohttp.ClientSession() as session:
            adapter._http_session = session
            raw = native_events()[0]
            raw["body"] = raw["airaPhotoOrigin"]["text"] = "Tell me about seedlings."
            event = await adapter._build_message_event(raw)
            assert event is not None
            if case != "no-pass":
                assert not await aira_legacy_photo.consume(adapter, event)
            if case in ("base-merge", "adapter-merge"):
                second = await adapter._build_message_event({**raw, "messageId": "fixture-second"})
                if case == "base-merge":
                    pending = {"fixture-session": event}
                    merge_pending_message_event(pending, "fixture-session", second, merge_text=True)
                    event = pending["fixture-session"]
                else:
                    adapter._enqueue_text_event(event)
                    adapter._enqueue_text_event(second)
                    key = adapter._text_batch_key(event)
                    event = adapter._pending_text_batches.pop(key)
                    adapter._pending_text_batch_tasks.pop(key).cancel()
            if case == "late-edit":
                event.text += " rewritten"
            if case == "copied-event":
                event = copy.copy(event)
            await adapter._process_message_background(event, "fixture-session")
            if case != "two-bubbles":
                assert [call["message"] for call in native] == [native_text]
            if case == "sticker":
                assert wire_native == [native_text] and len(stickers) == 1
            if case == "two-bubbles":
                baseline = Path(os.environ["AIRA_FIXTURE_ORDINARY_BASELINE"])
                if os.getenv("AIRA_FIXTURE_CAPTURE_BASELINE") == "1":
                    assert wire_native == [native_text, "Second bubble."] or (
                        len(wire_native) == 1 and wire_native[0].replace("\u2063", "").split()
                        == ["*First*", "bubble.", "Second", "bubble."])
                    baseline.write_text(json.dumps(wire_native))
                    return
                assert wire_native == json.loads(baseline.read_text())
                split_bubbles = len(wire_native) == 2
            if hasattr(adapter, "_aira_photo_helper"):
                await adapter._aira_photo_helper.stop()
            if case not in ("confirmed", "sticker") and not split_bubbles:
                assert not receipts
                return
            sha = lambda s: hashlib.sha256(s.encode()).hexdigest()
            expected = {"schemaVersion": 3, "routeId": ROUTE, "profile": "default", "platform": "whatsapp",
                "kind": "dm", "chat": raw["chatId"], "sender": raw["senderId"], "mid": raw["messageId"],
                "bubbleIndex": 0, "nativeMid": "fixture-bubble", "sourceSha256": sha(source_text),
                "textSha256": sha(native_text), "previewSha256": sha(native_text[:500].strip())}
            # A refused callback may be retried, but only with the original evidence.
            wanted = [expected]
            if split_bubbles:
                second = sha("Second bubble.")
                wanted.append({**expected, "bubbleIndex": 1, "nativeMid": "fixture-second-bubble",
                               "sourceSha256": second, "textSha256": second, "previewSha256": second})
            assert all(item in receipts for item in wanted) and all(item in wanted for item in receipts)
            assert len(native) == len(wanted)
    finally:
        if hasattr(adapter, "_aira_photo_helper"):
            await adapter._aira_photo_helper.stop()
        await runner.cleanup()
        sticker_dir.cleanup()
