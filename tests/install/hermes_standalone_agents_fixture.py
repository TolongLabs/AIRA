"""Installed public Hermes v0.23.4: real patched poll loop -> standalone agents helper (synthetic).

Run only through run_hermes_standalone_agents_fixture.py. Plain asyncio, no real WhatsApp, account or model.
"""
import asyncio
import hashlib
import hmac
import json
import subprocess
import sys
import uuid

from aiohttp import web

import gateway
from gateway.aira_agents_transport import MARKER, helper_digest
from tests.gateway.test_whatsapp_formatting import _make_adapter

TOKEN, BRIDGE_TOKEN = "ab" * 32, "synthetic-bridge-token"
DM, BOT = "fixture-chat@lid", "fixture-bot@lid"
MARKS = [{"id": DM, "on": True, "outage": "fixture outage"}]


def inbound(mid, text, quoted=False):
    """The exact patched bridge producer builds the event, including its authorship proof."""
    program = """
import { extractBridgeEvent } from "./scripts/whatsapp-bridge/bridge_helpers.js";
const { mid, text, quoted, chat, bot } = JSON.parse(process.argv[1]);
const contextInfo = quoted
  ? { stanzaId: "fixture-card", participant: bot, quotedMessage: { conversation: "fixture card" } } : {};
const raw = await extractBridgeEvent({
  msg: {key: {id: mid, fromMe: false, remoteJid: chat},
    message: {extendedTextMessage: {text, contextInfo}}, messageTimestamp: 1796240000},
  chatId: chat, senderId: chat, senderNumber: "fixture", botIds: [bot], isGroup: false
});
raw.fromOwner = false;
console.log(JSON.stringify(raw));
"""
    args = json.dumps({"mid": mid, "text": text, "quoted": quoted, "chat": DM, "bot": BOT})
    return json.loads(subprocess.check_output(["node", "--input-type=module", "-e", program, args], text=True))


async def until(done):
    for _ in range(300):
        if done():
            return
        await asyncio.sleep(0.05)
    raise AssertionError("fixture did not settle")


async def run(tmp_path, body, *, state="active", deliver=False, approval=False):
    """Serve a synthetic core and bridge, attach the real adapter, run body, then really disconnect."""
    parent_id, route_id = str(uuid.uuid4()), str(uuid.uuid4())
    queue, core, sends, ordinary = [], [], [], []
    delivery = {"id": str(uuid.uuid4())}

    marks = [{**MARKS[0], "approval": True}] if approval else MARKS

    async def agents(request):
        assert request.headers["Authorization"] == "Bearer " + TOKEN
        assert request.headers["x-aira-agents-route"] == route_id
        route, body = request.match_info["route"], await request.json()
        core.append((route, body))
        if route == "poll":
            due = [delivery] if deliver and not any(name == "claim" for name, _ in core) else []
            return web.json_response({"chats": marks, "members": [], "deliveries": due})
        if route == "claim":
            return web.json_response({"id": delivery["id"], "chat": DM, "text": "fixture card", "goodForMs": 5000})
        if approval:
            return web.json_response({"accepted": None})  # the core never rules in this case
        return web.json_response({"is": "agent"} if route == "quote" else {"accepted": True})

    async def messages(request):
        assert request.headers["Authorization"] == "Bearer " + BRIDGE_TOKEN
        batch = queue[:]
        queue.clear()
        return web.json_response(batch)

    async def send(request):
        assert request.headers["Authorization"] == "Bearer " + BRIDGE_TOKEN
        assert "x-aira-agents-route" not in request.headers
        sends.append(await request.json())
        return web.json_response({"success": True, "messageId": "fixture-native", "messageIds": ["fixture-native"]})

    app = web.Application()
    app.router.add_post("/v1/aira/agents/{route}", agents)
    app.router.add_get("/messages", messages)
    app.router.add_post("/send", send)
    server = web.AppRunner(app)
    await server.setup()
    await web.TCPSite(server, "127.0.0.1", 0).start()
    port = server.addresses[0][1]
    profile = tmp_path / "profiles" / "fixture"
    profile.mkdir(parents=True)

    def private(name, value):
        path = profile / name
        path.write_text(json.dumps(value))
        path.chmod(0o600)

    private("aira-transport.json", {"schemaVersion": 2, "profile": "fixture", "profileHome": str(profile),
                                    "port": port, "token": TOKEN, "state": "active", "routeId": parent_id,
                                    "capabilities": ["text", "document"]})
    private(MARKER, {"schemaVersion": 1, "state": state, "profile": "fixture", "parentRouteId": parent_id,
                     "routeId": route_id, "helperSha256": helper_digest()})
    private("aira-agents-chats.json", marks)

    adapter = _make_adapter()
    adapter._profile_home = profile
    adapter._bridge_port = port
    adapter._bridge_token = BRIDGE_TOKEN
    adapter._shutting_down = False
    adapter._send_read_receipts = False
    adapter.set_authorization_check(lambda *_: True)

    async def process(data):
        ordinary.append(data["messageId"])

    adapter._process_inbound = process
    try:
        adapter._attach_to_bridge(None)  # the real patched attach and poll loop
        try:
            await body(adapter, queue, core, sends, ordinary)
        finally:
            await adapter.disconnect()
    finally:
        await server.cleanup()


