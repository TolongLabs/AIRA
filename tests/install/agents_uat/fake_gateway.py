"""TEST ONLY gateway process: the real pinned adapter's patched poll loop against a fake WhatsApp bridge.

Run with the pinned Hermes venv and the checkout as the working directory. Real: the adapter, the installed
aira_agents.py, its wrapper and the patched bridge event producer. Fake: the bridge server and WhatsApp,
and the gateway runner (ordinary messages are only counted).
"""
import asyncio
import json
import subprocess
import sys
import time
import uuid
from pathlib import Path

from aiohttp import web

from tests.gateway.test_whatsapp_formatting import _make_adapter

BOT, BRIDGE_TOKEN = "fixturebot@lid", "fixture-bridge-token-" + uuid.uuid4().hex
PRODUCER = """
import { extractBridgeEvent } from "./scripts/whatsapp-bridge/bridge_helpers.js";
const { mid, text, quoted, chat, bot, stamp } = JSON.parse(process.argv[1]);
const contextInfo = quoted
  ? { stanzaId: quoted.mid, participant: bot, quotedMessage: { conversation: quoted.text } } : {};
const raw = await extractBridgeEvent({
  msg: {key: {id: mid, fromMe: false, remoteJid: chat},
    message: {extendedTextMessage: {text, contextInfo}}, messageTimestamp: stamp},
  chatId: chat, senderId: chat, senderNumber: "fixture", botIds: [bot], isGroup: false
});
raw.fromOwner = false;
console.log(JSON.stringify(raw));
"""


async def main(profile_home, port):
    queue, sent, ordinary = [], [], []

    async def messages(request):
        assert request.headers["Authorization"] == "Bearer " + BRIDGE_TOKEN
        batch = queue[:]
        queue.clear()
        return web.json_response(batch)

    async def send(request):
        assert request.headers["Authorization"] == "Bearer " + BRIDGE_TOKEN
        body = await request.json()
        mid = "fixture-out-" + uuid.uuid4().hex[:16]
        sent.append({"mid": mid, "chat": body["chatId"], "text": body["message"]})
        return web.json_response({"success": True, "messageId": mid, "messageIds": [mid]})

    async def inbound(request):
        item = {**await request.json(), "mid": "fixture-in-" + uuid.uuid4().hex[:16], "bot": BOT,
                "stamp": int(time.time())}
        item.setdefault("quoted", None)
        raw = subprocess.check_output(["node", "--input-type=module", "-e", PRODUCER, json.dumps(item)], text=True)
        queue.append(json.loads(raw))
        return web.json_response({"mid": item["mid"]})

    async def outbox(_):
        return web.json_response({"sent": sent, "ordinary": ordinary})

    app = web.Application()
    app.router.add_get("/messages", messages)
    app.router.add_post("/send", send)
    app.router.add_post("/control/inbound", inbound)
    app.router.add_get("/control/sent", outbox)
    server = web.AppRunner(app, access_log=None)
    await server.setup()
    await web.TCPSite(server, "127.0.0.1", port).start()

    adapter = _make_adapter()
    adapter._profile_home = Path(profile_home)
    adapter._bridge_port = port
    adapter._bridge_token = BRIDGE_TOKEN
    adapter._shutting_down = False
    adapter._send_read_receipts = False
    adapter.set_authorization_check(lambda *_: True)

    async def process(data):
        ordinary.append(data["messageId"])

    adapter._process_inbound = process
    adapter._attach_to_bridge(None)
    print("ready", flush=True)
    await asyncio.Event().wait()


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1], int(sys.argv[2])))
