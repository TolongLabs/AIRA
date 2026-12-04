"""Installed public Hermes v0.23.4, admitted event -> typed photo -> native bridge (synthetic)."""
import asyncio
import base64
import hashlib
import json
import stat
import struct
import subprocess
import uuid
import zlib
from pathlib import Path
from unittest.mock import AsyncMock

import aiohttp
from aiohttp import web
import pytest

from gateway.config import Platform
from gateway.platforms.event import MessageEvent
from gateway.run import _profile_runtime_scope
from gateway.session import SessionSource, build_session_key
from gateway.aira_photo_transport import NativeAdapter, helper_digest, isolate_text, stop_photo
from gateway import aira_legacy_photo
from tests.gateway.test_media_resend_dedup import _DummyAdapter, _hold_typing
from tests.gateway.test_post_gateway_admission import _runner
from tests.gateway.test_whatsapp_formatting import _make_adapter


def png():
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 320, 480, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress((b"\0" + b"\x10\x20\x30" * 320) * 480)) + chunk(b"IEND", b""))


def native_group_event(chat, sender, mid, text, mentioned):
    """Use the exact installed bridge producer, then the stock Python normalization."""
    program = """
import { extractBridgeEvent } from "./scripts/whatsapp-bridge/bridge_helpers.js";
const { chat, sender, mid, text, mentioned } = JSON.parse(process.argv[1]);
const bot = "fixture-bot@lid";
const raw = await extractBridgeEvent({
  msg: {key: {id: mid, fromMe: false, remoteJid: chat, participant: sender},
    message: {extendedTextMessage: {text, contextInfo: {mentionedJid: mentioned ? [bot] : []}}},
    messageTimestamp: 1796240000},
  chatId: chat, senderId: sender, senderNumber: "fixture", botIds: ["fixture-bot@12@lid"], isGroup: true
});
raw.fromOwner = false;
console.log(JSON.stringify(raw));
"""
    return json.loads(subprocess.check_output(["node", "--input-type=module", "-e", program,
        json.dumps({"chat": chat, "sender": sender, "mid": mid, "text": text, "mentioned": mentioned})], text=True))