def batch():
    return [inbound("fixture-dev", "/dev"), inbound("fixture-code", "link 7K4P"),
            inbound("fixture-quoted", "fixture answer", quoted=True),
            inbound("fixture-ordinary", "fixture ordinary text")]


def test_commands_cards_and_delivery(tmp_path):
    async def body(adapter, queue, core, sends, ordinary):
        queue.extend(batch())
        await until(lambda: ordinary and len([1 for name, _ in core if name == "ingress"]) == 3
                    and any(name == "ack" for name, _ in core))
        assert ordinary == ["fixture-ordinary"]
        events = {sent["mid"]: sent for name, sent in core if name == "ingress"}
        assert set(events) == {"fixture-dev", "fixture-code", "fixture-quoted"}
        assert all(event["provenance"] == "authored" and event["kind"] == "dm" for event in events.values())
        assert events["fixture-quoted"]["quotedMid"] == "fixture-card"
        [quote] = [sent for name, sent in core if name == "quote"]
        assert quote["quotedHash"] == hmac.digest(TOKEN.encode(), b"fixture card", hashlib.sha256).hex()
        assert sends == [{"chatId": DM, "message": "fixture card"}]
        [ack] = [sent for name, sent in core if name == "ack"]
        assert ack["outcome"] == "confirmed" and ack["nativeIds"] == ["fixture-native"]
        worker = adapter._aira_agents.worker
        await adapter.disconnect()
        assert worker.done() and adapter._aira_agents_core is None

    asyncio.run(run(tmp_path, body, deliver=True))


def test_disconnect_hands_undecided_text_to_the_real_intake(tmp_path):
    """Real _process_inbound, text batch and flush: only the message handler is a double."""
    handled = []

    async def body(adapter, queue, core, sends, ordinary):
        del adapter._process_inbound  # the class method again
        adapter._text_batch_delay_seconds = adapter._text_batch_split_delay_seconds = 60
        adapter._pending_text_batches, adapter._pending_text_batch_tasks = {}, {}
        adapter._should_process_message = lambda data: True

        async def handle(event):
            handled.append(event.message_id)

        adapter.handle_message = handle
        queue.extend([inbound("fixture-time", "2 pm works"), inbound("fixture-dev", "/dev")])
        await until(lambda: any(name == "ingress" for name, _ in core))
        await adapter.disconnect()
        assert handled == ["fixture-time"]

    asyncio.run(run(tmp_path, body, approval=True))


def test_missing_helper_holds_agent_messages(tmp_path, monkeypatch):
    monkeypatch.delattr(gateway, "aira_agents_transport", raising=False)
    monkeypatch.setitem(sys.modules, "gateway.aira_agents_transport", None)

    async def body(adapter, queue, core, sends, ordinary):
        queue.extend(batch())
        await until(lambda: ordinary)
        assert ordinary == ["fixture-ordinary"] and core == [] and sends == []

    asyncio.run(run(tmp_path, body))


def test_revoked_route_makes_no_core_calls(tmp_path):
    async def body(adapter, queue, core, sends, ordinary):
        queue.extend(batch())
        await until(lambda: ordinary)
        assert ordinary == ["fixture-ordinary"] and core == [] and sends == []

    asyncio.run(run(tmp_path, body, state="revoked", deliver=True))