@pytest.mark.asyncio
async def test_admitted_photo_is_sent_once_and_ordinary_pass_keeps_v2(tmp_path, monkeypatch):
    monkeypatch.setenv("WHATSAPP_ALLOWED_USERS", "*")
    monkeypatch.setenv("WHATSAPP_MODE", "bot")
    monkeypatch.delenv("WHATSAPP_REPLY_PREFIX", raising=False)
    monkeypatch.setattr("gateway.rich_sent_store.record_media_async", AsyncMock())
    parent_id, route_id = str(uuid.uuid4()), str(uuid.uuid4())
    token, bridge_token = "ab" * 32, "synthetic-bridge-token"
    picture = png()
    # Generated solid-color JPEG, no external or personal media.
    jpeg = base64.b64decode(
        '/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYwLjMxLjEwMgD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABNAAEBAAAAAAAAAAAAAAAAAAAABwEBAQEAAAAAAAAAAAAAAAAAAAUHEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgB4AFAAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8AjgDf0sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB/9k='
    )
    ids, claimed, outcomes, calls, native, temp_paths = {}, set(), {}, [], [], []
    sent_text = {}
    def item(mid, kind):
        return {"id": ids.setdefault((mid, kind), str(uuid.uuid4())), "kind": kind}
    def manifest(mid):
        if (mid, "image") in outcomes:
            return {"schemaVersion": 3, "disposition": "owned", "phase": "final",
                    "deliveries": [] if ids.get((mid,"text")) in claimed else [item(mid,"text")]}
        return {"schemaVersion": 3, "disposition": "owned", "phase": "prepared", "deliveries": [item(mid,"image")]}
    async def endpoint(request):
        assert request.headers["Authorization"] == "Bearer " + token
        body = await request.json()
        assert body["profile"] == "fixture"
        calls.append((request.path, body))
        mid = body["mid"]
        if request.path.startswith("/v2/"):
            assert body["routeId"] == parent_id
            return web.json_response({"schemaVersion":2,"disposition":"no_reply","deliveries":[]})
        assert body["schemaVersion"] == 3 and body["routeId"] == route_id
        if request.path.endswith("/ingress"):
            assert body["eventAtMs"] == 1796240000000
            if body["provenance"] != "authored" or mid in ("ordinary", "group-leading", "stale-pass"):
                return web.json_response({"schemaVersion":3,"disposition":"pass","phase":"final","deliveries":[]})
            return web.json_response(manifest(mid))
        if request.path.endswith("/resume"):
            return web.json_response(manifest(mid))
        kind = next(kind for (key, kind), value in ids.items() if key == mid and value == body["id"])
        if request.path.endswith("/claim"):
            if body["id"] in claimed:
                return web.Response(status=409)
            claimed.add(body["id"])
            delivery = {"id":body["id"],"kind":kind}
            if kind == "image":
                data, mime = (jpeg, "image/jpeg") if mid == "explicit" else (picture, "image/png")
                delivery.update(mime=mime, sha256=hashlib.sha256(data).hexdigest(),base64=base64.b64encode(data).decode())
            else:
                delivery["bubbles"] = ["Driver Kestrel finished fourth.", "Photo outcome: " + outcomes[(mid,"image")]]
            return web.json_response({"schemaVersion":3,"delivery":delivery})
        assert request.path.endswith("/ack") and body["id"] in claimed
        outcomes[(mid,kind)] = body["outcome"]
        if kind == "image" and body["outcome"] == "confirmed":
            assert body["nativeId"] == "fixture-native-id"
            assert "textReceipts" not in body
        if kind == "text":
            assert body["outcome"] == "confirmed" and "nativeId" not in body
            assert body["textReceipts"] == [
                {"nativeMid": native_id, "bubbleIndex": index, "textSha256": hashlib.sha256(text.encode("utf-8")).hexdigest()}
                for index, (native_id, text) in enumerate(sent_text[body["chat"]])]
        return web.json_response({"schemaVersion":3,"accepted":True})

    async def bridge(request):
        assert request.headers["Authorization"] == "Bearer " + bridge_token
        body = await request.json()
        chat = body["chatId"]
        if request.path == "/send-media":
            path = Path(body["filePath"])
            expected = jpeg if chat == "fixture-dm@lid" else picture
            assert body["mediaType"] == "image" and path.suffix == (".jpg" if chat == "fixture-dm@lid" else ".png")
            assert path.read_bytes() == expected and stat.S_IMODE(path.stat().st_mode) == 0o600
            assert stat.S_IMODE(path.parent.stat().st_mode) == 0o700
            temp_paths.append(path)
            native.append(("image", chat, hashlib.sha256(expected).hexdigest()))
            if chat == "fixture-unknown@lid":
                return web.json_response({"success":True})
        else:
            native.append(("text", chat, body["message"]))
            native_id = f"fixture-native-text-{len(native)}"
            sent_text.setdefault(chat, []).append((native_id, body["message"]))
            return web.json_response({"messageId":native_id, "messageIds":[native_id]})
        return web.json_response({"messageId":"fixture-native-id"})

    app = web.Application()
    for path in ("/v3/aira/photo/ingress","/v3/aira/photo/resume","/v3/aira/photo/claim","/v3/aira/photo/ack","/v2/aira/turn"):
        app.router.add_post(path, endpoint)
    app.router.add_post("/send", bridge)
    app.router.add_post("/send-media", bridge)
    server = web.AppRunner(app)
    await server.setup()
    await web.TCPSite(server, "127.0.0.1", 0).start()
    target = None
    try:
        profile = tmp_path / "profiles" / "fixture"
        profile.mkdir(parents=True)
        marker = profile / "aira-transport.json"
        marker.write_text(json.dumps({"schemaVersion":2,"profile":"fixture","profileHome":str(profile),
            "port":server.addresses[0][1],"token":token,"state":"active","routeId":parent_id,"capabilities":["text","document"]}))
        marker.chmod(0o600)
        photo = profile / "aira-photo-transport.json"
        photo_value = {"schemaVersion":3,"state":"active","profile":"fixture","parentRouteId":parent_id,"routeId":route_id,
                       "helperSha256":helper_digest(),"mimes":["image/jpeg","image/png"]}
        photo.write_text(json.dumps(photo_value))
        photo.chmod(0o600)
        runner = _runner()
        intake = _DummyAdapter(Platform.WHATSAPP)
        intake._keep_typing = _hold_typing
        intake.set_message_handler(runner._handle_message)
        target = _make_adapter()
        target._profile_home = profile
        target._bridge_port = server.addresses[0][1]
        monkeypatch.setattr(target, "_check_managed_bridge_exit", AsyncMock(return_value=None))
        # Mirrors the runner's already registered adapter admission callback in the stock gateway.
        monkeypatch.setattr(target, "_is_sender_authorized", lambda *_args: True)
        runner._delivery_adapter_for = lambda _s: target
        runner._intake_adapter_for = lambda _s: intake

        async def deliver(chat, sender, mid, *, kind="dm", text="Show me a photo of Driver Kestrel", forwarded=False,
                          mentioned=False, alias=False, isolated=None):
            if kind == "group":
                raw = native_group_event(chat, sender, mid, text, mentioned)
                event = await target._build_message_event(raw)
                assert event is not None
                source = event.source
            else:
                source = SessionSource(platform=Platform.WHATSAPP, chat_id=chat, user_id=sender, chat_type=kind)
                raw = {"messageId":mid,"chatId":chat,"senderId":sender,"isGroup":False,"body":text,"timestamp":1796240000,
                       "nativeType":"conversation","hasQuotedMessage":False,"fromOwner":False,"readReceiptKey":{"id":mid,"fromMe":False},
                       "airaPhotoOrigin":{"text":"" if forwarded else text,"provenance":"forwarded" if forwarded else "authored",
                                          "fromMe":False,"forwarded":forwarded,"quoted":False}}
                event = MessageEvent(text=text, source=source, message_id=mid, raw_message=raw)
            if alias:
                source.user_id_alt = "fixture-alternate@lid"
            if isolated is not None:
                assert isolate_text(target, event) is isolated
            await intake._process_message_background(event, build_session_key(source))

        async with aiohttp.ClientSession(headers={"Authorization":"Bearer " + bridge_token}) as session:
            target._http_session = session
            with _profile_runtime_scope(profile):
                dm, group = "fixture-dm@lid", "fixture-group@g.us"
                await deliver(dm, dm, "explicit", text="/photo Driver Kestrel")
                mixed = "Show me a photo of Driver Kestrel @fixture-bot"
                await deliver(group, "fixture-member@lid", "mixed", kind="group", text=mixed, mentioned=True)
                await deliver("fixture-unknown@lid","fixture-unknown@lid","uncertain")
                await deliver(dm, dm, "ordinary", text="Hello")
                await deliver(dm, dm, "forwarded", forwarded=True)
                await deliver(group, "fixture-member@lid", "group-leading", kind="group",
                              text="@fixture-bot: where did the driver finish?", mentioned=True)
                await deliver(group, "fixture-member@lid", "group-unverified", kind="group", text=mixed)
                await deliver(dm, dm, "alias", text="Hello", alias=True)
                await deliver(dm, dm, "stale-pass", text="Hello")
                for _ in range(120):
                    if len([x for x in native if x[0] == "text"]) == 6:
                        break
                    await asyncio.sleep(0.05)
                assert outcomes[("explicit","image")] == "confirmed"
                assert outcomes[("mixed","image")] == "confirmed"
                assert outcomes[("uncertain","image")] == "unknown"
                assert len([x for x in native if x[0]=="image"]) == 3
                assert ("image",group,hashlib.sha256(picture).hexdigest()) in native
                assert ("image",dm,hashlib.sha256(jpeg).hexdigest()) in native
                assert len([x for x in native if x[0]=="text"]) == 6
                assert all(not p.parent.exists() for p in temp_paths)
                with monkeypatch.context() as bounded:
                    bounded.setattr(aira_legacy_photo, "MAX_EVENTS", 3)
                    await deliver(dm, dm, "capacity", text="Hello")
                    await deliver(group, "fixture-member@lid", "mixed", kind="group", text=mixed, mentioned=True)
                photo.write_text(json.dumps({**photo_value,"state":"revoked"}))
                await deliver(group, "fixture-member@lid", "mixed", kind="group", text=mixed, mentioned=True, isolated=True)
                await deliver(dm, dm, "revoked-ordinary", text="Hello", isolated=False)
                assert len([x for x in native if x[0]=="image"]) == 3
                assert {body["mid"] for path, body in calls if path == "/v2/aira/turn"} == {
                    "ordinary", "forwarded", "group-leading", "group-unverified", "alias",
                    "stale-pass", "capacity", "revoked-ordinary"}
                evidence = {body["mid"]: body for path, body in calls if path.endswith("/ingress")}
                assert evidence["mixed"]["text"] == "Show me a photo of Driver Kestrel"
                assert evidence["mixed"]["provenance"] == "authored"
                assert evidence["group-leading"]["text"] == "where did the driver finish?"
                assert evidence["group-leading"]["provenance"] == "authored"
                assert evidence["group-unverified"]["provenance"] == "unknown"
                assert evidence["group-unverified"]["text"] == ""
                assert not {"alias", "capacity", "revoked-ordinary"} & evidence.keys()
        runner._handle_message_with_agent.assert_not_awaited()
    finally:
        if target is not None:
            await stop_photo(target)
        await server.cleanup()


@pytest.mark.asyncio
async def test_installed_unavailable_bridge_is_definite_text_preflight_refusal():
    target = _make_adapter()
    target._bridge_unavailable = AsyncMock(return_value="fixture unavailable")
    target._post_bridge_message = AsyncMock()
    assert await NativeAdapter(target)._aira_photo_send_bubble("fixture-chat@lid", "fixture") is None
    target._post_bridge_message.assert_not_awaited()
